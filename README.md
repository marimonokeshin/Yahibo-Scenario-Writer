# Yahibo Scenario Writer

台本を書くためのアプリ（1 枚の HTML）を、Cloudflare Pages で公開するためのリポジトリです。

- `index.html`：本体。**自動で更新されるので、直接編集しません**（元は MatsukoEditor の `src/yahibo-scenario-writer.html`）
- `.github/workflows/sync.yml`：6 時間ごとに元の HTML を取ってきて、変わっていれば `index.html` を更新して push します。すぐ反映したいときは、Actions →「Sync from MatsukoEditor」→「Run workflow」
- `_headers`：Cloudflare Pages の設定。`index.html` を毎回確かめに行くようにして、更新がすぐ届くようにしています

## Cloudflare Pages の設定

| 項目 | 値 |
| --- | --- |
| Production branch | `main` |
| Framework preset | None |
| Build command | （空欄） |
| Build output directory | `/` |

書いた台本は、開いたブラウザの中（localStorage）に保存されます。サーバーには送られません。
