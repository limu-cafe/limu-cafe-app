# 作業A（増本）まとめ：チャージ処理の一本化と二重送信対策（課題2・5のDB/API分）

- **ブランチ名**：`masumoto/atomic-charge-idempotency`
- **ベースブランチ**：`debug`（他担当のマージを待たずに単独で `debug` 宛てPR・マージ可能）
- **担当課題**：
  - 課題2：チャージの記録・残高更新・後払い残高更新を1つのDB関数（1トランザクション）に一本化
  - 課題5（チャージのDB/API分）：再試行ID（`request_id`）による二重送信対策

---

## 変更したファイルと内容

### 1. DBマイグレーション
- `supabase/migrations/20261208140000_atomic_charge_idempotency.sql`
  - `public.charge_operations(request_id uuid primary key, payload jsonb not null, result jsonb, created_at timestamptz)` テーブルを新設（入荷の `stock_restock_operations`・注文の `checkout_operations` と同じ方式、RLS有効・`service_role` 限定）
  - `public.create_immediate_charge(p_user_id uuid, p_amount integer, p_method text, p_request_id uuid default null)` を新設（`security invoker`, `set search_path = ''`, `service_role` 限定）
    - `p_request_id` が指定されている場合：同じIDが再送されたら1回目の結果を `replayed: true` 付きで返し二重登録しない。同じIDで金額・方法・利用者が異なる場合は `22023` エラーで拒否
    - `p_request_id` が `null` の場合：既存クライアント互換のため通常通り1回実行（Bさんの画面改修後に `app/charge/page.tsx` から必ず送る形にする）
    - 共通ロック順 `public.lock_user_collection_context(p_user_id)` とメンバーシップ検証 `app_private.lock_active_member(p_user_id)` を実行
    - `charge_requests` 登録（最初から `accounting_ready = true`）・`apply_immediate_charge_to_deferred` 呼び出し・特典ポイント付与を **1トランザクション** で実行（途中で失敗したら全変更と `charge_operations` がロールバックされ何も残らない）
    - ※このPRでは現行仕様（申請時の特典ポイント付与）を壊さないよう1トランザクション内に統合しており、精算時付与への切り替えは次のブランチ `masumoto/charge-reward-on-settlement`（課題1）で行います

### 2. 共通バリデーション・送信ヘルパー
- `lib/charge.ts`
  - `parseChargeInput(body)`：`amount`（100〜2147483647の安全整数）、`method`（`'cash' | 'stripe'`）、任意の `request_id`（UUID形式）を検証
  - `ChargeSubmission` クラス：通信不達・再試行時に同じ `request_id` を維持し、内容変更や完了後に新しいIDを発行するヘルパー（入荷の `RestockSubmission` と同設計。Bさんの画面改修マージ後に `app/charge/page.tsx` で使用予定）

### 3. API
- `app/api/charge/route.ts`
  - 多段階の書き込み（`charge_requests` insert → 失敗時 delete → 残高更新 → ポイント記録 → `accounting_ready` update）をすべて撤去
  - `parseChargeInput` で検証後、`create_immediate_charge` RPC を1回呼ぶだけに整理
  - DBエラーコードを適切なHTTPステータスにマッピング（`22023`/`22003`/`23514` → `400`, `42501` → `403`, `P0002` → `404`, `P0001`/`LM001` → `409`, `PGRST202` 等 → `503`）
  - ※将来のBさん `check_deferred_limit` が投げる `LM001` も `409` として扱えるように先行対応済み

### 4. テスト
- `scripts/tests/charge-atomic-db.test.cjs`
  - 入力検証・`ChargeSubmission` の単体テスト
  - `POST /api/charge` のAPIテスト（認証拒否、不正入力でDB未呼出、クライアント偽装 `user_id` 無視、各種DBエラーコードのマッピング）
  - PostgreSQL（PGlite）DBテスト：
    - 同一 `request_id` 再送で二重チャージされず1回目の結果が返ること
    - 同一 `request_id` で金額・利用者を改変すると `22023` で拒否されること
    - 途中失敗（ポイント記録失敗・残高更新失敗）時に `charge_requests`・`users` 残高・`charge_operations` のすべてがロールバックされ何も残らず、同IDで再試行できること
    - `anon` / `authenticated` からの直接実行拒否、非アクティブ利用者の拒否、`request_id = null` の互換動作

---

## 他担当との依存・連携メモ（Bさん待ちの残り作業）

このブランチ自体はBさんを待たずに単独で `debug` にマージできますが、**作業Aの残りの2点**はBさん（shoyoさん）のPRが `debug` にマージされた後に別PRでつなぎます。

### 1. チャージの上限（課題1・4：未精算合計1万円）
- **必要なBさんのPR**：`feat/deferred-limit-check`（`supabase/migrations/20261115165500_deferred_limit_check.sql`）
  - ここで定義される `public.check_deferred_limit(p_user_id uuid, p_amount integer)` が `debug` に入る必要があります。
- **マージ後に増本側で行うこと**：
  - 新しいマイグレーションで `public.create_immediate_charge` を更新し、`lock_user_collection_context` / `lock_active_member` の直後に `perform public.check_deferred_limit(p_user_id, p_amount);` を1行追加する（上限超過時は `LM001` が返り、`app/api/charge/route.ts` が `409`＋エラーメッセージを返す）
  - 上限ちょうど・超過時のテストを追加する

### 2. チャージ画面の二重送信対策（課題5のUI側）
- **必要なBさんのPR**：`feat/charge-screen-limit`（`app/charge/page.tsx` の残額枠表示・Stripe「準備中」削除）
  - 着手ガイドの約束（見た目の変更はB、送信部分の `request_id` 付与はBの後にA）に従い、このブランチでは `app/charge/page.tsx` を触っていません。
- **マージ後に増本側で行うこと**：
  - `app/charge/page.tsx` で `lib/charge.ts` の `ChargeSubmission` を使い、`POST /api/charge` のボディに `request_id` を付けて送信し、成功時に `complete` を呼ぶ数行を足す

### マイグレーション・PR前チェック
- マージ前に他メンバーのマイグレーション日時（現在 `20261208140000`）と前後しないか声をかけ合ってください。
- PR前に `npm run verify`（型検査・テスト・ビルド）の通過を確認してください。
