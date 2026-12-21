begin;

-- Stop awarding charge reward points at top-up request time.
-- Reward points are awarded when cash settlement is confirmed instead.
create or replace function public.create_immediate_charge(
  p_user_id uuid,
  p_amount integer,
  p_method text,
  p_request_id uuid default null
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_payload jsonb;
  v_existing public.charge_operations%rowtype;
  v_charge_id uuid;
  v_balance integer;
  v_deferred integer;
  v_result jsonb;
begin
  if p_user_id is null
    or p_amount is null
    or p_amount < 100
    or p_amount > 2147483647
    or p_method is null
    or p_method not in ('cash', 'stripe') then
    raise exception using errcode = '22023', message = '100円以上で入力してください';
  end if;

  if p_request_id is not null then
    v_payload := jsonb_build_object(
      'user_id', p_user_id,
      'amount', p_amount,
      'method', p_method
    );

    insert into public.charge_operations (request_id, payload)
    values (p_request_id, v_payload)
    on conflict (request_id) do nothing;

    select *
    into v_existing
    from public.charge_operations
    where request_id = p_request_id
    for update;

    if v_existing.payload is distinct from v_payload then
      raise exception using errcode = '22023', message = '同じ操作IDで内容を変更できません';
    end if;

    if v_existing.result is not null then
      return v_existing.result || jsonb_build_object('replayed', true);
    end if;
  end if;

  perform public.lock_user_collection_context(p_user_id);
  perform app_private.lock_active_member(p_user_id);

  insert into public.charge_requests (
    user_id,
    amount,
    method,
    status,
    approved_at,
    approved_by,
    note,
    accounting_ready
  )
  values (
    p_user_id,
    p_amount,
    p_method,
    'approved',
    now(),
    p_user_id,
    '即時反映・定期精算対象',
    true
  )
  returning id into v_charge_id;

  select applied.new_balance, applied.new_deferred_balance
  into v_balance, v_deferred
  from public.apply_immediate_charge_to_deferred(p_user_id, p_amount) as applied;

  if v_balance is null or v_deferred is null then
    raise exception using errcode = 'P0002', message = '利用者が見つかりません';
  end if;

  v_result := jsonb_build_object(
    'ok', true,
    'charge_request_id', v_charge_id,
    'amount', p_amount,
    'method', p_method,
    'balance', v_balance,
    'deferred_balance', v_deferred,
    'reward_points', 0
  );

  if p_request_id is not null then
    update public.charge_operations
    set result = v_result
    where request_id = p_request_id;
  end if;

  return v_result;
end;
$$;

-- Award charge reward points when individual cash collection is confirmed,
-- and reverse net awarded points if the cash receipt is undone.
create or replace function public.record_cash_collection(
  p_kind text,
  p_target_id uuid,
  p_reverse boolean,
  p_actor_id uuid
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  owner_id uuid;
  o public.orders%rowtype;
  c public.charge_requests%rowtype;
  u public.users%rowtype;
  due integer;
  sid uuid;
  action_name text;
  v_net_reward integer := 0;
  v_reward integer := 0;
begin
  if p_actor_id is null or p_reverse is null then
    raise exception using errcode = '22023', message = '操作内容が不正です';
  end if;
  if p_kind in ('cash_order', 'deferred_order') then
    select user_id into owner_id from public.orders where id = p_target_id;
  elsif p_kind = 'cash_charge' then
    select user_id into owner_id from public.charge_requests where id = p_target_id;
  else
    raise exception using errcode = '22023', message = '操作種別が不正です';
  end if;
  if owner_id is null then
    raise exception using errcode = 'P0002', message = '対象の記録が見つかりません';
  end if;

  perform public.lock_user_collection_context(owner_id);
  select * into u from public.users where id = owner_id;

  if p_kind = 'cash_charge' then
    select * into c from public.charge_requests where id = p_target_id;
    if not found then
      raise exception using errcode = 'P0002', message = 'チャージが見つかりません';
    end if;
    if not c.accounting_ready or c.method <> 'cash' or c.status <> 'approved' then
      raise exception using errcode = 'P0001', message = '反映済みの現金チャージだけ精算できます';
    end if;
    if c.settlement_source = 'deferred_settlement' then
      raise exception using errcode = 'P0001', message = '一括精算に含まれています。一括精算から戻してください';
    end if;
    due := c.amount;
    if not p_reverse then
      if c.settled_at is not null then
        return jsonb_build_object('ok', true, 'already_done', true);
      end if;
      if u.deferred_balance < due or exists(select 1 from public.cashbox_entries where charge_request_id = c.id) then
        raise exception using errcode = 'P0001', message = '回収記録と要回収額を確認してください';
      end if;
      insert into public.cashbox_entries(entry_type, direction, amount, note, charge_request_id, created_by)
      values ('cash_charge', 'in', due, '現金チャージの受領確認', c.id, p_actor_id);
      update public.charge_requests
      set settled_at = now(), settlement_source = 'individual_cash_charge', settlement_id = null
      where id = c.id;
      update public.users
      set deferred_balance = deferred_balance - due
      where id = owner_id;

      select coalesce(sum(delta), 0)::integer
      into v_net_reward
      from public.point_transactions
      where charge_request_id = c.id
        and reason_type in ('charge_reward', 'charge_refund_reversal');

      if v_net_reward = 0 then
        v_reward := coalesce(public.calculate_charge_reward_points(c.amount), 0);
        if v_reward > 0 then
          perform public.record_point_transaction(
            owner_id,
            v_reward,
            'charge_reward',
            c.id,
            null,
            concat('チャージ特典 ', v_reward::text, 'pt'),
            p_actor_id,
            null
          );
        end if;
      end if;
    else
      if c.settled_at is null or c.settlement_source is distinct from 'individual_cash_charge' then
        raise exception using errcode = 'P0001', message = '個別受領したチャージだけ未精算に戻せます';
      end if;
      delete from public.cashbox_entries where charge_request_id = c.id;
      update public.charge_requests
      set settled_at = null, settlement_source = null, settlement_id = null
      where id = c.id;
      update public.users
      set deferred_balance = deferred_balance + due
      where id = owner_id;

      select coalesce(sum(delta), 0)::integer
      into v_net_reward
      from public.point_transactions
      where charge_request_id = c.id
        and reason_type in ('charge_reward', 'charge_refund_reversal');

      if v_net_reward > 0 then
        perform public.record_point_transaction(
          owner_id,
          -v_net_reward,
          'charge_refund_reversal',
          c.id,
          null,
          concat('現金チャージ未精算戻しによるポイント取消 ', v_net_reward::text, 'pt'),
          p_actor_id,
          null
        );
      end if;
    end if;
    action_name := case when p_reverse then 'cash_charge_unconfirmed' else 'cash_charge_confirmed' end;
  else
    select * into o from public.orders where id = p_target_id;
    if not found then
      raise exception using errcode = 'P0002', message = '注文が見つかりません';
    end if;
    if not o.accounting_ready then
      raise exception using errcode = 'P0001', message = '注文を処理中です。再読み込みしてください';
    end if;
    due := o.total_amount - coalesce(o.points_used, 0);
    if due <= 0 then
      raise exception using errcode = '22023', message = '精算額を確認してください';
    end if;
    if p_kind = 'cash_order' then
      if o.payment_method <> 'cash' or o.payment_status not in ('pending', 'completed') then
        raise exception using errcode = 'P0001', message = '未取消の現金注文だけ操作できます';
      end if;
      if not p_reverse then
        if o.payment_status = 'completed' then
          return jsonb_build_object('ok', true, 'already_done', true);
        end if;
        if exists(select 1 from public.cashbox_entries where order_id = o.id) then
          raise exception using errcode = 'P0001', message = '既存の現金受領記録を確認してください';
        end if;
        insert into public.cashbox_entries(entry_type, direction, amount, note, order_id, created_by)
        values ('cash_order', 'in', due, '現金払い注文の受領確認', o.id, p_actor_id);
        update public.orders
        set payment_status = 'completed', cash_confirmed_at = now(), cash_confirmed_by = p_actor_id
        where id = o.id;
      else
        if o.payment_status = 'pending' then
          return jsonb_build_object('ok', true, 'already_done', true);
        end if;
        delete from public.cashbox_entries where order_id = o.id;
        update public.orders
        set payment_status = 'pending', cash_confirmed_at = null, cash_confirmed_by = null
        where id = o.id;
      end if;
      action_name := case when p_reverse then 'cash_order_unconfirmed' else 'cash_order_confirmed' end;
    else
      if o.payment_method <> 'deferred' or coalesce(o.deferred_settlement_method, 'cash') <> 'cash' or o.payment_status <> 'completed' then
        raise exception using errcode = 'P0001', message = '現金回収する後払い注文だけ操作できます';
      end if;
      if not p_reverse then
        if o.settlement_source = 'individual_deferred_order' and o.settled_at is not null then
          return jsonb_build_object('ok', true, 'already_done', true);
        end if;
        if o.settled_at is not null or o.settlement_source is not null or o.settlement_id is not null or u.deferred_balance < due then
          raise exception using errcode = 'P0001', message = '注文は精算済みか、要回収額が更新されています';
        end if;
        insert into public.settlements(user_id, amount, method, period_start, period_end, status, settled_at, settled_by, note)
        values (owner_id, due, 'cash', (o.created_at at time zone 'Asia/Tokyo')::date, (o.created_at at time zone 'Asia/Tokyo')::date, 'completed', now(), p_actor_id, '後払い注文の個別精算')
        returning id into sid;
        insert into public.cashbox_entries(entry_type, direction, amount, note, settlement_id, created_by)
        values ('cash_settlement', 'in', due, '後払い注文の個別精算', sid, p_actor_id);
        update public.users
        set deferred_balance = deferred_balance - due
        where id = owner_id;
        update public.orders
        set settled_at = now(), settlement_source = 'individual_deferred_order', settlement_id = sid
        where id = o.id;
      else
        if o.settlement_source is distinct from 'individual_deferred_order' or o.settled_at is null or o.settlement_id is null then
          raise exception using errcode = 'P0001', message = '個別精算した注文だけ未精算に戻せます';
        end if;
        delete from public.cashbox_entries where settlement_id = o.settlement_id;
        update public.users
        set deferred_balance = deferred_balance + due
        where id = owner_id;
        update public.settlements
        set status = 'pending', settled_at = null, settled_by = null
        where id = o.settlement_id;
        update public.orders
        set settled_at = null, settlement_source = null, settlement_id = null
        where id = o.id;
      end if;
      action_name := case when p_reverse then 'deferred_order_unsettled' else 'deferred_order_settled' end;
    end if;
  end if;

  insert into public.admin_audit_logs(actor_id, action_type, target_type, target_id, summary, metadata)
  values (
    p_actor_id,
    action_name,
    case when p_kind = 'cash_charge' then 'charge_request' else 'order' end,
    p_target_id::text,
    case when p_reverse then '現金受領を未精算に戻しました' else '現金の受領を確認しました' end,
    jsonb_build_object('amount', due, 'user_id', owner_id)
  );
  return jsonb_build_object('ok', true);
end;
$$;

-- Award charge reward points for cash charges settled via aggregate cash collection.
-- Non-cash settlements (e.g. balance) do not award cash-charge bonus points.
create or replace function public.complete_deferred_collection(
  p_user_id uuid,
  p_amount integer,
  p_method text,
  p_period_start date,
  p_period_end date,
  p_actor_id uuid
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  u public.users%rowtype;
  sid uuid;
  v_charge record;
  v_net_reward integer;
  v_reward integer;
  v_total_reward integer := 0;
begin
  if p_actor_id is null or p_amount is null or p_amount <= 0 or p_method not in ('cash', 'balance', 'stripe')
    or p_period_start is null or p_period_end is null or p_period_end < p_period_start then
    raise exception using errcode = '22023', message = '精算内容が不正です';
  end if;
  perform public.lock_user_collection_context(p_user_id);
  select * into u from public.users where id = p_user_id;
  if u.deferred_balance <> p_amount then
    raise exception using errcode = 'P0001', message = '要回収額が更新されています。再読み込みしてください';
  end if;
  if exists(select 1 from public.orders where user_id = p_user_id and payment_status in ('pending', 'completed') and not accounting_ready)
    or exists(select 1 from public.charge_requests where user_id = p_user_id and status = 'approved' and not accounting_ready) then
    raise exception using errcode = 'P0001', message = '注文またはチャージを処理中です。少し待って再読み込みしてください';
  end if;
  if p_method = 'balance' and u.balance < p_amount then
    raise exception using errcode = '22023', message = '残高が不足しています';
  end if;

  insert into public.settlements(user_id, amount, method, period_start, period_end, status, settled_at, settled_by)
  values (p_user_id, p_amount, p_method, p_period_start, p_period_end, 'completed', now(), p_actor_id)
  returning id into sid;

  update public.users
  set deferred_balance = 0,
      balance = balance - case when p_method = 'balance' then p_amount else 0 end
  where id = p_user_id;

  update public.orders
  set settled_at = now(), settlement_source = 'deferred_settlement', settlement_id = sid
  where user_id = p_user_id
    and payment_method = 'deferred'
    and payment_status = 'completed'
    and coalesce(deferred_settlement_method, 'cash') = 'cash'
    and settled_at is null
    and accounting_ready;

  update public.charge_requests
  set settled_at = now(), settlement_source = 'deferred_settlement', settlement_id = sid
  where user_id = p_user_id
    and method = 'cash'
    and status = 'approved'
    and settled_at is null
    and accounting_ready;

  if p_method = 'cash' then
    insert into public.cashbox_entries(entry_type, direction, amount, note, settlement_id, created_by)
    values ('cash_settlement', 'in', p_amount, '後払いの現金精算', sid, p_actor_id);

    for v_charge in
      select id, amount
      from public.charge_requests
      where settlement_id = sid
        and settlement_source = 'deferred_settlement'
      order by id
    loop
      select coalesce(sum(delta), 0)::integer
      into v_net_reward
      from public.point_transactions
      where charge_request_id = v_charge.id
        and reason_type in ('charge_reward', 'charge_refund_reversal');

      if v_net_reward = 0 then
        v_reward := coalesce(public.calculate_charge_reward_points(v_charge.amount), 0);
        if v_reward > 0 then
          perform public.record_point_transaction(
            p_user_id,
            v_reward,
            'charge_reward',
            v_charge.id,
            null,
            concat('チャージ特典 ', v_reward::text, 'pt'),
            p_actor_id,
            null
          );
          v_total_reward := v_total_reward + v_reward;
        end if;
      end if;
    end loop;
  end if;

  insert into public.admin_audit_logs(actor_id, action_type, target_type, target_id, summary, metadata)
  values (
    p_actor_id,
    'settlement_completed',
    'settlement',
    sid::text,
    '後払いの一括精算を完了しました',
    jsonb_build_object('user_id', p_user_id, 'method', p_method, 'amount', p_amount, 'reward_points', v_total_reward)
  );
  return jsonb_build_object('ok', true, 'settlement_id', sid, 'reward_points', v_total_reward);
end;
$$;

-- Reverse net reward points for charges belonging to a reverted aggregate settlement.
create or replace function public.revert_deferred_collection(
  p_settlement_id uuid,
  p_actor_id uuid
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  s public.settlements%rowtype;
  owner_id uuid;
  v_charge record;
  v_net_reward integer;
begin
  if p_actor_id is null then
    raise exception using errcode = '22023', message = '操作内容が不正です';
  end if;
  select user_id into owner_id from public.settlements where id = p_settlement_id;
  if owner_id is null then
    raise exception using errcode = 'P0002', message = '精算記録が見つかりません';
  end if;
  perform public.lock_user_collection_context(owner_id);
  select * into s from public.settlements where id = p_settlement_id for update;
  if not found then
    raise exception using errcode = 'P0002', message = '精算記録が見つかりません';
  end if;
  if s.status <> 'completed' then
    raise exception using errcode = 'P0001', message = 'この精算はすでに変更されています';
  end if;
  if exists(select 1 from public.orders where settlement_id = s.id and settlement_source = 'individual_deferred_order') then
    raise exception using errcode = 'P0001', message = '個別精算は対象の注文から未精算に戻してください';
  end if;

  for v_charge in
    select id
    from public.charge_requests
    where settlement_id = s.id
      and settlement_source = 'deferred_settlement'
    order by id
  loop
    select coalesce(sum(delta), 0)::integer
    into v_net_reward
    from public.point_transactions
    where charge_request_id = v_charge.id
      and reason_type in ('charge_reward', 'charge_refund_reversal');

    if v_net_reward > 0 then
      perform public.record_point_transaction(
        owner_id,
        -v_net_reward,
        'charge_refund_reversal',
        v_charge.id,
        null,
        concat('一括精算取消によるポイント取消 ', v_net_reward::text, 'pt'),
        p_actor_id,
        null
      );
    end if;
  end loop;

  update public.users
  set deferred_balance = deferred_balance + s.amount,
      balance = balance + case when s.method = 'balance' then s.amount else 0 end
  where id = owner_id;
  if s.method = 'cash' then
    delete from public.cashbox_entries where settlement_id = s.id;
  end if;
  update public.charge_requests
  set settled_at = null, settlement_source = null, settlement_id = null
  where settlement_id = s.id and settlement_source = 'deferred_settlement';
  update public.orders
  set settled_at = null, settlement_source = null, settlement_id = null
  where settlement_id = s.id and settlement_source = 'deferred_settlement';
  update public.settlements
  set status = 'pending', settled_at = null, settled_by = null
  where id = s.id;

  insert into public.admin_audit_logs(actor_id, action_type, target_type, target_id, summary, metadata)
  values (
    p_actor_id,
    'settlement_reverted',
    'settlement',
    s.id::text,
    '一括精算を未精算に戻しました',
    jsonb_build_object('user_id', owner_id, 'method', s.method, 'amount', s.amount)
  );
  return jsonb_build_object('ok', true);
end;
$$;

-- Use net awarded reward points (charge_reward + charge_refund_reversal) so prior
-- settlement reversals do not cause double point deductions on refund.
create or replace function public.refund_wallet_charge(
  p_charge_id uuid,
  p_actor_id uuid
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  c public.charge_requests%rowtype;
  owner_id uuid;
  reward integer;
  debt integer;
begin
  if p_actor_id is null then
    raise exception using errcode = '22023', message = '操作内容を確認してください';
  end if;
  select user_id into owner_id from public.charge_requests where id = p_charge_id;
  if owner_id is null then
    raise exception using errcode = 'P0002', message = 'チャージが見つかりません';
  end if;
  perform public.lock_user_collection_context(owner_id);
  select * into c from public.charge_requests where id = p_charge_id;
  if c.status <> 'approved' or not c.accounting_ready then
    raise exception using errcode = 'P0001', message = '処理が完了したチャージだけ返金できます';
  end if;
  debt := case when c.settled_at is null then c.amount else 0 end;
  perform public.adjust_wallet_balances(owner_id, -c.amount, -debt);
  if (c.method = 'cash' and exists(select 1 from public.cashbox_entries where charge_request_id = c.id))
     or (c.method = 'cash' and c.settled_at is not null) then
    insert into public.cashbox_entries(entry_type, direction, amount, note, created_by)
    values ('manual_out', 'out', c.amount, 'チャージ返金: ' || c.id::text, p_actor_id);
  end if;
  select coalesce(sum(delta), 0)::integer
  into reward
  from public.point_transactions
  where charge_request_id = c.id
    and reason_type in ('charge_reward', 'charge_refund_reversal');
  if reward > 0 then
    perform public.record_point_transaction(
      owner_id,
      -reward,
      'charge_refund_reversal',
      c.id,
      null,
      'チャージ返金によるポイント取消',
      p_actor_id,
      null
    );
  end if;
  update public.charge_requests
  set status = 'refunded', note = concat_ws(E'\n', nullif(note, ''), '返金処理済み')
  where id = c.id;
  insert into public.admin_audit_logs(actor_id, action_type, target_type, target_id, summary, metadata)
  values (
    p_actor_id,
    'charge_refunded',
    'charge_request',
    c.id::text,
    'チャージを返金しました',
    jsonb_build_object('user_id', owner_id, 'amount', c.amount, 'deferred_reversal', debt)
  );
  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function
  public.create_immediate_charge(uuid, integer, text, uuid),
  public.record_cash_collection(text, uuid, boolean, uuid),
  public.complete_deferred_collection(uuid, integer, text, date, date, uuid),
  public.revert_deferred_collection(uuid, uuid),
  public.refund_wallet_charge(uuid, uuid)
from public, anon, authenticated;

grant execute on function
  public.create_immediate_charge(uuid, integer, text, uuid),
  public.record_cash_collection(text, uuid, boolean, uuid),
  public.complete_deferred_collection(uuid, integer, text, date, date, uuid),
  public.revert_deferred_collection(uuid, uuid),
  public.refund_wallet_charge(uuid, uuid)
to service_role;

notify pgrst, 'reload schema';
commit;
