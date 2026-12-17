# 作業A（増本）まとめ：チャージ画面の再試行ID付与（課題5・UI側）

- **ブランチ名**：`masumoto/charge-screen-idempotency`
- **ベースブランチ**：`masumoto/charge-deferred-limit`（`masumoto/atomic-charge-idempotency` で追加した `lib/charge.ts` の `ChargeSubmission` と `create_immediate_charge` の `p_request_id` を利用）
- **担当課題**：課題5（チャージ画面の二重送信対策：送信に再試行ID `request_id` を付ける）

---

## 変更したファイルと内容

### 1. チャージ画面
- `app/charge/page.tsx`
  - `lib/charge.ts` の `ChargeSubmission` を保持し、`POST /api/charge` 送信時に `request_id` を付与
  - 送信中（`loading === true`）の二重実行をガード
  - 通信エラーや `5xx`（成否不明）およびレスポンス破損（`!payload?.ok`）のときは `request_id` を保持したままにし、再試行しても1回分しか登録されないようにする
  - 明確な `4xx` 拒否（上限超過 `409` 等）または成功（`200` + `payload.ok`）時のみ `submission.complete(input)` でIDをクリアする
  - Bさん（`feat/charge-screen-limit`）で実装された残枠表示・`409` 上限超過ハンドリング・英語/日本語表示はそのまま維持

### 2. テスト
- `scripts/tests/checkout-screen.test.cjs`
  - `app/charge/page.tsx` のテストを、`ChargeSubmission` による `request_id` 付与とクリア条件の検証に更新

---

## マージ前チェック
- `masumoto/atomic-charge-idempotency` 以降のブランチを順番に `debug` へマージしてください。
- GitHub Actions の CI（`npm run verify`）の通過を確認してください。
