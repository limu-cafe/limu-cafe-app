import { NextResponse } from 'next/server';
import { requireMemberSession } from '@/lib/member-session';
import { createAdminClient } from '@/lib/supabase/server';
import { isObjectId } from '@/lib/admin-objects';
import { parseBalancePaymentQuote } from '@/lib/order-balance-payment';
import { paymentFailure, refreshPaymentViews, refreshSubscriptionPaymentViews } from '@/lib/payment-api';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const access = await requireMemberSession();
  if (!access.user) return NextResponse.json({ error: access.error }, { status: access.status });
  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) {
    return NextResponse.json({ error: '不正な送信元です' }, { status: 403 });
  }

  const { id } = await params;
  const body = await request.json().catch(() => null);
  if (!isObjectId(id)) return NextResponse.json({ error: '支払いを確認してください' }, { status: 400 });
  let quote;
  try {
    quote = parseBalancePaymentQuote(body);
  } catch {
    return NextResponse.json({ error: '未精算額と残高を確認してください' }, { status: 400 });
  }

  const { data, error } = await createAdminClient().rpc('pay_subscription_from_balance', {
    p_payment_id: id,
    p_actor_id: access.user.id,
    p_expected_amount: quote.expectedAmount,
    p_expected_balance: quote.expectedBalance,
    p_admin_reason: null,
  });
  if (error) return paymentFailure(error, '残高精算');
  if (!data?.ok) return paymentFailure({}, '残高精算');

  refreshPaymentViews();
  refreshSubscriptionPaymentViews(data);
  return NextResponse.json(data, { headers: { 'Cache-Control': 'private, no-store' } });
}
