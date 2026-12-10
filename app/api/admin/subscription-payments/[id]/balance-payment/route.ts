import { isObjectId } from '@/lib/admin-objects';
import { parseBalancePaymentQuote } from '@/lib/order-balance-payment';
import { refreshSubscriptionPaymentViews, runAdminPayment } from '@/lib/payment-api';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return runAdminPayment(request, 'pay_subscription_from_balance', async (actor) => {
    const body = await request.json();
    const quote = parseBalancePaymentQuote(body);
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (!isObjectId(id) || body.confirm_consent !== true || !reason || reason.length > 300) {
      throw new Error('本人の同意・現金未受領の確認と精算理由が必要です');
    }
    return {
      p_payment_id: id,
      p_actor_id: actor,
      p_expected_amount: quote.expectedAmount,
      p_expected_balance: quote.expectedBalance,
      p_admin_reason: reason,
    };
  }, { action: '残高精算', onSuccess: refreshSubscriptionPaymentViews });
}
