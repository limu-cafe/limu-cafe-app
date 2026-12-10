-- Serialize subscription payments through the member wallet before locking a
-- bill. Payment, cash receipt and cancellation must see the same allocation.
create function public.lock_subscription_payment(p_payment_id uuid, p_owner_id uuid)
returns public.subscription_payments
language plpgsql security invoker set search_path = '' as $$
declare
  owner_id uuid;
  payment public.subscription_payments%rowtype;
begin
  select user_id into owner_id
  from public.subscription_payments
  where id = p_payment_id and (p_owner_id is null or user_id = p_owner_id);
  if not found then
    raise exception using errcode = 'P0002', message = 'サブスクの支払いが見つかりません';
  end if;

  perform 1 from public.users where id = owner_id for no key update;
  select * into payment from public.subscription_payments
  where id = p_payment_id and user_id = owner_id for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'サブスクの支払いが見つかりません';
  end if;
  return payment;
end;
$$;

create function public.pay_subscription_from_balance(
  p_payment_id uuid, p_actor_id uuid, p_expected_amount integer,
  p_expected_balance integer, p_admin_reason text
)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  payment public.subscription_payments%rowtype;
  member public.users%rowtype;
  due integer;
  remaining_balance integer;
  method text;
begin
  if p_actor_id is null or p_expected_amount is null or p_expected_amount <= 0
     or p_expected_balance is null or p_expected_balance < 0
     or (p_admin_reason is not null and length(btrim(p_admin_reason)) not between 1 and 300) then
    raise exception using errcode = '22023', message = '精算内容を確認してください';
  end if;

  payment := public.lock_subscription_payment(
    p_payment_id, case when p_admin_reason is null then p_actor_id end);
  select * into member from public.users where id = payment.user_id;
  if member.is_active is not true or member.is_approved is not true then
    raise exception using errcode = '42501', message = 'このアカウントでは残高精算できません';
  end if;
  if payment.payment_status <> 'pending_cash_settlement' or payment.cash_due_amount <= 0
     or exists (select 1 from public.cashbox_entries where subscription_payment_id = payment.id) then
    raise exception using errcode = 'P0001', message = 'この支払いはすでに処理されています。履歴を更新してください';
  end if;
  if not exists (
    select 1 from public.subscription_products
    where id = payment.subscription_product_id and balance_enabled
  ) then
    raise exception using errcode = '22023', message = 'このサブスクでは残高を使えません';
  end if;

  due := payment.cash_due_amount;
  if payment.balance_used::bigint + payment.points_used + due <> payment.amount then
    raise exception using errcode = 'P0001', message = '請求の内訳を管理者に確認してください';
  end if;
  if due <> p_expected_amount or member.balance <> p_expected_balance then
    raise exception using errcode = 'P0001', message = '未精算額または残高が変わりました。履歴を更新して確認してください';
  end if;
  if member.balance < due then
    raise exception using errcode = '22023', message = 'チャージ残高が不足しています';
  end if;

  remaining_balance := member.balance - due;
  method := case when payment.points_used > 0 then 'mixed' else 'balance' end;
  update public.users set balance = remaining_balance where id = member.id;
  update public.subscription_payments
  set balance_used = payment.balance_used + due, cash_due_amount = 0,
      payment_method = method, payment_status = 'completed'
  where id = payment.id;

  insert into public.admin_audit_logs (actor_id, action_type, target_type, target_id, summary, metadata)
  values (p_actor_id, 'subscription_paid_from_balance', 'subscription_payment', payment.id::text,
    '未精算のサブスク料金を残高から精算しました',
    jsonb_build_object('user_id', member.id, 'amount', due,
      'actor_type', case when p_admin_reason is null then 'member' else 'admin' end,
      'reason', btrim(p_admin_reason), 'original_payment_method', payment.payment_method,
      'balance_before', member.balance, 'balance_after', remaining_balance));

  return jsonb_build_object('ok', true, 'balance', remaining_balance,
    'product_id', payment.subscription_product_id, 'payment_method', method,
    'payment_status', 'completed', 'balance_used', payment.balance_used + due, 'cash_due_amount', 0);
end;
$$;

create function public.record_subscription_cash_collection(
  p_payment_id uuid, p_actor_id uuid, p_reverse boolean
)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  payment public.subscription_payments%rowtype;
begin
  if p_actor_id is null or p_reverse is null then
    raise exception using errcode = '22023', message = '精算内容を確認してください';
  end if;
  payment := public.lock_subscription_payment(p_payment_id, null);
  if payment.cash_due_amount <= 0 then
    raise exception using errcode = 'P0001', message = '現金精算が必要な支払いではありません';
  end if;

  if p_reverse then
    if payment.payment_status <> 'completed' then
      raise exception using errcode = 'P0001', message = '未精算に戻せる支払いではありません';
    end if;
    delete from public.cashbox_entries where subscription_payment_id = payment.id;
  else
    if payment.payment_status <> 'pending_cash_settlement' then
      raise exception using errcode = 'P0001', message = '未精算の支払いだけ精算できます';
    end if;
    insert into public.cashbox_entries
      (entry_type, direction, amount, note, subscription_payment_id, created_by)
    values ('cash_subscription', 'in', payment.cash_due_amount, 'サブスク現金精算', payment.id, p_actor_id)
    on conflict (subscription_payment_id) where subscription_payment_id is not null do nothing;
  end if;

  update public.subscription_payments
  set payment_status = case when p_reverse then 'pending_cash_settlement' else 'completed' end
  where id = payment.id;
  insert into public.admin_audit_logs (actor_id, action_type, target_type, target_id, summary, metadata)
  values (p_actor_id, case when p_reverse then 'subscription_payment_unsettled' else 'subscription_payment_settled' end,
    'subscription_payment', payment.id::text,
    case when p_reverse then 'サブスクの現金受領を未精算に戻しました' else 'サブスクの現金受領を確認しました' end,
    jsonb_build_object('user_id', payment.user_id, 'cash_due_amount', payment.cash_due_amount));
  return jsonb_build_object('ok', true, 'product_id', payment.subscription_product_id);
end;
$$;

create function public.cancel_subscription_payment(p_payment_id uuid, p_actor_id uuid)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  payment public.subscription_payments%rowtype;
  contract public.user_subscriptions%rowtype;
  last_start timestamptz;
  last_end timestamptz;
begin
  if p_actor_id is null then
    raise exception using errcode = '22023', message = '支払い内容を確認してください';
  end if;
  payment := public.lock_subscription_payment(p_payment_id, null);
  if payment.payment_status = 'cancelled' then
    raise exception using errcode = 'P0001', message = 'このサブスク支払はすでにキャンセルされています';
  end if;
  select * into contract from public.user_subscriptions
  where id = payment.user_subscription_id for update;
  if not found then
    raise exception using errcode = 'P0002', message = '契約情報が見つかりません';
  end if;
  if contract.status = 'active' then
    raise exception using errcode = 'P0001', message = '先に解約してください';
  end if;

  if payment.points_used > 0 then
    perform public.record_point_transaction(payment.user_id, payment.points_used,
      'subscription_refund', null, null, 'サブスク支払取消 ' || payment.points_used || 'pt',
      p_actor_id, payment.id);
  end if;
  if payment.balance_used > 0 then
    perform public.add_user_wallet_balance(payment.user_id, payment.balance_used);
  end if;
  if payment.cash_due_amount > 0 then
    delete from public.cashbox_entries where subscription_payment_id = payment.id;
  end if;
  update public.subscription_payments set payment_status = 'cancelled' where id = payment.id;

  select billing_period_start_at, billing_period_end_at into last_start, last_end
  from public.subscription_payments
  where user_subscription_id = contract.id and payment_status <> 'cancelled'
  order by billing_period_end_at desc limit 1;
  update public.user_subscriptions
  set current_period_start_at = last_start, current_period_end_at = last_end, next_billing_at = null,
      status = case when last_end is null or last_end < now() then 'expired' else contract.status end
  where id = contract.id;

  insert into public.admin_audit_logs (actor_id, action_type, target_type, target_id, summary, metadata)
  values (p_actor_id, 'subscription_payment_cancelled', 'subscription_payment', payment.id::text,
    'サブスクの支払いをキャンセルしました',
    jsonb_build_object('amount', payment.amount, 'user_subscription_id', contract.id));
  return jsonb_build_object('ok', true, 'product_id', payment.subscription_product_id);
end;
$$;

-- A newly billed cash remainder becomes visible in the same transaction as
-- its initial points/wallet debit, so it can never be collected mid-billing.
create function public.post_subscription_bill(
  p_subscription_id uuid, p_user_id uuid, p_start_at timestamptz, p_end_at timestamptz,
  p_due_at timestamptz, p_next_at timestamptz, p_amount integer,
  p_payment_method text, p_points integer, p_balance integer, p_cash_due integer
)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  contract public.user_subscriptions%rowtype;
  product public.subscription_products%rowtype;
  payment public.subscription_payments%rowtype;
begin
  if p_amount is null or p_amount <= 0 or p_points is null or p_points < 0
     or p_balance is null or p_balance < 0 or p_cash_due is null or p_cash_due < 0
     or p_points::bigint + p_balance + p_cash_due <> p_amount then
    raise exception using errcode = '22023', message = '請求金額を確認してください';
  end if;
  perform app_private.lock_active_member(p_user_id);
  select * into contract from public.user_subscriptions
  where id = p_subscription_id and user_id = p_user_id for update;
  if not found then
    raise exception using errcode = 'P0002', message = '契約情報が見つかりません';
  end if;
  select * into payment from public.subscription_payments
  where user_subscription_id = contract.id and billing_period_start_at = p_start_at
    and payment_status <> 'cancelled'
  order by created_at, id limit 1;
  if found then return to_jsonb(payment); end if;

  if contract.status <> 'active' then
    raise exception using errcode = 'P0001', message = '契約状況が変わりました';
  end if;
  select * into product from public.subscription_products where id = contract.subscription_product_id;
  if product.price <> p_amount or (p_points > 0 and not product.points_enabled)
     or (p_balance > 0 and not product.balance_enabled) then
    raise exception using errcode = 'P0001', message = 'サブスクの料金または支払い設定が変わりました';
  end if;
  insert into public.subscription_payments
    (user_subscription_id, user_id, subscription_product_id, amount, billing_period_start_at,
     billing_period_end_at, due_at, payment_method, payment_status, points_used, balance_used, cash_due_amount)
  values (contract.id, contract.user_id, product.id, p_amount, p_start_at, p_end_at, p_due_at,
    p_payment_method, case when p_cash_due > 0 then 'pending_cash_settlement' else 'completed' end,
    p_points, p_balance, p_cash_due)
  returning * into payment;

  if p_points > 0 then
    perform public.record_point_transaction(p_user_id, -p_points, 'subscription_use', null, null,
      product.name || ' サブスク利用 ' || p_points || 'pt', p_user_id, payment.id);
  end if;
  if p_balance > 0 then
    perform public.decrement_user_balance_if_available(p_user_id, p_balance);
  end if;
  update public.user_subscriptions
  set current_period_start_at = p_start_at, current_period_end_at = p_end_at, next_billing_at = p_next_at
  where id = contract.id;
  return to_jsonb(payment);
end;
$$;

revoke all on function public.lock_subscription_payment(uuid, uuid),
  public.pay_subscription_from_balance(uuid, uuid, integer, integer, text),
  public.record_subscription_cash_collection(uuid, uuid, boolean),
  public.cancel_subscription_payment(uuid, uuid),
  public.post_subscription_bill(uuid, uuid, timestamptz, timestamptz, timestamptz, timestamptz, integer, text, integer, integer, integer)
  from public, anon, authenticated;
grant execute on function public.lock_subscription_payment(uuid, uuid),
  public.pay_subscription_from_balance(uuid, uuid, integer, integer, text),
  public.record_subscription_cash_collection(uuid, uuid, boolean),
  public.cancel_subscription_payment(uuid, uuid),
  public.post_subscription_bill(uuid, uuid, timestamptz, timestamptz, timestamptz, timestamptz, integer, text, integer, integer, integer)
  to service_role;
