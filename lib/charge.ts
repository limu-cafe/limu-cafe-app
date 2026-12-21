const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ChargeMethod = 'cash' | 'stripe';

export type ChargeInput = {
  amount: number;
  method: ChargeMethod;
  request_id: string | null;
};

export function validChargeRequestId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

export function parseChargeInput(body: unknown): ChargeInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('100円以上で入力してください');
  }

  const input = body as Record<string, unknown>;
  const amount = input.amount;
  const method = input.method;

  if (
    typeof amount !== 'number' ||
    !Number.isSafeInteger(amount) ||
    amount < 100 ||
    amount > 2147483647 ||
    (method !== 'cash' && method !== 'stripe')
  ) {
    throw new Error('100円以上で入力してください');
  }

  let requestId: string | null = null;
  if (input.request_id !== undefined && input.request_id !== null) {
    if (!validChargeRequestId(input.request_id)) {
      throw new Error('操作IDが不正です');
    }
    requestId = input.request_id.toLowerCase();
  }

  return {
    amount,
    method,
    request_id: requestId,
  };
}

/** Retain a request ID across uncertain retries so the same top-up is never applied twice. */
export class ChargeSubmission {
  private readonly attempts = new Map<string, string>();

  requestId(input: { amount: number; method: ChargeMethod }) {
    const fingerprint = JSON.stringify([input.amount, input.method]);
    let id = this.attempts.get(fingerprint);
    if (!id) {
      id = crypto.randomUUID();
      this.attempts.set(fingerprint, id);
    }
    return id;
  }

  complete(input: { amount: number; method: ChargeMethod }) {
    this.attempts.delete(JSON.stringify([input.amount, input.method]));
  }
}
