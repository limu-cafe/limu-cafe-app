const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const id=i=>'00000000-0000-4000-8000-'+String(i).padStart(12,'0');
const [actor,a]=[1,10].map(id),dir=path.resolve(__dirname,'../../supabase/migrations');
// Isolated PostgreSQL, no network.
test('turning unlimited stock off records the entered stock once together with the other edits',{skip:!process.env.PGLITE_MODULE},async t=>{
 const {PGlite}=require(process.env.PGLITE_MODULE),db=new PGlite();t.after(()=>db.close());
 await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role BYPASSRLS;
 CREATE TABLE users(id uuid PRIMARY KEY,is_active boolean DEFAULT true,is_approved boolean DEFAULT true);
 CREATE TABLE items(id uuid PRIMARY KEY,name text NOT NULL,english_name text,description text,price int NOT NULL,category_id uuid,stock_alert_threshold int DEFAULT 3,image_url text,is_available boolean DEFAULT true,is_unlimited_stock boolean DEFAULT false,stock int NOT NULL,updated_at timestamptz DEFAULT now());
 CREATE TABLE stock_history(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),item_id uuid,change_amount int,reason text CHECK(reason IN('restock','purchase','adjustment','discard')),note text,created_by uuid);
 CREATE TABLE admin_audit_logs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),actor_id uuid,action_type text,target_type text,target_id text,summary text,metadata jsonb);
 INSERT INTO users(id) VALUES('${actor}');
 INSERT INTO items(id,name,price,stock,is_unlimited_stock,updated_at) VALUES('${a}','コーヒー',100,2,true,'2026-12-01T00:00:00Z');
 GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;`);
 await db.exec(fs.readFileSync(path.join(dir,fs.readdirSync(dir).find(name=>name.endsWith('_resume_stock_tracking.sql'))),'utf8'));
 const q=async(sql,args=[])=>(await db.query(sql,args)).rows;
 const resume=async(stock,patch={price:120},at='2026-12-01T00:00:00Z')=>(await q('SELECT resume_stock_tracking($1,$2,$3::jsonb,$4,$5) result',[a,stock,JSON.stringify(patch),at,actor]))[0].result;
 const snap=async()=>JSON.stringify(await Promise.all(['items','stock_history','admin_audit_logs'].map(table=>q(`SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]') rows FROM ${table} t`))));

 await t.test('missing or invalid stock, unknown fields, stale edits and a late failure change nothing',async()=>{
  const before=await snap();
  for(const [run,code] of [[()=>resume(null),'22023'],[()=>resume(-1),'22023'],[()=>resume(5,{stock:9}),'22023'],[()=>resume(5,{},'2026-11-01T00:00:00Z'),'P0001']]){await assert.rejects(run,e=>e.code===code);assert.equal(await snap(),before);}
  await db.exec("CREATE FUNCTION fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'forced failure';END$$;CREATE TRIGGER fail BEFORE INSERT ON admin_audit_logs FOR EACH ROW EXECUTE FUNCTION fail_audit()");
  await assert.rejects(()=>resume(5),/forced failure/);assert.equal(await snap(),before);
  await db.exec('DROP TRIGGER fail ON admin_audit_logs');
 });
 await t.test('ordinary users cannot run it',async()=>{
  for(const role of ['anon','authenticated']){await db.exec(`SET ROLE ${role}`);await assert.rejects(()=>resume(5),e=>e.code==='42501');await db.exec('RESET ROLE');}
 });
 await t.test('the stock, the edits and one history row are saved, and a second submission is refused',async()=>{
  await db.exec('SET ROLE service_role');const result=await resume(7);await db.exec('RESET ROLE');
  assert.equal(result.item.stock,7);assert.equal(result.item.price,120);assert.equal(result.item.name,'コーヒー');assert.equal(result.item.is_unlimited_stock,false);
  assert.deepEqual(await q('SELECT change_amount,reason FROM stock_history'),[{change_amount:5,reason:'adjustment'}]);
  const before=await snap();await assert.rejects(()=>resume(7),e=>e.code==='P0001');assert.equal(await snap(),before);
 });
});
