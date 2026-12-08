// チームで使うための共有の保存先（Cloudflare Pages Functions ＋ D1）
// - 画面（team.js、デスクトップ版の Scenario Writer・Yahibo Portal）が、claude.ai の db・user・room と同じ形で使う
// - 保存するもの：docs（path → JSON）。変わるたびに通し番号 ver を進め、画面は ver より新しいものだけを取りに来る
// - 人の見分け：端末ごとの pid と合い言葉 tok。最初に来たときに tok を覚え、次からは同じ tok でなければ断る
// - プロジェクト（MatsukoEditor の docs/suite-plan.md の段階 S4）：
//   - 中身は p/{プロジェクト}/… に置く（meta/project・members/{pid}・sections/{部分}・log/{id}）
//   - 一覧は projects の表。作る・参加する（招待コード）・名前を変える・削除するの API がある
//   - 前からのデータは、プロジェクト main に移す。main だけは、まだだれもいなければ最初に開いた人が管理者になる（今までのブラウザ版と同じ）
// - 権限：そのプロジェクトのメンバー（members/{pid}）だけが読み書きできる。メンバーでない人は、招待コードを付けて自分を「閲覧者」で登録することだけできる
//   役割ごとの書ける範囲は、画面の canSec と同じにしている
// - デスクトップ版（Tauri）の画面から使えるように、CORS で tauri://localhost などを許す
// - Microsoft アカウントでのログイン（学校用・職場用・個人）：ID トークンを確かめて、どの端末でも同じ pid（ms_…）にする
//   その端末の合い言葉は sessions の表に置く（ログインした pid は、合い言葉を最初に来た人が決めることはできない）
// - ゲスト：管理者が閲覧のリンク（meta/project の view）を作ると、そのキー（x-view）を持つ人は閲覧だけできる
// - 共同作成：/api/p/{id}/ticket で 1 分だけのチケットを出し、/api/p/{id}/ws で Durable Object（ROOM）に渡す
//   Durable Object がまだ空なら、D1 の sections から最初の中身を入れる
import { CLIENT_ID } from '../_config.js';

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS docs (path TEXT PRIMARY KEY, col TEXT NOT NULL, data TEXT, ver INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS docs_ver ON docs (ver)',
  'CREATE INDEX IF NOT EXISTS docs_col ON docs (col)',
  'CREATE TABLE IF NOT EXISTS users (pid TEXT PRIMARY KEY, tok TEXT NOT NULL, created INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS presence2 (pj TEXT NOT NULL, pid TEXT NOT NULL, p TEXT, ts INTEGER NOT NULL, PRIMARY KEY (pj, pid))',
  'CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL, by TEXT)',
  'CREATE TABLE IF NOT EXISTS counter (k TEXT PRIMARY KEY, v INTEGER NOT NULL)',
  "INSERT OR IGNORE INTO counter (k, v) VALUES ('ver', 0)",
  "INSERT OR IGNORE INTO counter (k, v) VALUES ('schema', 1)",
  'CREATE TABLE IF NOT EXISTS sessions (h TEXT PRIMARY KEY, pid TEXT NOT NULL, created INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS sessions_pid ON sessions (pid)',
  'CREATE TABLE IF NOT EXISTS tickets (t TEXT PRIMARY KEY, pj TEXT NOT NULL, w TEXT NOT NULL, exp INTEGER NOT NULL)',
];
let ready = false;
const PEER_MS = 9000;
const MAX_DOC = 1800000; // D1 の 1 行の上限（約 2MB）より少し小さく
const MAIN = 'main';

const ADMIN = '管理者';
const VIEWER = '閲覧者';
// 画面の canSec と同じ：その部分を書ける役割（管理者はすべて）
const SEC_ROLES = {
  plan: ['企画担当'],
  rows: ['台本担当'],
  scenes: ['企画担当', '台本担当', '講師・ディレクター', '確認担当'],
  cards: ['台本担当'],
};

// デスクトップ版の画面の出どころ（Windows は http(s)://tauri.localhost、Mac・Linux は tauri://localhost）
const DESKTOP = ['tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost'];

function cors(req) {
  const o = req.headers.get('origin');
  if (!o || !DESKTOP.includes(o)) return {};
  return {
    'access-control-allow-origin': o,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type, x-pid, x-tok, x-view',
    'access-control-max-age': '86400',
    vary: 'origin',
  };
}

let CORS = {};
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS } });

async function sha(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function rnd(n, abc = '0123456789ABCDEFGHJKMNPQRSTVWXYZ') {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return [...a].map((x) => abc[x % abc.length]).join('');
}
// 画面の genCode・newUid と同じ形
const genCode = () => rnd(6, 'ABCDEFGHJKMNPQRSTVWXYZ23456789');
const newUid = () => 'U-' + rnd(8);

async function setup(db) {
  if (ready) return;
  await db.batch(SCHEMA.map((q) => db.prepare(q)));
  const sv = await db.prepare("SELECT v FROM counter WHERE k = 'schema'").first();
  if (sv.v < 2) await migrate2(db);
  ready = true;
}

// 段階 S4 の前のデータ（1 つのプロジェクト）を、プロジェクト main に移す
async function migrate2(db) {
  const st = [
    db.prepare("UPDATE docs SET path = 'p/main/' || path, col = 'p/main/' || col WHERE path NOT LIKE 'p/%'"),
    db.prepare('DROP TABLE IF EXISTS presence'),
  ];
  await db.batch(st);
  const meta = await getDoc(db, 'p/main/meta/project');
  if (meta) {
    const plan = await getDoc(db, 'p/main/sections/plan');
    let name = 'プロジェクト';
    try { name = (plan && JSON.parse(plan.j).title) || name; } catch { /* そのまま */ }
    await db.prepare('INSERT OR IGNORE INTO projects (id, name, created, by) VALUES (?, ?, ?, ?)').bind(MAIN, name, meta.created || Date.now(), null).run();
  }
  await db.prepare("UPDATE counter SET v = 2 WHERE k = 'schema'").run();
}

const getDoc = async (db, path) => {
  const r = await db.prepare('SELECT data FROM docs WHERE path = ?').bind(path).first();
  return r && r.data != null ? JSON.parse(r.data) : null;
};

async function nextVer(db) {
  const r = await db.prepare("UPDATE counter SET v = v + 1 WHERE k = 'ver' RETURNING v").first();
  return r.v;
}

async function put(db, path, data) {
  const col = path.split('/').slice(0, -1).join('/');
  const v = await nextVer(db);
  await db.prepare('INSERT INTO docs (path, col, data, ver) VALUES (?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET data = excluded.data, ver = excluded.ver')
    .bind(path, col, data == null ? null : JSON.stringify(data), v).run();
  return v;
}

// 人を確かめる。初めての pid なら tok を覚える。ログインした pid（ms_…）は sessions で確かめる
async function who(req, db) {
  const pid = req.headers.get('x-pid') || '';
  const tok = req.headers.get('x-tok') || '';
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(pid) || tok.length < 16) return null;
  const h = await sha(tok);
  if (pid.startsWith('ms_')) {
    const s = await db.prepare('SELECT 1 FROM sessions WHERE h = ? AND pid = ?').bind(h, pid).first();
    return s ? pid : null;
  }
  const u = await db.prepare('SELECT tok FROM users WHERE pid = ?').bind(pid).first();
  if (!u) await db.prepare('INSERT INTO users (pid, tok, created) VALUES (?, ?, ?)').bind(pid, h, Date.now()).run();
  else if (u.tok !== h) return null;
  return pid;
}

const roles = (m) => (m && Array.isArray(m.roles) ? m.roles : []);
const has = (m, r) => roles(m).includes(r);
const isRel = (p) => typeof p === 'string' && /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)+$/.test(p) && p.length < 200;
const isId = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(s);
const cleanName = (s, d) => (typeof s === 'string' && s.trim() ? s.trim().slice(0, 80) : d);

// 書いてよいか（path はプロジェクトの中の場所）
function canWrite(me, pid, path, op, data, old) {
  const [c, id] = path.split('/');
  const admin = has(me, ADMIN);
  if (c === 'meta') return admin;
  if (c === 'members') {
    if (admin) return true;
    if (id !== pid) return false;
    // 自分の名前は変えてよい。役割は変えられない
    if (op === 'delete') return false;
    const next = op === 'update' ? Object.assign({}, old, data) : data;
    return JSON.stringify(roles(next)) === JSON.stringify(roles(old));
  }
  if (c === 'sections') {
    if (admin) return true;
    const need = SEC_ROLES[id];
    if (need) return need.some((r) => has(me, r));
    return roles(me).some((r) => r !== VIEWER);
  }
  if (c === 'log') return op === 'add';
  return admin;
}

// ---------- プロジェクトの一覧・作成・参加・名前・削除 ----------

async function listProjects(db, pid) {
  const rows = (await db.prepare("SELECT path, data FROM docs WHERE path LIKE 'p/%/members/' || ? AND data IS NOT NULL").bind(pid).all()).results;
  const out = [];
  for (const r of rows) {
    const id = r.path.split('/')[1];
    const pj = await db.prepare('SELECT name, created FROM projects WHERE id = ?').bind(id).first();
    if (!pj) continue;
    const n = await db.prepare("SELECT COUNT(*) AS n FROM docs WHERE col = ? AND data IS NOT NULL").bind('p/' + id + '/members').first();
    const me = JSON.parse(r.data);
    out.push({ id, name: pj.name, created: pj.created, roles: roles(me), members: n.n });
  }
  out.sort((a, b) => b.created - a.created);
  return out;
}

async function createProject(db, pid, b) {
  const name = cleanName(b.name, '新しいプロジェクト');
  let id;
  do { id = 'pj' + rnd(10).toLowerCase(); } while (await db.prepare('SELECT 1 FROM projects WHERE id = ?').bind(id).first());
  const now = Date.now();
  await db.prepare('INSERT INTO projects (id, name, created, by) VALUES (?, ?, ?, ?)').bind(id, name, now, pid).run();
  await put(db, 'p/' + id + '/meta/project', { code: genCode(), created: now });
  await put(db, 'p/' + id + '/members/' + pid, { uid: newUid(), name: cleanName(b.me, '管理者'), roles: [ADMIN], joined: now });
  return { id, name };
}

async function joinProject(db, pid, b) {
  const code = String(b.code || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{6}$/.test(code)) return json({ error: '招待コードが違います' }, 403);
  const r = await db.prepare("SELECT path FROM docs WHERE path LIKE 'p/%/meta/project' AND json_extract(data, '$.code') = ?").bind(code).first();
  if (!r) return json({ error: '招待コードが違います' }, 403);
  const id = r.path.split('/')[1];
  const pj = await db.prepare('SELECT name FROM projects WHERE id = ?').bind(id).first();
  if (!pj && id !== MAIN) return json({ error: '招待コードが違います' }, 403);
  const path = 'p/' + id + '/members/' + pid;
  if (!(await getDoc(db, path))) await put(db, path, { uid: newUid(), name: cleanName(b.name, '参加者'), roles: [VIEWER], joined: Date.now() });
  return json({ ok: true, id, name: pj ? pj.name : 'プロジェクト' });
}

async function deleteProject(db, id) {
  await db.batch([
    db.prepare("DELETE FROM docs WHERE path LIKE ? ESCAPE '\\'").bind('p/' + id.replace(/[\\%_]/g, '\\$&') + '/%'),
    db.prepare('DELETE FROM projects WHERE id = ?').bind(id),
    db.prepare('DELETE FROM presence2 WHERE pj = ?').bind(id),
  ]);
  // 消したことを、開いている画面に届ける（通し番号だけ進める）
  await nextVer(db);
}

// ---------- 1 つのプロジェクトの中（今までの API） ----------

async function inProject(req, db, pid, id, route) {
  const pre = 'p/' + id + '/';
  const known = await db.prepare('SELECT 1 FROM projects WHERE id = ?').bind(id).first();
  const project = await getDoc(db, pre + 'meta/project');
  if (!known && !(id === MAIN)) return json({ error: 'プロジェクトがありません' }, 404);
  const me = await getDoc(db, pre + 'members/' + pid);
  // main で、まだプロジェクトがない（最初の 1 人）か、メンバーなら、全部読み書きできる
  const open = id === MAIN && !project;
  const member = open || !!me;
  const guest = !member && !!project && !!project.view && req.headers.get('x-view') === project.view;

  if (route === 'sync' && req.method === 'GET') {
    const since = Math.max(0, +new URL(req.url).searchParams.get('since') || 0);
    const rows = (await db.prepare("SELECT path, data, ver FROM docs WHERE ver > ? AND path LIKE ? ESCAPE '\\' ORDER BY ver").bind(since, pre.replace(/[\\%_]/g, '\\$&') + '%').all()).results;
    const top = await db.prepare("SELECT v FROM counter WHERE k = 'ver'").first();
    let docs = rows.map((r) => ({ path: r.path.slice(pre.length), data: r.data == null ? null : JSON.parse(r.data) }));
    if (guest) {
      // ゲスト：中身とメンバーの名前は見せる。招待コード・閲覧のキー・履歴は見せない
      docs = docs.filter((d) => !d.path.startsWith('log/'))
        .map((d) => (d.path === 'meta/project' && d.data ? { path: d.path, data: { created: d.data.created } } : d));
    } else if (!member) {
      // メンバーでない人には、参加するのに要るものだけ（招待コードは見せない）
      docs = docs.filter((d) => d.path === 'meta/project' || d.path.startsWith('members/'))
        .map((d) => (d.path === 'meta/project' && d.data ? { path: d.path, data: { created: d.data.created } } : d));
    }
    const now = Date.now();
    const pr = member ? (await db.prepare('SELECT pid, p FROM presence2 WHERE pj = ? AND ts > ?').bind(id, now - PEER_MS).all()).results : [];
    return json({ ver: top.v, member, guest, gone: !known && !open && id !== MAIN, docs, peers: pr.map((r) => ({ isMe: r.pid === pid, presence: JSON.parse(r.p || 'null') })) });
  }

  if (route === 'presence' && req.method === 'POST') {
    if (!member) return json({ ok: true });
    const b = await req.json().catch(() => ({}));
    await db.prepare('INSERT INTO presence2 (pj, pid, p, ts) VALUES (?, ?, ?, ?) ON CONFLICT(pj, pid) DO UPDATE SET p = excluded.p, ts = excluded.ts')
      .bind(id, pid, JSON.stringify(b.p ?? null).slice(0, 4000), Date.now()).run();
    return json({ ok: true });
  }

  if (route === 'ticket' && req.method === 'POST') {
    if (!member && !guest) return json({ error: 'メンバーではありません' }, 403);
    if (!ROOM_NS) return json({ ws: false });
    const write = guest ? [] : open ? SECS : SECS.filter((k) => canWrite(me, pid, 'sections/' + k, 'set', null, null));
    await seedRoom(db, id);
    const t = rnd(32);
    const now = Date.now();
    await db.batch([
      db.prepare('DELETE FROM tickets WHERE exp < ?').bind(now),
      db.prepare('INSERT INTO tickets (t, pj, w, exp) VALUES (?, ?, ?, ?)').bind(await sha(t), id, write.join(','), now + 60000),
    ]);
    return json({ ws: true, t, write });
  }

  if (route === 'share' && req.method === 'POST') {
    // ゲストの閲覧リンクを作る・やめる（管理者だけ）
    if (!has(me, ADMIN) || !project) return json({ error: 'この操作の権限がありません' }, 403);
    const b = await req.json().catch(() => ({}));
    const next = Object.assign({}, project);
    if (b.on) next.view = project.view && !b.renew ? project.view : rnd(24, 'abcdefghijkmnpqrstuvwxyz23456789');
    else delete next.view;
    await put(db, pre + 'meta/project', next);
    return json({ ok: true, view: next.view || null });
  }

  if (route === 'write' && req.method === 'POST') {
    const b = await req.json().catch(() => null);
    if (!b || !['set', 'update', 'delete', 'add'].includes(b.op)) return json({ error: '形が違います' }, 400);
    let path = b.path;
    if (b.op === 'add') {
      if (typeof path !== 'string' || !/^[A-Za-z0-9_-]+$/.test(path)) return json({ error: '形が違います' }, 400);
      path = path + '/' + Date.now().toString(36) + crypto.randomUUID().slice(0, 6);
    }
    if (!isRel(path)) return json({ error: '形が違います' }, 400);
    const size = b.data === undefined ? 0 : JSON.stringify(b.data).length;
    if (size > MAX_DOC) return json({ error: '大きすぎて保存できません' }, 413);
    const old = await getDoc(db, pre + path);

    if (!member) {
      // main を作った最初の 1 人：まだだれもメンバーでなければ、自分を管理者で登録できる
      const first = id === MAIN && b.op === 'set' && path === 'members/' + pid &&
        !(await db.prepare("SELECT 1 FROM docs WHERE col = ? AND data IS NOT NULL LIMIT 1").bind(pre + 'members').first());
      // 招待コードで参加：自分を「閲覧者」で登録するだけ
      const ok = first || (b.op === 'set' && path === 'members/' + pid && b.invite && project && String(b.invite).toUpperCase() === project.code &&
        JSON.stringify(roles(b.data)) === JSON.stringify([VIEWER]));
      if (!ok) return json({ error: b.invite ? '招待コードが違います' : 'メンバーではありません' }, 403);
    } else if (!open && !canWrite(me, pid, path, b.op, b.data, old)) return json({ error: 'この操作の権限がありません' }, 403);
    if (open && path !== 'meta/project' && path !== 'members/' + pid) {
      // 最初の 1 人がプロジェクトを作る前は、ほかのものを書かない
      return json({ error: 'プロジェクトがまだありません' }, 409);
    }

    if (b.op === 'update' && !old) return json({ error: 'missing' }, 404);
    const data = b.op === 'delete' ? null : b.op === 'update' ? Object.assign({}, old, b.data) : b.data;
    const ver = await put(db, pre + path, data);
    // main の最初の 1 人が meta/project を作ったら、一覧にも載せる
    if (open && path === 'meta/project' && data) await db.prepare('INSERT OR IGNORE INTO projects (id, name, created, by) VALUES (?, ?, ?, ?)').bind(MAIN, 'プロジェクト', data.created || Date.now(), pid).run();
    // 企画書の番組名が変わったら、一覧の名前も合わせる
    if (path === 'sections/plan' && data && data.j) {
      try { const t = JSON.parse(data.j).title; if (t) await db.prepare('UPDATE projects SET name = ? WHERE id = ?').bind(cleanName(t, 'プロジェクト'), id).run(); } catch { /* そのまま */ }
    }
    return json({ ok: true, path, ver, data });
  }

  return json({ error: 'ありません' }, 404);
}

// ---------- 共同作成（Durable Object） ----------

const SECS = ['plan', 'scenes', 'rows', 'cards', 'memos'];
let ROOM_NS = null;
const room = (id) => ROOM_NS.get(ROOM_NS.idFromName(id));

// Durable Object が空なら、D1 の sections を最初の中身にする
async function seedRoom(db, id) {
  const st = room(id);
  const e = await (await st.fetch('https://room/empty')).json();
  if (!e.empty) return;
  const o = {};
  for (const k of SECS) {
    const d = await getDoc(db, 'p/' + id + '/sections/' + k);
    if (!d || typeof d.j !== 'string') continue;
    try { o[k] = JSON.parse(d.j); } catch { /* そのまま */ }
  }
  if (Object.keys(o).length) await st.fetch('https://room/seed', { method: 'POST', body: JSON.stringify(o) });
}

async function toRoom(req, db, id) {
  if (!ROOM_NS) return json({ error: '共同作成のサーバーがつながっていません' }, 503);
  if (req.headers.get('upgrade') !== 'websocket') return json({ error: 'WebSocket だけです' }, 426);
  const t = new URL(req.url).searchParams.get('t') || '';
  const h = await sha(t);
  const r = await db.prepare('DELETE FROM tickets WHERE t = ? AND pj = ? AND exp > ? RETURNING w').bind(h, id, Date.now()).first();
  if (!r) return json({ error: 'チケットが違います' }, 403);
  const hd = new Headers();
  hd.set('upgrade', 'websocket');
  hd.set('x-write', r.w);
  return room(id).fetch(new Request('https://room/ws', { headers: hd }));
}

// ---------- Microsoft アカウントでのログイン ----------

const b64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const b64uJson = (s) => JSON.parse(new TextDecoder().decode(b64u(s)));
let JWKS = null, JWKS_AT = 0;

async function msKey(kid) {
  for (let i = 0; i < 2; i++) {
    if (!JWKS || Date.now() - JWKS_AT > 3600000 || i === 1) {
      const r = await fetch('https://login.microsoftonline.com/common/discovery/v2.0/keys');
      JWKS = (await r.json()).keys || [];
      JWKS_AT = Date.now();
    }
    const k = JWKS.find((x) => x.kid === kid);
    if (k) return k;
  }
  return null;
}

// ID トークン（RS256）を確かめて、中身を返す。違えば null
async function verifyIdToken(idt, clientId, nonce) {
  const part = String(idt || '').split('.');
  if (part.length !== 3) return null;
  let hd, pl;
  try { hd = b64uJson(part[0]); pl = b64uJson(part[1]); } catch { return null; }
  if (hd.alg !== 'RS256' || !hd.kid) return null;
  const k = await msKey(hd.kid);
  if (!k) return null;
  const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: k.n, e: k.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(part[2]), new TextEncoder().encode(part[0] + '.' + part[1]));
  if (!ok) return null;
  const now = Date.now() / 1000;
  if (pl.aud !== clientId || !(pl.exp > now - 300) || (pl.nbf && pl.nbf > now + 300)) return null;
  if (!pl.tid || !pl.oid || pl.iss !== 'https://login.microsoftonline.com/' + pl.tid + '/v2.0') return null;
  if (nonce && pl.nonce !== nonce) return null;
  return pl;
}

async function login(req, db, clientId) {
  if (!clientId) return json({ error: 'ログインの設定がありません' }, 503);
  const b = await req.json().catch(() => ({}));
  const pl = await verifyIdToken(b.id_token, clientId, b.nonce);
  if (!pl) return json({ error: 'ログインを確かめられませんでした' }, 401);
  const pid = 'ms_' + (await sha(pl.tid + ':' + pl.oid)).slice(0, 40);
  const tok = rnd(40, 'abcdefghijkmnpqrstuvwxyz23456789');
  const now = Date.now();
  await db.prepare('INSERT INTO sessions (h, pid, created) VALUES (?, ?, ?)').bind(await sha(tok), pid, now).run();
  // ログインする前の pid（この端末）で入っていたプロジェクトを、ログインした pid に移す
  const old = await who(req, db).catch(() => null);
  if (old && old !== pid && !old.startsWith('ms_')) {
    const rows = (await db.prepare("SELECT path, data FROM docs WHERE path LIKE 'p/%/members/' || ? AND data IS NOT NULL").bind(old).all()).results;
    for (const r of rows) {
      const np = r.path.slice(0, -old.length) + pid;
      if (!(await getDoc(db, np))) await put(db, np, JSON.parse(r.data));
      await put(db, r.path, null);
    }
  }
  return json({ pid, tok, name: cleanName(pl.name, ''), email: pl.preferred_username || pl.email || '' });
}

export async function onRequest(ctx) {
  const { request: req, env, params } = ctx;
  CORS = cors(req);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  const db = env.DB;
  const seg = params.path || [];
  const route = seg.join('/');
  ROOM_NS = env.ROOM || null;
  const clientId = env.MS_CLIENT_ID || CLIENT_ID;
  if (route === 'ping') return json({ ok: !!db, v: 3, clientId, ws: !!env.ROOM });
  if (!db) return json({ error: 'D1 のデータベース（DB）がつながっていません' }, 503);
  await setup(db);
  // WebSocket：ブラウザーはヘッダーを付けられないので、チケットで確かめる
  if (seg[0] === 'p' && isId(seg[1]) && seg[2] === 'ws' && seg.length === 3) return toRoom(req, db, seg[1]);
  if (route === 'login' && req.method === 'POST') return login(req, db, clientId);
  if (route === 'logout' && req.method === 'POST') {
    await db.prepare('DELETE FROM sessions WHERE h = ?').bind(await sha(req.headers.get('x-tok') || '')).run();
    return json({ ok: true });
  }
  const pid = await who(req, db);
  if (!pid) return json({ error: 'この端末を確かめられませんでした' }, 401);

  // プロジェクトの一覧・作成・参加
  if (route === 'projects' && req.method === 'GET') return json({ projects: await listProjects(db, pid) });
  if (route === 'projects' && req.method === 'POST') return json(await createProject(db, pid, await req.json().catch(() => ({}))));
  if (route === 'join' && req.method === 'POST') return joinProject(db, pid, await req.json().catch(() => ({})));
  // プロジェクトの名前を変える・削除する（管理者だけ）
  if (seg[0] === 'projects' && isId(seg[1]) && (seg[2] === 'rename' || seg[2] === 'delete') && req.method === 'POST') {
    const me = await getDoc(db, 'p/' + seg[1] + '/members/' + pid);
    if (!has(me, ADMIN)) return json({ error: 'この操作の権限がありません' }, 403);
    if (seg[2] === 'delete') { await deleteProject(db, seg[1]); return json({ ok: true }); }
    const b = await req.json().catch(() => ({}));
    await db.prepare('UPDATE projects SET name = ? WHERE id = ?').bind(cleanName(b.name, 'プロジェクト'), seg[1]).run();
    return json({ ok: true });
  }
  // 1 つのプロジェクトの中：p/{id}/sync など。前からの sync・write・presence は main
  if (seg[0] === 'p' && isId(seg[1]) && seg.length === 3) return inProject(req, db, pid, seg[1], seg[2]);
  if (seg.length === 1 && ['sync', 'write', 'presence'].includes(seg[0])) return inProject(req, db, pid, MAIN, seg[0]);
  return json({ error: 'ありません' }, 404);
}
