// The ceiling itself lives in the database (public.deferred_balance_limit()).
// These helpers only shape what the screens show. The decision is made in the database,
// and today only by checkout_order: top-ups are not checked yet.
const yen = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);

export type DeferredAllowance = { limit: number; deferred_balance: number; remaining: number };

export function deferredAllowance(limit: unknown, deferredBalance: unknown): DeferredAllowance | null {
  if (!yen(limit) || !yen(deferredBalance) || limit < 0) return null;
  return { limit, deferred_balance: deferredBalance, remaining: Math.max(0, limit - deferredBalance) };
}

/** Reads the detail that check_deferred_limit attaches to an LM001 error. */
export function parseDeferredLimitDetail(details: unknown): { limit: number; remaining: number } | null {
  if (typeof details !== 'string') return null;
  try {
    const detail = JSON.parse(details);
    if (!detail || !yen(detail.limit) || !yen(detail.remaining) || detail.remaining < 0) return null;
    return { limit: detail.limit, remaining: detail.remaining };
  } catch {
    return null;
  }
}

/**
 * Reads the 409 answer an API gives when the deferred ceiling would be exceeded:
 * { code: 'deferred_limit_exceeded', limit, remaining }. The order API returns it
 * today; the charge API will once its database function checks the ceiling.
 * Returns null for any other answer. limit / remaining are null when missing.
 */
export function deferredLimitRejection(status: number | null, body: unknown): { limit: number | null; remaining: number | null } | null {
  if (status !== 409 || !body || typeof body !== 'object') return null;
  const value = body as Record<string, unknown>;
  if (value.code !== 'deferred_limit_exceeded') return null;
  const amount = (v: unknown) => (yen(v) && v >= 0 ? v : null);
  return { limit: amount(value.limit), remaining: amount(value.remaining) };
}
