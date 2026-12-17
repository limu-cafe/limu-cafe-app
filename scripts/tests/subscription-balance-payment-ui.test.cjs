const assert = require('node:assert/strict');
const { test } = require('node:test');
const { fixture, text } = require('./helpers/ui-fixture.cjs');

const props = {
  paymentId: '00000000-0000-4000-8000-000000000001',
  title: 'コーヒー',
  period: '2026-12-08 – 2027-01-07',
  amount: 370,
  balance: 1000,
};
const file = 'components/SubscriptionBalancePayment.tsx';

test('the member reviews the outstanding amount and sends one confirmed payment', async () => {
  let result;
  const h = fixture(file, { ...props, onPaid(payment) { result = payment; } });
  await h.click('残高で支払う');
  assert.match(text(h.render()), /コーヒー.*2026-12-08/);
  assert.match(text(h.render()), /支払い後の残高¥630/);
  assert.deepEqual(h.calls, []);
  h.setResponder(() => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, cash_due_amount: 0, payment_status: 'completed' }),
  }));
  const confirm = h.button('¥370を支払う');
  await Promise.all([confirm.props.onClick(), confirm.props.onClick()]);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].url, `/api/subscription-payments/${props.paymentId}/balance-payment`);
  assert.deepEqual(h.calls[0].body, { expected_amount: 370, expected_balance: 1000, confirm_unpaid: true });
  assert.equal(result.cash_due_amount, 0);
  assert.equal(h.refreshes(), 1);
  assert.equal(h.render(), null);
});

test('the member can go to charging from a bill when the balance is too low', async () => {
  const h = fixture(file, { ...props, balance: 200 });
  await h.click('残高で支払う');
  assert.match(text(h.render()), /残高が¥170不足/);
  assert.ok(h.all().some((node) => node.type === 'link' && node.props.href === '/charge'));
  assert.equal(h.button('¥370を支払う').props.disabled, true);
  assert.equal(h.calls.length, 0);
});

test('the administrator confirms the member and records the reason before paying', async () => {
  const h = fixture(file, { ...props, admin: { memberName: '利用者A' } });
  await h.click('残高から精算');
  assert.match(text(h.render()), /利用者A/);
  assert.equal(h.button('¥370を精算する').props.disabled, true);
  h.change('精算理由', '本人に確認済み');
  assert.equal(h.button('¥370を精算する').props.disabled, true);
  h.change('本人の同意', true);
  await h.click('¥370を精算する');
  assert.equal(h.calls[0].url, `/api/admin/subscription-payments/${props.paymentId}/balance-payment`);
  assert.equal(h.calls[0].body.confirm_consent, true);
  assert.equal(h.calls[0].body.reason, '本人に確認済み');
});
