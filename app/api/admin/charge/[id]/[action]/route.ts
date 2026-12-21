import { NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { createAdminClient } from '@/lib/supabase/server';
import { logAdminAction } from '@/lib/admin-audit';
import { requireAdminSession } from '@/lib/admin-session';
import { paymentFailure } from '@/lib/payment-api';
import { notifyChargeReviewed } from '@/lib/slack';

export async function POST(
  _request: Request,
  { params: pendingParams }: { params: Promise<{ id: string; action: string }> }
) {
  const params = await pendingParams;
  const adminSession = await requireAdminSession();
  if (!adminSession.user) {
    return NextResponse.json({ error: adminSession.error }, { status: adminSession.status });
  }

  const supabase = createAdminClient();
  const { id, action } = params;

  if (!['approve', 'reject'].includes(action)) {
    return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
  }

  const { data: req, error: fetchError } = await supabase
    .from('charge_requests')
    .select('*')
    .eq('id', id)
    .eq('status', 'pending')
    .single();

  if (fetchError || !req) {
    return NextResponse.json({ error: '申請が見つかりません' }, { status: 404 });
  }

  if (action === 'approve') {
    const { data: targetUser, error: targetUserError } = await supabase
      .from('users')
      .select('balance, deferred_balance')
      .eq('id', req.user_id)
      .single();

    if (targetUserError || !targetUser) {
      return NextResponse.json(
        { error: targetUserError?.message ?? 'ユーザーが見つかりません' },
        { status: 404 }
      );
    }

    // Charge reward points are awarded when cash settlement is confirmed, not on approval.
    const { error: approveError } = await supabase.rpc('approve_pending_wallet_charge', {
      p_charge_id: id,
      p_actor_id: adminSession.user.id,
    });
    if (approveError) return paymentFailure(approveError);
  } else {
    const { data: rejected, error: rejectError } = await supabase
      .from('charge_requests')
      .update({
        status: 'rejected',
        approved_at: new Date().toISOString(),
        approved_by: adminSession.user.id,
      })
      .eq('id', id)
      .eq('status', 'pending')
      .select('id')
      .maybeSingle();

    if (rejectError || !rejected) {
      return NextResponse.json(
        { error: rejectError?.message ?? 'この申請は処理済みです' },
        { status: 500 }
      );
    }
  }

  await logAdminAction(supabase, {
    actor_id: adminSession.user.id,
    action_type: action === 'approve' ? 'charge_approved' : 'charge_rejected',
    target_type: 'charge_request',
    target_id: req.id,
    summary: `${req.user_id} の ${req.amount.toLocaleString()}円チャージ申請を${action === 'approve' ? '承認' : '却下'}しました`,
    metadata: {
      method: req.method,
      amount: req.amount,
      user_id: req.user_id,
    },
  });

  revalidatePath('/admin');
  revalidatePath('/admin/payments');
  revalidatePath('/admin/points');
  revalidatePath('/admin/charge');
  revalidatePath('/admin/transactions');
  revalidatePath('/admin/users');
  revalidatePath('/admin/cashbox');
  revalidatePath('/admin/audit');
  revalidatePath('/mypage');

  const { data: targetUserProfile } = await supabase
    .from('users')
    .select('slack_user_id')
    .eq('id', req.user_id)
    .single();

  if (targetUserProfile?.slack_user_id) {
    await notifyChargeReviewed({
      slackUserId: targetUserProfile.slack_user_id,
      amount: req.amount,
      status: action === 'approve' ? 'approved' : 'rejected',
    });
  }

  return NextResponse.json({ ok: true });
}
