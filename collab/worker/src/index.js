// 共同作成のサーバー：プロジェクトごとに 1 つの Durable Object（Room）が、Yjs の文書を持つ
// - Pages の functions/api が、ログインと役割を確かめてから、WebSocket をここに渡す
//   （渡すときに、書ける部分を x-write、名前を x-name に入れる。このヘッダーは Pages だけが付けられる）
// - y-protocols の sync（文書）と awareness（カーソル・名前）をやり取りする
// - 書ける部分（企画書・構成・絵コンテ・台本・メモ）の外を変える更新は、受け取らない
// - 文書は、SQLite に更新を積んで保存する。多くなったら 1 つにまとめる
import { DurableObject } from 'cloudflare:workers';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { SECS, putSec, readSec, isEmpty, ensureIds, rootName } from '../../shared/ydata.js';

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
const MSG_DENY = 100; // 書けない部分を変えようとした：手元の文書を作り直してもらう
const MAX_MSG = 2 * 1024 * 1024;
const MAX_DOC = 20 * 1024 * 1024;
const COMPACT_AT = 300;

export default {
  fetch() {
    return new Response('yahibo-collab', { status: 404 });
  },
};

function frame(type, write) {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, type);
  write(e);
  return encoding.toUint8Array(e);
}

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.aw = new Map(); // clientID → { clock, state(JSON 文字列), ws }
    ctx.blockConcurrencyWhile(async () => this.load());
  }

  load() {
    this.sql.exec('CREATE TABLE IF NOT EXISTS upd (id INTEGER PRIMARY KEY AUTOINCREMENT, u BLOB NOT NULL)');
    this.doc = new Y.Doc({ gc: true });
    const rows = this.sql.exec('SELECT u FROM upd ORDER BY id').toArray();
    for (const r of rows) Y.applyUpdate(this.doc, new Uint8Array(r.u));
    this.count = rows.length;
    if (this.count > COMPACT_AT) this.compact();
    this.shadow = null;
    this.doc.on('update', (u, origin) => {
      if (origin === 'load') return;
      this.sql.exec('INSERT INTO upd (u) VALUES (?)', u);
      if (++this.count > COMPACT_AT) this.compact();
      this.broadcast(frame(MSG_SYNC, (e) => syncProtocol.writeUpdate(e, u)), origin);
    });
  }

  compact() {
    const all = Y.encodeStateAsUpdate(this.doc);
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM upd');
      this.sql.exec('INSERT INTO upd (u) VALUES (?)', all);
    });
    this.count = 1;
  }

  // 書けるかを試すための写し
  getShadow() {
    if (!this.shadow) {
      this.shadow = new Y.Doc({ gc: false });
      Y.applyUpdate(this.shadow, Y.encodeStateAsUpdate(this.doc));
    }
    return this.shadow;
  }

  // 更新が、書ける部分の中だけを変えるか
  allowed(u, write) {
    if (!write.length) return false;
    const sh = this.getShadow();
    const roots = new Set();
    const on = (tr) => { for (const t of tr.changed.keys()) roots.add(rootName(sh, t)); };
    sh.on('afterTransaction', on);
    try { Y.applyUpdate(sh, u); } catch { roots.add(null); } finally { sh.off('afterTransaction', on); }
    const pending = sh.store.pendingStructs || sh.store.pendingDs;
    const ok = !pending && [...roots].every((k) => k && write.includes(k));
    if (!ok) this.shadow = null; // 作り直す
    return ok;
  }

  broadcast(msg, except) {
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      try { ws.send(msg); } catch { /* 閉じている */ }
    }
  }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/empty') return Response.json({ empty: isEmpty(this.doc) });
    if (url.pathname === '/seed' && req.method === 'POST') {
      // D1 の sections から、最初の中身を作る（まだ空のときだけ）
      if (!isEmpty(this.doc)) return Response.json({ ok: false });
      const b = await req.json();
      this.doc.transact(() => {
        for (const k of SECS) {
          if (b[k] === undefined) continue;
          if (Array.isArray(b[k])) ensureIds(b[k], k.slice(0, 3));
          putSec(this.doc, k, b[k]);
        }
      }, 'seed');
      this.shadow = null;
      return Response.json({ ok: true });
    }
    if (url.pathname === '/snapshot') {
      const o = {};
      for (const k of SECS) o[k] = readSec(this.doc, k);
      return Response.json(o);
    }
    if (url.pathname === '/ws') {
      if (req.headers.get('upgrade') !== 'websocket') return new Response('websocket only', { status: 426 });
      const write = (req.headers.get('x-write') || '').split(',').filter((k) => SECS.includes(k));
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ write, ids: [] });
      // 最初に、こちらの状態（sync step 1）と、今いる人のカーソルを送る
      server.send(frame(MSG_SYNC, (e) => syncProtocol.writeSyncStep1(e, this.doc)));
      if (this.aw.size) server.send(this.awFrame([...this.aw.keys()]));
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response('not found', { status: 404 });
  }

  awFrame(ids) {
    return frame(MSG_AWARENESS, (e) => {
      const inner = encoding.createEncoder();
      encoding.writeVarUint(inner, ids.length);
      for (const id of ids) {
        const a = this.aw.get(id);
        encoding.writeVarUint(inner, id);
        encoding.writeVarUint(inner, a ? a.clock : 0);
        encoding.writeVarString(inner, a ? a.state : 'null');
      }
      encoding.writeVarUint8Array(e, encoding.toUint8Array(inner));
    });
  }

  async webSocketMessage(ws, data) {
    if (typeof data === 'string' || data.byteLength > MAX_MSG) return;
    const att = ws.deserializeAttachment() || { write: [], ids: [] };
    const d = decoding.createDecoder(new Uint8Array(data));
    const type = decoding.readVarUint(d);
    if (type === MSG_SYNC) {
      const sub = decoding.readVarUint(d);
      if (sub === syncProtocol.messageYjsSyncStep1) {
        const sv = decoding.readVarUint8Array(d);
        ws.send(frame(MSG_SYNC, (e) => {
          encoding.writeVarUint(e, syncProtocol.messageYjsSyncStep2);
          encoding.writeVarUint8Array(e, Y.encodeStateAsUpdate(this.doc, sv));
        }));
        return;
      }
      // step 2・update：書ける部分の中だけなら、文書に入れて全員に配る
      const u = decoding.readVarUint8Array(d);
      if (u.length <= 2 && Y.decodeUpdate(u).structs.length === 0 && Y.decodeUpdate(u).ds.clients.size === 0) return;
      const tooBig = u.length + Y.encodeStateAsUpdate(this.doc).length > MAX_DOC;
      if (tooBig || !this.allowed(u, att.write)) {
        ws.send(frame(MSG_DENY, (e) => encoding.writeVarString(e, tooBig ? 'big' : 'perm')));
        return;
      }
      Y.applyUpdate(this.doc, u, ws);
      return;
    }
    if (type === MSG_AWARENESS) {
      const inner = decoding.readVarUint8Array(d);
      const id2 = decoding.createDecoder(inner);
      const n = decoding.readVarUint(id2);
      const ids = [];
      for (let i = 0; i < n; i++) {
        const id = decoding.readVarUint(id2);
        const clock = decoding.readVarUint(id2);
        const state = decoding.readVarString(id2);
        const cur = this.aw.get(id);
        if (cur && cur.clock > clock) continue;
        if (state === 'null') this.aw.delete(id);
        else this.aw.set(id, { clock, state: state.slice(0, 4000) });
        ids.push(id);
        if (!att.ids.includes(id) && state !== 'null') att.ids.push(id);
      }
      ws.serializeAttachment(att);
      if (ids.length) this.broadcast(this.awFrame(ids), ws);
    }
  }

  gone(ws) {
    const att = ws.deserializeAttachment();
    if (!att || !att.ids.length) return;
    const ids = att.ids.filter((id) => this.aw.has(id));
    for (const id of ids) {
      const a = this.aw.get(id);
      this.aw.set(id, { clock: a.clock + 1, state: 'null' });
    }
    if (ids.length) this.broadcast(this.awFrame(ids), ws);
    for (const id of ids) this.aw.delete(id);
  }

  async webSocketClose(ws) { this.gone(ws); }
  async webSocketError(ws) { this.gone(ws); }
}
