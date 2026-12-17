// Checkout screen rules that do not need a browser: which payment timing is used,
// how the deferred allowance is read, and what the page no longer offers.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const root = process.env.LIMU_TEST_ROOT || path.resolve(__dirname, '../..');
const user = '50000000-0000-4000-8000-000000000001';
const plain = (value) => JSON.parse(JSON.stringify(value));
function load(file, mocks = {}) {
  const modules = new Map();
  function compile(filename) {
    if (modules.has(filename)) return modules.get(filename).exports;
    const module = { exports: {} }; modules.set(filename, module);
    const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const requireLocal = (name) => {
      if (name in mocks) return mocks[name];
      if (name.startsWith('@/')) return compile(path.join(root, name.slice(2)) + '.ts');
      throw new Error(name);
    };
    vm.runInNewContext(source, { module, exports: module.exports, require: requireLocal, URL, crypto: require('node:crypto').webcrypto, console: { error() {} } });
    return module.exports;
  }
  return compile(path.join(root, file));
}

test('a chosen payment timing survives every change of the amount left after points', () => {
  const { resolvePaymentTiming } = load('lib/checkout.ts');
  const at = (chosen, due, balance = 1000, deferredRemaining = 10000) => resolvePaymentTiming({ chosen, due, balance, deferredRemaining }).timing;
  // Before any choice: balance when it is enough, otherwise pay later.
  assert.equal(at(null, 260), 'balance');
  assert.equal(at(null, 1260), 'deferred');
  // The reported bug: pay later was chosen, then the number of points changed.
  for (const due of [260, 259, 200, 1, 999, 1000]) assert.equal(at('deferred', due), 'deferred', `due ${due}`);
  // Points cover everything for a moment while typing; the choice comes back afterwards.
  assert.equal(at('deferred', 0), 'balance');
  assert.equal(at('deferred', 100), 'deferred');
  // A balance choice is set aside only while the balance is short, and comes back too.
  assert.equal(at('balance', 260), 'balance');
  assert.equal(at('balance', 1260), 'deferred');
  assert.equal(at('balance', 1000), 'balance');
});

test('pay later is unavailable above the allowance and ordering stops when nothing can pay', () => {
  const { resolvePaymentTiming } = load('lib/checkout.ts');
  const resolve = (chosen, due, balance, deferredRemaining) => plain(resolvePaymentTiming({ chosen, due, balance, deferredRemaining }));
  // Exactly the allowance is fine; one yen more is not.
  assert.deepEqual(resolve('deferred', 260, 0, 260), { timing: 'deferred', balanceAvailable: false, deferredAvailable: true, canOrder: true, switchedForLimit: false });
  assert.deepEqual(resolve('deferred', 261, 0, 260), { timing: 'deferred', balanceAvailable: false, deferredAvailable: false, canOrder: false, switchedForLimit: false });
  // Over the allowance with enough balance: the balance is used instead, and the screen says why.
  assert.deepEqual(resolve('deferred', 261, 1000, 260), { timing: 'balance', balanceAvailable: true, deferredAvailable: false, canOrder: true, switchedForLimit: true });
  assert.deepEqual(resolve(null, 261, 0, 0), { timing: 'deferred', balanceAvailable: false, deferredAvailable: false, canOrder: false, switchedForLimit: false });
  // Unknown allowance (lookup failed or still loading): the server decides.
  assert.deepEqual(resolve('deferred', 99999, 0, null), { timing: 'deferred', balanceAvailable: false, deferredAvailable: true, canOrder: true, switchedForLimit: false });
  // Points-only orders never depend on balance or allowance.
  assert.deepEqual(resolve('deferred', 0, 0, 0), { timing: 'balance', balanceAvailable: true, deferredAvailable: false, canOrder: true, switchedForLimit: false });
});

test('allowance helpers accept only whole yen and never report a negative allowance', () => {
  const { deferredAllowance, parseDeferredLimitDetail } = load('lib/deferred-limit.ts');
  assert.deepEqual(plain(deferredAllowance(10000, 9000)), { limit: 10000, deferred_balance: 9000, remaining: 1000 });
  assert.deepEqual(plain(deferredAllowance(10000, 10000)), { limit: 10000, deferred_balance: 10000, remaining: 0 });
  assert.deepEqual(plain(deferredAllowance(10000, 12000)), { limit: 10000, deferred_balance: 12000, remaining: 0 });
  for (const [limit, balance] of [[null, 0], ['10000', 0], [10000, undefined], [10000, 1.5], [-1, 0], [NaN, 0]]) assert.equal(deferredAllowance(limit, balance), null);
  assert.deepEqual(plain(parseDeferredLimitDetail('{"limit":10000,"current":9000,"requested":1500,"remaining":1000}')), { limit: 10000, remaining: 1000 });
  for (const bad of [undefined, null, '', 'not json', '{}', '{"limit":"10000","remaining":1}', '{"limit":10000,"remaining":-1}', 'null', { limit: 1, remaining: 1 }]) assert.equal(parseDeferredLimitDetail(bad), null);
});

function allowanceRoute(options = {}) {
  const calls = [];
  const db = {
    rpc: async (name, args) => { calls.push({ rpc: name, args }); return options.limit ?? { data: 10000, error: null }; },
    from: (table) => ({ select: (columns) => ({ eq: (column, value) => ({ single: async () => { calls.push({ table, columns, column, value }); return options.profile ?? { data: { deferred_balance: 9000 }, error: null }; } }) }) }),
  };
  const route = load('app/api/deferred-limit/route.ts', {
    '@/lib/member-session': { requireMemberSession: async () => options.signedOut ? { user: null, status: 401, error: 'Unauthorized' } : { user: { id: user }, status: 200, error: null } },
    'next/server': { NextResponse: { json: (body, init = {}) => ({ body, status: init.status ?? 200, headers: init.headers }) } },
    '@/lib/supabase/server': { createAdminClient: () => db },
  });
  return { ...route, calls };
}

test('the allowance endpoint reports the signed-in member only and is never cached', async () => {
  const f = allowanceRoute(); const r = await f.GET();
  assert.equal(r.status, 200);
  assert.deepEqual(plain(r.body), { limit: 10000, deferred_balance: 9000, remaining: 1000 });
  assert.equal(r.headers['Cache-Control'], 'no-store');
  assert.deepEqual(plain(f.calls.find((c) => c.table)), { table: 'users', columns: 'deferred_balance', column: 'id', value: user });
  assert.equal(f.calls.find((c) => c.rpc).rpc, 'deferred_balance_limit');
  const over = await allowanceRoute({ profile: { data: { deferred_balance: 12000 }, error: null } }).GET();
  assert.equal(over.body.remaining, 0);
});

test('the allowance endpoint needs a member session and hides database errors', async () => {
  const denied = allowanceRoute({ signedOut: true }); assert.equal((await denied.GET()).status, 401); assert.equal(denied.calls.length, 0);
  for (const options of [{ limit: { data: null, error: { code: 'PGRST202', message: 'secret detail' } } }, { profile: { data: null, error: { code: 'PGRST116', message: 'secret detail' } } }, { limit: { data: 'ten thousand', error: null } }]) {
    const r = await allowanceRoute(options).GET();
    assert.equal(r.status, 500); assert.doesNotMatch(JSON.stringify(r.body), /secret/);
  }
});

test('the checkout page no longer offers a card option or resets the timing in an effect', () => {
  const source = fs.readFileSync(path.join(root, 'app/checkout/page.tsx'), 'utf8');
  assert.doesNotMatch(source, /stripe|クレカ|deferredOptions/i);
  assert.doesNotMatch(source, /setPaymentTiming/);
  assert.match(source, /resolvePaymentTiming\(/);
  assert.match(source, /setChosenTiming\(id\)/);
  assert.match(source, /deferred_settlement_method:\s*paymentMethod === 'deferred' \? deferredSettlementMethod : null/);
  assert.match(source, /const deferredSettlementMethod = 'cash' as const/);
  // Both languages explain the limit and what is left.
  assert.match(source, /pay-later limit of \$\{yen\(limit\)\}/);
  assert.match(source, /後払いの上限（\$\{yen\(limit\)\}）を超えるため注文できません/);
  assert.match(source, /deferredLimitRejection\(status, body\)/);
});

test('the switch to the balance is reported only when the allowance is what forced it', () => {
  const { resolvePaymentTiming } = load('lib/checkout.ts');
  const switched = (chosen, due, balance, deferredRemaining) => resolvePaymentTiming({ chosen, due, balance, deferredRemaining }).switchedForLimit;
  assert.equal(switched('deferred', 261, 1000, 260), true);
  assert.equal(switched('deferred', 261, 1000, 0), true);
  // Before any choice the balance is picked when it is enough: nothing was switched.
  assert.equal(switched(null, 261, 1000, 0), false);
  // The member chose the balance, or pay later still fits, or the allowance is unknown.
  assert.equal(switched('balance', 261, 1000, 0), false);
  assert.equal(switched('deferred', 260, 1000, 260), false);
  assert.equal(switched('deferred', 261, 1000, null), false);
  // Nothing can pay: no switch happens, the screen explains that instead.
  assert.equal(switched('deferred', 261, 0, 260), false);
});

test('a negative, fractional or NaN amount to pay never allows an order', () => {
  const { resolvePaymentTiming } = load('lib/checkout.ts');
  for (const due of [-1, -260, 0.5, 259.99, NaN, Infinity, -Infinity]) {
    for (const [chosen, deferredRemaining] of [['deferred', null], ['balance', 10000], [null, null]]) {
      const r = plain(resolvePaymentTiming({ chosen, due, balance: 100000, deferredRemaining }));
      assert.equal(r.canOrder, false, `due ${due}`);
      assert.equal(r.balanceAvailable, false); assert.equal(r.deferredAvailable, false); assert.equal(r.switchedForLimit, false);
      assert.equal(r.timing, chosen ?? 'balance');
    }
  }
});

const memoryStorage = () => {
  const map = new Map();
  return { map, getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => { map.set(k, String(v)); }, removeItem: (k) => { map.delete(k); } };
};
const tea = '50000000-0000-4000-8000-0000000000aa', water = '50000000-0000-4000-8000-0000000000bb';
const draft = (patch = {}) => ({
  items: [{ item_id: tea, item_name: 'お茶', item_price: 130, quantity: 2, subtotal: 260 }],
  total_amount: 260, points_used: 0, payment_method: 'deferred', deferred_settlement_method: 'cash', ...patch,
});
const asBalance = (order) => ({ ...order, payment_method: 'balance', deferred_settlement_method: null });

test('after an unknown outcome the same order and ID are resent even when the allowance changes the payment method', () => {
  const { CheckoutSubmission, validCheckoutRequestId } = load('lib/checkout.ts');
  const storage = memoryStorage(); const s = new CheckoutSubmission(storage);
  // The allowance is still loading, so pay later is sent; the response is lost.
  const first = s.prepare(draft());
  assert.equal(first.resent, false); assert.ok(validCheckoutRequestId(first.requestId));
  s.uncertain(first.order, first.requestId);
  // The allowance arrives and is too small: the screen now computes a balance payment.
  const retry = s.prepare(asBalance(draft()));
  assert.equal(retry.resent, true);
  assert.equal(retry.requestId, first.requestId);
  assert.deepEqual(plain(retry.order), draft());
  assert.deepEqual(plain(s.pendingFor({ items: [{ item_id: tea, quantity: 2 }], total_amount: 260, points_used: 0 })), draft());
  // Losing the answer again keeps the same order and ID.
  s.uncertain(retry.order, retry.requestId);
  assert.equal(s.prepare(asBalance(draft())).requestId, first.requestId);
});

test('an order with an unknown outcome survives a reload through sessionStorage', () => {
  const { CheckoutSubmission, PENDING_CHECKOUT_STORAGE_KEY } = load('lib/checkout.ts');
  const storage = memoryStorage();
  const before = new CheckoutSubmission(storage); const first = before.prepare(draft()); before.uncertain(first.order, first.requestId);
  assert.ok(storage.map.has(PENDING_CHECKOUT_STORAGE_KEY));
  // A new page load builds a new submission from the same storage.
  const after = new CheckoutSubmission(storage);
  const retry = after.prepare(asBalance(draft()));
  assert.equal(retry.resent, true); assert.equal(retry.requestId, first.requestId); assert.deepEqual(plain(retry.order), draft());
  // Cart lines in another order are still the same cart.
  const twoLines = draft({ items: [draft().items[0], { item_id: water, item_name: '水', item_price: 100, quantity: 1, subtotal: 100 }], total_amount: 360 });
  const s2 = new CheckoutSubmission(memoryStorage()); const a = s2.prepare(twoLines); s2.uncertain(a.order, a.requestId);
  assert.equal(s2.prepare({ ...twoLines, items: [...twoLines.items].reverse() }).requestId, a.requestId);
});

test('success and a definite rejection forget the kept order; a different cart or points is a new order', () => {
  const { CheckoutSubmission, PENDING_CHECKOUT_STORAGE_KEY } = load('lib/checkout.ts');
  for (const outcome of ['success', 'rejected']) {
    const storage = memoryStorage(); const s = new CheckoutSubmission(storage);
    const first = s.prepare(draft()); s.uncertain(first.order, first.requestId);
    const retry = s.prepare(asBalance(draft())); s.settle(retry.order, outcome);
    assert.equal(storage.map.has(PENDING_CHECKOUT_STORAGE_KEY), false, outcome);
    assert.equal(new CheckoutSubmission(storage).pendingFor(draft()), null);
    const next = s.prepare(asBalance(draft()));
    assert.equal(next.resent, false); assert.notEqual(next.requestId, first.requestId);
    assert.equal(next.order.payment_method, 'balance');
  }
  const s = new CheckoutSubmission(memoryStorage()); const first = s.prepare(draft()); s.uncertain(first.order, first.requestId);
  for (const changed of [draft({ points_used: 10 }), draft({ items: [{ ...draft().items[0], quantity: 3, subtotal: 390 }], total_amount: 390 }), draft({ total_amount: 280 })]) {
    const r = s.prepare(changed);
    assert.equal(r.resent, false); assert.notEqual(r.requestId, first.requestId);
  }
  // The kept order is still there for the original cart.
  assert.equal(s.prepare(draft()).requestId, first.requestId);
});

test('the kept order expires, and broken or unavailable storage never stops ordering', () => {
  const { CheckoutSubmission, PENDING_CHECKOUT_STORAGE_KEY, PENDING_CHECKOUT_TTL_MS } = load('lib/checkout.ts');
  let now = 1_000_000; const clock = () => now;
  const storage = memoryStorage(); const s = new CheckoutSubmission(storage, clock);
  const first = s.prepare(draft()); s.uncertain(first.order, first.requestId);
  now += PENDING_CHECKOUT_TTL_MS;
  assert.equal(new CheckoutSubmission(storage, clock).prepare(draft()).requestId, first.requestId);
  now += 1;
  assert.equal(s.prepare(asBalance(draft())).resent, false);
  assert.equal(storage.map.has(PENDING_CHECKOUT_STORAGE_KEY), false);
  // Storage that throws on every call: the open page still keeps the order in memory.
  const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('quota'); }, removeItem() { throw new Error('denied'); } };
  const t = new CheckoutSubmission(throwing); const a = t.prepare(draft()); t.uncertain(a.order, a.requestId);
  assert.equal(t.prepare(asBalance(draft())).requestId, a.requestId);
  t.settle(a.order, 'success'); assert.equal(t.prepare(asBalance(draft())).resent, false);
  // No storage at all (server rendering or blocked): same behaviour for the open page.
  const n = new CheckoutSubmission(null); const b = n.prepare(draft()); n.uncertain(b.order, b.requestId);
  assert.equal(n.prepare(asBalance(draft())).requestId, b.requestId);
  // Unreadable or tampered storage is ignored and cleared.
  for (const raw of ['not json', '{}', JSON.stringify({ key: 'x', requestId: 'not-a-uuid', savedAt: now, order: draft() }),
    JSON.stringify({ key: 'mismatch', requestId: first.requestId, savedAt: now, order: draft() })]) {
    const bad = memoryStorage(); bad.map.set(PENDING_CHECKOUT_STORAGE_KEY, raw);
    const r = new CheckoutSubmission(bad, clock).prepare(draft());
    assert.equal(r.resent, false); assert.equal(bad.map.has(PENDING_CHECKOUT_STORAGE_KEY), false);
  }
});

test('only a 4xx answer is a definite rejection; no answer, a 5xx or an unreadable answer is uncertain', () => {
  const { checkoutOutcome } = load('lib/checkout.ts');
  assert.equal(checkoutOutcome(200, { ok: true, order_id: 'order1' }), 'success');
  for (const [status, body] of [[400, { error: 'x' }], [401, { error: 'x' }], [403, { error: 'x' }], [404, { error: 'x' }], [409, { error: 'x', code: 'deferred_limit_exceeded' }]]) {
    assert.equal(checkoutOutcome(status, body), 'rejected', String(status));
  }
  for (const [status, body] of [[null, null], [500, { error: 'x' }], [502, null], [504, { error: 'x' }], [409, null], [200, null], [200, { ok: true }], [200, 'text'], [302, { ok: true }]]) {
    assert.equal(checkoutOutcome(status, body), 'uncertain', `${status} ${JSON.stringify(body)}`);
  }
});

test('the checkout page resends a kept order, explains automatic switches and an empty allowance in both languages', () => {
  const source = fs.readFileSync(path.join(root, 'app/checkout/page.tsx'), 'utf8');
  assert.match(source, /new CheckoutSubmission<CheckoutOrder>\(browserSessionStorage\(\)\)/);
  assert.match(source, /submission\.prepare\(buildOrder\(\)\)/);
  assert.match(source, /submission\.uncertain\(order, requestId\)/);
  assert.match(source, /submission\.settle\(order, 'rejected'\)/);
  assert.match(source, /submission\.settle\(order, 'success'\)/);
  assert.match(source, /checkoutOutcome\(status, body\)/);
  assert.match(source, /disabled=\{loading \|\| !user \|\| \(!canOrder && !pendingOrder\)\}/);
  assert.match(source, /後払いの上限を超えるため、残高払いにしています/);
  assert.match(source, /Using your prepaid balance because paying later would exceed the pay-later limit\./);
  assert.match(source, /に達しています。精算すると後払いにできます/);
  assert.match(source, /Settle your deferred balance to pay later again\./);
  assert.match(source, /同じ内容（\$\{method\}）で送り直します/);
  assert.match(source, /the same order \(\$\{method\}\) will be sent again/);
});

test('the charge page shows the allowance, blocks amounts above it and offers no card option', () => {
  const source = fs.readFileSync(path.join(root, 'app/charge/page.tsx'), 'utf8');
  assert.doesNotMatch(source, /stripe|クレジットカード|CreditCard|開発中|setMethod/i);
  const has = (text) => assert.ok(source.includes(text), text);
  has("fetch('/api/deferred-limit')");
  has('amount > allowance.remaining');
  has('disabled={!amount || loading || overAllowance}');
  has('disabled={allowance !== null && a > allowance.remaining}');
  // Top-up submission attaches a retry request_id via ChargeSubmission.
  has('new ChargeSubmission()');
  has('const request_id = submission.requestId(input);');
  has('body: JSON.stringify({ amount, method, request_id })');
  has('if (res.status >= 400 && res.status < 500) {');
  has('submission.complete(input);');
  has("const method = 'cash' as const");
  // Both languages.
  has('You can top up ${yen(remaining)} more');
  has('あと ${yen(remaining)} までチャージできます');
});

test('the over-limit answer is recognised only as a 409 with its code, and its figures are checked', () => {
  const { deferredLimitRejection } = load('lib/deferred-limit.ts');
  assert.deepEqual(plain(deferredLimitRejection(409, { error: 'x', code: 'deferred_limit_exceeded', limit: 10000, remaining: 1000 })), { limit: 10000, remaining: 1000 });
  assert.deepEqual(plain(deferredLimitRejection(409, { code: 'deferred_limit_exceeded', limit: 10000, remaining: 0 })), { limit: 10000, remaining: 0 });
  // Missing or broken figures still count as the limit, without numbers.
  for (const body of [{ code: 'deferred_limit_exceeded' }, { code: 'deferred_limit_exceeded', limit: '10000', remaining: -1 }, { code: 'deferred_limit_exceeded', limit: 1.5, remaining: NaN }]) {
    assert.deepEqual(plain(deferredLimitRejection(409, body)), { limit: null, remaining: null });
  }
  for (const [status, body] of [[409, { error: '在庫が不足しています' }], [500, { code: 'deferred_limit_exceeded', limit: 10000, remaining: 0 }], [400, { code: 'deferred_limit_exceeded' }], [409, null], [409, 'deferred_limit_exceeded'], [null, null]]) {
    assert.equal(deferredLimitRejection(status, body), null, `${status} ${JSON.stringify(body)}`);
  }
});

test('the charge page handles an over-limit 409 in both languages and keeps the other errors', () => {
  const source = fs.readFileSync(path.join(root, 'app/charge/page.tsx'), 'utf8');
  const has = (text) => assert.ok(source.includes(text), text);
  has('const limitRejection = deferredLimitRejection(res.status, payload);');
  // The confirmation closes and the allowance is read again (in the catch block).
  assert.match(source, /if \(limitRejection\) \{\s*setShowConfirmation\(false\);\s*throw new Error\(copy\.limitExceeded\(limitRejection\.remaining, limitRejection\.limit\)\);/);
  assert.match(source, /catch \(e: any\) \{\s*toast\.error\(e\.message\);\s*void loadAllowance\(\);/);
  // Any other failure, including today's 500, still shows the API's message.
  has('if (!res.ok) throw new Error(payload?.error ?? copy.chargeFailed);');
  has('後払いの上限（${yen(limit)}）を超えるためチャージできません。チャージできるのはあと ${yen(remaining)} までです');
  has('後払いの上限（${yen(limit)}）に達しているため、精算するまでチャージできません');
  has('This top-up would exceed the pay-later limit of ${yen(limit)}. You can top up ${yen(remaining)} more.');
  has('You have reached the pay-later limit of ${yen(limit)}. Settle your deferred balance before topping up.');
});
