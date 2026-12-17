import { requireAdminPage } from '@/lib/admin-page-session';
import { createAdminClient } from '@/lib/supabase/server';
import type { StocktakeItem } from '@/lib/stocktake';
import InventoryClient from './InventoryClient';

export const dynamic = 'force-dynamic';

type CountStats = Record<string, { last_counted_at: string; times: number }>;

export default async function AdminStockPage() {
  await requireAdminPage();
  const db = createAdminClient();
  const [items, stats] = await Promise.all([
    db.from('items').select('id, name, is_available')
      .or('is_unlimited_stock.is.null,is_unlimited_stock.eq.false')
      .order('name').order('id'),
    db.rpc('read_stocktake_item_stats'),
  ]);
  if (items.error) throw items.error;
  // Before the migration is applied, list by name without the last count.
  if (stats.error && !['PGRST202', '42883'].includes(stats.error.code)) throw stats.error;
  const counted = (stats.data ?? {}) as CountStats;
  // Often counted products come first; the sort keeps name order among equals.
  const listed = (items.data ?? []) as Omit<StocktakeItem, 'last_counted_at'>[];
  return <InventoryClient items={listed
    .map(item => ({ ...item, last_counted_at: counted[item.id]?.last_counted_at ?? null }))
    .sort((a, b) => (counted[b.id]?.times ?? 0) - (counted[a.id]?.times ?? 0))}/>;
}
