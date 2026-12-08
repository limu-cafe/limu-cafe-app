const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.resolve(__dirname, '../..');
const req = require('node:module').createRequire(path.join(root, 'package.json'));
const ts = req('typescript');
const { PGlite } = req(process.env.PGLITE_MODULE || '@electric-sql/pglite');

const ids = Array.from({ length: 10 }, (_, i) => `40000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`);
const [user, other, admin, reqId1, reqId2] = ids;
const migrationsDir = path.join(root, 'supabase/migrations');

const plain = (value) => JSON.parse(JSON.stringify(value));

function load(relative, mocks = {}) {
  const modules = new Map();
  function compile(filename) {
    if (modules.has(filename)) return modules.get(filename).exports;
    const mod = { exports: {} };
    modules.set(filename, mod);
    const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const localRequire = (name) => {
      if (name in mocks) return mocks[name];
      if (name.startsWith('@/')) return compile(path.join(root, name.slice(2)) + '.ts');
      if (name.startsWith('.')) return compile(path.resolve(path.dirname(filename), name) + '.ts');
      return require(name);
    };
    vm.runInNewContext(
      source,
      {
        module: mod,
        exports: mod.exports,
        require: localRequire,
        URL,
        Request,
        Response,
        Headers,
        crypto: require('node:crypto').webcrypto,
        console: { error() {}, warn() {} },
      },
      { filename }
    );
    return mod.exports;
  }
  return compile(path.join(root, relative));
}

test('charge input validation and retry submission IDs', () => {
  const { parseChargeInput, ChargeSubmission } = load('lib/charge.ts');

  for (const bad of [
    null,
    {},
    { amount: 99, method: 'cash' },
    { amount: 100.5, method: 'cash' },
    { amount: '1000', method: 'cash' },
    { amount: 2147483648, method: 'cash' },
    { amount: 1000, method: 'card' },
    { amount: 1000, method: 'cash', request_id: 'not-a-uuid' },
  ]) {
    assert.throws(() => parseChargeInput(bad));
  }

  assert.deepEqual(
    plain(parseChargeInput({ amount: 1000, method: 'cash' })),
    { amount: 1000, method: 'cash', request_id: null }
  );
  assert.deepEqual(
    plain(parseChargeInput({ amount: 1000, method: 'cash', request_id: reqId1.toUpperCase() })),
    { amount: 1000, method: 'cash', request_id: reqId1 }
  );

  const submission = new ChargeSubmission();
  const input = { amount: 1000, method: 'cash' };
  const first = submission.requestId(input);
  assert.equal(submission.requestId({ ...input }), first);
  assert.notEqual(submission.requestId({ amount: 2000, method: 'cash' }), first);
  submission.complete(input);
  assert.notEqual(submission.requestId(input), first);
});

test('POST /api/charge delegates to create_immediate_charge once with verified user identity', async () => {
  function setup(access = { user: { id: user } }, result = { data: { ok: true, reward_points: 10, charge_request_id: reqId2 }, error: null }) {
    const calls = [];
    const revalidated = [];
    const { POST } = load('app/api/charge/route.ts', {
      'next/server': { NextResponse: { json: (body, init = {}) => ({ body, status: init.status ?? 200 }) } },
      'next/cache': { revalidatePath: (p) => revalidated.push(p) },
      '@/lib/member-session': { requireMemberSession: async () => access },
      '@/lib/supabase/server': {
        createAdminClient: () => ({
          rpc: async (...args) => {
            calls.push(args);
            return result;
          },
          from() {
            throw new Error('direct table writes are forbidden');
          },
        }),
      },
    });
    const send = (body) =>
      POST(
        new Request('https://cafe.test/api/charge', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: typeof body === 'string' ? body : JSON.stringify(body),
        })
      );
    return { send, calls, revalidated };
  }

  const denied = setup({ user: null, error: 'denied', status: 403 });
  assert.equal((await denied.send({ amount: 1000, method: 'cash', request_id: reqId1 })).status, 403);
  assert.equal(denied.calls.length, 0);

  const malformed = setup();
  for (const bad of ['{', { amount: 50, method: 'cash' }, { amount: 1000, method: 'cash', request_id: 'bad' }]) {
    assert.equal((await malformed.send(bad)).status, 400);
  }
  assert.equal(malformed.calls.length, 0);

  const ok = setup();
  const res = await ok.send({ amount: 1000, method: 'cash', request_id: reqId1, user_id: other });
  assert.equal(res.status, 200);
  assert.deepEqual(plain(ok.calls), [
    ['create_immediate_charge', { p_user_id: user, p_amount: 1000, p_method: 'cash', p_request_id: reqId1 }],
  ]);
  assert.ok(ok.revalidated.includes('/mypage'));
  assert.ok(ok.revalidated.includes('/admin/charge'));

  for (const [code, status] of [
    ['22023', 400],
    ['22003', 400],
    ['42501', 403],
    ['P0002', 404],
    ['P0001', 409],
    ['LM001', 409],
    ['PGRST202', 503],
    ['XX000', 500],
  ]) {
    const failed = setup({ user: { id: user } }, { data: null, error: { code, message: 'err' } });
    assert.equal((await failed.send({ amount: 1000, method: 'cash', request_id: reqId1 })).status, status);
    assert.equal(failed.revalidated.length, 0);
  }
});

test('create_immediate_charge is atomic, idempotent, and locked down in PostgreSQL', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());

  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create schema auth;
    create table auth.users(id uuid primary key);
    create table auth.identities(user_id uuid, provider text, identity_data jsonb);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    grant usage on schema public, auth to anon, authenticated, service_role;
    grant execute on all functions in schema auth to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
  `);

  for (const file of fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    const sql = fs
      .readFileSync(path.join(migrationsDir, file), 'utf8')
      .replace(/CREATE EXTENSION IF NOT EXISTS "uuid-ossp";/i, '')
      .replaceAll('uuid_generate_v4()', 'gen_random_uuid()');
    try {
      await db.exec(sql);
    } catch (e) {
      e.message = `${file}: ${e.message}`;
      throw e;
    }
  }

  await db.exec(`
    insert into auth.users values ('${user}'), ('${other}'), ('${admin}');
    insert into auth.identities
      select id, 'slack_oidc',
        jsonb_build_object('provider_id', 'U_' || id::text, 'custom_claims', jsonb_build_object('https://slack.com/team_id', 'T_FIXTURE'))
      from auth.users;
    insert into users (id, name, balance, deferred_balance, points_balance, is_approved, is_active, role, slack_user_id, slack_workspace_id)
    values
      ('${user}', '利用者A', 500, 0, 20, true, true, 'member', 'U_${user}', 'T_FIXTURE'),
      ('${other}', '利用者B', 0, 0, 0, true, true, 'member', 'U_${other}', 'T_FIXTURE'),
      ('${admin}', '管理者', 0, 0, 0, true, true, 'admin', 'U_${admin}', 'T_FIXTURE');
  `);

  const snapshot = async () =>
    (
      await db.query(`
        select jsonb_build_object(
          'users', (select coalesce(jsonb_agg(to_jsonb(t) order by id), '[]'::jsonb) from users t),
          'charges', (select coalesce(jsonb_agg(to_jsonb(t) order by id), '[]'::jsonb) from charge_requests t),
          'points', (select coalesce(jsonb_agg(to_jsonb(t) order by id), '[]'::jsonb) from point_transactions t),
          'ops', (select coalesce(jsonb_agg(to_jsonb(t) order by request_id), '[]'::jsonb) from charge_operations t)
        ) as state
      `)
    ).rows[0].state;

  const isolated = (name, fn) =>
    t.test(name, async () => {
      await db.exec('begin');
      try {
        await fn();
      } finally {
        await db.exec('rollback');
      }
    });

  const charge = async (u = user, amount = 1000, method = 'cash', requestId = reqId1) =>
    (await db.query('select public.create_immediate_charge($1, $2, $3, $4) as r', [u, amount, method, requestId])).rows[0].r;

  await isolated('same request_id returns the first result without charging twice; mutated payload is rejected', async () => {
    await db.exec('set local role service_role');
    const first = await charge(user, 1000, 'cash', reqId1);
    assert.equal(first.ok, true);
    assert.equal(first.balance, 1500);
    assert.equal(first.deferred_balance, 1000);
    assert.equal(first.reward_points, 0);
    assert.equal(first.replayed, undefined);

    const afterFirst = await snapshot();
    const second = await charge(user, 1000, 'cash', reqId1);
    assert.equal(second.replayed, true);
    assert.equal(second.charge_request_id, first.charge_request_id);
    assert.equal(second.reward_points, first.reward_points);
    assert.deepEqual(await snapshot(), afterFirst);

    await db.exec('savepoint conflict');
    await assert.rejects(() => charge(user, 2000, 'cash', reqId1), (e) => e.code === '22023');
    await db.exec('rollback to savepoint conflict');
    await db.exec('savepoint conflict_user');
    await assert.rejects(() => charge(other, 1000, 'cash', reqId1), (e) => e.code === '22023');
    await db.exec('rollback to savepoint conflict_user');
    assert.deepEqual(await snapshot(), afterFirst);

    const stored = (await db.query('select status, accounting_ready from charge_requests where id = $1', [first.charge_request_id])).rows[0];
    assert.deepEqual(stored, { status: 'approved', accounting_ready: true });

    const withoutRequestId = await charge(user, 500, 'cash', null);
    assert.equal(withoutRequestId.ok, true);
    assert.equal(withoutRequestId.balance, 2000);
    assert.equal(withoutRequestId.deferred_balance, 1500);
    assert.equal((await db.query('select count(*)::int as n from charge_operations')).rows[0].n, 1);
  });

  await isolated('mid-transaction failure leaves no charge_requests, balance change, or charge_operations row', async () => {
    await db.exec(`
      create function public.fail_charge_op_finalize() returns trigger language plpgsql as $$
      begin
        raise exception 'injected finalize failure';
      end;
      $$;
      create trigger fail_charge_op_finalize_trigger before update on public.charge_operations
        for each row execute function public.fail_charge_op_finalize();
    `);

    const before = await snapshot();
    await db.exec('set local role service_role');
    await db.exec('savepoint failed_charge');
    await assert.rejects(() => charge(user, 1000, 'cash', reqId1), /injected finalize failure/);
    await db.exec('rollback to savepoint failed_charge');
    assert.deepEqual(await snapshot(), before);

    await db.exec('reset role; drop trigger fail_charge_op_finalize_trigger on public.charge_operations; set local role service_role;');
    const retried = await charge(user, 1000, 'cash', reqId1);
    assert.equal(retried.ok, true);
    assert.equal(retried.balance, 1500);
    assert.equal((await db.query('select count(*)::int as n from charge_requests')).rows[0].n, 1);
  });

  await isolated('failure during wallet update rolls back charge_requests and charge_operations', async () => {
    await db.exec(`
      create function public.fail_wallet_update() returns trigger language plpgsql as $$
      begin
        raise exception 'injected wallet failure';
      end;
      $$;
      create trigger fail_wallet_update_trigger before update on public.users
        for each row execute function public.fail_wallet_update();
    `);

    const before = await snapshot();
    await db.exec('set local role service_role');
    await db.exec('savepoint failed_wallet');
    await assert.rejects(() => charge(user, 1000, 'cash', reqId2), /injected wallet failure/);
    await db.exec('rollback to savepoint failed_wallet');
    assert.deepEqual(await snapshot(), before);
  });

  await isolated('inactive accounts and non-service roles cannot execute create_immediate_charge or touch charge_operations', async () => {
    for (const role of ['anon', 'authenticated']) {
      assert.equal(
        (await db.query("select has_function_privilege($1, 'public.create_immediate_charge(uuid,integer,text,uuid)', 'EXECUTE') as allowed", [role])).rows[0].allowed,
        false
      );
      assert.equal(
        (await db.query("select has_table_privilege($1, 'public.charge_operations', 'SELECT,INSERT,UPDATE,DELETE') as allowed", [role])).rows[0].allowed,
        false
      );
    }

    const fnMeta = (await db.query("select prosecdef, proconfig from pg_proc where proname = 'create_immediate_charge'")).rows[0];
    assert.equal(fnMeta.prosecdef, false);
    assert.ok(fnMeta.proconfig.includes('search_path=""'));

    await db.query('update users set is_active = false where id = $1', [user]);
    const before = await snapshot();
    await db.exec('set local role service_role');
    await db.exec('savepoint inactive_charge');
    await assert.rejects(() => charge(user, 1000, 'cash', reqId1), (e) => e.code === '42501');
    await db.exec('rollback to savepoint inactive_charge');
    assert.deepEqual(await snapshot(), before);
  });
});
