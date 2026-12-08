# 共同作成（同時編集）の設定

同じ欄を何人でも同時に書けるようにする設定です。設定しなくても、今までどおり（数秒ごとの同期）で動きます。

## 作り

- `collab/worker/`：Cloudflare Worker `yahibo-collab`。プロジェクトごとに 1 つの Durable Object（`Room`）が Yjs の文書を持ち、保存し、全員に配ります。役割で書けない部分を変える更新は受け取りません
- `functions/api/[[path]].js`：`/api/p/{id}/ticket` で 1 分だけのチケットを出し、`/api/p/{id}/ws` で Durable Object に WebSocket を渡します。Durable Object がまだ空なら、D1 の内容を最初の中身にします
- `collab/client/collab.js` → `collab.js`：画面と Yjs をつなぎ、ほかの人のカーソルを出します（`collab` フォルダーで `npm run build` すると、リポジトリ直下に `collab.js` ができる。できたものもリポジトリに入れる）
- `collab/` にまとめているのは、Pages（直下）が依存パッケージを入れて公開しないようにするため
- D1 の `sections/*` には、数秒ごとに写しを保存します（Portal・バックアップ用）

## 1. Worker を公開する（Workers Builds）

1. Cloudflare の「Workers & Pages」→「作成」→「Worker」→「Git リポジトリをインポート」で、このリポジトリを選ぶ
2. 設定
   | 項目 | 値 |
   | --- | --- |
   | プロジェクト名 | `yahibo-collab` |
   | ビルドコマンド | `npm ci` |
   | デプロイコマンド | `npx wrangler deploy -c worker/wrangler.toml` |
   | ルートディレクトリ | `collab` |
3. 公開すると、Durable Object の `Room` ができます。外からの URL はありません（`workers_dev = false`）

## 2. Pages につなぐ

1. Pages のプロジェクト（yahibo-scenario-writer）→「設定」→「バインディング」→「追加」→「Durable Object」
   - 変数名：`ROOM`
   - Worker：`yahibo-collab`
   - Durable Object クラス：`Room`
2. 最新のデプロイを「再試行」する

`/api/ping` が `"ws":true` を返せば、つながっています。

## 手元で動かす

```bash
cd collab
npm ci
npx wrangler dev -c worker/wrangler.toml --port 8790
```

（もう 1 つの端末で、リポジトリ直下から）

```bash
npx wrangler pages dev . --d1 DB=local-db --do ROOM=Room@yahibo-collab
```
