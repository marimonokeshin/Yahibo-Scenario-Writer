// 画面のデータ（S.plan・S.scenes・S.rows・S.cards・S.memos）と Yjs の文書を行き来させる。
// ブラウザー（client/collab.js）と Durable Object（worker/src/room.js）の両方で使う。
// - plan は Y.Map、ほかは Y.Array の中に Y.Map（1 つずつに id）
// - 文の欄は Y.Text（同じ欄を同時に書いても、文字単位でまとまる）。id などは、そのままの値
// - 画像（img）は大きいので共有しない（今までと同じ）
import * as Y from 'yjs';

export const SECS = ['plan', 'scenes', 'rows', 'cards', 'memos'];
const LOCAL_ONLY = new Set(['img']);
const PLAIN = new Set(['id', 'sceneId', 'ty', 'w', 'cid', 'src', 'by', 'uid', 'to', 'pid', 'tgt', 'legacyNo', 'modifiedBy', 'mergedInto', 'splitFrom', 'copiedFrom', 'name']);

export const isText = (k, v) => typeof v === 'string' && !PLAIN.has(k);

function yval(k, v) {
  return isText(k, v) ? new Y.Text(v) : v;
}

/** 文の欄を、前後の同じ部分を除いた差分だけ書き換える（サロゲートペアを分けない） */
export function setText(t, s) {
  const a = t.toString();
  if (a === s) return;
  let p = 0;
  const n = Math.min(a.length, s.length);
  while (p < n && a.charCodeAt(p) === s.charCodeAt(p)) p++;
  if (p > 0 && p < n && (a.charCodeAt(p - 1) & 0xfc00) === 0xd800) p--;
  let q = 0;
  while (q < n - p && a.charCodeAt(a.length - 1 - q) === s.charCodeAt(s.length - 1 - q)) q++;
  if (q > 0 && (a.charCodeAt(a.length - q) & 0xfc00) === 0xdc00) q--;
  const del = a.length - p - q;
  if (del > 0) t.delete(p, del);
  const ins = s.slice(p, s.length - q);
  if (ins) t.insert(p, ins);
}

const same = (x, y) => x === y || JSON.stringify(x) === JSON.stringify(y);

/** オブジェクトの中身を Y.Map に入れる（変わったところだけ） */
export function putObj(m, o) {
  for (const k of Object.keys(o)) {
    if (LOCAL_ONLY.has(k)) continue;
    const v = o[k], cur = m.get(k);
    if (v === undefined) { if (m.has(k)) m.delete(k); continue; }
    if (isText(k, v)) {
      if (cur instanceof Y.Text) setText(cur, v);
      else m.set(k, new Y.Text(v));
    } else if (cur instanceof Y.AbstractType || !same(cur, v)) m.set(k, v);
  }
  for (const k of Array.from(m.keys())) if (!(k in o) || o[k] === undefined || LOCAL_ONLY.has(k)) m.delete(k);
}

function newMap(o) {
  const m = new Y.Map();
  for (const k of Object.keys(o)) if (!LOCAL_ONLY.has(k) && o[k] !== undefined) m.set(k, yval(k, o[k]));
  return m;
}

/** 配列（id つき）を Y.Array に合わせる。消す・足す・並べ替える・中身を変える */
export function putArray(a, arr) {
  const want = arr.map((x) => x.id);
  const wantSet = new Set(want);
  const seen = new Set();
  for (let i = a.length - 1; i >= 0; i--) {
    const id = a.get(i).get('id');
    if (!wantSet.has(id) || seen.has(id)) a.delete(i, 1);
    else seen.add(id);
  }
  for (let i = 0; i < arr.length; i++) {
    const cur = i < a.length ? a.get(i).get('id') : undefined;
    if (cur === want[i]) { putObj(a.get(i), arr[i]); continue; }
    for (let j = i + 1; j < a.length; j++) if (a.get(j).get('id') === want[i]) { a.delete(j, 1); break; }
    a.insert(i, [newMap(arr[i])]);
  }
  if (a.length > arr.length) a.delete(arr.length, a.length - arr.length);
}

/** 1 つの部分を Yjs に入れる */
export function putSec(doc, k, v) {
  if (k === 'plan') putObj(doc.getMap('plan'), v || {});
  else putArray(doc.getArray(k), Array.isArray(v) ? v : []);
}

/** 1 つの部分を Yjs から読む（Y.Text は文字列になる） */
export function readSec(doc, k) {
  return k === 'plan' ? doc.getMap('plan').toJSON() : doc.getArray(k).toJSON();
}

export function isEmpty(doc) {
  return SECS.every((k) => (k === 'plan' ? doc.getMap('plan').size === 0 : doc.getArray(k).length === 0));
}

/** 配列の中で id がない・重なっているものに、id を付ける（画面のデータを直接直す） */
export function ensureIds(arr, prefix) {
  const seen = new Set();
  for (const x of arr) {
    if (!x || typeof x !== 'object') continue;
    if (!x.id || seen.has(x.id)) x.id = prefix + '-' + Math.random().toString(36).slice(2, 10);
    seen.add(x.id);
  }
}

/** Y の型が、どの部分（plan・scenes など）の中にあるか */
export function rootName(doc, type) {
  let t = type;
  for (let i = 0; i < 64 && t && t._item; i++) t = t._item.parent;
  if (!t) return null;
  for (const [k, v] of doc.share) if (v === t) return k;
  return null;
}
