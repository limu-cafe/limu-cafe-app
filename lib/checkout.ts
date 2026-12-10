const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_INT = 2147483647;

export type CheckoutInput = {
  items: { item_id: string; quantity: number }[];
  total_amount: number;
  payment_method: 'balance' | 'deferred' | 'cash';
  deferred_settlement_method: 'cash' | 'stripe' | null;
  points_used: number;
};

// Prices and product names supplied by the browser are never authoritative.
// The quoted total is checked against locked product rows inside checkout_order.
export function parseCheckout(value: unknown): CheckoutInput {
  if (!value || typeof value !== 'object') throw new Error('注文内容が不正です');
  const input = value as Record<string, unknown>;
  if (!Array.isArray(input.items) || !input.items.length || input.items.length > 100) {
    throw new Error('商品を1〜100種類選択してください');
  }
  const ids = new Set<string>();
  const items = input.items.map((raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('商品情報が不正です');
    const item = raw as Record<string, unknown>;
    if (typeof item.item_id !== 'string' || !UUID.test(item.item_id)) throw new Error('商品IDが不正です');
    const id = item.item_id.toLowerCase();
    if (ids.has(id)) throw new Error('同じ商品が重複しています');
    ids.add(id);
    if (!Number.isSafeInteger(item.quantity) || Number(item.quantity) < 1 || Number(item.quantity) > MAX_INT) {
      throw new Error('個数は正の整数で入力してください');
    }
    return { item_id: id, quantity: item.quantity as number };
  });
  if (!Number.isSafeInteger(input.total_amount) || Number(input.total_amount) < 0 || Number(input.total_amount) > MAX_INT) {
    throw new Error('合計金額が不正です');
  }
  const points = input.points_used ?? 0;
  if (!Number.isSafeInteger(points) || Number(points) < 0 || Number(points) > MAX_INT) throw new Error('ポイント数が不正です');
  if (typeof input.payment_method !== 'string' || !['balance', 'deferred', 'cash'].includes(input.payment_method)) throw new Error('支払い方法が不正です');
  if (input.payment_method === 'deferred' && (typeof input.deferred_settlement_method !== 'string' || !['cash', 'stripe'].includes(input.deferred_settlement_method))) {
    throw new Error('後払い時の精算方法を選択してください');
  }
  return {
    items, total_amount: input.total_amount as number,
    payment_method: input.payment_method as CheckoutInput['payment_method'],
    deferred_settlement_method: input.payment_method === 'deferred' ? input.deferred_settlement_method as 'cash' | 'stripe' : null,
    points_used: points as number,
  };
}

export function validCheckoutRequestId(value: unknown): value is string { return typeof value === 'string' && UUID.test(value); }

/** The part of an order the browser sends that the retry rules look at. */
export type CheckoutDraft = {
  items: { item_id: string; quantity: number }[];
  total_amount: number;
  points_used?: number;
  payment_method?: string;
};

/**
 * What makes two orders "the same order" for a retry: the cart and the points, not
 * the payment method. The payment method can change on its own (for example when
 * the deferred allowance arrives late), and that must not turn a retry into a new order.
 */
export function checkoutCartKey(order: CheckoutDraft) {
  const items = order.items
    .map((item) => ({ item_id: item.item_id.toLowerCase(), quantity: item.quantity }))
    .sort((a, b) => (a.item_id < b.item_id ? -1 : a.item_id > b.item_id ? 1 : 0));
  return JSON.stringify({ items, total: order.total_amount, points: order.points_used ?? 0 });
}

/**
 * How an order submission ended, from the browser's point of view.
 * - success: the order is committed
 * - rejected: the server answered 4xx, so nothing was committed and the order may change
 * - uncertain: no answer, a 5xx or an unreadable answer; the order may or may not be committed
 */
export type CheckoutOutcome = 'success' | 'rejected' | 'uncertain';
export function checkoutOutcome(status: number | null, body: unknown): CheckoutOutcome {
  if (status === null || status >= 500 || !body || typeof body !== 'object') return 'uncertain';
  if (status >= 200 && status < 300) {
    const orderId = (body as Record<string, unknown>).order_id;
    return typeof orderId === 'string' && orderId !== '' ? 'success' : 'uncertain';
  }
  return status >= 400 ? 'rejected' : 'uncertain';
}

/** The subset of sessionStorage that is used; any of it may throw (blocked or full storage). */
export type CheckoutStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export const PENDING_CHECKOUT_STORAGE_KEY = 'limu-cafe:checkout:pending';
/** An order whose outcome is unknown is resent unchanged only within this time. */
export const PENDING_CHECKOUT_TTL_MS = 30 * 60 * 1000;

type PendingCheckout<T> = { key: string; order: T; requestId: string; savedAt: number };

/** sessionStorage when the browser allows it, otherwise null (server rendering, blocked storage). */
export function browserSessionStorage(): CheckoutStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Keeps request IDs so that retrying an order cannot register it twice.
 *
 * - The same order keeps the same request ID until it succeeds.
 * - When the outcome of an order is unknown, that exact order and its ID are kept,
 *   in memory and in sessionStorage (so a reload does not start a new order). While
 *   the cart and points stay the same, that order is sent again unchanged with the
 *   same ID, even if the screen now computes a different payment method. The server
 *   then returns the first result if it was committed, or decides afresh if not.
 * - The kept order is forgotten on success, on a definite 4xx rejection, or after
 *   PENDING_CHECKOUT_TTL_MS. A different cart or different points is a new order.
 * - Without storage (or when it throws) everything still works for the open page.
 */
export class CheckoutSubmission<T extends CheckoutDraft = CheckoutDraft> {
  private readonly attempts = new Map<string, string>();
  private pending: PendingCheckout<T> | null;

  constructor(
    private readonly storage: CheckoutStorage | null = null,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.pending = this.readStoredPending();
  }

  requestId(input: unknown) {
    const fingerprint = JSON.stringify(input);
    let id = this.attempts.get(fingerprint);
    if (!id) { id = crypto.randomUUID(); this.attempts.set(fingerprint, id); }
    return id;
  }

  /** The order whose outcome is unknown, if it has the same cart and points as this one. */
  pendingFor(order: CheckoutDraft): T | null {
    const pending = this.currentPending();
    return pending && pending.key === checkoutCartKey(order) ? pending.order : null;
  }

  /** What to send for this order: the kept order and ID when its outcome is unknown. */
  prepare(order: T): { order: T; requestId: string; resent: boolean } {
    const pending = this.currentPending();
    if (pending && pending.key === checkoutCartKey(order)) {
      return { order: pending.order, requestId: pending.requestId, resent: true };
    }
    return { order, requestId: this.requestId(order), resent: false };
  }

  /** The outcome of this order is unknown: keep the exact order and ID for the next attempt. */
  uncertain(order: T, requestId: string) {
    this.pending = { key: checkoutCartKey(order), order, requestId, savedAt: this.now() };
    this.attempts.set(JSON.stringify(order), requestId);
    try { this.storage?.setItem(PENDING_CHECKOUT_STORAGE_KEY, JSON.stringify(this.pending)); } catch { /* memory only */ }
  }

  /** The order succeeded or was definitely rejected (4xx): forget the kept order. */
  settle(order: T, outcome: 'success' | 'rejected') {
    if (outcome === 'success') this.attempts.delete(JSON.stringify(order));
    if (this.pending && this.pending.key === checkoutCartKey(order)) this.clearPending();
  }

  /** The order succeeded. */
  complete(input: T) { this.settle(input, 'success'); }

  private currentPending() {
    if (this.pending && this.now() - this.pending.savedAt > PENDING_CHECKOUT_TTL_MS) this.clearPending();
    return this.pending;
  }

  private clearPending() {
    this.pending = null;
    try { this.storage?.removeItem(PENDING_CHECKOUT_STORAGE_KEY); } catch { /* memory only */ }
  }

  private readStoredPending(): PendingCheckout<T> | null {
    let raw: string | null = null;
    try { raw = this.storage?.getItem(PENDING_CHECKOUT_STORAGE_KEY) ?? null; } catch { return null; }
    if (!raw) return null;
    try {
      const value = JSON.parse(raw);
      const order = value?.order;
      if (
        typeof value?.key === 'string' && validCheckoutRequestId(value.requestId)
        && typeof value.savedAt === 'number' && Number.isFinite(value.savedAt)
        && order && typeof order === 'object' && Array.isArray(order.items)
        && order.items.every((item: any) => item && typeof item.item_id === 'string' && Number.isSafeInteger(item.quantity))
        && Number.isSafeInteger(order.total_amount)
        && checkoutCartKey(order) === value.key
        && this.now() - value.savedAt <= PENDING_CHECKOUT_TTL_MS
      ) {
        return { key: value.key, order: order as T, requestId: value.requestId, savedAt: value.savedAt };
      }
    } catch { /* unreadable: ignore it */ }
    try { this.storage?.removeItem(PENDING_CHECKOUT_STORAGE_KEY); } catch { /* memory only */ }
    return null;
  }
}

export type PaymentTiming = 'balance' | 'deferred';
/**
 * Which payment timing the checkout screen uses for the amount left after points.
 * The member's own choice is kept and comes back as soon as it is possible again;
 * it is only set aside while it cannot be used. deferredRemaining is null while the
 * allowance is unknown, in which case the server alone decides.
 */
export function resolvePaymentTiming(input: { chosen: PaymentTiming | null; due: number; balance: number; deferredRemaining: number | null }) {
  const { chosen, due, balance, deferredRemaining } = input;
  // The amount to pay is a whole number of yen, zero or more. Anything else (a
  // negative, fractional or NaN amount) means the screen state is broken: do not order.
  if (!Number.isSafeInteger(due) || due < 0) {
    return { timing: chosen ?? ('balance' as PaymentTiming), balanceAvailable: false, deferredAvailable: false, canOrder: false, switchedForLimit: false };
  }
  if (due === 0) return { timing: 'balance' as PaymentTiming, balanceAvailable: true, deferredAvailable: false, canOrder: true, switchedForLimit: false };
  const balanceAvailable = balance >= due;
  const deferredAvailable = deferredRemaining === null || due <= deferredRemaining;
  const preferred: PaymentTiming = chosen ?? (balanceAvailable ? 'balance' : 'deferred');
  const timing: PaymentTiming = preferred === 'balance'
    ? (balanceAvailable || !deferredAvailable ? 'balance' : 'deferred')
    : (deferredAvailable || !balanceAvailable ? 'deferred' : 'balance');
  // Pay later was wanted but the allowance is too small, so the balance is used instead:
  // the screen says why.
  const switchedForLimit = preferred === 'deferred' && timing === 'balance' && !deferredAvailable;
  return { timing, balanceAvailable, deferredAvailable, canOrder: balanceAvailable || deferredAvailable, switchedForLimit };
}
