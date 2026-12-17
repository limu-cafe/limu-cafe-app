const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.resolve(__dirname, '../..');
const req = require('node:module').createRequire(path.join(root, 'package.json'));
const ts = req('typescript');
const { PGlite } = req(process.env.PGLITE_MODULE || '@electric-sql/pglite');

const ids = Array.from({ length: 12 }, (_, i) => `50000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`);
const [user, admin, reqId1, reqId2, legacyChargeId, pendingChargeId] = ids;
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
        console: { error() {}, warn() {} },
      },
      { filename }
    );
    return mod.exports;
  }
  return compile(path.join(root, relative));
}

test('legacy pending charge approval route does not award reward points before cash settlement', async () => {
  const rpcCalls = [];
  const pendingReq = {
    id: pendingChargeId,
    user_id: user,
    amount: 1000,
    method: 'cash',
    status: 'pending',
  };
  const db = {
    from(table) {
      if (table === 'charge_requests') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                single: async () => ({ data: pendingReq, error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'users') {
        return {
          select: () => ({
            eq: () => ({
              single: async () => ({
                data: { balance: 0, deferred_balance: 0, slack_user_id: null },
                error: null,
              }),
            }),
          }),
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
    async rpc(name, params) {
      rpcCalls.push([name, params]);
      return { data: { ok: true }, error: null };
    },
  };

  const { POST } = load('app/api/admin/charge/[id]/[action]/route.ts', {
    'next/server': { NextResponse: { json: (body, init = {}) => ({ body, status: init.status ?? 200 }) } },
    'next/cache': { revalidatePath() {} },
    '@/lib/supabase/server': { createAdminClient: () => db },
    '@/lib/admin-audit': { logAdminAction: async () => {} },
    '@/lib/admin-session': { requireAdminSession: async () => ({ user: { id: admin } }) },
    '@/lib/slack': { notifyChargeReviewed: async () => {} },
  });

  const res = await POST(new Request('https://cafe.test', { method: 'POST' }), {
    params: Promise.resolve({ id: pendingChargeId, action: 'approve' }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(plain(rpcCalls), [
    ['approve_pending_wallet_charge', { p_charge_id: pendingChargeId, p_actor_id: admin }],
  ]);
});

test('charge reward points are awarded on cash settlement and reversed consistently', async (t) => {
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
      ('${user}', '利用者', 500, 0, 20, true, true, 'member', 'U_${user}', 'T_FIXTURE'),
      ('${admin}', '管理者', 0, 0, 0, true, true, 'admin', 'U_${admin}', 'T_FIXTURE');
  `);

  const profile = async () =>
    (await db.query('select balance, deferred_balance, points_balance from users where id = $1', [user])).rows[0];
  const charge = async (amount = 1000, requestId = reqId1) =>
    (await db.query("select public.create_immediate_charge($1, $2, 'cash', $3) as r", [user, amount, requestId])).rows[0].r;
  const settleCharge = async (chargeId, reverse = false) =>
    (await db.query("select public.record_cash_collection('cash_charge', $1, $2, $3) as r", [chargeId, reverse, admin])).rows[0].r;
  const settleAll = async (amount, method = 'cash') =>
    (await db.query("select public.complete_deferred_collection($1, $2, $3, '2026-12-01', '2026-12-31', $4) as r", [user, amount, method, admin])).rows[0].r;
  const revertSettlement = async (settlementId) =>
    (await db.query('select public.revert_deferred_collection($1, $2) as r', [settlementId, admin])).rows[0].r;
  const refundCharge = async (chargeId) =>
    (await db.query('select public.refund_wallet_charge($1, $2) as r', [chargeId, admin])).rows[0].r;

  const isolated = (name, fn) =>
    t.test(name, async () => {
      await db.exec('begin');
      try {
        await fn();
      } finally {
        await db.exec('rollback');
      }
    });

  await isolated('individual cash settlement awards points once, undo reverses them, and refund avoids double deduction', async () => {
    await db.exec('set local role service_role');
    const created = await charge(1000, reqId1);
    assert.equal(created.reward_points, 0);
    assert.deepEqual(await profile(), { balance: 1500, deferred_balance: 1000, points_balance: 20 });

    await settleCharge(created.charge_request_id, false);
    assert.deepEqual(await profile(), { balance: 1500, deferred_balance: 0, points_balance: 30 });

    // Idempotent second call must not award points twice.
    await settleCharge(created.charge_request_id, false);
    assert.deepEqual(await profile(), { balance: 1500, deferred_balance: 0, points_balance: 30 });

    // Undo reverses the awarded points.
    await settleCharge(created.charge_request_id, true);
    assert.deepEqual(await profile(), { balance: 1500, deferred_balance: 1000, points_balance: 20 });

    // Re-settling awards points again, and refunding reverses exactly one award.
    await settleCharge(created.charge_request_id, false);
    assert.deepEqual(await profile(), { balance: 1500, deferred_balance: 0, points_balance: 30 });

    await refundCharge(created.charge_request_id);
    assert.deepEqual(await profile(), { balance: 500, deferred_balance: 0, points_balance: 20 });
  });

  await isolated('refunding an unsettled charge does not deduct points that were never awarded', async () => {
    await db.exec('set local role service_role');
    const created = await charge(1000, reqId1);
    assert.deepEqual(await profile(), { balance: 1500, deferred_balance: 1000, points_balance: 20 });

    await refundCharge(created.charge_request_id);
    assert.deepEqual(await profile(), { balance: 500, deferred_balance: 0, points_balance: 20 });
  });

  await isolated('undoing a settled charge fails and rolls back if the awarded points were already spent', async () => {
    await db.exec('set local role service_role');
    const created = await charge(1000, reqId1);
    await settleCharge(created.charge_request_id, false);
    assert.equal((await profile()).points_balance, 30);

    await db.query('update users set points_balance = 5 where id = $1', [user]);
    await db.exec('savepoint spent_points');
    await assert.rejects(() => settleCharge(created.charge_request_id, true), /ポイント残高が不足しています/);
    await db.exec('rollback to savepoint spent_points');

    assert.equal((await profile()).deferred_balance, 0);
    assert.equal((await profile()).points_balance, 5);
  });

  await isolated('aggregate cash settlement awards points for settled charges and revert reverses them', async () => {
    await db.exec('set local role service_role');
    await charge(1000, reqId1);
    await charge(500, reqId2);
    assert.deepEqual(await profile(), { balance: 2000, deferred_balance: 1500, points_balance: 20 });

    const settlement = await settleAll(1500, 'cash');
    assert.equal(settlement.reward_points, 15);
    assert.deepEqual(await profile(), { balance: 2000, deferred_balance: 0, points_balance: 35 });

    await revertSettlement(settlement.settlement_id);
    assert.deepEqual(await profile(), { balance: 2000, deferred_balance: 1500, points_balance: 20 });
  });

  await isolated('non-cash aggregate settlement does not award cash-charge bonus points', async () => {
    await db.exec('set local role service_role');
    await charge(1000, reqId1);
    assert.deepEqual(await profile(), { balance: 1500, deferred_balance: 1000, points_balance: 20 });

    const settlement = await settleAll(1000, 'balance');
    assert.equal(settlement.reward_points, 0);
    assert.deepEqual(await profile(), { balance: 500, deferred_balance: 0, points_balance: 20 });
  });

  await isolated('legacy charge with pre-existing charge_reward is not double-awarded on settlement', async () => {
    await db.exec('set local role service_role');
    await db.query(
      "insert into charge_requests (id, user_id, amount, method, status, approved_at, approved_by, accounting_ready) values ($1, $2, 1000, 'cash', 'approved', now(), $2, true)",
      [legacyChargeId, user]
    );
    await db.query('update users set balance = balance + 1000, deferred_balance = deferred_balance + 1000 where id = $1', [user]);
    await db.query(
      "select public.record_point_transaction($1, 10, 'charge_reward', $2, null, '移行前チャージ特典', $1, null)",
      [user, legacyChargeId]
    );
    assert.deepEqual(await profile(), { balance: 1500, deferred_balance: 1000, points_balance: 30 });

    await settleCharge(legacyChargeId, false);
    assert.deepEqual(await profile(), { balance: 1500, deferred_balance: 0, points_balance: 30 });
  });

  await isolated('updated settlement and charge functions keep security invoker, empty search_path, and service_role-only grants', async () => {
    const names = [
      'create_immediate_charge',
      'record_cash_collection',
      'complete_deferred_collection',
      'revert_deferred_collection',
      'refund_wallet_charge',
    ];
    const rows = (
      await db.query(
        'select proname, prosecdef, proconfig from pg_proc where pronamespace = \'public\'::regnamespace and proname = any($1)',
        [names]
      )
    ).rows;
    assert.equal(rows.length, names.length);
    for (const row of rows) {
      assert.equal(row.prosecdef, false, `${row.proname} should be security invoker`);
      assert.ok(row.proconfig.includes('search_path=""'), `${row.proname} should have empty search_path`);
    }

    const signatures = [
      'public.create_immediate_charge(uuid,integer,text,uuid)',
      'public.record_cash_collection(text,uuid,boolean,uuid)',
      'public.complete_deferred_collection(uuid,integer,text,date,date,uuid)',
      'public.revert_deferred_collection(uuid,uuid)',
      'public.refund_wallet_charge(uuid,uuid)',
    ];
    for (const sig of signatures) {
      for (const role of ['anon', 'authenticated']) {
        assert.equal(
          (await db.query("select has_function_privilege($1, $2, 'EXECUTE') as allowed", [role, sig])).rows[0].allowed,
          false,
          `${role} must not execute ${sig}`
        );
      }
      assert.equal(
        (await db.query("select has_function_privilege('service_role', $1, 'EXECUTE') as allowed", [sig])).rows[0].allowed,
        true,
        `service_role must execute ${sig}`
      );
    }
  });
});
