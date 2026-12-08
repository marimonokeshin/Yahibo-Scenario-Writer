# Yahibo Scenario Writer

台本を書くためのアプリ（1 枚の HTML）を、Cloudflare Pages で公開するためのリポジトリです。

- `index.html`：本体。**自動で更新されるので、直接編集しません**（元は MatsukoEditor の `src/yahibo-scenario-writer.html`）
- `.github/workflows/sync.yml`：6 時間ごとに元の HTML を取ってきて、変わっていれば `index.html` を更新して push します。すぐ反映したいときは、Actions →「Sync from MatsukoEditor」→「Run workflow」
- `team.js`：チームで使うための共有。index.html の中の `window.claude`（db・user・room）と同じ形を、`/api/` につないで作る。サーバーや D1 がないときは、今までどおりテストモード（そのブラウザの中だけ）で動く
- `functions/api/[[path]].js`：共有の保存先（Cloudflare Pages Functions ＋ D1）。メンバーと役割・招待コードをサーバーでも確かめる
- `scripts/wrap.mjs`：元の HTML に `team.js` を読み込む行を足して index.html にする
- `team.js`・`collab.js` のほか：
  - `collab/client/collab.js`：同時編集（Yjs）の元のコード。`collab` で `npm run build` すると `collab.js` ができる
  - `collab/shared/ydata.js`：画面のデータと Yjs の文書の行き来（画面と Worker の両方で使う）
  - `collab/worker/`：同時編集のサーバー（Cloudflare Worker ＋ Durable Object）
  - `functions/_config.js`：Microsoft のログインのクライアント ID
- `_headers`：Cloudflare Pages の設定。`index.html` を毎回確かめに行くようにして、更新がすぐ届くようにしています

## Cloudflare Pages の設定

| 項目 | 値 |
| --- | --- |
| Production branch | `main` |
| Framework preset | None |
| Build command | （空欄） |
| Build output directory | `/` |

## チームで使うための設定（D1）

1. Cloudflare の「ストレージとデータベース」→「D1」で、データベースを作る（名前は何でもよい。例：`ysw`）
2. Pages のプロジェクト →「設定」→「バインディング」→「追加」→「D1 データベース」
   - 変数名：`DB`
   - データベース：1. で作ったもの
3. 「デプロイ」から、最新のデプロイを「再試行」する（バインディングは次のデプロイから効く）

表は最初に開いたときに自動で作られます。

## 使い方

- 最初に開いた人が管理者になり、プロジェクトができます
- ほかの人は、管理者が「メンバー」で見せる招待コードと表示名を入れて参加します（最初は閲覧者）。役割は管理者が変えます
- 人の見分けは、ブラウザに保存した鍵で行います。ブラウザのデータを消したり、別のブラウザで開いたりすると、別の人として参加し直しになります
- 1 つの公開先で、1 つのプロジェクトを扱います。絵コンテの画像などで 1 つの部分が約 1.8MB を超えると、共有できません

## プロジェクト（複数）

- 1 つのデータベースに、いくつものプロジェクトを置けます。URL の `?p=プロジェクトの ID` で開くプロジェクトを選びます（なければ `main`）。
- 前からのデータは、最初のアクセスのときにプロジェクト `main` に移ります。
- API：
  - `GET /api/projects`（自分が入っているプロジェクトの一覧）
  - `POST /api/projects`（作る：`{name, me}`）
  - `POST /api/join`（招待コードで参加：`{code, name}`）
  - `POST /api/projects/{id}/rename`・`/delete`（管理者だけ）
  - `GET /api/p/{id}/sync`・`POST /api/p/{id}/write`・`POST /api/p/{id}/presence`
- デスクトップ版（Matsuko Editor に同梱の Scenario Writer・Yahibo Portal）からも使えるように、`tauri://localhost` などからの呼び出しを許しています。

## Microsoft アカウントでのログイン

- 学校用・職場用・個人の Microsoft アカウントでログインできます。ログインしなくても、今までどおり招待コードで参加できます
- ログインすると、どの端末でも同じ人になります（ブラウザーのデータを消しても、ログインし直せば戻ります）
- 設定：[docs/entra.md](docs/entra.md)

## ゲスト（閲覧だけ）

- 管理者が「メンバー」→「ゲストの閲覧リンク」をオンにすると、そのリンク（`?p=…&v=…`）を知っている人は、ログインなしで閲覧できます
- 「再発行」で前のリンクを使えなくします。オフにすると、だれも開けなくなります

## 共同作成（同時編集）

- 同じ欄を何人でも同時に書けます。ほかの人のカーソルが名前つきで出ます
- 設定：[docs/collab.md](docs/collab.md)（設定しなければ、今までどおりの同期で動きます）

