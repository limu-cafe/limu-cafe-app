# 作業A（増本）まとめ：チャージ特典ポイントを精算時に付与（課題1）

- **ブランチ名**：`masumoto/charge-reward-on-settlement`
- **ベースブランチ**：`masumoto/atomic-charge-idempotency`（**必ず `masumoto/atomic-charge-idempotency` を先に `debug` へマージした後**に、`debug` 宛てPR・マージする順番）
- **担当課題**：課題1（チャージ特典ポイントを申請時ではなく、管理画面で精算の現金を受け取った時点で付与する）

---

## 変更したファイルと内容

### 1. DBマイグレーション
- `supabase/migrations/20261208141000_charge_reward_on_settlement.sql`
  - `public.create_immediate_charge(...)`
    - 申請時の `calculate_charge_reward_points` / `record_point_transaction` を削除し、`reward_points: 0` を返すように変更
  - `public.record_cash_collection(...)`（個別精算・未精算戻し）
    - `p_kind = 'cash_charge'` かつ `p_reverse = false`（現金受領確定）のとき、当該チャージの純付与ポイント（`charge_reward` + `charge_refund_reversal` の合計）が `0` なら `calculate_charge_reward_points(c.amount)` で特典ポイントを付与（移行前の既付与チャージへの二重付与を防止）
    - `p_kind = 'cash_charge'` かつ `p_reverse = true`（未精算に戻す）のとき、純付与ポイントが正なら `charge_refund_reversal` で差し戻し（既にポイント消費済みで残高不足の場合はエラーでロールバック）
  - `public.complete_deferred_collection(...)`（一括精算）
    - `p_method = 'cash'`（現金精算）のときのみ、今回一括精算で確定した各現金チャージのうち純付与ポイントが `0` のものに対して特典ポイントを付与（残高精算 `p_method = 'balance'` でのポイント増殖を防止）
  - `public.revert_deferred_collection(...)`（一括精算の取り消し）
    - 対象の一括精算に含まれていた各チャージの純付与ポイントを `charge_refund_reversal` で差し戻し
  - `public.refund_wallet_charge(...)`（チャージの返金）
    - 差し戻しポイントの計算を `reason_type = 'charge_reward'` の合計から `reason_type in ('charge_reward', 'charge_refund_reversal')` の**純額**へ修正（未精算戻し→返金 や 再精算→返金 で二重にポイントが引かれるバグを防止）
  - 更新した全5関数について `security invoker`・`set search_path = ''`・`service_role` 限定権限・`notify pgrst, 'reload schema';` を設定

### 2. API・共通処理
- `app/api/admin/charge/[id]/[action]/route.ts`
  - 旧承認待ちチャージの `approve` 経路（`TransactionsClient.tsx` から呼び出しが残っている経路）から、承認時の特典ポイント付与を削除（現金受領・精算時に付与されるよう統一）
- `lib/payment-api.ts`
  - `paymentViews` に `'/admin/points'` を追加（精算時にポイントが増減するため、管理画面のポイント一覧も再検証対象に含める）

### 3. テスト
- `scripts/tests/charge-reward-settlement-db.test.cjs`（新規）
  - 旧承認APIが `record_point_transaction` を呼ばないことを検証
  - PostgreSQL（PGlite）DBテスト：
    - 申請時にポイントが付かないこと
    - 個別現金精算で1回だけ付与され、冪等再呼び出しで二重付与されないこと
    - 未精算戻しでポイントが差し戻され、ポイント使用済みで不足している場合はロールバックされること
    - 未精算戻し → 再精算 → 返金で、ちょうど1回分だけ差し戻されること
    - 未精算チャージを返金してもポイントが減らないこと
    - 一括現金精算（`cash`）で対象チャージ分が付与され、取消（`revert_deferred_collection`）で差し戻されること
    - 残高による一括精算（`balance`）では特典ポイントが付与されないこと
    - 移行前の申請時付与済みチャージを精算しても二重付与されないこと
    - 更新した全DB関数の `security invoker` / `search_path = ""` / `service_role` 限定権限
- `scripts/tests/authorization-security.test.cjs`
  - チャージ申請時にポイントが付かなくなった新仕様に合わせて、正常系テストの残高・ポイント期待値を更新
- `scripts/tests/charge-atomic-db.test.cjs`
  - 申請時 `reward_points: 0` に合わせて期待値および途中失敗ロールバックテスト（`charge_operations` 最終更新時の失敗で全ロールバック）を更新

---

## 他担当との依存・連携メモ

### 先行必須（増本自身のブランチ）
- **`masumoto/atomic-charge-idempotency`** が先に `debug` へマージされている必要があります（このブランチは `create_immediate_charge` の定義を上書きしているため）。

### Bさん（shoyoさん：注文と購入画面）との連携
- **このブランチ自体にBさん待ちの依存はありません**。
- **BさんのPRマージ後に残る作業Aのタスク**：
  1. **チャージの上限（課題1・4：1万円）**：Bさんの `feat/deferred-limit-check`（`public.check_deferred_limit(p_user_id, p_amount)`）が `debug` にマージされた後、新しいマイグレーションで `create_immediate_charge` から `perform public.check_deferred_limit(p_user_id, p_amount);` を呼ぶ処理とテストを追加する。
  2. **チャージ画面の `request_id`（課題5のUI側）**：Bさんの `feat/charge-screen-limit`（`app/charge/page.tsx` の改修）が `debug` にマージされた後、`app/charge/page.tsx` に `lib/charge.ts` の `ChargeSubmission` を組み込む。
     - ※`app/charge/page.tsx` は `if (payload.reward_points > 0)` のときだけ特典トーストを出す実装のため、今回の変更で `reward_points: 0` を返しても画面を壊しません。

### 管理担当の方の確認待ち
- 「チャージ特典ポイントの意図」は管理担当の方へ確認中です。もし回答の結果「申請時のまま」に戻すことになった場合は、**`masumoto/atomic-charge-idempotency` だけマージし、このブランチ（`masumoto/charge-reward-on-settlement`）は取り込まない**ことで綺麗に切り離せる構成になっています。

### マイグレーション・PR前チェック
- マージ前に他メンバーのマイグレーション日時（現在 `20261208141000`）と前後しないか声をかけ合ってください。
- PR前に `npm run verify`（型検査・テスト・ビルド）の通過を確認してください。
