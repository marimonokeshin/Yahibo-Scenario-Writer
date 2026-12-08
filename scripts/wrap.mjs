// 元の HTML（MatsukoEditor の src/yahibo-scenario-writer.html）に、チームで使うための team.js と、同時編集の collab.js を足して index.html にする
// 使い方：node scripts/wrap.mjs 元のファイル 出すファイル
import { readFileSync, writeFileSync } from 'node:fs';
const [src, out] = process.argv.slice(2);
let s = readFileSync(src, 'utf8');
const mark = '<script>\n(function(){if(window.claude)return;';
if (!s.includes(mark)) throw new Error('テストモードの script が見つかりません');
s = s.replace(mark, '<script src="team.js"></script>\n<script src="collab.js"></script>\n' + mark);
writeFileSync(out, s);
