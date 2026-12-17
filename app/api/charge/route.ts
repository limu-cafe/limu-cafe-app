import { requireMemberSession } from '@/lib/member-session';
import { NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { createAdminClient } from '@/lib/supabase/server';
import { parseChargeInput } from '@/lib/charge';
import { parseDeferredLimitDetail } from '@/lib/deferred-limit';

function chargeFailure(error: { code?: string; message?: string; details?: unknown }) {
  const code = error.code ?? '';
  if (['PGRST202', '42883', '42P01', '42703'].includes(code)) {
    return NextResponse.json(
      { error: '安全なチャージ機能の準備ができていません。管理者に確認してください' },
      { status: 503 }
    );
  }
  if (['22023', '22003', '23514'].includes(code)) {
    return NextResponse.json(
      { error: error.message ?? 'チャージ内容を確認してください' },
      { status: 400 }
    );
  }
  if (code === '42501') {
    return NextResponse.json(
      { error: error.message ?? 'このアカウントではチャージできません' },
      { status: 403 }
    );
  }
  if (code === 'P0002') {
    return NextResponse.json(
      { error: error.message ?? '利用者が見つかりません' },
      { status: 404 }
    );
  }
  if (code === 'LM001') {
    return NextResponse.json(
      {
        error: error.message ?? '後払いの上限を超えるためチャージできません',
        code: 'deferred_limit_exceeded',
        ...parseDeferredLimitDetail(error.details),
      },
      { status: 409 }
    );
  }
  if (code === 'P0001') {
    return NextResponse.json(
      { error: error.message ?? 'チャージを受け付けできませんでした' },
      { status: 409 }
    );
  }
  return NextResponse.json(
    { error: error.message ?? 'チャージの処理に失敗しました' },
    { status: 500 }
  );
}

export async function POST(request: Request) {
  const adminSupabase = createAdminClient();
  const memberAccess = await requireMemberSession();
  const user = memberAccess.user;
  if (!user) return NextResponse.json({ error: memberAccess.error }, { status: memberAccess.status });

  const body = await request.json().catch(() => null);
  let input;
  try {
    input = parseChargeInput(body);
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : '100円以上で入力してください' },
      { status: 400 }
    );
  }

  const { data, error } = await adminSupabase.rpc('create_immediate_charge', {
    p_user_id: user.id,
    p_amount: input.amount,
    p_method: input.method,
    p_request_id: input.request_id,
  });

  if (error) return chargeFailure(error);
  if (!data || typeof data !== 'object' || !(data as { ok?: boolean }).ok) {
    return chargeFailure({});
  }

  revalidatePath('/mypage');
  revalidatePath('/admin');
  revalidatePath('/admin/payments');
  revalidatePath('/admin/charge');
  revalidatePath('/admin/settlement');
  revalidatePath('/admin/transactions');
  revalidatePath('/admin/points');
  revalidatePath('/admin/users');
  revalidatePath('/admin/cashbox');

  return NextResponse.json(data);
}
