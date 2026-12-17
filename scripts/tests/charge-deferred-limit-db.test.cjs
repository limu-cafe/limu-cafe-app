// Isolated PostgreSQL (PGlite) and API tests for the 10,000 yen deferred ceiling on top-ups.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.resolve(__dirname, '../..');
const req = require('node:module').createRequire(path.join(root, 'package.json'));
const ts = req('typescript');
const { PGlite } = req(process.env.PGLITE_MODULE || '@electric-sql/pglite');

const ids = Array.from({ length: 12 }, (_, i) => `60000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`);
const [user, admin, item, reqId1, reqId2, reqId3, orderReqId] = ids;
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

test('POST /api/charge formats LM001 as 409 deferred_limit_exceeded with limit and remaining', async () => {
  function setup(rpcResult) {
    const revalidated = [];
    const { POST } = load('app/api/charge/route.ts', {
      'next/server': { NextResponse: { json: (body, init = {}) => ({ body, status: init.status ?? 200 }) } },
      'next/cache': { revalidatePath: (p) => revalidated.push(p) },
      '@/lib/member-session': { requireMemberSession: async () => ({ user: { id: user } }) },
      '@/lib/supabase/server': {
        createAdminClient: () => ({
          rpc: async () => rpcResult,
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
          body: JSON.stringify(body),
        })
      );
    return { send, revalidated };
  }

  const withDetail = setup({
    data: null,
    error: {
      code: 'LM001',
      message: '後払いの上限（10,000円）を超えるため受け付けできません',
      details: JSON.stringify({ limit: 10000, current: 9000, requested: 1500, remaining: 1000 }),
    },
  });
  const resWithDetail = await withDetail.send({ amount: 1500, method: 'cash', request_id: reqId1 });
  assert.equal(resWithDetail.status, 409);
  assert.deepEqual(plain(resWithDetail.body), {
    error: '後払いの上限（10,000円）を超えるため受け付けできません',
    code: 'deferred_limit_exceeded',
    limit: 10000,
    remaining: 1000,
  });
  assert.equal(withDetail.revalidated.length, 0);

  const withoutDetail = setup({
    data: null,
    error: { code: 'LM001', message: '上限超過' },
  });
  const resWithoutDetail = await withoutDetail.send({ amount: 1500, method: 'cash', request_id: reqId2 });
  assert.equal(resWithoutDetail.status, 409);
  assert.deepEqual(plain(resWithoutDetail.body), {
    error: '上限超過',
    code: 'deferred_limit_exceeded',
  });
  assert.equal(withoutDetail.revalidated.length, 0);
});

test('create_immediate_charge enforces the shared deferred balance ceiling in PostgreSQL', async (t) => {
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
    insert into auth.users values ('${user}'), ('${admin}');
    insert into auth.identities
      select id, 'slack_oidc',
        jsonb_build_object('provider_id', 'U_' || id::text, 'custom_claims', jsonb_build_object('https://slack.com/team_id', 'T_FIXTURE'))
      from auth.users;
    insert into users (id, name, balance, deferred_balance, points_balance, is_approved, is_active, role, slack_user_id, slack_workspace_id)
    values
      ('${user}', '利用者', 500, 0, 0, true, true, 'member', 'U_${user}', 'T_FIXTURE'),
      ('${admin}', '管理者', 0, 0, 0, true, true, 'admin', 'U_${admin}', 'T_FIXTURE');
    insert into items (id, name, price, stock, is_unlimited_stock)
    values ('${item}', 'ランチセット', 4000, 10, false);
  `);

  const snapshot = async () =>
    (
      await db.query(`
        select jsonb_build_object(
          'users', (select coalesce(jsonb_agg(to_jsonb(t) order by id), '[]'::jsonb) from users t),
          'charges', (select coalesce(jsonb_agg(to_jsonb(t) order by id), '[]'::jsonb) from charge_requests t),
          'ops', (select coalesce(jsonb_agg(to_jsonb(t) order by request_id), '[]'::jsonb) from charge_operations t)
        ) as state
      `)
    ).rows[0].state;

  const isolated = (name, fn) =>
    t.test(name, async () => {
      await db.exec('begin');
      try {
        await db.exec('set local role service_role');
        await fn();
      } finally {
        await db.exec('rollback');
      }
    });

  const charge = async (amount, requestId = null) =>
    (await db.query("select public.create_immediate_charge($1, $2, 'cash', $3) as r", [user, amount, requestId])).rows[0].r;

  const rejectsLimit = async (amount, requestId = null) => {
    const before = await snapshot();
    await db.exec('savepoint over_limit');
    let error;
    try {
      await charge(amount, requestId);
    } catch (e) {
      error = e;
    }
    await db.exec('rollback to savepoint over_limit');
    assert.ok(error, 'expected LM001 rejection');
    assert.equal(error.code, 'LM001', error.message);
    assert.deepEqual(await snapshot(), before);
    return error;
  };

  await isolated('top-up landing exactly on 10,000 yen succeeds, while 1 yen over fails cleanly', async () => {
    await db.query('update users set deferred_balance = 9000 where id = $1', [user]);

    const over = await rejectsLimit(1001, reqId1);
    assert.equal(over.message, '後払いの上限（10,000円）を超えるため受け付けできません');
    assert.deepEqual(JSON.parse(over.detail), { limit: 10000, current: 9000, requested: 1001, remaining: 1000 });

    // A rejected request_id rolled back completely, so an adjusted or new request succeeds.
    const exact = await charge(1000, reqId1);
    assert.equal(exact.ok, true);
    assert.equal(exact.balance, 1500);
    assert.equal(exact.deferred_balance, 10000);

    const blockedAtZero = await rejectsLimit(100, reqId2);
    assert.deepEqual(JSON.parse(blockedAtZero.detail), { limit: 10000, current: 10000, requested: 100, remaining: 0 });
  });

  await isolated('unsettled deferred orders and top-ups share the same 10,000 yen ceiling', async () => {
    const order = (
      await db.query("select public.checkout_order($1, $2::jsonb, 4000, 'deferred', 'cash', 0, $3) as r", [
        user,
        JSON.stringify([{ item_id: item, quantity: 1 }]),
        orderReqId,
      ])
    ).rows[0].r;
    assert.equal(order.ok, true);

    const over = await rejectsLimit(6001, reqId1);
    assert.deepEqual(JSON.parse(over.detail), { limit: 10000, current: 4000, requested: 6001, remaining: 6000 });

    const exact = await charge(6000, reqId2);
    assert.equal(exact.ok, true);
    assert.equal(exact.deferred_balance, 10000);

    // Settling the charge frees room to top up again.
    await db.query("select public.record_cash_collection('cash_charge', $1, false, $2)", [exact.charge_request_id, admin]);
    const afterSettle = await charge(6000, reqId3);
    assert.equal(afterSettle.ok, true);
    assert.equal(afterSettle.deferred_balance, 10000);
  });

  await isolated('replaying a committed request_id returns the first result even when remaining allowance is 0', async () => {
    const first = await charge(10000, reqId1);
    assert.equal(first.ok, true);
    assert.equal(first.deferred_balance, 10000);

    const afterFirst = await snapshot();
    const replayed = await charge(10000, reqId1);
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.charge_request_id, first.charge_request_id);
    assert.deepEqual(await snapshot(), afterFirst);
  });

  await isolated('updating deferred_balance_limit changes create_immediate_charge limit and keeps security settings', async () => {
    await db.exec(`
      reset role;
      create or replace function public.deferred_balance_limit()
      returns integer language sql stable security invoker set search_path = '' as $$ select 5000 $$;
      set local role service_role;
    `);
    const over = await rejectsLimit(5001, reqId1);
    assert.equal(JSON.parse(over.detail).limit, 5000);

    const exact = await charge(5000, reqId2);
    assert.equal(exact.deferred_balance, 5000);

    for (const role of ['anon', 'authenticated']) {
      assert.equal(
        (await db.query("select has_function_privilege($1, 'public.create_immediate_charge(uuid,integer,text,uuid)', 'EXECUTE') as allowed", [role])).rows[0].allowed,
        false
      );
    }
    const fnMeta = (await db.query("select prosecdef, proconfig from pg_proc where proname = 'create_immediate_charge'")).rows[0];
    assert.equal(fnMeta.prosecdef, false);
    assert.ok(fnMeta.proconfig.includes('search_path=""'));
  });
});
