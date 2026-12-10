// How Slack webhook notifications behave when Slack is slow, refuses or is unreachable.
// fetch is replaced: nothing here connects to Slack or the network.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const root = process.env.LIMU_TEST_ROOT || path.resolve(__dirname, '../..');

function loadSlack(fetchImpl) {
  const calls = [], errors = [];
  const module = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(path.join(root, 'lib/slack.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  vm.runInNewContext(code, {
    module, exports: module.exports, require: (name) => { throw new Error('unexpected import ' + name); },
    process: { env: { SLACK_WEBHOOK_ADMIN: 'https://hooks.slack.test/admin' } },
    AbortSignal, URL, JSON,
    fetch: async (url, init) => { calls.push({ url, init }); return fetchImpl(url, init); },
    console: { error: (...args) => errors.push(args), warn() {}, log() {} },
  });
  return { slack: module.exports, calls, errors };
}
const lowStock = { itemName: 'お茶', currentStock: 1, threshold: 3 };

test('a webhook request gives up after a timeout instead of waiting for Slack forever', async () => {
  const { slack, calls } = loadSlack(async () => ({ ok: true, status: 200 }));
  await slack.notifyLowStock(lowStock);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://hooks.slack.test/admin');
  assert.ok(calls[0].init.signal instanceof AbortSignal, 'the request carries an abort signal');
  assert.equal(calls[0].init.signal.aborted, false);
});

test('a webhook that answers with an error status is logged with the status and does not throw', async () => {
  const { slack, errors } = loadSlack(async () => ({ ok: false, status: 404 }));
  await slack.notifyLowStock(lowStock);
  assert.equal(errors.length, 1);
  assert.match(String(errors[0][0]), /^\[Slack\] Webhook responded with an error/);
  assert.equal(errors[0][1], 404);
});

test('an unreachable or timed-out webhook is logged and does not throw', async () => {
  for (const failure of [new TypeError('fetch failed'), new DOMException('The operation was aborted due to timeout', 'TimeoutError')]) {
    const { slack, errors } = loadSlack(async () => { throw failure; });
    await slack.notifyLowStock(lowStock);
    assert.equal(errors.length, 1);
    assert.match(String(errors[0][0]), /^\[Slack\] Failed to send notification/);
    assert.equal(errors[0][1], failure);
  }
});
