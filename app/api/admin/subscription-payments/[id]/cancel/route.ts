import { isObjectId } from '@/lib/admin-objects';
import { refreshSubscriptionPaymentViews, runAdminPayment } from '@/lib/payment-api';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return runAdminPayment(request, 'cancel_subscription_payment', async (actor) => {
    if (!isObjectId(id)) throw new Error('invalid id');
    return { p_payment_id: id, p_actor_id: actor };
  }, { onSuccess: refreshSubscriptionPaymentViews });
}
