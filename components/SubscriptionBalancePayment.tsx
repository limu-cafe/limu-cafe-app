'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import toast from 'react-hot-toast';
import RecordDialog from '@/components/admin/RecordDialog';
import type { SubscriptionPayment } from '@/types';

type PaymentResult = Pick<SubscriptionPayment, 'payment_method' | 'payment_status' | 'balance_used' | 'cash_due_amount'>;

export default function SubscriptionBalancePayment({
  paymentId, title, period, amount, balance, admin, disabled, locale = 'ja', onBusyChange, onPaid, onConflict,
}: {
  paymentId: string;
  title: string;
  period: string;
  amount: number;
  balance: number;
  admin?: { memberName: string };
  disabled?: boolean;
  locale?: 'ja' | 'en';
  onBusyChange?: (busy: boolean) => void;
  onPaid?: (payment: PaymentResult) => void;
  onConflict?: () => void;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [consent, setConsent] = useState(false);
  const [pending, setPending] = useState(false);
  const [paid, setPaid] = useState(false);
  const submitting = useRef(false);
  const enough = balance >= amount;
  const yen = (value: number) => `¥${value.toLocaleString(locale === 'en' ? 'en-US' : 'ja-JP')}`;
  const label = locale === 'en' ? 'Pay with balance' : admin ? '残高から精算' : '残高で支払う';
  const closeLabel = locale === 'en' ? 'Close payment confirmation' : '支払い確認を閉じる';
  const textTone = admin ? 'text-gray-300' : 'text-espresso-600';

  async function pay() {
    if (submitting.current || disabled || !enough || (admin && (!consent || !reason.trim()))) return;
    submitting.current = true;
    setPending(true);
    onBusyChange?.(true);
    try {
      const endpoint = admin ? '/api/admin/subscription-payments' : '/api/subscription-payments';
      const response = await fetch(`${endpoint}/${paymentId}/balance-payment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expected_amount: amount,
          expected_balance: balance,
          confirm_unpaid: true,
          ...(admin ? { confirm_consent: consent, reason: reason.trim() } : {}),
        }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.ok) {
        if (response.status === 409) {
          setOpen(false);
          onConflict?.();
          router.refresh();
        }
        throw new Error(result?.error ?? (locale === 'en' ? 'Could not confirm payment' : '支払い結果を確認できませんでした'));
      }
      setPaid(true);
      setOpen(false);
      onPaid?.(result);
      toast.success(locale === 'en' ? 'Paid with balance' : '残高で支払いました');
      router.refresh();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      submitting.current = false;
      setPending(false);
      onBusyChange?.(false);
    }
  }

  if (paid) return null;
  return (
    <>
      <button
        type="button"
        disabled={disabled}
        onClick={() => { setReason(''); setConsent(false); setOpen(true); }}
        className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition disabled:opacity-50 ${admin ? 'border-sky-800 text-sky-200 hover:bg-sky-950' : 'border-matcha/30 text-matcha-dark hover:bg-matcha/10'}`}
      >
        {label}
      </button>
      {open && (
        <RecordDialog title={label} closeLabel={closeLabel} busy={pending} light={!admin} onClose={() => setOpen(false)}>
          <div className="space-y-4">
            <div>
              <p className="font-semibold">{title}</p>
              <p className={`text-sm ${textTone}`}>{admin && `${admin.memberName} · `}{period}</p>
            </div>
            <dl className="grid grid-cols-[1fr_auto] gap-x-5 gap-y-2 text-sm">
              <dt className={textTone}>{locale === 'en' ? 'Amount due' : '未精算額'}</dt>
              <dd className="text-right font-semibold tabular-nums">{yen(amount)}</dd>
              <dt className={textTone}>{locale === 'en' ? 'Current balance' : '現在の残高'}</dt>
              <dd className="text-right tabular-nums">{yen(balance)}</dd>
              {enough && <>
                <dt className={textTone}>{locale === 'en' ? 'Balance after payment' : '支払い後の残高'}</dt>
                <dd className="text-right tabular-nums">{yen(balance - amount)}</dd>
              </>}
            </dl>
            {!enough ? (
              <div className={`flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm ${admin ? 'bg-amber-950/50 text-amber-200' : 'bg-amber-cafe/10 text-espresso'}`}>
                <p>{locale === 'en' ? `${yen(amount - balance)} short` : `残高が${yen(amount - balance)}不足しています`}</p>
                {!admin && <Link href="/charge" className="font-medium text-matcha-dark underline underline-offset-2">{locale === 'en' ? 'Top up' : 'チャージ'}</Link>}
              </div>
            ) : admin ? (
              <div className="space-y-3 text-sm">
                <label className="block">
                  <span className={textTone}>精算理由</span>
                  <input type="text" value={reason} maxLength={300} disabled={pending}
                    onChange={(event) => setReason(event.target.value)}
                    className="mt-1 w-full rounded-lg border border-gray-700 bg-gray-950 px-3 py-2" />
                </label>
                <label className="flex items-start gap-2 text-gray-300">
                  <input type="checkbox" checked={consent} disabled={pending} onChange={(event) => setConsent(event.target.checked)} className="mt-1" />
                  本人の同意を得て、現金を受け取っていないことを確認しました
                </label>
              </div>
            ) : (
              <p className={`text-sm ${textTone}`}>{locale === 'en' ? 'Confirm only if you have not paid this bill in cash.' : 'この請求をまだ現金で支払っていない場合に確定してください。'}</p>
            )}
            <button type="button" onClick={pay}
              disabled={pending || disabled || !enough || Boolean(admin && (!consent || !reason.trim()))}
              className={`w-full rounded-xl px-4 py-2.5 text-sm font-semibold disabled:opacity-40 ${admin ? 'bg-white text-gray-950' : 'btn-primary'}`}>
              {pending
                ? (locale === 'en' ? 'Processing…' : '処理中…')
                : locale === 'en' ? `Pay ${yen(amount)}` : `${yen(amount)}を${admin ? '精算する' : '支払う'}`}
            </button>
          </div>
        </RecordDialog>
      )}
    </>
  );
}
