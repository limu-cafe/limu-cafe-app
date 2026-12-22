// Orders, top-ups, collections and refunds running at the same moment on separate
// connections to a real PostgreSQL server (see database.cjs for where it may connect).
//
// Two forms are used:
// - held: the first transaction stays open, the test waits until PostgreSQL itself
//   reports that the second one is blocked, and only then commits or rolls back.
// - repeated: both are sent 0 to 10 ms apart, many times.
// Every call is one statement in its own transaction as service_role, like the API's RPCs.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { test } = require('node:test');
const { createDatabase } = require('./database.cjs');

const ROUNDS = 100;
const MIXED_ROUNDS = 200;
const LIMIT = 10000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const uuid = () => crypto.randomUUID();

// A repeatable sequence of delays. The server's own timing still varies between runs.
const seed = Number(process.env.CONCURRENCY_SEED) || crypto.randomInt(1, 2 ** 31);
let state = seed;
const random = () => {
  state = (state + 0x6d2b79f5) | 0;
  let n = Math.imul(state ^ (state >>> 15), 1 | state);
  n = (n + Math.imul(n ^ (n >>> 7), 61 | n)) ^ n;
  return ((n ^ (n >>> 14)) >>> 0) / 4294967296;
};

const settle = (promise) => promise.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
const describe = (result) => (result.ok ? 'ok' : `${result.error.code}: ${result.error.message}`);

test('orders, top-ups, collections and refunds at the same time', async (t) => {
  t.diagnostic(`seed ${seed}`);
  const database = await createDatabase();
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map((client) => client.end().catch(() => {})));
    await database.drop();
  });
  t.diagnostic(`PostgreSQL ${database.version}`);
  const open = async () => {
    const client = await database.connect();
    clients.push(client);
    return client;
  };

  // The observer sets up data and checks results; the workers call the functions.
  const observer = await open();
  const workers = await Promise.all(Array.from({ length: 5 }, open));
  for (const worker of workers) {
    await worker.query("set statement_timeout='30s'; set deadlock_timeout='200ms'; set role service_role");
  }

  const admin = uuid();
  const addUser = async (id = uuid(), role = 'member') => {
    await observer.query('insert into auth.users values ($1)', [id]);
    await observer.query(`insert into auth.identities values ($1::uuid,'slack_oidc',
      jsonb_build_object('provider_id','U_'||$1::text,'custom_claims',jsonb_build_object('https://slack.com/team_id','T_FIXTURE')))`, [id]);
    await observer.query(`insert into users(id,name,balance,deferred_balance,points_balance,role,is_approved,is_active,slack_user_id,slack_workspace_id)
      values ($1::uuid,'fixture',0,0,0,$2,true,true,'U_'||$1::text,'T_FIXTURE')`, [id, role]);
    return id;
  };
  const addItem = async (price, stock, id = uuid()) => {
    await observer.query("insert into items(id,name,price,stock,is_unlimited_stock) values ($1,'fixture',$2,$3,false)", [id, price, stock]);
    return { id, price, initial: stock };
  };
  await addUser(admin, 'admin');

  // Each operation takes the connection last, so a test can decide who runs it.
  const order = (user, items, request = uuid()) => async (client) =>
    (await client.query("select public.checkout_order($1,$2,$3,'deferred','cash',0,$4) as r", [
      user, JSON.stringify(items.map((item) => ({ item_id: item.id, quantity: 1 }))),
      items.reduce((sum, item) => sum + item.price, 0), request,
    ])).rows[0].r;
  const charge = (user, amount, request = uuid()) => async (client) =>
    (await client.query("select public.create_immediate_charge($1,$2,'cash',$3) as r", [user, amount, request])).rows[0].r;
  const collect = (kind, target) => async (client) =>
    (await client.query('select public.record_cash_collection($1,$2,false,$3) as r', [kind, target, admin])).rows[0].r;
  const refund = (orderId) => async (client) => {
    await client.query('select public.refund_order($1::uuid,$2::uuid,true)', [orderId, admin]);
  };

  const race = (operations) => Promise.all(operations.map(async (operation, index) => {
    await sleep(random() < 0.3 ? 0 : random() * 10);
    return settle(operation(workers[index]));
  }));

  // Waits until PostgreSQL reports what the connection is blocked by, or it has finished.
  const blockers = async (client, pending) => {
    for (let waited = 0; waited < 10000 && !pending.done; waited += 5) {
      const { pids } = (await observer.query('select pg_blocking_pids($1) as pids', [client.processID])).rows[0];
      if (pids.length) return pids;
      await sleep(5);
    }
    return [];
  };
  const start = (operation, client) => {
    const pending = { done: false };
    pending.result = settle(operation(client)).then((result) => { pending.done = true; return result; });
    return pending;
  };
  // Runs `first` and leaves it open, proves every other operation is blocked, then ends it.
  const held = async (first, others, ending) => {
    const [holder, ...rest] = workers;
    const pending = [];
    await holder.query('begin');
    try {
      const value = await first(holder);
      for (const [index, operation] of others.entries()) {
        const waiting = start(operation, rest[index]);
        pending.push(waiting);
        const pids = await blockers(rest[index], waiting);
        assert.ok(pids.length, `operation ${index} did not wait: ${waiting.done ? describe(await waiting.result) : 'not blocked'}`);
        if (index === 0) assert.ok(pids.includes(holder.processID), 'the open transaction is not what it waits for');
      }
      await holder.query(ending);
      return [{ ok: ending === 'commit', value }, ...await Promise.all(pending.map((p) => p.result))];
    } catch (error) {
      await holder.query('rollback');
      await Promise.all(pending.map((p) => p.result));
      throw error;
    }
  };

  // Recomputes every stored total from the individual records.
  const ledger = async (user, items) => {
    const row = (await observer.query(`select u.balance,u.deferred_balance,u.points_balance,
      (select coalesce(sum(amount),0)::int from charge_requests where user_id=u.id and status='approved') as charged,
      (select coalesce(sum(amount),0)::int from charge_requests where user_id=u.id and status='approved' and settled_at is null) as owed_charges,
      (select coalesce(sum(total_amount-coalesce(points_used,0)),0)::int from orders
        where user_id=u.id and payment_method='deferred' and payment_status='completed' and settled_at is null) as owed_orders,
      (select coalesce(sum(delta),0)::int from point_transactions where user_id=u.id) as points,
      (select count(*)::int from orders where user_id=u.id) as orders,
      (select count(*)::int from charge_requests where user_id=u.id) as charges
      from users u where u.id=$1`, [user])).rows[0];
    assert.equal(row.balance, row.charged, 'balance equals the approved top-ups');
    assert.equal(row.deferred_balance, row.owed_charges + row.owed_orders, 'deferred_balance equals the uncollected records');
    assert.equal(row.points_balance, row.points, 'points equal their history');
    assert.ok(row.deferred_balance <= LIMIT, `deferred_balance ${row.deferred_balance} is over the ceiling`);
    const stock = [];
    for (const item of items) {
      const s = (await observer.query(`select stock,
        (select coalesce(sum(change_amount),0)::int from stock_history where item_id=i.id) as moved,
        (select count(*)::int from stock_history where item_id=i.id and reason='purchase') as purchases,
        (select count(*)::int from order_items where item_id=i.id) as lines,
        (select coalesce(json_agg(change_amount order by change_amount),'[]') from stock_history where item_id=i.id) as changes
        from items i where id=$1`, [item.id])).rows[0];
      assert.equal(s.stock, item.initial + s.moved, 'stock equals its history');
      assert.equal(s.purchases, s.lines, 'one purchase record per order line');
      assert.ok(s.stock >= 0, 'stock is not negative');
      stock.push({ stock: s.stock, changes: s.changes });
    }
    return { balance: row.balance, deferred: row.deferred_balance, orders: row.orders, charges: row.charges, stock };
  };
  const registered = async (table, request) => (await observer.query(`select 1 from ${table} where request_id=$1`, [request])).rowCount;
  const rejected = (result, code) => {
    assert.equal(result.ok, false, `expected ${code}, but it succeeded`);
    assert.equal(result.error.code, code, describe(result));
  };
  const succeeded = (results) => { for (const result of results) assert.ok(result.ok, describe(result)); };
  const SOLD_ONE = (initial) => [{ stock: initial - 1, changes: [-1] }];

  await t.test('1. an order and a top-up that exceed the ceiling together: exactly one succeeds', async (t) => {
    // 6,000 + 4,001 is one yen over.
    const setup = async () => {
      const user = await addUser(), item = await addItem(6000, 10), requests = [uuid(), uuid()];
      return { user, item, requests, order: order(user, [item], requests[0]), charge: charge(user, 4001, requests[1]) };
    };
    const check = async ({ user, item, requests }, [ordered, charged]) => {
      assert.notEqual(ordered.ok, charged.ok, `order ${describe(ordered)} / charge ${describe(charged)}`);
      rejected(ordered.ok ? charged : ordered, 'LM001');
      assert.deepEqual(await ledger(user, [item]), ordered.ok
        ? { balance: 0, deferred: 6000, orders: 1, charges: 0, stock: SOLD_ONE(10) }
        : { balance: 4001, deferred: 4001, orders: 0, charges: 1, stock: [{ stock: 10, changes: [] }] });
      // The refused request leaves its ID unused.
      assert.equal(await registered('checkout_operations', requests[0]), Number(ordered.ok));
      assert.equal(await registered('charge_operations', requests[1]), Number(charged.ok));
    };
    await t.test('held: the second waits, then is refused', async () => {
      let s = await setup();
      await check(s, await held(s.order, [s.charge], 'commit'));
      s = await setup();
      await check(s, (await held(s.charge, [s.order], 'commit')).reverse());
    });
    await t.test('held: the second succeeds when the first is rolled back', async () => {
      let s = await setup();
      let results = await held(s.order, [s.charge], 'rollback');
      assert.ok(results[1].ok, describe(results[1]));
      await check(s, [{ ok: false, error: { code: 'LM001' } }, results[1]]);
      s = await setup();
      results = await held(s.charge, [s.order], 'rollback');
      assert.ok(results[1].ok, describe(results[1]));
      await check(s, [results[1], { ok: false, error: { code: 'LM001' } }]);
    });
    await t.test(`repeated ${ROUNDS} times`, async (t) => {
      let orders = 0;
      for (let i = 0; i < ROUNDS; i++) {
        const s = await setup(), results = await race([s.order, s.charge]);
        await check(s, results);
        orders += Number(results[0].ok);
      }
      t.diagnostic(`order won ${orders}, top-up won ${ROUNDS - orders}`);
    });
  });

  await t.test('2. an order and a top-up that fit the ceiling exactly: both succeed', async (t) => {
    const setup = async () => {
      const user = await addUser(), item = await addItem(6000, 10);
      return { user, item, order: order(user, [item]), charge: charge(user, 4000) };
    };
    const check = async ({ user, item }, results) => {
      succeeded(results);
      assert.deepEqual(await ledger(user, [item]), { balance: 4000, deferred: LIMIT, orders: 1, charges: 1, stock: SOLD_ONE(10) });
    };
    await t.test('held in both orders', async () => {
      let s = await setup();
      await check(s, await held(s.order, [s.charge], 'commit'));
      s = await setup();
      await check(s, await held(s.charge, [s.order], 'commit'));
    });
    await t.test(`repeated ${ROUNDS} times`, async () => {
      for (let i = 0; i < ROUNDS; i++) { const s = await setup(); await check(s, await race([s.order, s.charge])); }
    });
  });

  for (const kind of ['order', 'top-up']) {
    await t.test(`3. the same request ID sent twice at once applies one ${kind}`, async (t) => {
      const isOrder = kind === 'order';
      const setup = async () => {
        const user = await addUser(), item = await addItem(130, 10), request = uuid();
        return { user, item, request, send: isOrder ? order(user, [item], request) : charge(user, 1000, request) };
      };
      const applied = async ({ user, item, request }) => {
        assert.deepEqual(await ledger(user, [item]), isOrder
          ? { balance: 0, deferred: 130, orders: 1, charges: 0, stock: SOLD_ONE(10) }
          : { balance: 1000, deferred: 1000, orders: 0, charges: 1, stock: [{ stock: 10, changes: [] }] });
        assert.equal(await registered(isOrder ? 'checkout_operations' : 'charge_operations', request), 1);
      };
      const check = async (s, results) => {
        succeeded(results);
        const replays = results.filter((r) => r.value.replayed === true);
        assert.equal(replays.length, 1, 'exactly one answer is a replay');
        const original = results.find((r) => r.value.replayed !== true);
        assert.deepEqual(replays[0].value, { ...original.value, replayed: true });
        await applied(s);
      };
      await t.test('held: the second waits, then receives the first result', async () => {
        const s = await setup();
        await check(s, await held(s.send, [s.send], 'commit'));
      });
      await t.test('held: the second is applied when the first is rolled back', async () => {
        const s = await setup(), [, second] = await held(s.send, [s.send], 'rollback');
        assert.ok(second.ok, describe(second));
        assert.notEqual(second.value.replayed, true);
        await applied(s);
      });
      await t.test(`repeated ${ROUNDS} times`, async () => {
        for (let i = 0; i < ROUNDS; i++) { const s = await setup(); await check(s, await race([s.send, s.send])); }
      });
    });
  }

  await t.test('4. two people order the last one: one succeeds and stock stops at zero', async (t) => {
    const setup = async () => {
      const users = [await addUser(), await addUser()], item = await addItem(130, 1);
      return { users, item, orders: users.map((user) => order(user, [item])) };
    };
    const check = async ({ users, item }, results) => {
      assert.equal(results.filter((r) => r.ok).length, 1, results.map(describe).join(' / '));
      rejected(results.find((r) => !r.ok), 'P0001');
      for (const [index, user] of users.entries()) {
        const won = Number(results[index].ok);
        assert.deepEqual(await ledger(user, [item]), { balance: 0, deferred: 130 * won, orders: won, charges: 0, stock: SOLD_ONE(1) });
      }
    };
    await t.test('held: the second waits, then is refused', async () => {
      const s = await setup();
      await check(s, await held(s.orders[0], [s.orders[1]], 'commit'));
    });
    await t.test('held: the second gets it when the first is rolled back', async () => {
      const s = await setup(), [, second] = await held(s.orders[0], [s.orders[1]], 'rollback');
      assert.ok(second.ok, describe(second));
      await check(s, [{ ok: false, error: { code: 'P0001' } }, second]);
    });
    await t.test(`repeated ${ROUNDS} times`, async (t) => {
      let first = 0;
      for (let i = 0; i < ROUNDS; i++) {
        const s = await setup(), results = await race(s.orders);
        await check(s, results);
        first += Number(results[0].ok);
      }
      t.diagnostic(`first person won ${first}, second person won ${ROUNDS - first}`);
    });
  });

  await t.test('5. order, top-up, two collections and a refund for one user: no deadlock', async (t) => {
    // Existing records: two deferred orders and a top-up. One order is refunded, the rest collected.
    const setup = async () => {
      const user = await addUser(), items = [await addItem(100, 50), await addItem(200, 50)];
      const collected = await order(user, [items[0]])(workers[0]);
      const refunded = await order(user, items)(workers[0]);
      const toppedUp = await charge(user, 500)(workers[0]);
      return { user, items, operations: [
        order(user, items), charge(user, 400), collect('deferred_order', collected.order_id),
        collect('cash_charge', toppedUp.charge_request_id), refund(refunded.order_id),
      ] };
    };
    const check = async ({ user, items }, results) => {
      succeeded(results); // Any 40P01 fails here.
      assert.deepEqual(await ledger(user, items), { balance: 900, deferred: 700, orders: 3, charges: 2, stock: [
        { stock: 48, changes: [-1, -1, -1, 1] }, { stock: 49, changes: [-1, -1, 1] },
      ] });
    };
    await t.test('held: each operation in turn goes first while the other four wait', async () => {
      for (let first = 0; first < 5; first++) {
        const s = await setup();
        const [operation] = s.operations.splice(first, 1);
        await check(s, await held(operation, s.operations, 'commit'));
      }
    });
    await t.test(`repeated ${MIXED_ROUNDS} times`, async () => {
      for (let i = 0; i < MIXED_ROUNDS; i++) { const s = await setup(); await check(s, await race(s.operations)); }
    });
  });

  await t.test('5. refunding an order the moment it is committed', async (t) => {
    // The refund may lose to a deadlock here, but the records must stay consistent.
    const consistent = async (user, items, results) => {
      for (const result of results) if (!result.ok) assert.equal(result.error.code, '40P01', describe(result));
      await ledger(user, items);
    };
    const ids = [uuid(), uuid()].sort();
    const items = [await addItem(100, 50, ids[0]), await addItem(200, 50, ids[1])];
    const user = await addUser(), other = await addUser();
    const [a, b, c, d] = workers;

    // b starts before a commits, so it never sees (or locks) the order that a creates.
    await a.query('begin');
    const created = await order(user, [items[1]])(a);
    await c.query('begin');
    await order(other, [items[0]])(c); // Keeps b between locking the user and the second item.
    const ordering = start(order(user, items), b);
    assert.ok((await blockers(b, ordering)).includes(a.processID));
    await a.query('commit');
    for (let waited = 0; waited < 10000 && !(await blockers(b, ordering)).includes(c.processID); waited += 5) await sleep(5);
    const refunding = start(refund(created.order_id), d); // Locks the second item, then needs the user.
    await blockers(d, refunding);
    await c.query('commit');
    const results = [await ordering.result, await refunding.result];
    await consistent(user, items, results);
    t.diagnostic(`fixed order: order ${describe(results[0])} / refund ${describe(results[1])}`);

    await t.test('held: the order and the refund both finish', { todo:
      '担当: 増本さん。refund_order は 注文→商品→利用者、checkout_order は 注文→チャージ→利用者→商品 の順にロックする。'
      + '利用者の行を待っていた注文処理からは、その間に確定した注文が見えず、固定もされない。その注文を在庫を戻して返金すると、'
      + '互いに相手の行を待って 40P01 になる。直すときは返金も商品より先に利用者を固定する。cancel_non_card_order も同じ順番',
    }, () => succeeded(results));

    // How often it happens without holding anything open. Recorded, not asserted.
    let deadlocks = 0;
    for (let i = 0; i < ROUNDS; i++) {
      const buyer = await addUser();
      const stock = [await addItem(100, 50), await addItem(200, 50)];
      const first = settle(order(buyer, stock)(a));
      const second = sleep(random() * 5).then(() => settle(order(buyer, stock)(b)));
      const done = await first;
      succeeded([done]);
      const outcome = [await settle(refund(done.value.order_id)(d)), await second];
      await consistent(buyer, stock, outcome);
      deadlocks += Number(outcome.some((r) => !r.ok));
    }
    t.diagnostic(`natural timing: 40P01 in ${deadlocks} of ${ROUNDS} rounds`);
  });
});
