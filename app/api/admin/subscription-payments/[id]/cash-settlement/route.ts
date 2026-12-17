import { isObjectId } from '@/lib/admin-objects';
import { refreshSubscriptionPaymentViews, runAdminPayment } from '@/lib/payment-api';

type Context = { params: Promise<{ id: string }> };

async function cashSettlement(request: Request, { params }: Context, reverse: boolean) {
  const { id } = await params;
  return runAdminPayment(request, 'record_subscription_cash_collection', async (actor) => {
    if (!isObjectId(id)) throw new Error('invalid id');
    return { p_payment_id: id, p_actor_id: actor, p_reverse: reverse };
  }, { onSuccess: refreshSubscriptionPaymentViews });
}

export function POST(request: Request, context: Context) {
  return cashSettlement(request, context, false);
}

export function DELETE(request: Request, context: Context) {
  return cashSettlement(request, context, true);
}
