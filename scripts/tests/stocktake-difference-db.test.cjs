const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const id=i=>'00000000-0000-4000-8000-'+String(i).padStart(12,'0');
const [actor,a,b,c,unlimited]=[1,10,11,12,13].map(id),dir=path.resolve(__dirname,'../../supabase/migrations');
// Isolated PostgreSQL, no network. One connection: ordering is covered, concurrent load is not.
test('a stocktake applies the counted difference once and keeps purchases made while counting',{skip:!process.env.PGLITE_MODULE},async t=>{
 const {PGlite}=require(process.env.PGLITE_MODULE),db=new PGlite();t.after(()=>db.close());
 await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role BYPASSRLS;
 CREATE TABLE users(id uuid PRIMARY KEY,name text,is_active boolean DEFAULT true,is_approved boolean DEFAULT true);
 CREATE TABLE items(id uuid PRIMARY KEY,name text,stock int NOT NULL,is_unlimited_stock boolean DEFAULT false);
 CREATE TABLE stock_history(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),item_id uuid REFERENCES items(id),change_amount int,reason text CHECK(reason IN('restock','purchase','adjustment','discard')),note text,created_by uuid);
 CREATE TABLE admin_audit_logs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),actor_id uuid,action_type text,target_type text,target_id text,summary text,metadata jsonb);
 CREATE TABLE stocktakes(request_id uuid PRIMARY KEY,payload jsonb NOT NULL,result jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
 INSERT INTO users(id,name) VALUES('${actor}','入力者');
 INSERT INTO items VALUES('${a}','水',10,false),('${b}','緑茶',15,false),('${c}','菓子',4,false),('${unlimited}','無制限',0,true);
 INSERT INTO stocktakes VALUES('${id(90)}','{}','{"entries":[{"item_id":"${a}"}]}','2026-01-05T00:00:00Z');
 GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
 ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon,authenticated,service_role;`);
 await db.exec(fs.readFileSync(path.join(dir,'20261216094902_stocktake_difference.sql'),'utf8'));
 const q=async(sql,args=[])=>(await db.query(sql,args)).rows;
 const record=async(n,entries,note='棚を確認')=>(await q('SELECT record_stocktake($1,$2::jsonb,$3) result',[id(n),JSON.stringify({note,entries}),actor]))[0].result;
 const entry=(item_id,expected_stock,actual_count,reason)=>({item_id,expected_stock,actual_count,...(reason?{reason}:{})});
 const stocks=async()=>(await q('SELECT stock FROM items WHERE NOT is_unlimited_stock ORDER BY id')).map(r=>r.stock);
 const snap=async()=>JSON.stringify(await Promise.all(['items','stock_history','stocktakes','stocktake_lines','admin_audit_logs'].map(table=>q(`SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]') rows FROM ${table} t`))));

 await t.test('purchases during the count stay; only differences reach the stock history',async()=>{
  // Counted when the record said 10, 15 and 4; three waters are bought before confirming.
  await q('UPDATE items SET stock=stock-3 WHERE id=$1',[a]);
  await db.exec('SET ROLE service_role');
  const result=await record(100,[entry(a,10,8),entry(b,15,12,'discard'),entry(c,4,4,'input_error')]);
  await db.exec('RESET ROLE');
  assert.deepEqual(await stocks(),[5,12,4]);
  assert.deepEqual(result.entries.map(r=>[r.stock_before,r.stock_after,r.difference,r.reason]),[[7,5,-2,'unknown_loss'],[15,12,-3,'discard'],[4,4,0,null]]);
  assert.equal(result.changed_count,2);
  assert.deepEqual(await q('SELECT item_id,change_amount,reason FROM stock_history ORDER BY item_id'),[{item_id:a,change_amount:-2,reason:'adjustment'},{item_id:b,change_amount:-3,reason:'discard'}]);
  assert.deepEqual(await q('SELECT system_stock,counted,difference,category FROM stocktake_lines ORDER BY item_id'),[
   {system_stock:10,counted:8,difference:-2,category:'unknown_loss'},{system_stock:15,counted:12,difference:-3,category:'discard'},{system_stock:4,counted:4,difference:0,category:null}]);
 });
 await t.test('confirming twice with the same request id applies once',async()=>{
  const before=await snap(),first=(await q('SELECT result FROM stocktakes WHERE request_id=$1',[id(100)]))[0].result;
  assert.deepEqual(await record(100,[entry(c,4,4),entry(b,15,12,'discard'),entry(a,10,8,'unknown_loss')]),first);
  assert.equal(await snap(),before);
  await assert.rejects(()=>record(100,[entry(a,10,8,'input_error'),entry(b,15,12,'discard'),entry(c,4,4)]),e=>e.code==='P0001');
  assert.equal(await snap(),before);
 });
 await t.test('an increase is an adjustment, and stock may go below zero when a taken item is registered later',async()=>{
  await record(101,[entry(c,4,6,'input_error')],'');
  assert.deepEqual((await q("SELECT change_amount,reason,note FROM stock_history WHERE item_id=$1",[c])),[{change_amount:2,reason:'adjustment',note:'棚卸（入力ミスの訂正）'}]);
  await q('UPDATE items SET stock=0 WHERE id=$1',[b]);
  assert.equal((await record(102,[entry(b,12,11)])).entries[0].stock_after,-1);
 });
 await t.test('rejected input and a late failure change nothing',async()=>{
  const before=await snap();
  for(const [entries,code] of [[[entry(a,5,6,'discard')],'22023'],[[entry(a,5,4,'theft')],'22023'],[[entry(a,5,4),entry(a,5,4)],'22023'],[[entry(a,5,4),entry(unlimited,0,1)],'22023'],[[entry(a,0,2147483647)],'22003']]){
   await assert.rejects(()=>record(103,entries),e=>e.code===code);assert.equal(await snap(),before);
  }
  await db.exec("CREATE FUNCTION fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'forced failure';END$$;CREATE TRIGGER fail BEFORE INSERT ON admin_audit_logs FOR EACH ROW EXECUTE FUNCTION fail_audit()");
  await assert.rejects(()=>record(104,[entry(a,5,4)]),/forced failure/);assert.equal(await snap(),before);
  await db.exec('DROP TRIGGER fail ON admin_audit_logs');
 });
 await t.test('last count and count frequency include earlier stocktakes',async()=>{
  const stats=(await q('SELECT read_stocktake_item_stats() result'))[0].result;
  assert.equal(stats[a].times,2);assert.equal(stats[b].times,2);assert.ok(Date.parse(stats[a].last_counted_at)>Date.parse('2026-01-05T00:00:00Z'));
 });
 await t.test('ordinary users cannot run the functions or read the lines',async()=>{
  for(const role of ['anon','authenticated']){
   for(const fn of ['record_stocktake(uuid,jsonb,uuid)','read_stocktake_item_stats()'])assert.equal((await q("SELECT has_function_privilege($1,$2,'execute') allowed",[role,'public.'+fn]))[0].allowed,false);
   await db.exec(`SET ROLE ${role}`);
   await assert.rejects(()=>record(105,[entry(a,5,4)]),e=>e.code==='42501');
   await assert.rejects(()=>q('SELECT * FROM stocktake_lines'),e=>e.code==='42501');
   await db.exec('RESET ROLE');
  }
 });
});
