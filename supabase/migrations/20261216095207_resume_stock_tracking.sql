-- Turning unlimited stock off needs the stock that is on the shelf now. The flag,
-- the stock, its history and the other edits of the same save commit together.
begin;

create function public.resume_stock_tracking(
  p_item_id uuid, p_stock integer, p_patch jsonb, p_expected_updated_at timestamptz, p_actor_id uuid
)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  v_item public.items%rowtype;
  v_next public.items%rowtype;
begin
  perform 1 from public.users where id = p_actor_id and is_active and is_approved for key share;
  if not found then
    raise exception '管理者のログインを確認してください' using errcode = '42501';
  end if;
  if p_item_id is null or p_stock is null or p_stock < 0 or jsonb_typeof(p_patch) is distinct from 'object'
    or p_patch - array['name', 'english_name', 'description', 'price', 'category_id',
      'stock_alert_threshold', 'image_url', 'is_available'] <> '{}'::jsonb then
    raise exception '今の在庫数を0以上の整数で入力してください' using errcode = '22023';
  end if;

  select * into v_item from public.items where id = p_item_id for update;
  if not found then
    raise exception '商品が見つかりません' using errcode = 'P0002';
  end if;
  -- A second submission stops here, so the stock is recorded once.
  if not coalesce(v_item.is_unlimited_stock, false) then
    raise exception 'すでに在庫を管理しています。再読み込みして確認してください' using errcode = 'P0001';
  end if;
  if p_expected_updated_at is not null and v_item.updated_at is distinct from p_expected_updated_at then
    raise exception '商品が更新されています。再読み込みして確認してください' using errcode = 'P0001';
  end if;

  v_next := jsonb_populate_record(v_item, p_patch);
  update public.items set
    name = v_next.name, english_name = v_next.english_name, description = v_next.description,
    price = v_next.price, category_id = v_next.category_id,
    stock_alert_threshold = v_next.stock_alert_threshold, image_url = v_next.image_url,
    is_available = v_next.is_available, is_unlimited_stock = false, stock = p_stock, updated_at = now()
  where id = p_item_id returning * into v_next;

  if p_stock <> v_item.stock then
    insert into public.stock_history(item_id, change_amount, reason, note, created_by)
    values (p_item_id, p_stock - v_item.stock, 'adjustment', '在庫管理の再開', p_actor_id);
  end if;
  insert into public.admin_audit_logs(actor_id, action_type, target_type, target_id, summary, metadata)
  values (p_actor_id, 'stock_tracking_resumed', 'item', p_item_id::text, v_next.name || 'の在庫管理を再開',
    jsonb_build_object('stock_before', v_item.stock, 'stock_after', p_stock));
  return jsonb_build_object('ok', true, 'item', to_jsonb(v_next));
end
$$;
revoke all on function public.resume_stock_tracking(uuid, integer, jsonb, timestamptz, uuid) from public, anon, authenticated;
grant execute on function public.resume_stock_tracking(uuid, integer, jsonb, timestamptz, uuid) to service_role;

notify pgrst, 'reload schema';
commit;
