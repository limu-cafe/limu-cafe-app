'use client';

import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import { ChevronDown, ChevronRight } from 'lucide-react';

export default function CollectionDisclosure({
  id, name, avatar, kinds, count, amount, href, disabled, children,
}: {
  id: string;
  name: string;
  avatar: ReactNode;
  kinds: string;
  count: number;
  amount: string;
  href?: string;
  disabled: boolean;
  children: ReactNode;
}) {
  // Keep an opened review mounted when folded, including any selected orders.
  const [open, setOpen] = useState<boolean | null>(null);
  const detailsId = `collection-${id}`;
  const rowClass = 'flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-gray-900 focus-visible:bg-gray-900 sm:px-4';
  const summary = <>
    <span className="shrink-0" aria-hidden="true">{avatar}</span>
    <span className="min-w-0 flex-1">
      <span className="block wrap-break-word text-sm font-medium text-white">{name}</span>
      <span className="mt-0.5 block text-xs text-gray-400">{kinds}</span>
    </span>
    <span className="shrink-0 text-xs tabular-nums text-gray-400 sm:text-sm">{count}件</span>
    <span className="shrink-0 font-mono text-sm font-medium text-white">{amount}</span>
  </>;
  return (
    <section aria-label={`${name}の要回収`} className="overflow-hidden rounded-xl border border-gray-800">
      {href ? (
        <Link href={href} prefetch={false} className={rowClass}>
          {summary}
          <ChevronRight size={16} aria-hidden="true" className="shrink-0 text-gray-400" />
        </Link>
      ) : (
        <>
          <button type="button" className={rowClass} aria-expanded={open === true}
            aria-controls={detailsId} disabled={disabled} onClick={() => setOpen(current => !current)}>
            {summary}
            <ChevronDown size={16} aria-hidden="true" className={`shrink-0 text-gray-400 ${open ? 'rotate-180' : ''}`} />
          </button>
          <div id={detailsId} hidden={!open} className="space-y-3 border-t border-gray-800 p-3 sm:p-4">
            {open !== null && children}
          </div>
        </>
      )}
    </section>
  );
}
