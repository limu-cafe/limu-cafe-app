import type { SupabaseClient } from '@supabase/supabase-js';
import type {
  SubscriptionBillingIntervalUnit,
  SubscriptionPayment,
  SubscriptionProduct,
  SubscriptionStatus,
  UserSubscription,
} from '@/types';
import {
  getEndMonthDeadline,
  getSubscriptionPeriod,
  resolveSubscriptionFunding,
  sanitizeSubscriptionPaymentPriority,
} from '@/lib/subscriptions';

type AdminSupabase = SupabaseClient<any, any, any>;

type SubscriptionUserFunding = {
  id: string;
  points_balance: number;
  balance: number;
};

type BillingContext = {
  subscription: Pick<
    UserSubscription,
    | 'id'
    | 'user_id'
    | 'status'
    | 'end_month'
    | 'payment_priority'
    | 'allow_partial_payment'
    | 'billing_anchor_at'
  >;
  product: Pick<
    SubscriptionProduct,
    | 'id'
    | 'name'
    | 'price'
    | 'billing_interval_count'
    | 'billing_interval_unit'
    | 'points_enabled'
    | 'balance_enabled'
  >;
  billedAt?: Date;
};

async function fetchSubscriptionFundingUser(
  supabase: AdminSupabase,
  userId: string
) {
  const { data, error } = await supabase
    .from('users')
    .select('id, points_balance, balance, is_active, is_approved')
    .eq('id', userId)
    .single();

  if (error || !data) {
    throw new Error(error?.message ?? '対象ユーザーが見つかりません');
  }

  if (!data.is_active || !data.is_approved) throw new Error('このアカウントでは契約できません');
  return data as SubscriptionUserFunding;
}

export async function recomputeUserSubscriptionState(
  supabase: AdminSupabase,
  userSubscriptionId: string,
  now = new Date()
) {
  const { data: subscription, error: subscriptionError } = await supabase
    .from('user_subscriptions')
    .select(
      'id, status, billing_anchor_at, end_month, subscription_product:subscription_products!user_subscriptions_subscription_product_id_fkey(billing_interval_count, billing_interval_unit)'
    )
    .eq('id', userSubscriptionId)
    .single();

  if (subscriptionError || !subscription) {
    throw new Error(subscriptionError?.message ?? '契約情報が見つかりません');
  }

  const { data: latestPayment } = await supabase
    .from('subscription_payments')
    .select('billing_period_start_at, billing_period_end_at')
    .eq('user_subscription_id', userSubscriptionId)
    .neq('payment_status', 'cancelled')
    .order('billing_period_end_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  const product = Array.isArray(subscription.subscription_product)
    ? subscription.subscription_product[0]
    : subscription.subscription_product;

  const endMonthDeadline = getEndMonthDeadline(String(subscription.end_month));
  const latestPeriodEnd = latestPayment?.billing_period_end_at
    ? new Date(latestPayment.billing_period_end_at)
    : null;
  const hasPaidPeriodLeft = latestPeriodEnd ? latestPeriodEnd >= now : false;
  const isPastEndMonth = endMonthDeadline ? now > endMonthDeadline : false;

  let nextBillingAt: string | null = null;
  let nextStatus: SubscriptionStatus = subscription.status as SubscriptionStatus;

  if (subscription.status === 'active' && latestPeriodEnd && product && !isPastEndMonth) {
    const next = new Date(latestPeriodEnd.getTime() + 1);
    if (!endMonthDeadline || next <= endMonthDeadline) {
      nextBillingAt = next.toISOString();
    }
  }

  if (subscription.status === 'active' && isPastEndMonth && !hasPaidPeriodLeft) {
    nextStatus = 'expired';
    nextBillingAt = null;
  }

  if (
    (subscription.status === 'cancel_at_period_end' || subscription.status === 'expired') &&
    (!latestPeriodEnd || latestPeriodEnd < now)
  ) {
    nextStatus = 'expired';
    nextBillingAt = null;
  }

  const { error: updateError } = await supabase
    .from('user_subscriptions')
    .update({
      status: nextStatus,
      current_period_start_at: latestPayment?.billing_period_start_at ?? null,
      current_period_end_at: latestPayment?.billing_period_end_at ?? null,
      next_billing_at: nextBillingAt,
    })
    .eq('id', userSubscriptionId);

  if (updateError) {
    throw new Error(updateError.message);
  }
}

export async function createSubscriptionBilling(
  supabase: AdminSupabase,
  context: BillingContext
) {
  const billedAt = context.billedAt ?? new Date();
  const { currentPeriodStartAt, currentPeriodEndAt, nextBillingAt } = getSubscriptionPeriod(
    billedAt,
    context.product.billing_interval_count,
    context.product.billing_interval_unit as SubscriptionBillingIntervalUnit
  );

  const fundingUser = await fetchSubscriptionFundingUser(supabase, context.subscription.user_id);
  const funding = resolveSubscriptionFunding({
    amount: context.product.price,
    pointsBalance: fundingUser.points_balance,
    cashBalance: fundingUser.balance,
    priority: sanitizeSubscriptionPaymentPriority(context.subscription.payment_priority),
    allowPartialPayment: context.subscription.allow_partial_payment,
    pointsEnabled: context.product.points_enabled,
    balanceEnabled: context.product.balance_enabled,
  });

  const endMonthDeadline = getEndMonthDeadline(String(context.subscription.end_month));
  const nextAllowedBillingAt =
    context.subscription.status === 'active' && (!endMonthDeadline || nextBillingAt <= endMonthDeadline)
      ? nextBillingAt.toISOString()
      : null;

  const { data: payment, error } = await supabase.rpc('post_subscription_bill', {
    p_subscription_id: context.subscription.id,
    p_user_id: context.subscription.user_id,
    p_start_at: currentPeriodStartAt.toISOString(),
    p_end_at: currentPeriodEndAt.toISOString(),
    p_due_at: billedAt.toISOString(),
    p_next_at: nextAllowedBillingAt,
    p_amount: context.product.price,
    p_payment_method: funding.paymentMethod,
    p_points: funding.pointsUsed,
    p_balance: funding.balanceUsed,
    p_cash_due: funding.cashDueAmount,
  });

  if (error || !payment) {
    throw new Error(error?.message ?? 'サブスク支払の作成に失敗しました');
  }
  return payment as SubscriptionPayment;
}
