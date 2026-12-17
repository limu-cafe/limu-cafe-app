'use client';

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useObjectSelection } from '@/components/admin/ObjectWorkspace';
import { matchesStocktake, parseStocktake, readStockCount, stocktakeReasons,
  type StocktakeEntry, type StocktakeInput, type StocktakeItem, type StocktakeReason, type StocktakeResult } from '@/lib/stocktake';
import { RestockSubmission } from '@/lib/restock';
import { normalizeIntegerInput } from '@/lib/numeric-input';
import StocktakeHistory, { StocktakeReceipt, stockDifference } from './StocktakeHistory';

/** expectedStock is the stock on record when the count was entered; null while it is being read. */
type CountDraft = { value: string; expectedStock: number | null; failed?: boolean };
const fieldClass = 'w-full min-w-0 rounded-md border border-gray-700 bg-gray-800 px-2 py-3 text-center text-2xl tabular-nums text-white focus:border-sky-400 focus:outline-hidden disabled:opacity-50';
const primary = 'rounded-lg bg-white px-4 py-2.5 text-sm font-semibold text-gray-950 disabled:opacity-40';
const secondary = 'rounded-lg border border-gray-700 px-3 py-2 text-sm text-gray-200 hover:bg-gray-800 disabled:opacity-40';
const formatNumber = (value: number) => value.toLocaleString('ja-JP');
const countedDay = (at: string) => new Date(at).toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo' });

export default function InventoryClient({ items }: { items: StocktakeItem[] }) {
  const router = useRouter();
  const selectedItem = useSearchParams().get('item');
  const [view, selectView] = useObjectSelection('view');
  const [search, setSearch] = useState('');
  const [drafts, setDrafts] = useState<Record<string, CountDraft>>({});
  const [review, setReview] = useState<StocktakeInput | null>(null);
  const [reasons, setReasons] = useState<Record<string, StocktakeReason>>({});
  const [saved, setSaved] = useState<StocktakeResult | null>(null);
  const [note, setNote] = useState('');
  const [loading, setLoading] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [error, setError] = useState('');
  const busy = useRef(false);
  const requests = useRef(new RestockSubmission());
  const rowsRef = useRef<HTMLUListElement>(null);
  // Which fields already read the stock since they were focused, and the newest read for each.
  const read = useRef(new Set<string>());
  const latest = useRef<Record<string, number>>({});
  const targetInput = useRef<HTMLInputElement>(null);
  const locked = loading || uncertain;

  useEffect(() => { targetInput.current?.focus(); }, [selectedItem]);

  const rows = items.map(item => {
    const draft = drafts[item.id];
    const value = draft?.value ?? '';
    return { item, draft, value, actual: readStockCount(value) };
  });
  const completed = rows.filter(row => typeof row.actual === 'number');
  const missing = Object.keys(drafts).filter(id => !items.some(item => item.id === id));
  const invalid = rows.filter(row => row.actual === null).length;
  const visible = rows.filter(({ item }) => item.name.toLowerCase().includes(search.trim().toLowerCase()));

  function edit(id: string, value: string) {
    if (busy.current || uncertain) return;
    if (!value.trim()) read.current.delete(id);
    setDrafts(current => {
      const next = { ...current };
      if (!value.trim()) delete next[id];
      else next[id] = current[id] ? { ...current[id], value } : { expectedStock: null, value };
      return next;
    });
    setError('');
  }

  async function readStock(id: string) {
    read.current.add(id);
    const ticket = (latest.current[id] ?? 0) + 1;
    latest.current[id] = ticket;
    const settle = (patch: Partial<CountDraft>) => {
      if (latest.current[id] !== ticket) return;
      setDrafts(current => current[id] ? { ...current, [id]: { ...current[id], ...patch } } : current);
    };
    settle({ expectedStock: null, failed: false });
    try {
      const response = await fetch(`/api/admin/stocktakes?stock=${id}`, { cache: 'no-store' });
      const result = await response.json();
      if (!response.ok || !Number.isInteger(result?.stock)) throw Error();
      settle({ expectedStock: result.stock });
    } catch {
      read.current.delete(id);
      settle({ failed: true });
    }
  }

  function count(id: string, value: string) {
    if (busy.current || uncertain) return;
    edit(id, value);
    if (value.trim() && !read.current.has(id)) void readStock(id);
  }

  function reset(ids: string[]) {
    if (busy.current || uncertain) return;
    for (const id of ids) read.current.delete(id);
    setDrafts(current => {
      const next = { ...current };
      for (const id of ids) delete next[id];
      return next;
    });
    setError('');
  }

  function nextField(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    const inputs = Array.from(rowsRef.current?.querySelectorAll<HTMLInputElement>('[data-count-field]:not(:disabled)') ?? []);
    event.preventDefault();
    const next = inputs[inputs.indexOf(event.currentTarget) + 1];
    next?.focus();
    next?.select();
  }

  function showReview() {
    if (missing.length) { setError('棚卸の対象外になった商品の入力を確認してください'); return; }
    const invalidRow = rows.find(row => row.actual === null);
    if (invalidRow) { setError(`${invalidRow.item.name}の実数は0以上の整数を入力してください`); return; }
    const failed = completed.find(row => row.draft?.failed);
    if (failed) { setError(`${failed.item.name}の記録を読み込めませんでした。「読み込み直す」を押してください`); return; }
    if (completed.some(row => row.draft?.expectedStock == null)) { setError('記録を読み込んでいます。少し待ってからもう一度押してください'); return; }
    try {
      setReview(parseStocktake({
        note,
        entries: completed.flatMap(({ item, draft, actual }) => typeof actual === 'number' && draft
          ? [{ item_id: item.id, expected_stock: draft.expectedStock, actual_count: actual }] : []),
      }));
      setReasons({});
      setError('');
    } catch (cause) { setError((cause as Error).message); }
  }

  const withReason = (row: StocktakeEntry): StocktakeEntry => {
    const reason = reasons[row.item_id];
    return reason && row.actual_count !== row.expected_stock ? { ...row, reason } : row;
  };

  async function save() {
    if (!review || busy.current) return;
    const input = parseStocktake({ note: note.trim(), entries: review.entries.map(withReason) });
    const requestId = requests.current.requestId(input);
    busy.current = true;
    setLoading(true);
    setError('');
    let status = 0;
    try {
      const response = await fetch('/api/admin/stocktakes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...input, request_id: requestId }),
      });
      status = response.status;
      const result = await response.json().catch(() => null);
      if (!response.ok || !matchesStocktake(result, input, requestId)) {
        throw Error(result?.error ?? '棚卸の結果を確認できませんでした。同じ内容で再試行できます');
      }
      requests.current.complete(input);
      setSaved(result);
      setReview(null);
      setDrafts({});
      read.current.clear();
      setNote('');
      setUncertain(false);
      router.refresh();
    } catch (cause) {
      if (uncertain || status === 0 || status < 400 || status >= 500 && status !== 503) setUncertain(true);
      else if (status === 409) { setReview(null); router.refresh(); }
      setError((cause as Error).message);
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }

  return <div className="mx-auto max-w-4xl space-y-4">
    <header><h1 className="font-display text-2xl font-bold text-white">在庫・棚卸</h1></header>
    <nav aria-label="在庫の表示" className="flex gap-5 border-b border-gray-800 text-sm">
      {([{ id: null, label: '在庫一覧' }, { id: 'history', label: '棚卸履歴' }] as const).map(tab =>
        <button key={tab.label} type="button" aria-pressed={(view === 'history' ? view : null) === tab.id}
          disabled={loading} onClick={() => selectView(tab.id, { record: null, historyPage: null })}
          className={`border-b-2 px-1 py-3 ${(view === 'history' ? view : null) === tab.id ? 'border-sky-300 text-white' : 'border-transparent text-gray-400'}`}>
          {tab.label}
        </button>)}
    </nav>
    {view === 'history' ? <StocktakeHistory/> : saved ? <div className="max-w-2xl space-y-4 rounded-xl border border-gray-700 bg-gray-900 p-5">
      <p role="status" className="text-sm text-emerald-300">棚卸を記録しました</p>
      <StocktakeReceipt record={saved}/>
      <button type="button" className={secondary} onClick={() => setSaved(null)}>在庫一覧へ戻る</button>
    </div> : review ? <section aria-label="棚卸の確認" className="max-w-2xl space-y-4 rounded-xl border border-gray-700 bg-gray-900 p-5">
      <div><h2 className="text-lg font-semibold text-white">棚卸の確認</h2>
        <p className="mt-1 text-sm text-gray-400">{review.entries.length}商品を記録し、差の分だけ在庫を増減します。数えた後の購入はそのまま残ります。</p></div>
      <ul className="divide-y divide-gray-800 border-y border-gray-800">{review.entries.map(row => {
        const difference = row.actual_count - row.expected_stock;
        const name = items.find(item => item.id === row.item_id)?.name;
        return <li key={row.item_id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm text-white">
          <span>{name}</span>
          <span className="tabular-nums">記録 {formatNumber(row.expected_stock)} → 実数 {formatNumber(row.actual_count)} <span className={`ml-2 ${difference ? 'font-semibold text-amber-300' : 'text-gray-400'}`}>({stockDifference(difference)})</span></span>
          {difference !== 0 && <label className="flex w-full items-center gap-2 text-gray-300">差の区分
            <select aria-label={`${name}の差の区分`} value={reasons[row.item_id] ?? 'unknown_loss'} disabled={locked}
              onChange={event => setReasons(current => ({ ...current, [row.item_id]: event.target.value as StocktakeReason }))}
              className="rounded-md border border-gray-700 bg-gray-800 px-2 py-2 text-sm text-white">
              {Object.entries(stocktakeReasons).filter(([key]) => key !== 'discard' || difference < 0)
                .map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>}
        </li>;
      })}</ul>
      <label className="block text-sm text-gray-300">棚卸メモ（任意）
        <textarea rows={2} maxLength={2000} className="mt-2 w-full rounded-lg border border-gray-700 bg-gray-800 px-3 py-2 text-sm text-white"
          placeholder="理由や確認したこと" value={note} disabled={locked} onChange={event => setNote(event.target.value)}/>
      </label>
      {error && <p role="alert" className="text-sm text-amber-300">{error}</p>}
      <div className="flex flex-wrap gap-3">
        <button type="button" className={secondary} disabled={locked} onClick={() => { setReview(null); setError(''); }}>入力に戻る</button>
        <button type="button" className={primary} disabled={loading} onClick={() => void save()}>
          {loading ? '記録中…' : uncertain ? '同じ内容で再試行' : '棚卸を記録する'}
        </button>
      </div>
    </section> : <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <input type="search" aria-label="商品名で検索" placeholder="商品名で検索" value={search} onChange={event => setSearch(event.target.value)}
          className="w-full max-w-xs rounded-lg border border-gray-700 bg-gray-900 px-3 py-2 text-sm text-white"/>
        <p className="text-xs text-gray-400">販売単位で数えた個数を入力。空欄は対象外です。在庫数は確認画面まで表示しません。</p>
      </div>
      {missing.length > 0 && <p className="flex flex-wrap items-center gap-2 text-sm text-amber-300">
        棚卸対象から外れた商品が{missing.length}件あります。
        <button type="button" className="underline" onClick={() => reset(missing)}>対象外の入力を取り消す</button>
      </p>}
      <section aria-label="商品の実数">
        <ul ref={rowsRef} className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          {visible.map(({ item, draft, value, actual }) => <li key={item.id}
            className={`flex flex-col gap-2 rounded-xl border p-3 ${item.id === selectedItem ? 'border-sky-500 bg-sky-950/25' : 'border-gray-700 bg-gray-900'}`}>
            <div className="min-w-0 flex-1">
              <Link prefetch={false} className="wrap-break-word text-sm font-semibold text-white underline decoration-gray-600 underline-offset-4 hover:text-sky-300"
                href={`/admin/items?item=${item.id}&view=stock`}>{item.name}</Link>
              <p className="mt-1 text-xs text-gray-400">{item.last_counted_at ? `前回 ${countedDay(item.last_counted_at)}` : 'まだ数えていません'}{!item.is_available && ' · 非表示'}</p>
            </div>
            <input ref={item.id === selectedItem ? targetInput : undefined} type="text" autoComplete="off" inputMode="numeric" pattern="[0-9]*" data-count-field
              aria-label={`${item.name}の実数`} aria-invalid={actual === null || undefined} value={value} placeholder="—" disabled={locked}
              onFocus={event => { read.current.delete(item.id); event.currentTarget.select(); }} onKeyDown={nextField}
              onChange={event => count(item.id, event.target.value)}
              onBlur={event => {
                const normalized = normalizeIntegerInput(event.target.value);
                if (normalized !== value) edit(item.id, normalized);
              }} className={`${fieldClass} aria-invalid:border-amber-300`}/>
            {draft?.failed && <p className="text-xs text-amber-300">記録を読み込めません。
              <button type="button" className="underline" onClick={() => void readStock(item.id)}>読み込み直す</button>
            </p>}
          </li>)}
        </ul>
        {!visible.length && <p className="p-5 text-sm text-gray-400">該当する商品はありません。</p>}
      </section>
      <footer className="sticky bottom-0 flex flex-wrap items-center justify-between gap-3 border-t border-gray-700 bg-gray-950 py-3">
        <div>{error && <p role="alert" className="mb-1 text-sm text-amber-300">{error}</p>}
          <p className="text-sm text-gray-300">入力済み {completed.length}商品{invalid > 0 && <span className="ml-2 text-amber-300">要確認 {invalid}</span>}</p>
        </div>
        <button type="button" className={primary} disabled={completed.length === 0 && invalid === 0} onClick={showReview}>棚卸内容を確認</button>
      </footer>
    </>}
  </div>;
}
