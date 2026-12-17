import { requireAdminSession } from '@/lib/admin-session';
import { NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { createAdminClient } from '@/lib/supabase/server';
import { ProductDetailsChange } from '@/lib/domain/product';
import { runAdminPayment } from '@/lib/payment-api';

export async function PUT(
  request: Request,
  { params: pendingParams }: { params: Promise<{ id: string }> }
) {
  const params = await pendingParams;
  const adminAccess = await requireAdminSession();
  if (!adminAccess.user) return NextResponse.json({ error: adminAccess.error }, { status: adminAccess.status });

  const supabase = createAdminClient();
  const body = await request.json().catch(() => null);
  let change: ProductDetailsChange;
  try { change = new ProductDetailsChange(body); }
  catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : '商品情報が不正です' }, { status: 400 }); }

  const resumes = change.patch.is_unlimited_stock === false;
  // Only the edit that turns unlimited stock off sends the current stock.
  if (resumes && body.stock !== undefined) {
    return runAdminPayment(request, 'resume_stock_tracking', async actor => {
      if (!Number.isInteger(body.stock) || body.stock < 0 || body.stock > 2147483647) throw new Error('今の在庫数を0以上の整数で入力してください');
      const { is_unlimited_stock: _, ...patch } = change.patch;
      return { p_item_id: params.id, p_stock: body.stock, p_patch: patch, p_expected_updated_at: change.expectedUpdatedAt ?? null, p_actor_id: actor };
    }, { action: '在庫管理の再開', extraViews: ['/admin/items', '/admin/stock'] });
  }

  let query = supabase
    .from('items')
    .update({ ...change.patch, updated_at: new Date().toISOString() })
    .eq('id', params.id);
  if (change.expectedUpdatedAt) query = query.eq('updated_at', change.expectedUpdatedAt);
  // Without the current stock, an unlimited item cannot be switched back.
  if (resumes) query = query.or('is_unlimited_stock.is.null,is_unlimited_stock.eq.false');
  const { data, error } = await query
    .select()
    .maybeSingle();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!data) return NextResponse.json({ error: resumes
    ? '商品が更新されています。再読み込みして確認してください。在庫管理に戻す時は今の在庫数が必要です'
    : '商品が更新されています。再読み込みして確認してください' }, { status: 409 });

  revalidatePath('/');
  revalidatePath('/admin/items');
  revalidatePath('/admin/stock');

  return NextResponse.json(data);
}

export async function DELETE(
  _request: Request,
  { params: pendingParams }: { params: Promise<{ id: string }> }
) {
  const params = await pendingParams;
  const adminAccess = await requireAdminSession();
  if (!adminAccess.user) return NextResponse.json({ error: adminAccess.error }, { status: adminAccess.status });

  const supabase = createAdminClient();
  const { error } = await supabase.from('items').delete().eq('id', params.id);
  if (error) return NextResponse.json({ error: error.code === '23503' ? '取引に使われた商品は削除できません。非表示をご利用ください' : error.message }, { status: error.code === '23503' ? 409 : 500 });

  revalidatePath('/');
  revalidatePath('/admin/items');
  revalidatePath('/admin/stock');

  return NextResponse.json({ ok: true });
}
