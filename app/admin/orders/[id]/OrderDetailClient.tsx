'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import toast from 'react-hot-toast';
import { orderActions, orderStateLabel, paymentLabel, type AdminOrder } from '@/lib/admin-objects';
import OrderBalancePayment from '@/components/admin/OrderBalancePayment';
import { money, recordDate } from '@/components/admin/ObjectRelatedRecords';

export default function OrderDetailClient({ order, returnTo, balancePayment }: { order: AdminOrder; returnTo: string; balancePayment?: { amount: number; original_payment_method: string; balance_before: number; balance_after: number; reason: string; created_at: string } | null }) {
  const router = useRouter();
  const busy = useRef(false);
  const [loading, setLoading] = useState<string | null>(null);
  const actions = orderActions(order);
  const [balanceBusy, setBalanceBusy] = useState(false);
  const [stockAction, setStockAction] = useState<{ action: typeof actions[number]; restoreStock: boolean | null } | null>(null);
  const returnLabel = returnTo.startsWith('/admin/cashbox') ? '金庫の出納記録へ戻る' : returnTo.startsWith('/admin/users') ? '利用者の詳細へ戻る' : returnTo.startsWith('/admin/items') ? '商品の詳細へ戻る' : '取引一覧へ戻る';
  const act = async (action: typeof actions[number], restoreStock?: boolean) => {
    if (busy.current || balanceBusy) return;
    if (restoreStock === undefined) {
      if (action.id === 'refund' || action.id === 'cancel') {
        setStockAction({ action, restoreStock: null });
        return;
      }
      if (!confirm(`${order.user?.name ?? '利用者'} の ${recordDate(order.created_at)} の注文（${money(order.total_amount)}）を「${action.label}」にしますか？`)) return;
    }
    busy.current = true;
    setLoading(action.id);
    try {
      const response = await fetch(action.endpoint, {
        method: action.method,
        ...(restoreStock === undefined ? {} : {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ restore_stock: restoreStock }),
        }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) throw new Error(payload?.error ?? '更新に失敗しました');
      toast.success(action.success);
      setStockAction(null);
      router.refresh();
    } catch (error: any) { toast.error(error.message); }
    finally { busy.current = false; setLoading(null); }
  };
  return <div className="mx-auto max-w-3xl space-y-5">
    <nav className="flex flex-wrap gap-3 text-sm text-sky-300" aria-label="注文のナビゲーション"><Link prefetch={false} href={returnTo} className="underline underline-offset-4">← {returnLabel}</Link><span className="text-gray-600">/</span><span className="text-gray-300">注文詳細</span></nav>
    <header className="flex flex-wrap items-start justify-between gap-4"><div><h1 className="font-display text-2xl font-bold text-white">注文詳細</h1><p className="mt-2 text-sm text-gray-400">{recordDate(order.created_at)}</p></div><span className="rounded-full bg-gray-800 px-4 py-2 text-sm text-gray-200">{orderStateLabel(order)}</span></header>
    <section className="rounded-2xl border border-gray-800 bg-gray-900 p-5" aria-label="注文の内容">
      <div className="flex flex-wrap items-center gap-x-12 gap-y-4"><div><p className="text-xs text-gray-400">購入者</p><Link prefetch={false} href={`/admin/users?user=${order.user_id}&view=orders`} className="mt-2 inline-block text-lg font-semibold text-sky-300 underline underline-offset-4">{order.user?.name ?? '利用者の詳細'} →</Link></div><div className="text-left"><p className="text-xs text-gray-400">注文金額</p><p className="mt-2 font-mono text-2xl text-white">{money(order.total_amount)}</p></div></div>
      <ul className="mt-5 divide-y divide-gray-800 border-y border-gray-800">{order.order_items?.map((item, index) => <li key={item.id ?? index} className="grid max-w-xl grid-cols-[minmax(0,16rem)_auto] justify-start gap-6 py-4"><div className="min-w-0">{item.item_id ? <Link prefetch={false} href={`/admin/items?item=${item.item_id}`} className="text-sky-300 underline underline-offset-4">{item.item_name} →</Link> : <span className="text-gray-200">{item.item_name}</span>}<p className="mt-1 text-sm text-gray-400">{typeof item.item_price === 'number' ? `${money(item.item_price)} × ` : '数量 '}{item.quantity}</p></div>{typeof item.subtotal === 'number' && <span className="shrink-0 font-mono text-white">{money(item.subtotal)}</span>}</li>)}</ul>
      <dl className="mt-5 grid gap-4 text-sm sm:grid-cols-2"><div><dt className="text-gray-400">支払い方法</dt><dd className="mt-1 text-white">{paymentLabel(order.payment_method)}{order.deferred_settlement_method ? `（${paymentLabel(order.deferred_settlement_method)}で精算）` : ''}</dd></div><div><dt className="text-gray-400">利用ポイント</dt><dd className="mt-1 text-white">{order.points_used ?? 0}pt</dd></div><div><dt className="text-gray-400">精算日時</dt><dd className="mt-1 text-white">{order.settled_at ? recordDate(order.settled_at) : '—'}</dd></div><div><dt className="text-gray-400">注文ID</dt><dd className="mt-1 break-all font-mono text-xs text-gray-300">{order.id}</dd></div></dl>
      <Link prefetch={false} href={`/admin/transactions?user=${order.user_id}`} className="mt-5 inline-block text-sm text-sky-300 underline underline-offset-4">この利用者の取引・未精算をすべて見る →</Link>
    </section>
    {balancePayment && <section className="rounded-2xl border border-gray-800 bg-gray-900 p-5" aria-label="残高精算の記録"><h2 className="font-semibold text-white">残高精算の記録</h2><p className="mt-2 text-sm text-gray-300">{recordDate(balancePayment.created_at)} · {money(balancePayment.amount)}を残高から精算</p><p className="mt-2 text-sm text-gray-400">元の支払い方法：{paymentLabel(balancePayment.original_payment_method)} · 当時の残高：{money(balancePayment.balance_before)} → {money(balancePayment.balance_after)}</p><p className="mt-2 whitespace-pre-wrap wrap-break-word text-sm text-gray-300">理由：{balancePayment.reason}</p></section>}
    <section className="rounded-2xl border border-gray-800 bg-gray-900 p-5" aria-label="この注文の操作"><h2 className="font-semibold text-white">この注文の操作</h2><p className="mt-2 text-sm text-gray-400">注文内容と実際の受領状況を確認してから操作してください。</p><div className="mt-4 flex flex-wrap gap-3">{actions.map((action) => <button key={action.id} type="button" disabled={Boolean(loading) || balanceBusy} onClick={() => act(action)} className={`rounded-xl px-4 py-3 text-sm disabled:opacity-40 ${action.danger ? 'border border-red-900 text-red-300 hover:bg-red-500/10' : 'bg-white text-gray-950 hover:bg-gray-200'}`}>{loading === action.id ? '処理中…' : action.label}</button>)}</div><OrderBalancePayment key={`${order.id}:${order.user?.balance}:${order.payment_method}:${order.payment_status}:${order.settled_at ?? ''}`} order={order} disabled={Boolean(loading)} onBusyChange={setBalanceBusy}/>{actions.length === 0 && <p className="mt-3 text-sm text-gray-400">この状態の注文に対する操作はありません。</p>}</section>
    {stockAction && actions.some(({ id }) => id === stockAction.action.id) && (
      <form
        className="space-y-4 rounded-2xl border border-gray-800 bg-gray-900 p-5"
        onSubmit={(event) => {
          event.preventDefault();
          if (stockAction.restoreStock !== null) void act(stockAction.action, stockAction.restoreStock);
        }}
      >
        <fieldset disabled={Boolean(loading) || balanceBusy} className="space-y-2">
          <legend className="mb-2 font-semibold text-white">{stockAction.action.label}時の在庫</legend>
          {[true, false].map((restoreStock) => (
            <label key={String(restoreStock)} className="flex items-center gap-2 text-sm text-gray-200">
              <input
                type="radio"
                name="restore-stock"
                checked={stockAction.restoreStock === restoreStock}
                onChange={() => setStockAction({ ...stockAction, restoreStock })}
                required
              />
              {restoreStock ? '在庫を戻す' : '在庫を戻さない'}
            </label>
          ))}
        </fieldset>
        <div className="flex flex-wrap gap-3">
          <button type="button" disabled={Boolean(loading)} onClick={() => setStockAction(null)} className="rounded-xl border border-gray-700 px-4 py-2 text-sm text-gray-200 disabled:opacity-40">戻る</button>
          <button type="submit" disabled={stockAction.restoreStock === null || Boolean(loading) || balanceBusy} className="rounded-xl bg-red-500/15 px-4 py-2 text-sm text-red-300 disabled:opacity-40">
            {loading === stockAction.action.id ? '処理中…' : `${stockAction.action.label}を確定する`}
          </button>
        </div>
      </form>
    )}
  </div>;
}
