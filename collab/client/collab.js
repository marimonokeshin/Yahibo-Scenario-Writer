// 同時編集（ブラウザー）：画面の S と Yjs の文書をつなぎ、WebSocket で Durable Object とやり取りする
// - index.html（元は MatsukoEditor の src/yahibo-scenario-writer.html）が、window.YSWC を呼ぶ
//   - start()：共同作業モードになったとき
//   - active()：つながっていれば true（このあいだは、D1 の sections の変更を画面に入れない）
//   - push()：画面の変更を Yjs に入れる（D1 の写しは、少し間をあけて保存する）
// - ほかの人の変更は、S に戻して、表示中の欄をその場で書き換える（カーソルの位置は保つ）
// - ほかの人のカーソル（どの欄の、どこか）を、名前つきで表示する
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { SECS, putSec, readSec, isEmpty, ensureIds } from '../shared/ydata.js';

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
const MSG_DENY = 100;
const LOCAL = 'local';
const COLORS = ['#e5484d', '#3e9b4f', '#0090ff', '#f76b15', '#8e4ec6', '#12a594', '#d6409f', '#ad7f58'];

const W = window;
let doc = null, aw = null, ws = null;
let on = false, synced = false, wait = 1000, timer = null, d1 = null, ever = false;
let applying = false;
let headT = null;
// 日本語入力（IME）で変換中か。変換中は、書いている欄を書き換えない・描き直さない（変換が切れて文字が乱れる）
let composing = false;
let pendingRender = null; // 変換中に来た、描き直しの予定 { fd, rel }
// サーバーが書いてよいと言った部分（チケットの write）。null はまだわからない
let writable = null;
let denies = 0;
const changedSecs = new Set();

const g = (n) => W[n];
const S = () => g('S');
const CB = () => g('CB');
const can = (k) => (typeof g('canSec') === 'function' ? g('canSec')(k) : false) && (!writable || writable.includes(k));
const toast = (m) => { if (typeof g('toast') === 'function') g('toast')(m); };

function colorOf(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return COLORS[Math.abs(h) % COLORS.length];
}

// 画面のデータの、その部分（img を除く）
function secVal(k) {
  return typeof g('secVal') === 'function' ? g('secVal')(k) : S()[k];
}

function idsOf(k) {
  return k === 'plan' ? '' : (S()[k] || []).map((x) => x && x.id).join('|');
}

// 画面 → Yjs（書ける部分だけ）
function push(force) {
  if (!synced || applying) return;
  if (composing && !force) return; // 変換が終わったら送る
  const s = S();
  ensureIds(s.scenes, 'scn');
  ensureIds(s.rows, 'row');
  ensureIds(s.cards, 'crd');
  ensureIds(s.memos, 'memo');
  doc.transact(() => {
    for (const k of SECS) if (can(k)) putSec(doc, k, JSON.parse(JSON.stringify(secVal(k))));
  }, LOCAL);
  // D1 の写し（Portal・バックアップ・同時編集を使えないとき用）
  clearTimeout(d1);
  d1 = setTimeout(() => { if (typeof g('syncD1') === 'function') g('syncD1')(); }, 4000);
}

// ---------- 欄と Yjs の文の対応 ----------

// 入力欄 → {sec, id, f}
function fieldOf(el) {
  if (!el || !el.dataset) return null;
  const d = el.dataset, s = S();
  if (d.p) return { sec: 'plan', id: null, f: d.p };
  const pick = (sec, v) => {
    const k = v.split(':'), x = s[sec][+k[0]];
    return x ? { sec, id: x.id, f: k[1] } : null;
  };
  if (d.sc) return pick('scenes', d.sc);
  if (d.r) return pick('rows', d.r);
  if (d.cc !== undefined) { const x = s.cards[+d.cc]; return x ? { sec: 'cards', id: x.id, f: 'cap' } : null; }
  return null;
}

// {sec, id, f} → 入力欄
function elementOf(fd) {
  const s = S();
  if (fd.sec === 'plan') return document.querySelector('[data-p="' + fd.f + '"]');
  const i = (s[fd.sec] || []).findIndex((x) => x.id === fd.id);
  if (i < 0) return null;
  if (fd.sec === 'scenes') return document.querySelector('[data-sc="' + i + ':' + fd.f + '"]');
  if (fd.sec === 'rows') return document.querySelector('[data-r="' + i + ':' + fd.f + '"]');
  if (fd.sec === 'cards' && fd.f === 'cap') return document.querySelector('[data-cc="' + i + '"]');
  return null;
}

function ytextOf(fd) {
  if (!doc || !fd) return null;
  let m;
  if (fd.sec === 'plan') m = doc.getMap('plan');
  else {
    const a = doc.getArray(fd.sec);
    for (let i = 0; i < a.length; i++) if (a.get(i).get('id') === fd.id) { m = a.get(i); break; }
  }
  const t = m && m.get(fd.f);
  return t instanceof Y.Text ? t : null;
}

const isField = (el) => el && /^(INPUT|TEXTAREA)$/.test(el.tagName) && fieldOf(el);

// ---------- ほかの人の変更を画面に入れる ----------

function applyRemote(fn) {
  // 先に、まだ入れていない手元の変更を Yjs に入れる（上書きしないように）
  push(true);
  const a = document.activeElement;
  const fd = isField(a) ? fieldOf(a) : null;
  let rel = null;
  if (fd) {
    const t = ytextOf(fd);
    if (t && t.toString() === a.value) {
      rel = [Y.createRelativePositionFromTypeIndex(t, a.selectionStart || 0), Y.createRelativePositionFromTypeIndex(t, a.selectionEnd || 0)];
    }
  }
  changedSecs.clear();
  fn();
  if (!changedSecs.size) return;
  const before = {};
  for (const k of changedSecs) before[k] = idsOf(k);
  applying = true;
  try {
    for (const k of changedSecs) g('secSet')(k, readSec(doc, k));
  } finally { applying = false; }
  // 画面に出す
  const structural = [...changedSecs].some((k) => idsOf(k) !== before[k]);
  if (changedSecs.has('memos')) {
    const m = document.getElementById('memos');
    if (m && typeof g('memoHtml') === 'function') m.innerHTML = g('memoHtml')();
  }
  const sel = () => {
    if (!fd || !rel) return null;
    const t = ytextOf(fd);
    if (!t) return null;
    const p = rel.map((r) => Y.createAbsolutePositionFromRelativePosition(r, doc));
    return p[0] && p[1] ? [p[0].index, p[1].index] : null;
  };
  if (composing) {
    // 変換中：書いている欄には触らない。ほかの欄だけ書き換え、描き直しは変換のあとにする
    if (!fd || structural) pendingRender = { fd, rel };
    else { updateFields(a, null, true); if (CB()) CB().defer = true; }
  } else if (!fd || structural) {
    renderKeep(fd, sel());
  } else {
    // 表示中の欄を、その場で書き換える。ほかの表示は、欄から出たときに描き直す
    updateFields(a, sel());
    if (typeof g('head') === 'function') g('head')();
    if (CB()) CB().defer = true;
  }
  drawCursors();
}

function valueFor(el) {
  const fd = fieldOf(el);
  if (!fd) return null;
  if (fd.sec === 'plan') return S().plan[fd.f];
  const x = S()[fd.sec].find((o) => o.id === fd.id);
  return x ? x[fd.f] : null;
}

function updateFields(focused, sel, skipFocused) {
  const els = document.querySelectorAll('#view [data-p],#view [data-sc],#view [data-r],#view [data-cc]');
  for (const el of els) {
    if (!/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) continue;
    if (skipFocused && el === focused) continue;
    const v = valueFor(el);
    if (v == null || String(v) === el.value) continue;
    el.value = String(v);
    if (el === focused && sel) el.setSelectionRange(sel[0], sel[1]);
  }
  if (focused && sel && document.activeElement === focused && (focused.selectionStart !== sel[0] || focused.selectionEnd !== sel[1])) focused.setSelectionRange(sel[0], sel[1]);
}

// 変換が終わったら：たまっていた描き直しをして、手元の変更を送る
function afterCompose() {
  if (composing) return;
  if (pendingRender) {
    const { fd, rel } = pendingRender;
    pendingRender = null;
    let sel = null;
    if (fd && rel && doc) {
      try {
        const p = rel.map((r) => Y.createAbsolutePositionFromRelativePosition(r, doc));
        if (p[0] && p[1]) sel = [p[0].index, p[1].index];
      } catch { /* 位置がわからない */ }
    }
    push(true);
    renderKeep(fd, sel);
  } else push();
}

// 描き直して、書いていた欄に戻る
function renderKeep(fd, sel) {
  if (composing) { pendingRender = { fd, rel: null }; return; }
  const v = document.getElementById('view');
  const top = v ? v.scrollTop : 0;
  const a = document.activeElement;
  const memoFocus = a && a.id === 'mi';
  g('render')();
  if (v) v.scrollTop = top;
  if (fd) {
    const el = elementOf(fd);
    if (el) {
      el.focus({ preventScroll: true });
      if (sel) try { el.setSelectionRange(sel[0], sel[1]); } catch { /* 選べない欄 */ }
    }
  } else if (memoFocus) {
    const mi = document.getElementById('mi');
    if (mi) mi.focus({ preventScroll: true });
  }
}

// ---------- WebSocket ----------

function send(buf) {
  if (ws && ws.readyState === 1) ws.send(buf);
}

function newDoc() {
  if (aw) { aw.destroy(); }
  if (doc) doc.destroy();
  doc = new Y.Doc();
  synced = false;
  doc.on('update', (u, origin) => {
    if (origin !== LOCAL) return;
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, MSG_SYNC);
    syncProtocol.writeUpdate(e, u);
    send(encoding.toUint8Array(e));
  });
  doc.on('afterTransaction', (tr) => {
    if (tr.origin === LOCAL) return;
    for (const t of tr.changed.keys()) {
      let x = t;
      while (x && x._item) x = x._item.parent;
      for (const [k, v] of doc.share) if (v === x) changedSecs.add(k);
    }
  });
  aw = new awarenessProtocol.Awareness(doc);
  aw.on('update', ({ added, updated, removed }, origin) => {
    if (origin === LOCAL) {
      const e = encoding.createEncoder();
      encoding.writeVarUint(e, MSG_AWARENESS);
      encoding.writeVarUint8Array(e, awarenessProtocol.encodeAwarenessUpdate(aw, added.concat(updated, removed)));
      send(encoding.toUint8Array(e));
    } else {
      drawCursors();
      // オンラインの人の一覧（ヘッダー）を、すぐ描き直す
      if (added.length || removed.length) { clearTimeout(headT); headT = setTimeout(() => { if (typeof g('head') === 'function') g('head')(); }, 100); }
    }
  });
  setMe();
}

let roleSig = null;
function setMe() {
  const c = CB();
  if (!aw || !c || !c.me) return;
  // 役割が変わったら、書ける部分が変わるので、つなぎ直す（チケットを取り直す）
  const sig = (c.me.roles || []).join(',');
  if (roleSig !== null && sig !== roleSig && ws) { roleSig = sig; reconnect(0, false); return; }
  roleSig = sig;
  const st = aw.getLocalState() || {};
  aw.setLocalState(Object.assign({}, st, { name: c.me.name, uid: c.me.uid, color: colorOf(c.me.uid || c.pid || '') }));
}

// 比べるため：共有しない img を除いた写し
function stripImg(v) {
  return JSON.parse(JSON.stringify(v === undefined ? null : v, (k, x) => (k === 'img' || x === undefined ? undefined : x)));
}

const secEmpty = (k) => (k === 'plan' ? doc.getMap('plan').size === 0 : doc.getArray(k).length === 0);

function firstSync() {
  synced = true;
  // サーバーの文書の部分ごとに：中身があれば画面に入れる。空なら、手元の内容を入れる（下の push）
  applying = true;
  let got = false;
  try {
    for (const k of SECS) {
      if (secEmpty(k)) continue;
      const v = readSec(doc, k);
      // 画面と同じなら入れない（つなぎ直すたびに描き直して、画面が揺れないように）
      if (JSON.stringify(v) === JSON.stringify(stripImg(secVal(k)))) continue;
      g('secSet')(k, v);
      got = true;
    }
  } finally { applying = false; }
  if (got) renderKeep(isField(document.activeElement) ? fieldOf(document.activeElement) : null, null);
  push();
  if (!on) { on = true; if (ever && !denies) toast('同時編集に、つなぎ直しました'); }
  ever = true;
  wait = 1000;
  sendCursor();
  // しばらく断られなければ、数え直す
  const d0 = denies;
  setTimeout(() => { if (denies === d0) denies = 0; }, 20000);
}

function onMessage(ev) {
  const d = decoding.createDecoder(new Uint8Array(ev.data));
  const type = decoding.readVarUint(d);
  if (type === MSG_SYNC) {
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, MSG_SYNC);
    let kind;
    if (synced) applyRemote(() => { kind = syncProtocol.readSyncMessage(d, e, doc, 'remote'); });
    else kind = syncProtocol.readSyncMessage(d, e, doc, 'remote');
    if (encoding.length(e) > 1) send(encoding.toUint8Array(e));
    if (kind === syncProtocol.messageYjsSyncStep2 && !synced) firstSync();
  } else if (type === MSG_AWARENESS) {
    awarenessProtocol.applyAwarenessUpdate(aw, decoding.readVarUint8Array(d), 'remote');
  } else if (type === MSG_DENY) {
    const why = decoding.readVarString(d);
    // 何度も続くときは、知らせるのは 1 回だけ。つなぎ直すのも、間をあける（すぐだと、描き直しがくり返されて画面が揺れる）
    if (!denies) toast(why === 'big' ? '大きすぎて共有できません' : 'この部分を編集する権限がありません');
    denies++;
    // 手元の文書を作り直して、サーバーの内容に合わせる
    reconnect(Math.min(1000 * 2 ** (denies - 1), 30000), true);
  }
}

function reconnect(ms, fresh) {
  clearTimeout(timer);
  if (ws) { const w = ws; ws = null; w.onclose = null; try { w.close(); } catch { /* 閉じている */ } }
  if (fresh) newDoc();
  timer = setTimeout(connect, ms);
}

function connect() {
  const Y_ = W.YSW;
  Y_.api('ticket', {}).then((j) => {
    if (!j.ws) return; // 同時編集のサーバーがない：今までどおり（D1 の同期）
    writable = Array.isArray(j.write) ? j.write : null;
    const u = new URL('api/p/' + encodeURIComponent(Y_.pj) + '/ws?t=' + encodeURIComponent(j.t), location.href);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    const s = new WebSocket(u.toString());
    s.binaryType = 'arraybuffer';
    ws = s;
    s.onopen = () => {
      const e = encoding.createEncoder();
      encoding.writeVarUint(e, MSG_SYNC);
      syncProtocol.writeSyncStep1(e, doc);
      send(encoding.toUint8Array(e));
      setMe();
      sendCursor();
    };
    s.onmessage = onMessage;
    s.onclose = () => {
      if (ws !== s) return;
      ws = null;
      if (on) { on = false; toast('同時編集の接続が切れました。つなぎ直しています'); }
      // 手元の Yjs の文書は残す（つなぎ直したときに、そのあいだの変更をまとめて送る）
      synced = synced && doc && !isEmpty(doc);
      awarenessProtocol.removeAwarenessStates(aw, [...aw.getStates().keys()].filter((id) => id !== doc.clientID), 'remote');
      wait = Math.min(wait * 2, 15000);
      timer = setTimeout(connect, wait);
    };
  }).catch(() => {
    wait = Math.min(wait * 2, 15000);
    timer = setTimeout(connect, wait);
  });
}

// ---------- 自分のカーソルを送る ----------

let lastCur = '';
function sendCursor() {
  if (!aw) return;
  const a = document.activeElement;
  let cur = null;
  if (isField(a)) {
    const fd = fieldOf(a), t = ytextOf(fd);
    if (t && t.toString() === a.value) {
      cur = {
        sec: fd.sec, id: fd.id, f: fd.f,
        a: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(t, a.selectionStart || 0)),
        h: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(t, a.selectionEnd || 0)),
      };
    } else if (fd) cur = { sec: fd.sec, id: fd.id, f: fd.f };
  }
  const j = JSON.stringify(cur);
  if (j === lastCur) return;
  lastCur = j;
  aw.setLocalStateField('cur', cur);
}
let curT = null;
function cursorSoon() { clearTimeout(curT); curT = setTimeout(sendCursor, 60); }

// ---------- ほかの人のカーソルを描く ----------

let layer = null;
// 本文（#view）の中に置く：本文と一緒にスクロールし、本文の外（ヘッダーなど）には出ない
function ensureLayer() {
  const v = document.getElementById('view');
  if (layer && layer.parentNode === v) return layer;
  if (getComputedStyle(v).position === 'static') v.style.position = 'relative';
  layer = document.createElement('div');
  layer.id = 'ywc';
  layer.setAttribute('aria-hidden', 'true');
  layer.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;pointer-events:none;z-index:5';
  v.appendChild(layer);
  return layer;
}

const MIRROR = ['boxSizing', 'width', 'height', 'overflowX', 'overflowY', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'fontStyle', 'fontVariant', 'fontWeight', 'fontStretch', 'fontSize', 'lineHeight', 'fontFamily', 'textAlign', 'textTransform', 'textIndent', 'letterSpacing', 'wordSpacing', 'tabSize', 'whiteSpace', 'wordBreak', 'overflowWrap'];
let mirror = null;
// 欄の中の index の位置（画面の座標）
function caretXY(el, index) {
  const cs = getComputedStyle(el);
  if (!mirror) { mirror = document.createElement('div'); mirror.style.cssText = 'position:absolute;visibility:hidden;left:-9999px;top:0'; document.body.appendChild(mirror); }
  for (const p of MIRROR) mirror.style[p] = cs[p];
  const ta = el.tagName === 'TEXTAREA';
  mirror.style.whiteSpace = ta ? 'pre-wrap' : 'pre';
  mirror.style.overflow = 'hidden';
  mirror.textContent = el.value.slice(0, index);
  const sp = document.createElement('span');
  sp.textContent = el.value.slice(index) || '.';
  mirror.appendChild(sp);
  const r = el.getBoundingClientRect();
  const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.4;
  return {
    x: r.left + sp.offsetLeft - el.scrollLeft,
    y: r.top + sp.offsetTop - el.scrollTop + (ta ? 0 : Math.max(0, (el.clientHeight - lh) / 2 - parseFloat(cs.paddingTop))),
    h: lh, r,
  };
}

function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

// 描くのは、次の描画のときに 1 回だけ（スクロール・入力のたびに何度も描かない）
let drawReq = 0;
function drawCursors() {
  if (drawReq) return;
  drawReq = requestAnimationFrame(() => { drawReq = 0; drawCursorsNow(); });
}

let lastLayer = '';
function drawCursorsNow() {
  if (!aw) return;
  const L = ensureLayer();
  const v = L.parentNode, vb = v.getBoundingClientRect();
  // 画面の座標 → 本文の中の座標
  const X = (x) => x - vb.left - v.clientLeft + v.scrollLeft;
  const Yc = (y) => y - vb.top - v.clientTop + v.scrollTop;
  let h = '';
  aw.getStates().forEach((st, id) => {
    if (id === doc.clientID || !st || !st.cur || !st.name) return;
    const c = st.cur, el = elementOf(c);
    if (!el || !el.offsetParent) return;
    const color = /^#[0-9a-f]{6}$/i.test(st.color || '') ? st.color : '#888888';
    const r = el.getBoundingClientRect();
    // 欄の枠
    h += '<div style="position:absolute;left:' + X(r.left - 1) + 'px;top:' + Yc(r.top - 1) + 'px;width:' + (r.width + 2) + 'px;height:' + (r.height + 2) + 'px;border:1px solid ' + color + ';border-radius:3px;box-sizing:border-box"></div>';
    let x = r.left, y = r.top, lh = 18;
    const t = ytextOf(c);
    if (t && c.a) {
      try {
        const pa = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(c.a), doc);
        if (pa) {
          const p = caretXY(el, Math.min(pa.index, el.value.length));
          x = p.x; y = p.y; lh = p.h;
        }
      } catch { /* 位置がわからない */ }
      if (x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 2 && y + lh <= r.bottom + 2) {
        h += '<div style="position:absolute;left:' + X(x - 1) + 'px;top:' + Yc(y) + 'px;width:2px;height:' + lh + 'px;background:' + color + '"></div>';
      } else { x = r.left; y = r.top; }
    }
    h += '<div style="position:absolute;left:' + X(r.right + 1) + 'px;transform:translateX(-100%);top:' + Yc(r.top - 17) + 'px;background:' + color + ';color:#fff;font-size:11px;line-height:16px;padding:0 4px;border-radius:3px 3px 0 0;white-space:nowrap;font-family:inherit">' + esc(st.name) + '</div>';
  });
  if (h === lastLayer && L.dataset.drawn) return; // 変わっていない
  // 名前の札などが本文の外にはみ出して、スクロールの範囲（とスクロールバー）を変えないように、本文の大きさで切る
  L.style.display = 'none';
  const sw = v.scrollWidth, sh = v.scrollHeight;
  L.style.display = '';
  L.style.width = sw + 'px';
  L.style.height = sh + 'px';
  L.style.overflow = 'hidden';
  L.innerHTML = h;
  L.dataset.drawn = '1';
  lastLayer = h;
}

// ---------- 始める ----------

function start() {
  if (!W.YSW || !W.YSW.ws || doc) return;
  newDoc();
  connect();
  document.addEventListener('selectionchange', cursorSoon);
  document.addEventListener('focusin', cursorSoon);
  document.addEventListener('focusout', cursorSoon);
  document.addEventListener('input', cursorSoon);
  document.addEventListener('compositionstart', () => { composing = true; }, true);
  document.addEventListener('compositionend', () => { composing = false; setTimeout(afterCompose, 0); }, true);
  // 欄から出たら、変換が残っていても終わりにする
  document.addEventListener('focusout', () => { if (composing) { composing = false; setTimeout(afterCompose, 0); } }, true);
  addEventListener('scroll', () => drawCursors(), true);
  addEventListener('resize', () => drawCursors());
  // 描き直し（render）のあとにも、カーソルを描き直す
  const v = document.getElementById('view');
  if (v) new MutationObserver(() => { requestAnimationFrame(drawCursors); }).observe(v, { childList: true });
  addEventListener('beforeunload', () => { if (aw) awarenessProtocol.removeAwarenessStates(aw, [doc.clientID], LOCAL); });
}

W.YSWC = {
  start,
  active: () => synced,
  push,
  me: setMe,
  peers: () => {
    if (!aw) return [];
    const o = [];
    aw.getStates().forEach((st, id) => { if (id !== doc.clientID && st && st.name) o.push({ name: st.name, uid: st.uid, color: st.color }); });
    return o;
  },
};
