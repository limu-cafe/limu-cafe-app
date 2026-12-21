import type { Product } from '@/lib/domain/product';

const statusColors = {
  販売中: 'border-emerald-400/25 bg-emerald-400/10 text-emerald-300',
  要補充: 'border-amber-400/25 bg-amber-400/10 text-amber-300',
  売り切れ: 'border-red-400/25 bg-red-400/10 text-red-300',
  非表示: 'border-slate-400/25 bg-slate-400/10 text-slate-300',
  在庫管理なし: 'border-sky-400/25 bg-sky-400/10 text-sky-300',
} satisfies Record<Product['status'], string>;

export default function ProductStatusBadge({ status }: { status: Product['status'] }) {
  return (
    <span className={`inline-flex whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium leading-tight ${statusColors[status]}`}>
      {status}
    </span>
  );
}
