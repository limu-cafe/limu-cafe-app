# LIMU喫茶

研究室メンバー向けのオンライン購買アプリです。  
商品購入、残高管理、後払い管理、要望投稿、旧システムデータ引き継ぎ、管理者向け運用画面をひとつにまとめています。

アプリURL
- 本番: [https://limucafe-app.vercel.app/](https://limucafe-app.vercel.app/)

---

## 現在のシステム概要

このアプリでできること
- 商品購入
- 前払い残高の利用
- 後払い残高の管理
- チャージ申請
- 商品要望の投稿、賛成、コメント
- 旧システムデータの引き継ぎ申請
- 管理者による在庫、注文、返金、金庫、精算、ユーザー承認の管理

現在の運用メモ
- ログインは Slack OAuth を利用
- ユーザー画面は日本語 / 英語切り替えに対応
- クレジットカード決済は使っていません。利用者の画面の選択肢は外してあり、DB の区分 `stripe` と、管理画面などの表示だけが残っています
- Slack 通知は `SLACK_WEBHOOK_ADMIN` と Bot DM を利用
- 返金、要望、旧データ引き継ぎ、精算通知まで管理画面と Slack を連携

---

## 技術スタック

| 役割 | サービス |
|---|---|
| フロント・バックエンド | Next.js 15 (App Router) |
| データベース・認証 | Supabase (PostgreSQL / Auth) |
| ログイン | Slack OAuth |
| 通知 | Slack Webhook / Slack Bot |
| ホスティング | Vercel |
| 価格監視 | Keepa API |

---

## リポジトリ運用

現在の運用方針
- `main`: 本番用
- `debug`: デバッグ用
- その他のブランチ: 作業用

基本フロー
1. `debug` を最新にして、`debug` から作業ブランチを切る
2. ローカルで編集し、作業ブランチへ commit する
3. push する前にローカルで `npm run verify` を実行する
4. GitHub に push する（push すると CI が自動で走る。詳しくは「3. 開発の進め方」の CI）
5. Vercel Preview で確認する
6. 問題なければ `debug` 宛ての PR を出す。承認のレビューは必須ではなく、自分でマージしてよい。CI が赤いものはマージしない
7. デバッグ環境（`limucafe-app-debug`）で確認できた変更を、`debug` → `main` の PR で本番へ反映する（三好さんが行う）

補足
- `main` は branch protection で保護する前提
- 公開リポジトリなので、外部の人は fork + PR で提案可能
- 最終確認者は `CODEOWNERS` で管理する

---

## 本番 / デバッグ環境の分け方

このプロジェクトは、本番とデバッグで外部サービスを分けて運用します。

| 用途 | Git branch | Vercel project | Supabase | Slack App / Workspace |
|---|---|---|---|---|
| 本番 | `main` | `limucafe-app` | 本番用 | 本番用 |
| デバッグ | `debug` | `limucafe-app-debug` | デバッグ用 | デバッグ用 |

大事な考え方
- 本番とデバッグで Supabase を分ける
- 本番とデバッグで Slack App も分ける
- 本番とデバッグで `APP_BASE_URL` を分ける
- 本番とデバッグで `ALLOWED_SLACK_WORKSPACE_ID` を分ける

理由
- Slack App の `Interactivity Request URL` は 1 本しか設定できない
- 本番通知とデバッグ通知を混ぜないため
- 本番データを触りながらデバッグしないため

---

## 必要な外部サービス

セットアップ時に必要なもの
- GitHub repository
- Vercel projects
- Supabase projects
- Slack Apps

推奨構成
- GitHub repository: `limu-cafe/limu-cafe-app`
- Vercel projects:
  - `limucafe-app`
  - `limucafe-app-debug`
- Supabase projects:
  - 本番用 1 つ
  - デバッグ用 1 つ
- Slack Apps:
  - 本番用 1 つ
  - デバッグ用 1 つ

---

## ローカル開発セットアップ

### 0. Node.js のバージョン

- Node.js 22 以上を使ってください。`npm test` の `node --test scripts/tests/*.test.cjs` は、Windows ではシェルが `*` を展開しないため、`node --test` 自身が glob を展開する Node 21 以上でないと動きません
- CI は `.nvmrc` に書いたバージョン（24）で動きます。手元も同じ 24 にそろえるのがおすすめです（nvm なら `nvm use`）
- Vercel でビルドに使う Node のバージョンは、Vercel のプロジェクト設定で決めます。`package.json` に `engines` は書いていません。`engines` を足すと Vercel のプロジェクト設定より優先され、本番のビルドの Node が変わります。足すときは Vercel の設定を確かめてから、1つのメジャー（例 `"24.x"`）で書いてください

### 1. clone

```bash
git clone https://github.com/limu-cafe/limu-cafe-app.git
cd limu-cafe-app
npm install
```

### 2. 環境変数ファイル

秘密情報はリポジトリ内に置かず、外部ファイルで管理します。

推奨ファイル
- デバッグ用: `~/.config/limu-cafe/env`
- 本番用: `~/.config/limu-cafe/prod-env`

必要な変数

```bash
NEXT_PUBLIC_SUPABASE_URL=
NEXT_PUBLIC_SUPABASE_ANON_KEY=
SUPABASE_SERVICE_ROLE_KEY=
APP_BASE_URL=

SLACK_WEBHOOK_ADMIN=
SLACK_BOT_TOKEN=
SLACK_SIGNING_SECRET=
SLACK_REQUESTS_CHANNEL_ID=
ALLOWED_SLACK_WORKSPACE_ID=

ADMIN_PASSWORD=
CRON_SECRET=
KEEPA_API_KEY=
```

補足
- 実運用で最低限必要なのは `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `APP_BASE_URL`, `SLACK_WEBHOOK_ADMIN`, `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `ALLOWED_SLACK_WORKSPACE_ID`, `ADMIN_PASSWORD`, `CRON_SECRET`
- `SLACK_REQUESTS_CHANNEL_ID` と `KEEPA_API_KEY` は未使用でも通常運用は可能

### 3. ローカル起動

デバッグ環境での通常起動

```bash
cd /Users/miyoshishouhei/Documents/dev/limu-cafe-app
set -a
source ~/.config/limu-cafe/env
set +a
npm run dev
```

本番用設定で動かしたいとき

```bash
cd /Users/miyoshishouhei/Documents/dev/limu-cafe-app
set -a
source ~/.config/limu-cafe/prod-env
set +a
npm run dev
```

---

## Supabase セットアップ

### 実行する migration

`supabase/migrations` の SQL を以下の順番で実行します。

必須
1. `001_initial_schema.sql`
2. `002_rpc_functions.sql`
3. `003_cashbox_management.sql`
4. `005_favorites.sql`
5. `006_legacy_transfer.sql`
6. `007_admin_audit_logs.sql`
7. `008_atomic_balance_updates.sql`
8. `009_item_showcase_controls.sql`
9. `010_purchase_runs.sql`
10. `011_request_discussion.sql`
11. `012_immediate_charge_to_deferred.sql`
12. `013_settlement_reminder_settings.sql`
13. `014_misc_cashbox_expenses.sql`
14. `015_order_cancellation.sql`
15. `016_item_english_name.sql`
16. `017_fix_users_admin_policy.sql`
17. `018_order_deferred_settlement_method.sql`
18. `019_refund_workflows.sql`

条件付き
- `004_cashbox_backfill.sql`
  - 既存の過去現金履歴から金庫台帳を復元したいときだけ使う

### Supabase から取得する値

`Settings > API`
- `Project URL` → `NEXT_PUBLIC_SUPABASE_URL`
- `anon public` → `NEXT_PUBLIC_SUPABASE_ANON_KEY`
- `service_role` → `SUPABASE_SERVICE_ROLE_KEY`

### Auth 設定

`Authentication > URL Configuration`

本番 Supabase
- `Site URL`: 本番 Vercel URL
- `Redirect URLs`:
  - `http://localhost:3000/**`
  - `https://limucafe-app.vercel.app/**`

デバッグ Supabase
- `Site URL`: デバッグ Vercel URL
- `Redirect URLs`:
  - `http://localhost:3000/**`
  - デバッグ Vercel URL + `/**`

### Slack Provider 設定

`Authentication > Providers > Slack`

ここに Slack App の
- Client ID
- Client Secret
を入れます。

本番 Supabaseには本番 Slack App、デバッグ Supabase にはデバッグ Slack App を対応させます。

---

## Slack App セットアップ

必要な scope
- Bot Token Scopes:
  - `chat:write`
- User Token Scopes:
  - `openid`
  - `profile`
  - `email`

必要な値
- `SLACK_BOT_TOKEN`
- `SLACK_SIGNING_SECRET`
- `SLACK_WEBHOOK_ADMIN`
- `ALLOWED_SLACK_WORKSPACE_ID`

設定場所
- `OAuth & Permissions`
  - `Bot User OAuth Token`
- `Basic Information`
  - `Signing Secret`
  - `Client ID`
  - `Client Secret`
- `Incoming Webhooks`
  - 管理者通知用 webhook
- `Interactivity & Shortcuts`
  - `Request URL`

本番 Slack App
- `Request URL`: `https://limucafe-app.vercel.app/api/slack/interactions`

デバッグ Slack App
- `Request URL`: `https://<debug-url>/api/slack/interactions`

workspace ID の取得

```bash
curl -H "Authorization: Bearer xoxb-..." https://slack.com/api/auth.test
```

返ってきた `team_id` を `ALLOWED_SLACK_WORKSPACE_ID` に使います。

注意
- Slack App を再インストールしたり webhook を作り直すと URL が変わることがある
- 通知が急に来なくなったら `SLACK_WEBHOOK_ADMIN` を最優先で見直す

---

## Vercel セットアップ

Vercel projects
- 本番: `limucafe-app`
- デバッグ: `limucafe-app-debug`

Git の対応
- `limucafe-app` の Production Branch: `main`
- `limucafe-app-debug` の Production Branch: `debug`

Environment Variables
- 本番 project には本番 Supabase / 本番 Slack の値
- デバッグ project にはデバッグ Supabase / デバッグ Slack の値

大事な値
- `APP_BASE_URL`
  - 本番: 本番 URL
  - デバッグ: デバッグ URL

Deployment Protection
- Slack 連携を安定させるには `Vercel Authentication` を OFF にするのが安全
- ON でもログインだけ通ることはあるが、Slack の interactivity が詰まりやすい

---

## 旧システムデータ引き継ぎ

### 概要

旧システムの残高や履歴は、Firestore から JSON に書き出して、新システムの Supabase に取り込みます。

### 書き出し

本番 Firestore から書き出す例

```bash
cd /Users/miyoshishouhei/Documents/dev/limu-cafe-app
mkdir -p tmp
npm run legacy:extract:prod -- \
  --credentials /path/to/firebase-adminsdk.json \
  --out /Users/miyoshishouhei/Documents/dev/limu-cafe-app/tmp/legacy-export-prod.json
```

### 取り込み

本番 DB に取り込む例

```bash
cd /Users/miyoshishouhei/Documents/dev/limu-cafe-app
set -a
source ~/.config/limu-cafe/prod-env
set +a
npm run legacy:import -- --file /Users/miyoshishouhei/Documents/dev/limu-cafe-app/tmp/legacy-export-prod.json
```

### 取り込み確認

Supabase SQL Editor で確認

```sql
select count(*) from public.legacy_users;
select count(*) from public.legacy_purchase_history;
```

### アプリ上での運用

ユーザー
- `/mypage` から旧データ引き継ぎ申請を出す

管理者
- `/admin/legacy` で申請を確認
- Slack ユーザーと旧データを照合して承認する

---

## 日常の運用フロー

### 商品を追加したい
1. `/admin/items` で追加
2. ユーザー側トップに反映されるか確認
3. 必要なら英語名も設定

### 在庫や仕入れを更新したい
1. `/admin/stock`
2. 追加個数を入れる
3. 仕入れ合計額を入れる
4. 必要なら同じ画面で雑費も入力する

### 注文やチャージを取り消したい
- 注文一覧: 返金処理 / キャンセル処理
- チャージ記録: 返金処理

### 金庫確認
- `/admin/cashbox`
- 紙幣 / 硬貨の枚数を入力すると合計が自動計算される

### 要望対応
- `/request` でユーザー投稿
- `/admin/requests` で採用 / 却下
- Slack DM でも賛成 / コメントが動く

---

## 引き継ぎ手順

このセクションがいちばん重要です。  
新しい担当者は、基本的に「`debug` から作業ブランチを切る → ローカルで編集 → GitHub に push → `debug` へ PR でマージ → デバッグ環境で確認 → 問題なければ `main` へ反映」という流れで運用します。

### 1. 引き継ぎで渡すべき権限

新担当者に渡すもの
- GitHub repository へのアクセス
- Vercel projects へのアクセス
- Supabase projects へのアクセス
- Slack Apps へのアクセス
- Firebase 旧データ書き出し用 credentials

最低限確認するもの
- GitHub で repository に入れる
- Vercel で `limucafe-app`, `limucafe-app-debug` が見える
- Supabase で本番 / デバッグ両方が見える
- Slack API Dashboard で本番 / デバッグ両方の App が見える

### 2. 新担当者が最初にやること

1. リポジトリを clone
2. `npm install`
3. デバッグ用 env を作る
4. ローカルで `npm run dev`
5. `/login`, `/`, `/mypage`, `/request`, `/admin` を開いて基本動作確認

### 3. 開発の進め方

おすすめ手順
1. `debug` を最新にする
2. `debug` から作業ブランチを切る
3. ローカルで修正する
4. push する前にローカルで `npm run verify` を実行する（typecheck / test / build をまとめて確認）
5. GitHub へ push（CI が走る）
6. Vercel Preview で確認
7. 問題なければ `debug` 宛ての PR を作る。承認のレビューは必須ではなく、自分でマージしてよい（CI が赤いものはマージしない）
8. デバッグ環境で確認した後、`debug` → `main` の PR で本番へ反映する（三好さんが行う）

マイグレーションを足すときは、ファイル名の日時を `debug` の最新のマイグレーションより後にします。`debug` へマージする直前にもう一度確かめ、ほかの人のマイグレーションが先に入っていたら付け直してください。

CI（`.github/workflows/ci.yml`）
- 次のときに GitHub Actions で `npm run verify` と `npm run test:concurrency`（同時実行テスト）を、別々のジョブで実行する
  - どのブランチでも、push したとき（作業ブランチも含む）
  - `debug`・`main` 宛ての PR を出したとき、更新したとき
  - GitHub の Actions 画面から手動で実行したとき（`workflow_dispatch`）
- 作業ブランチを push すれば、PR を出さなくても CI が走る。結果は GitHub の Actions 画面や、コミットの横の印で確かめる
- 同じブランチに続けて push すると、まだ走っている古い実行は止まり、最後の push の分だけが最後まで走る
- Node のバージョンは `.nvmrc` で決める
- CI が赤いブランチ・PR はマージしない

例

```bash
git switch debug
git pull
git switch -c feature/update-request-copy
```

### 4. デバッグ環境の使い方

デバッグで使うもの
- branch: `debug`
- Vercel: `limucafe-app-debug`
- Supabase: デバッグ用
- Slack: デバッグ用 App / workspace

使いどころ
- 本番に影響を出したくないとき
- Slack の interactivity や通知を試したいとき
- データを壊す可能性がある実験をしたいとき

手順
1. `debug` ベースで作業する、または `debug` に寄せて確認する
2. デバッグ用 env を読み込んでローカル確認
3. `limucafe-app-debug` のデプロイで確認

### 5. 本番環境の使い方

本番で使うもの
- branch: `main`
- Vercel: `limucafe-app`
- Supabase: 本番用
- Slack: 本番用 App / workspace

本番で確認すること
- Slack ログイン
- 商品追加反映
- 注文
- チャージ
- 要望投稿
- 管理者画面
- Slack 通知

### 6. 引き継ぎ時に特に確認する項目

GitHub
- branch protection が有効か
- `CODEOWNERS` が現在の担当者を向いているか

Vercel
- `main` / `debug` の Production Branch 設定
- Environment Variables
- `APP_BASE_URL`

Supabase
- migration が 019 まで入っているか
- Slack Provider が正しい App を向いているか
- `Site URL` と `Redirect URLs`

Slack
- `Bot User OAuth Token`
- `Signing Secret`
- `Incoming Webhooks`
- `Interactivity Request URL`
- `team_id`

### 7. 担当者交代時に変更するもの

担当者が変わるたびに必ず見直すもの
- `.github/CODEOWNERS`
- GitHub collaborators
- Vercel project members
- Supabase project members
- Slack App 管理権限

`CODEOWNERS` は今回のように個人アカウントで始めても問題ありません。  
将来の担当者に変わったら、その GitHub ユーザー名に差し替えるだけです。

---

## よくあるトラブル

### Supabase にはデータがあるのに画面に出ない
- Vercel の `NEXT_PUBLIC_SUPABASE_URL` が別環境を向いていないか
- `NEXT_PUBLIC_SUPABASE_ANON_KEY` が対応する環境のものか
- 再デプロイ済みか

### Slack ログインできない
- Supabase の Slack Provider が正しいか
- Slack App の Redirect URL が正しいか
- `ALLOWED_SLACK_WORKSPACE_ID` が正しいか
- 別 workspace に先にログインしていないか

### Slack 通知が届かない
- `SLACK_WEBHOOK_ADMIN` が古くなっていないか
- Slack App を再インストールしていないか
- Vercel の env を更新したあと再デプロイしたか

### 要望投稿で policy エラー
- `017_fix_users_admin_policy.sql` が入っているか

### 注文作成に失敗する
- `018_order_deferred_settlement_method.sql` が入っているか

### 返金処理が動かない
- `019_refund_workflows.sql` が入っているか

---

## 主要ファイル

重要な場所
- `app/`
  - ユーザー画面 / 管理画面 / API
- `components/`
  - UI コンポーネント
- `lib/`
  - Supabase, Slack, 金庫, 旧データ引き継ぎなどの共通処理
- `supabase/migrations/`
  - DB schema / functions
- `scripts/`
  - 旧システムデータの書き出し / 取り込み
- `vercel.json`
  - Cron 設定

---

## 補足

今後の改善余地
- branch protection で status checks を必須化
- 将来的に `CODEOWNERS` を team 運用へ移行

現時点では、まず
- `debug` から作業ブランチを切ってローカルで修正
- `npm run verify` を通して push（CI が緑になることを確かめる）
- Vercel Preview で確認
- `debug` 宛ての PR でマージし、デバッグ環境で確認
- `debug` → `main` の PR で本番へ反映

この運用を守るのがいちばん安全です。

## 商品表示順の並び替え

管理者の商品一覧で商品名の横の持ち手をドラッグし、「表示順を保存」で一括保存します。持ち手をフォーカスして上下キー・Home/Endでも移動できます。絞り込み中は表示される商品の間で順番を変更します。利用者の商品一覧、カテゴリ・検索の絞り込み、商品取得APIに同じ順序を使います。非表示商品はそのまま非表示になり、保存後の新商品は並び替え済みの商品の後ろに並びます。

利用前に `supabase/migrations/20261015051758_item_display_order.sql` のみを対象DBの既存状態・マイグレーション履歴と照合し、適用してください。既存マイグレーションを未確認のまま一括適用しないでください。このSQLは表示順設定と専用関数を追加し、在庫・価格・残高を変更しません。未適用時は従来の表示順で動作し、並び替えの保存は無効になります。

新しい保存APIは、Slack認証に加えて管理者パスワード確認時に発行する署名付きHttpOnly cookieを検証します。初回は管理者パスワード画面で再ログインしてください。これは従来のAPI全体の認証を修正するものではありません。

保存は、全商品ID・表示順のrevision・監査記録を1つのDBトランザクションで扱います。別の管理者が先に保存した場合や商品が追加・削除された場合は409で拒否し、入力中の順序を残します。設定テーブルと関数を一般ユーザーから操作することはできません。

検証コマンド：

```sh
node --test scripts/tests/admin-transactions.test.cjs scripts/tests/item-order.test.cjs
node --test scripts/tests/item-order-db.test.cjs
```

後者はPGliteのPostgresでSQL・権限制限・監査失敗時のロールバックを確認します。実際のSupabaseには接続しません。`PGLITE_MODULE` 未指定でも、devDependencies の `@electric-sql/pglite` を使ってDBテストを実行します（skipしません）。別の場所にインストールしたPGliteを使う場合だけ、`PGLITE_MODULE` にそのモジュールの絶対パスを指定してください。

## 管理画面の改善と既存データの継続利用

`codex/admin-ui-performance` は既存の Next.js / Supabase 構成と管理者メニューを維持し、商品を選択してから詳細・操作を表示するUIに変更しています。商品検索・カテゴリ/状態の絞り込み、商品表示順、ユーザーから取引へのリンク、ユーザー別取引と履歴ページ切替、スマホ用メニュー、読み込み/再取得の表示を追加しています。古い未処理取引は履歴のページに関係なく取得します。

データの正本は引き続き既存DBです。`AdminOverview` が管理トップとサイドバーの集計を共有し、`ProductDetailsChange` が商品情報の更新を許可したフィールドだけに絞ります。商品情報編集では在庫を送信せず、旧クライアントが在庫を送っても更新対象から除外します。`expected_updated_at` がある場合は同時編集を409で拒否します。既存の注文単価・取引・残高・ポイント・承認・役割を移行/再計算しません。プロフィール同期は変化したメタデータだけを更新し、既存アカウントの承認・役割を上書きしません。

### 読み込みを減らす仕組み

- 管理レイアウトの集計待ちを外し、サイドバーの件数とページ本文を別々にストリーミングします。クライアント側の認証待ちスピナーで画面全体を隠す処理も外し、署名を検証するmiddleware/APIを認証の正本にします。
- `20261015073917_read_admin_overview.sql` はサービスロールだけが呼べるSELECT専用関数です。管理トップとサイドバーは同じサーバーレンダリング内で同じ結果を共有します。従来のレイアウト10回＋トップ15回の集計通信を、関数導入後は1回の集計RPCにまとめます。認証通信や各ページ固有の取得は別に残ります。DB内部の集計そのものが1演算になるわけではありません。
- 関数が未導入なら従来形式の15クエリにフォールバックします。通信障害は空の集計へ置き換えずエラーにします。集計関数未導入のまま「1回になった」とは扱いません。
- キャッシュはReactのリクエスト内共有だけです。残高や未精算件数をリクエスト間で永続キャッシュしません。
- サーバーから残高を受け取ったナビゲーションは、ブラウザで同じ認証・プロフィールを取得し直しません。以前のアカウントの残高をsessionStorageから復元せず、未取得は「—」で示します。
- 利用者側も商品・お気に入り等とプロフィール同期を並列化し、マイページのプロフィール重複取得を除去しました。商品画像には表示幅に応じたsizesを指定します。

### 適用と戻し方

1. 既存DBのマイグレーション履歴とスキーマを照合し、表示順の `20261015051758_item_display_order.sql`、集計の `20261015073917_read_admin_overview.sql`、在庫追加の `20261016095407_atomic_restock.sql` の3ファイルを対象環境へ追加してからアプリを反映します。既存テーブルの削除、db reset、過去SQLの一括再実行は不要です。在庫関数が未導入なら新APIは503で拒否し、従来の上書き処理へ戻しません。
2. debug環境でSlackログイン→既存の管理者パスワードで再ログインし、各ページの件数・利用者の残高表示・過去の未精算一覧を照合します。新しい環境変数、アカウント役割の変更は不要です。署名付きCookie導入のため、以前の管理者ログインは一度更新が必要です。
3. 本番反映後は読み取りだけで比較します。精算・返金・キャンセル・在庫追加の確認に実データを使わないでください。表示順の保存検証も、先にdebug環境のデータで行います。
4. 追加した設定テーブル/関数はアプリを戻す際にも削除せず残せます。ただし旧mainの在庫追加APIへ戻すと競合の不具合も復活するため、在庫修正を維持した版へ戻すか在庫追加を停止してください。既存の取引や残高を以前のスナップショットで上書きして戻さないでください。

### 在庫の更新と再送

商品情報編集は在庫を更新しません。在庫追加は `record_stock_restock` だけが担当し、購入の減算と同じ商品行をロックして現在値へ加算します。在庫・入荷履歴・任意の仕入れ記録・現金出金・監査ログ・操作IDを一つのDBトランザクションで保存し、途中で失敗した場合はすべて取り消します。利用者の残高・後払い・ポイントは変更しません。

クライアントは送信ごとに操作IDを付け、結果を確認できない場合は同じ内容の再試行に同じIDを使います。DBは同じID/内容を一度だけ適用し、内容や操作者の違うID再利用を拒否します。再送結果の在庫は過去の値になり得るため、画面は加算を推測せず最新値を再取得します。ID保持は開いている画面内に限ります。ページ再読み込みや別端末からの新規送信は別操作になるため、結果不明のまま新規入力せず履歴を確認してください。旧画面から操作IDなしで送った入荷は400になり、再読み込みが必要です。

監査ログには入荷前後の在庫・数量・操作IDを記録します。既存の履歴や在庫の補正・書き換えはこのマイグレーションでは行いません。

### 検証と残る範囲

`node --test scripts/tests/*.test.cjs` でUI/認証/取得の回帰テストを実行します。DBテストも同じコマンドで実行され、既定では devDependencies の `@electric-sql/pglite` を使います。`PGLITE_MODULE` に別の `@electric-sql/pglite` の絶対パスを渡すと、そちらに差し替えられます。実Supabaseへは接続しません。隔離PostgreSQLでは、既存全テーブルの内容ハッシュが集計関数の追加・繰り返し読取の前後で一致すること、1025件の在庫も切り捨てないこと、古い未精算取引、表示順の競合/監査失敗時のロールバック、関数の実行権限を検証します。

在庫のDBテストでは、購入→入荷と入荷→購入の両順序、同じ操作の再送、内容を変えたID再利用、監査失敗による全記録のロールバック、現金/立替の仕入れ、利用者の各残高の不変、一般利用者の実行拒否を検証します。PGliteは一接続で処理を順番に実行するため、複数接続による同時負荷試験は別途必要です。

本番の体感時間やLCP改善率は未計測です。ローカルの画面確認は実コンポーネントに架空データを与え、保存先APIのない別サーバーで行います。購入全体・購入失敗時の在庫復元・精算処理の複数書き込みは今回トランザクション化していません。在庫追加の保証を、これらの処理全体へ一般化しないでください。

2026-10-15の本番DBの読み取り監査では、既存の `settlements` / `price_watches` / `settlement_reminder_settings` にRLS未設定が報告されています。この変更では利用中のDB権限を一括変更していません。是正時は各テーブルの利用経路を確認して個別に検証してください（[Supabaseの該当診断](https://supabase.com/docs/guides/database/database-linter?lint=0013_rls_disabled_in_public)）。

## 後払いの上限

`users.deferred_balance`（未精算の借り。チャージと後払いの注文の両方が増やす）には上限があります。

- 上限の金額は `public.deferred_balance_limit()` が返します（当面 10,000 円）。変えるときは、この関数を `create or replace` する新しいマイグレーションを1本追加します。金額をほかの場所に書かないでください
- `public.check_deferred_limit(p_user_id uuid, p_amount integer)` は「今の `deferred_balance` ＋ `p_amount`」が上限を超えるとエラーにします。何も書き換えません。戻り値は `p_amount` を足した後の残りの枠（円）です
- `check_deferred_limit` は、まず `lock_user_collection_context` で注文 → チャージ → 利用者の順に行を固定し、それから `app_private.assert_deferred_limit_locked` で判定します
- `app_private.assert_deferred_limit_locked(p_user_id, p_amount)` はロックを取らない内部版です。呼び出し側がすでに同じトランザクションで利用者の行を固定している前提で、読んで判定するだけです。エラーと戻り値は `check_deferred_limit` と同じです
- 確認は、`deferred_balance` を増やす DB 関数の中で、増やす前に行います。API から別の RPC として呼ぶと、確認と加算の間に別の処理が入り、上限をすり抜けます

上限を確かめているのは、注文の関数（`checkout_order`）と、利用者のチャージの関数（`create_immediate_charge`）です。どちらも、先に `lock_user_collection_context` で固定してから、内部版の `app_private.assert_deferred_limit_locked` を呼びます。`create_immediate_charge` が中で呼ぶ `apply_immediate_charge_to_deferred` は、上限を確かめずに加算だけを行うので、API から直接呼ばないでください。

ほかの関数に上限の確認を足すときは、次のどちらかにしてください。

- `app_private.lock_active_member` などで `users` を固定するより前に、関数の最初のロックとして `check_deferred_limit` を呼ぶ。後に置くと、利用者の行 → 注文の行の順に固定することになり、ほかの関数（注文 → チャージ → 利用者の順）とのあいだでデッドロックし得ます
- または、先に `lock_user_collection_context` で固定してから、内部版の `app_private.assert_deferred_limit_locked` を呼ぶ。同じ関数の中で `check_deferred_limit` と `lock_user_collection_context` を両方呼ぶと、ロックを2回取ることになるので避けます

`deferred_balance` を増やす経路と、上限の扱いは次のとおりです。

| 経路 | DB 関数 | 上限 | 理由・補足 |
|---|---|---|---|
| 利用者の後払いの注文 | `checkout_order` | 対象（確かめる） | ポイントを引いた後、実際に後払いへ足す額だけを確かめる |
| 利用者のチャージ | `create_immediate_charge` | 対象（確かめる） | チャージする額をそのまま確かめる。同じ再試行IDの再送は、上限の確認より前に1回目の結果を返す |
| 管理者による現金チャージ申請の承認 | `approve_pending_wallet_charge` | 対象外 | 管理者が判断して承認するため。今の利用者のチャージ API は申請を承認済みで作るので、承認待ちの申請は管理者側でしかできない。利用者が承認待ちの申請を作れるようにするときは見直す |
| 現金回収の取り消し | `record_cash_collection`（取り消し） | 対象外 | 記録を元に戻すだけ。止めると、記録と実際の現金が合わなくなる |
| 精算の取り消し | `revert_deferred_collection` | 対象外 | 同上 |
| 旧システムからの引き継ぎ | `adjust_wallet_balances`（`lib/legacy-transfer.ts`） | 対象外 | 過去の借りをそのまま移す。上限を超えた利用者は、その後の後払いの注文が止まるだけ |

| 場合 | エラーコード | メッセージ |
|---|---|---|
| 上限を超える | `LM001` | 後払いの上限（10,000円）を超えるため受け付けできません |
| 金額が null・0 以下 | `22023` | 金額が不正です |
| 利用者がいない | `P0002` | 利用者が見つかりません |

`LM001` のときは、エラーの detail に `{"limit":10000,"current":9000,"requested":1500,"remaining":1000}` の形の JSON 文字列が入ります。API では 409 を返します。

DBテストは `scripts/tests/deferred-limit-db.test.cjs` です。PGlite は接続が1本なので、注文とチャージが同時に走る場合は「同時実行テスト」で確かめます。

## 注文の上限確認と再試行ID

`checkout_order` は、後払いで実際に `deferred_balance` へ足す額（ポイントを引いた残り。ポイントは持っている分までに丸めた後）だけを確かめます。精算方法（現金・カード）に関係なく、後払いなら確かめます。残高払い・現金・ポイントだけの注文は上限に関係なく通ります。上限を超えると `LM001` になり、注文 API（`/api/orders`）は 409 でそのメッセージを返します。

`checkout_order` は、関数の初めに `lock_user_collection_context` で利用者の行を固定しているので、上限の判定にはロックを取らない内部版の `app_private.assert_deferred_limit_locked` を使います。`check_deferred_limit` を呼ぶと同じロックをもう一度取ることになり、その間に確定した同じ利用者の注文を、管理者の `refund_order`・`record_cash_collection` と取り合ってデッドロックし得るためです。

同じ ID の再送は、上限の確認より前に1回目の結果を返します。1回目の後で後払い残高が上限を超えていても、再送は `LM001` になりません。

運用開始前のリセット用 SQL（`supabase/manual/prelaunch_reset_preserve_master.sql`）は `checkout_operations` も空にします。

注文の送信には再試行ID（`request_id`）が付きます。仕組みは入荷（`record_stock_restock`）と同じです。

- 購入手続き画面は、同じ内容の注文に同じ ID を付け、成功するまで使い回します（`lib/checkout.ts` の `CheckoutSubmission`）
- `checkout_order` は ID を `checkout_operations` に登録してから処理します。同じ ID が2回届くと、1回目の結果に `replayed: true` を足して返し、注文・在庫・残高・後払い残高・ポイントは1回分のままです。このとき注文 API は Slack 通知を送り直しません
- 同じ ID で内容や利用者が違う送信は `22023` で拒否します
- 失敗した注文は ID の登録も一緒に取り消されるので、同じ ID で送り直せます
- `request_id` のない送信を、注文 API は 400（ページの再読み込みを案内）で拒否します。DB 関数の `p_request_id` は省略できますが、これはマイグレーションを当ててからアプリが切り替わるまでの間、前のアプリの注文を止めないためのものです

注文 API は、注文が確定したらすぐ応答を返し、Slack 通知（新規注文・現金払いの受け取り待ち・在庫が少ない商品）は応答の後に送ります（`after()`）。通知に失敗しても注文は取り消しません。

- 通知は1つずつ順に送り、1つが失敗しても残りは送ります
- Slack への送信（`lib/slack.ts` の `sendWebhook`）は、5秒で応答がなければあきらめます。Slack が 2xx 以外を返したときは `[Slack] Webhook responded with an error: <ステータス>`、届かなかったとき・時間切れのときは `[Slack] Failed to send notification:` がサーバーのログに残ります。`sendWebhook` は例外を出さないので、Slack 側の失敗はこの2つのログで確かめます
- `[orders] notification failed` が残るのは、通知の内容を組み立てる処理など、`sendWebhook` の外で例外が起きたときだけです
- このタイムアウトと応答の確認は `sendWebhook` に入れたので、注文以外の Webhook 通知（チャージ申請・要望・値下がりなど）にも同じように効きます

通知が失われる場合があります。注文が確定した後、通知を送り終える前に処理が止まると（サーバーの停止や、関数の実行時間の上限など）、その注文の通知は送られません。利用者が同じ再試行IDで送り直しても、2回目は replay なので通知しません。これは受け入れることにしています。注文自体は DB に確定していて、管理画面の注文一覧で確かめられること、通知は知らせるためだけのものであること、通知を確実に送るための仕組み（送信待ちの記録と再送）を足すほどの重さはないことが理由です。

`checkout_order` の引数が7つになったので、6引数の関数は削除しています。マイグレーションを戻す場合は、`20261022205934_security_hardening.sql` の定義を作り直してください。

DBテストは `scripts/tests/checkout-limit-idempotency-db.test.cjs` です。PGlite は接続が1本なので、同じ ID が同時に届く場合と、同じ利用者の注文とチャージが同時に走る場合は、次の「同時実行テスト」で確かめます。

## 同時実行テスト

`npm run test:concurrency` は、本物の PostgreSQL に複数の接続でつなぎ、注文・チャージ・現金回収・返金を同時に動かします。CI では `concurrency` ジョブが、使い捨ての PostgreSQL を用意して毎回実行します。`npm run verify` には含まれないので、手元に PostgreSQL がなくても `verify` は通ります。

- 接続先は環境変数 `CONCURRENCY_DATABASE_URL` で指定します（例：`postgres://postgres:パスワード@localhost:5432/postgres`）。データベースとロールを作れるユーザーが必要です。未設定のときや、つながらないときは、skip ではなく失敗します
- つなげるのは `localhost`・`127.0.0.1`・`::1` だけです。Supabase のロールがあるサーバーも、トンネル経由とみなして止めます。debug と本番の Supabase には使わないでください
- 毎回、新しいデータベース（`limu_concurrency_…`）を作り、マイグレーションを書き換えずに順に当て、終わったら消します。サーバーにもともとあるデータベースは変更しません。`anon`・`authenticated`・`service_role` のロールは、なければ作り、サーバーに残ります
- Supabase の代わりに用意しているのは、この3つのロール、`auth.users`・`auth.identities`・`auth.uid()`、`public` スキーマの既定の権限だけです
- 送る間隔の乱数の種は `seed` として表示します。`CONCURRENCY_SEED` に同じ値を渡すと同じ間隔で送ります（サーバー側のタイミングまでは同じになりません）
- 直っていない既知の問題は `todo` として表示され、CI は失敗しません。直したら `todo` を外してください

## 画面に出す後払いの残りの枠

`GET /api/deferred-limit` は、ログイン中の利用者の `{ limit, deferred_balance, remaining }`（上限・今の未精算額・残りの枠、円）を返します。表示のためだけのものです。上限は、注文の DB 関数（`checkout_order`）とチャージの DB 関数（`create_immediate_charge`）が確かめます（「後払いの上限」を参照）。取得に失敗した画面は枠を表示せず、判定はサーバーに任せます。

購入手続き画面（`app/checkout/page.tsx`）の動き：

- 後払いの選択肢に残りの枠を表示します。支払う額（ポイントを引いた残り）が枠を超えるときは、後払いを選べません
- 利用者が選んだ支払いタイミングは、ポイント数を変えても保たれます。選んだ方法が使えない間（残高不足、枠の超過、ポイントで全額払える）だけ別の方法になり、使えるようになると元に戻ります。この判定は `lib/checkout.ts` の `resolvePaymentTiming` にまとめています
- 後払いを選んでいたのに枠が足りず残高払いになったときは、「後払いの上限を超えるため、残高払いにしています」と理由を出します
- 残りの枠が 0 のときは「あと ¥0 まで」ではなく、「後払いの上限に達しています。精算すると後払いにできます」と出します
- 残高も枠も足りないとき、利用者の情報をまだ読み込んでいないとき、支払う額が整数でないときは、確認画面へ進めません
- 注文 API が `LM001` を返したときは、応答の `code: "deferred_limit_exceeded"` と `limit`・`remaining` を使って、日本語・英語の文言で知らせます
- 注文の結果が分からなかったとき（応答がない、5xx、応答が読めない）は、送った注文の内容と再試行IDを、メモリと sessionStorage に残します。カートの中身とポイントが同じあいだは、後から届いた枠で支払い方法が変わっても、ページを読み込み直しても、残した内容と同じIDのまま送り直します。1回目が確定していればその結果が返り、二重には注文されません。画面には「前回の注文の結果を確認できなかったため、同じ内容で送り直します」と出します
  - 残した内容は、成功したとき、4xx で確かに断られたとき、30分たったときに消します。カートの中身やポイントを変えたときは新しい注文として扱います
  - 30分を過ぎてから同じカートを送ると、新しい注文になります。応答が分からなかった注文は、注文履歴で確かめてください
  - sessionStorage が使えない環境（ブロックされている、容量がいっぱいなど）では、開いているページの間だけメモリで同じ扱いをします
  - この仕組みは `lib/checkout.ts` の `CheckoutSubmission` と `checkoutOutcome` にまとめています
- 後払いの精算方法の選択（現金／クレカ）は画面から外しました。後払いの注文は `deferred_settlement_method: "cash"` で送ります。DB の区分 `stripe` と、管理画面・注文完了画面の表示は残しています

チャージ画面（`app/charge/page.tsx`）も同じ `/api/deferred-limit` で残りの枠を表示し、枠を超える金額では確認画面へ進めません。クレジットカード（Stripe 準備中）の選択肢は外しました。チャージ API には `{ amount, method: "cash", request_id }` を送ります。

- 画面の残りの枠は案内です。上限の判定は、チャージ API（`/api/charge`）が呼ぶ DB 関数（`create_immediate_charge`）が行います
- 上限を超えると、チャージ API は注文 API と同じ形の 409（`code: "deferred_limit_exceeded"`、`limit`・`remaining`）を返します。画面は日本語・英語の文言で知らせ、確認画面を閉じ、枠を読み直します。それ以外の失敗は、これまでどおり API のメッセージを出します。応答を読む処理は `lib/deferred-limit.ts` の `deferredLimitRejection` で、注文画面と共通です
