# LIMU喫茶

研究室向け購買アプリ（Next.js 15 App Router + Supabase + Slack）。お金と在庫を扱うので、二重に反映しない・途中で止まっても壊れないことを最優先にする。

## コマンド
- `npm run verify`: 型検査・テスト・ビルド。PRの前に必ず通す
- テストの個別実行: `node --test scripts/tests/ファイル名.test.cjs`。DBテストは devDependencies の PGlite で動き、skip されない（`PGLITE_MODULE` は別の PGlite に差し替える時だけ指定する）

## このリポジトリの決まり
- DBの変更は `supabase/migrations/YYYYMMDDHHMMSS_名前.sql` で追加する。既存のマイグレーションは書き換えない
- お金・在庫・ポイントを動かす処理は、1つのDB関数（RPC）で1トランザクションにする。APIから複数回に分けて書き込まない。お手本は `record_purchase_v2`、`record_stock_receipt`、`record_stocktake`
- そのDB関数は `security invoker set search_path = ''`。再試行ID（`p_request_id`）か状態の確認で二重登録を防ぎ、行ロックは id 順、操作者を `admin_audit_logs` に記録する。execute は `public, anon, authenticated` から revoke し、`service_role` だけに grant する
- 在庫を増減したら必ず `stock_history` に残す（`reason`: restock / purchase / adjustment / discard）
- 管理者APIは `requireAdminSession()`、利用者APIは `requireMemberSession()` で認証する。管理者向けのお金・在庫のRPCを呼ぶAPIは `runAdminPayment()`（`lib/payment-api.ts`）を通す。操作者IDはセッションから取り、リクエスト本文の値は使わない
- 数字入力の解釈は `lib/numeric-input.ts` の `readIntegerInput()`（全角や「1,000」も受け付ける）。送信ボタンは二重送信を防ぎ、再試行は同じ request_id を使う（`lib/restock.ts` の `RestockSubmission`）
- 画面の文言とエラーは日本語。利用者画面は英語表示もある（`useUserLocale`）ので両方直す
- DB関数を足したら、二重送信で1回分だけ反映、失敗時に何も変わらない、anon/authenticated が実行できない、の3点をテストする

## 作業の作法
- `debug` から作業ブランチを切り、`debug` 宛てにPR。承認のレビューは必須ではなく、自分でマージしてよい（CI が赤いものはマージしない）。`main` への反映は三好さんが行う
- 頼まれていないコミットやpushはしない
- 1PR=1目的。他の担当のファイルを変える時は先に本人へ伝える
- PR本文に、変更内容と理由、追加したマイグレーション、確認したこと、確認できていないことを書く

## 触らないもの
- 本番環境（Vercel `limucafe-app`、本番Supabase、本番Slack App）とそのキー
- `.env`、キー、トークンのコミット
- Slackなど外部への無断の送信

## 落とし穴
- マイグレーション日時は3人で前後しやすい。足す前に最新の debug を取り込み、声をかける
- 管理画面に機能を足したら `docs/admin-ui-function-map.md` に追記する
