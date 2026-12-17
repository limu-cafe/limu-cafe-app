# 作業A（増本）まとめ：チャージの上限チェック（課題1・4）

- **ブランチ名**：`masumoto/charge-deferred-limit`
- **ベースブランチ**：`masumoto/charge-reward-on-settlement`（`masumoto/atomic-charge-idempotency` → `masumoto/charge-reward-on-settlement` の順に `debug` へマージした後にPR・マージ）
- **担当課題**：課題1・4（未精算の合計が1万円を超えるチャージをエラーにする）

---

## 変更したファイルと内容

### 1. DBマイグレーション
- `supabase/migrations/20261217160000_charge_deferred_limit.sql`
  - `public.create_immediate_charge(p_user_id, p_amount, p_method, p_request_id)` を更新
  - 既存のロック取得（`public.lock_user_collection_context` / `app_private.lock_active_member`）直後に、Bさんが `20261217043500_deferred_limit_check.sql` で追加したロック不要版チェック `app_private.assert_deferred_limit_locked(p_user_id, p_amount)` を呼び出す（`checkout_order` と同じ二重ロック回避設計）
  - 未精算の後払い残高（チャージ＋後払い注文の合計）＋今回のチャージ額が上限（10,000円）を超える場合、`LM001`（`detail` に `{ limit, current, requested, remaining }`）で拒否し、トランザクション全体をロールバック
  - 既に完了済みの `p_request_id` の再送（リプレイ）は上限チェックの前に結果を返すため、上限ちょうどまでチャージした直後の再試行でも `LM001` にならず1回目の結果を返す
  - `security invoker`・`set search_path = ''`・`service_role` 限定権限・`notify pgrst, 'reload schema';` を維持

### 2. API
- `app/api/charge/route.ts`
  - `LM001` エラー時に `lib/deferred-limit.ts` の `parseDeferredLimitDetail(error.details)` を用いて、`409` と `{ error, code: 'deferred_limit_exceeded', limit, remaining }` を返すように対応（`app/api/orders/route.ts` と同じ契約にし、Bさん改修済みの `app/charge/page.tsx` の日英メッセージ・残枠再取得と連動）

### 3. テスト
- `scripts/tests/charge-deferred-limit-db.test.cjs`（新規）
  - `POST /api/charge` が `LM001` を `409` + `{ code: 'deferred_limit_exceeded', limit, remaining }` で返すこと（`details` 欠損時のフォールバック含む）
  - PostgreSQL（PGlite）DBテスト：
    - ちょうど10,000円は通り、1円超過（10,001円／残高9,000円+1,001円／上限到達時の追加チャージ）は `LM001` で拒否され、`users`・`charge_requests`・`charge_operations` に何も残らないこと
    - 後払い注文（`checkout_order`）とチャージが同じ10,000円枠を共有し、精算すると再びチャージできること
    - 上限ちょうどまでチャージした同一 `request_id` の再送が `replayed: true` で返ること
    - `deferred_balance_limit()` の変更に追従すること、および `security invoker` / `search_path = ""` / `service_role` 限定権限

---

## マージ前チェック
- `masumoto/atomic-charge-idempotency` および `masumoto/charge-reward-on-settlement` が `debug` にマージされた後にPRを出してください（もし特典ポイント仕様を申請時のまま維持する場合は、`create_immediate_charge` の `reward_points` 部分を `atomic-charge-idempotency` 版に合わせます）。
- マイグレーション日時（現在 `20261217160000`）が他のPRと前後しないか確認してください。
- GitHub Actions の CI（`npm run verify`）の通過を確認してください。
