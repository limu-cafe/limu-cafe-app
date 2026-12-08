begin;

-- One request ID owns the entire immediate charge transaction (charge_requests,
-- wallet/deferred balance updates, and reward points). Failed attempts roll back
-- completely so the same request ID can be retried safely.
create table public.charge_operations (
  request_id uuid primary key,
  payload jsonb not null,
  result jsonb,
  created_at timestamptz not null default now()
);

alter table public.charge_operations enable row level security;
revoke all on public.charge_operations from public, anon, authenticated;
grant select, insert, update on public.charge_operations to service_role;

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
  v_reward_points integer := 0;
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

  -- Follow the shared orders -> charge_requests -> users lock order before writing.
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

  v_reward_points := coalesce(public.calculate_charge_reward_points(p_amount), 0);

  if v_reward_points > 0 then
    perform public.record_point_transaction(
      p_user_id,
      v_reward_points,
      'charge_reward',
      v_charge_id,
      null,
      concat('チャージ特典 ', v_reward_points::text, 'pt'),
      p_user_id,
      null
    );
  end if;

  v_result := jsonb_build_object(
    'ok', true,
    'charge_request_id', v_charge_id,
    'amount', p_amount,
    'method', p_method,
    'balance', v_balance,
    'deferred_balance', v_deferred,
    'reward_points', v_reward_points
  );

  if p_request_id is not null then
    update public.charge_operations
    set result = v_result
    where request_id = p_request_id;
  end if;

  return v_result;
end;
$$;

revoke all on function public.create_immediate_charge(uuid, integer, text, uuid) from public, anon, authenticated;
grant execute on function public.create_immediate_charge(uuid, integer, text, uuid) to service_role;

notify pgrst, 'reload schema';
commit;
