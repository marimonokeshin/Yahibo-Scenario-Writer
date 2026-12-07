// チームで使うための共有の保存先（Cloudflare Pages Functions ＋ D1）
// - 画面（team.js）が、claude.ai の db・user・room と同じ形で使う
// - 保存するもの：docs（path → JSON）。変わるたびに通し番号 ver を進め、画面は ver より新しいものだけを取りに来る
// - 人の見分け：ブラウザごとの pid と合い言葉 tok。最初に来たときに tok を覚え、次からは同じ tok でなければ断る
// - 権限：メンバー（members/{pid}）だけが読み書きできる。メンバーでない人は、招待コードを付けて自分を「閲覧者」で登録することだけできる
//   役割ごとの書ける範囲は、画面の canSec と同じにしている

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS docs (path TEXT PRIMARY KEY, col TEXT NOT NULL, data TEXT, ver INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS docs_ver ON docs (ver)',
  'CREATE TABLE IF NOT EXISTS users (pid TEXT PRIMARY KEY, tok TEXT NOT NULL, created INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS presence (pid TEXT PRIMARY KEY, p TEXT, ts INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS counter (k TEXT PRIMARY KEY, v INTEGER NOT NULL)',
  "INSERT OR IGNORE INTO counter (k, v) VALUES ('ver', 0)",
];
let ready = false;
const PEER_MS = 9000;
const MAX_DOC = 1800000; // D1 の 1 行の上限（約 2MB）より少し小さく

const ADMIN = '管理者';
// 画面の canSec と同じ：その部分を書ける役割（管理者はすべて）
const SEC_ROLES = {
  plan: ['企画担当'],
  rows: ['台本担当'],
  scenes: ['企画担当', '台本担当', '講師・ディレクター', '確認担当'],
  cards: ['台本担当'],
};

const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

async function sha(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

async function setup(db) {
  if (ready) return;
  await db.batch(SCHEMA.map((q) => db.prepare(q)));
  ready = true;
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

// 人を確かめる。初めての pid なら tok を覚える
async function who(req, db) {
  const pid = req.headers.get('x-pid') || '';
  const tok = req.headers.get('x-tok') || '';
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(pid) || tok.length < 16) return null;
  const h = await sha(tok);
  const u = await db.prepare('SELECT tok FROM users WHERE pid = ?').bind(pid).first();
  if (!u) await db.prepare('INSERT INTO users (pid, tok, created) VALUES (?, ?, ?)').bind(pid, h, Date.now()).run();
  else if (u.tok !== h) return null;
  return pid;
}

const roles = (m) => (m && Array.isArray(m.roles) ? m.roles : []);
const has = (m, r) => roles(m).includes(r);
const isPath = (p) => typeof p === 'string' && /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)+$/.test(p) && p.length < 200;

// 書いてよいか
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
    return roles(me).some((r) => r !== '閲覧者');
  }
  if (c === 'log') return op === 'add';
  return admin;
}

export async function onRequest(ctx) {
  const { request: req, env, params } = ctx;
  const db = env.DB;
  const route = (params.path || []).join('/');
  if (route === 'ping') return json({ ok: !!db });
  if (!db) return json({ error: 'D1 のデータベース（DB）がつながっていません' }, 503);
  await setup(db);
  const pid = await who(req, db);
  if (!pid) return json({ error: 'この端末を確かめられませんでした' }, 401);

  const project = await getDoc(db, 'meta/project');
  const me = await getDoc(db, 'members/' + pid);
  // プロジェクトがまだない（最初の 1 人）か、メンバーなら、全部読み書きできる
  const open = !project;
  const member = open || !!me;

  if (route === 'sync' && req.method === 'GET') {
    const since = Math.max(0, +new URL(req.url).searchParams.get('since') || 0);
    const rows = (await db.prepare('SELECT path, data, ver FROM docs WHERE ver > ? ORDER BY ver').bind(since).all()).results;
    const top = await db.prepare("SELECT v FROM counter WHERE k = 'ver'").first();
    let docs = rows.map((r) => ({ path: r.path, data: r.data == null ? null : JSON.parse(r.data) }));
    if (!member) {
      // メンバーでない人には、参加するのに要るものだけ（招待コードは見せない）
      docs = docs.filter((d) => d.path === 'meta/project' || d.path.startsWith('members/'))
        .map((d) => (d.path === 'meta/project' && d.data ? { path: d.path, data: { created: d.data.created } } : d));
    }
    const now = Date.now();
    const pr = member ? (await db.prepare('SELECT pid, p FROM presence WHERE ts > ?').bind(now - PEER_MS).all()).results : [];
    return json({ ver: top.v, member, docs, peers: pr.map((r) => ({ isMe: r.pid === pid, presence: JSON.parse(r.p || 'null') })) });
  }

  if (route === 'presence' && req.method === 'POST') {
    if (!member) return json({ ok: true });
    const b = await req.json().catch(() => ({}));
    await db.prepare('INSERT INTO presence (pid, p, ts) VALUES (?, ?, ?) ON CONFLICT(pid) DO UPDATE SET p = excluded.p, ts = excluded.ts')
      .bind(pid, JSON.stringify(b.p ?? null).slice(0, 4000), Date.now()).run();
    return json({ ok: true });
  }

  if (route === 'write' && req.method === 'POST') {
    const b = await req.json().catch(() => null);
    if (!b || !['set', 'update', 'delete', 'add'].includes(b.op)) return json({ error: '形が違います' }, 400);
    let path = b.path;
    if (b.op === 'add') {
      if (typeof path !== 'string' || !/^[A-Za-z0-9_-]+$/.test(path)) return json({ error: '形が違います' }, 400);
      path = path + '/' + Date.now().toString(36) + crypto.randomUUID().slice(0, 6);
    }
    if (!isPath(path)) return json({ error: '形が違います' }, 400);
    const size = b.data === undefined ? 0 : JSON.stringify(b.data).length;
    if (size > MAX_DOC) return json({ error: '大きすぎて保存できません' }, 413);
    const old = await getDoc(db, path);

    if (!member) {
      // プロジェクトを作った最初の 1 人：まだだれもメンバーでなければ、自分を管理者で登録できる
      const first = b.op === 'set' && path === 'members/' + pid && !(await db.prepare("SELECT 1 FROM docs WHERE col = 'members' AND data IS NOT NULL LIMIT 1").first());
      // 招待コードで参加：自分を「閲覧者」で登録するだけ
      const ok = first || b.op === 'set' && path === 'members/' + pid && b.invite && project && String(b.invite).toUpperCase() === project.code &&
        JSON.stringify(roles(b.data)) === JSON.stringify(['閲覧者']);
      if (!ok) return json({ error: b.invite ? '招待コードが違います' : 'メンバーではありません' }, 403);
    } else if (!open && !canWrite(me, pid, path, b.op, b.data, old)) return json({ error: 'この操作の権限がありません' }, 403);
    if (open && path !== 'meta/project' && path !== 'members/' + pid && !project) {
      // 最初の 1 人がプロジェクトを作る前は、ほかのものを書かない
      return json({ error: 'プロジェクトがまだありません' }, 409);
    }

    if (b.op === 'update' && !old) return json({ error: 'missing' }, 404);
    const data = b.op === 'delete' ? null : b.op === 'update' ? Object.assign({}, old, b.data) : b.data;
    const ver = await put(db, path, data);
    return json({ ok: true, path, ver, data });
  }

  return json({ error: 'ありません' }, 404);
}
