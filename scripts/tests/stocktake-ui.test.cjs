const assert = require('node:assert/strict');
const { test } = require('node:test');
const { fixture, text, flush } = require('./helpers/ui-fixture.cjs');

const water = '00000000-0000-4000-8000-000000000001';
const tea = '00000000-0000-4000-8000-000000000002';
const coffee = '00000000-0000-4000-8000-000000000003';
const items = [
  { id: water, name: '水2L', is_available: true, last_counted_at: '2026-11-30T23:00:00Z' },
  { id: tea, name: '緑茶2L', is_available: true, last_counted_at: null },
  { id: coffee, name: 'コーヒー', is_available: false, last_counted_at: null },
];
const inventory = 'app/admin/stock/InventoryClient.tsx';
const stocks = { [water]: 16, [tea]: 21, [coffee]: 3 };
const stockReply = async ({ url }) => ({ ok: true, status: 200, json: async () => ({ stock: stocks[url.split('stock=')[1]] }) });
const writes = h => h.calls.filter(call => call.method === 'POST');
const enter = async (h, name, value) => { h.field(`${name}の実数`).props.onFocus({ currentTarget: { select() {} } }); h.change(`${name}の実数`, value); await flush(); };

test('counting hides stock, reads it when a count is entered and records a category for each difference', async () => {
  const h = fixture(inventory, { items });
  h.setResponder(stockReply);
  assert.ok(text(h.render()).includes('前回 2026/12/1'));
  assert.equal(text(h.render()).includes('21'), false);
  assert.equal(h.field('水2Lの実数').props.inputMode, 'numeric');
  await enter(h, '水2L', '０');
  await enter(h, '緑茶2L', '１９');
  assert.deepEqual(h.calls.map(call => call.url), [`/api/admin/stocktakes?stock=${water}`, `/api/admin/stocktakes?stock=${tea}`]);
  h.change('商品名で検索', '緑茶');
  await h.click('棚卸内容を確認');
  assert.ok(text(h.render()).includes('記録 21 → 実数 19'));
  assert.ok(text(h.render()).includes('記録 16 → 実数 0'));
  h.change('緑茶2Lの差の区分', 'discard');
  h.change('棚卸メモ（任意）', '二つの保管場所を確認');
  assert.equal(writes(h).length, 0);
  h.setResponder(async () => ({ ok: false, status: 500, json: async () => ({ error: '未確認' }) }));
  await h.click('棚卸を記録する');
  assert.equal(writes(h)[0].url, '/api/admin/stocktakes');
  assert.deepEqual(writes(h)[0].body.entries, [
    { item_id: water, expected_stock: 16, actual_count: 0 },
    { item_id: tea, expected_stock: 21, actual_count: 19, reason: 'discard' },
  ]);
  assert.equal(h.button('入力に戻る').props.disabled, true);
  // Two waters were bought while counting: the stock differs, the recorded difference does not.
  h.setResponder(async ({ body }) => ({
    ok: true, status: 200, json: async () => ({
      ok: true, request_id: body.request_id, note: body.note, created_at: '2026-11-24T09:00:00Z',
      actor_name: '記録者', item_count: 2, changed_count: 2,
      entries: body.entries.map((entry, i) => ({
        item_id: entry.item_id, item_name: items[i].name, expected_stock: entry.expected_stock, actual_count: entry.actual_count,
        reason: entry.reason ?? 'unknown_loss', stock_before: entry.expected_stock - 2, stock_after: entry.actual_count - 2,
      })),
    }),
  }));
  await h.click('同じ内容で再試行');
  assert.deepEqual(writes(h)[1].body, writes(h)[0].body);
  assert.ok(text(h.render()).includes('棚卸を記録しました'));
  assert.equal(h.refreshes(), 1);
});

test('one editing session reads the stock once, and a count cannot be confirmed without it', async () => {
  const h = fixture(inventory, { items });
  h.setResponder(async () => ({ ok: false, status: 503, json: async () => ({ error: 'x' }) }));
  await enter(h, '緑茶2L', '2.5');
  await h.click('棚卸内容を確認');
  assert.ok(text(h.render()).includes('緑茶2Lの実数は0以上の整数'));
  await enter(h, '緑茶2L', '19');
  await h.click('棚卸内容を確認');
  assert.ok(text(h.render()).includes('緑茶2Lの記録を読み込めませんでした'));
  h.setResponder(stockReply);
  await h.click('読み込み直す');
  const reads = h.calls.length;
  h.change('緑茶2Lの実数', '18');
  await flush();
  assert.equal(h.calls.length, reads);
  await h.click('棚卸内容を確認');
  assert.ok(text(h.render()).includes('記録 21 → 実数 18'));
  assert.equal(writes(h).length, 0);
});

test('a record shows the category and the counted difference, and older records stay readable', () => {
  const record = {
    ok: true, request_id: water, created_at: '2026-12-16T00:00:00Z', actor_name: '記録者', item_count: 2, changed_count: 2, note: '',
    entries: [
      { item_id: water, item_name: '水2L', expected_stock: 16, actual_count: 14, difference: -2, reason: 'discard', stock_before: 13, stock_after: 11 },
      { item_id: tea, item_name: '緑茶2L', stock_before: 21, stock_after: 19 },
    ],
  };
  const h = fixture('app/admin/stock/StocktakeHistory.tsx', { record }, '', { '@/components/admin/ObjectRelatedRecords': { recordDate: String } }, 'StocktakeReceipt');
  const expand = node => Array.isArray(node) ? node.map(expand) : !node || typeof node !== 'object' ? node
    : typeof node.type === 'function' ? expand(node.type(node.props)) : { ...node, props: { ...node.props, children: expand(node.props.children) } };
  const shown = text(expand(h.render()));
  assert.ok(shown.includes('記録 16 → 実数 14'));
  assert.ok(shown.includes('廃棄 · 在庫 13 → 11'));
  assert.ok(shown.includes('21 → 19(−2)'));
});
