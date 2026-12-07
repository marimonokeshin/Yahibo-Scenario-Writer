/* チームで使うための共有（Cloudflare Pages Functions ＋ D1）
   claude.ai の window.claude（db・user・room・downloads）と同じ形を、/api/ につないで作る。
   サーバーがない・D1 がつながっていないときは何もしない（index.html のテストモードで動く） */
(function () {
  if (window.claude) return;
  function ping() {
    try { var x = new XMLHttpRequest(); x.open('GET', 'api/ping', false); x.send(); return x.status === 200 && JSON.parse(x.responseText).ok; } catch (e) { return false; }
  }
  if (!ping()) return;
  window.__yswServer = true;

  /* この端末の pid と合い言葉（ブラウザの中に保存。消すと別の人になる） */
  function rnd(n) { var c = 'abcdefghijkmnpqrstuvwxyz23456789', a = new Uint8Array(n), s = ''; crypto.getRandomValues(a); for (var i = 0; i < n; i++) s += c[a[i] % c.length]; return s; }
  var ID;
  try { ID = JSON.parse(localStorage.getItem('ysw.team') || 'null'); } catch (e) {}
  if (!ID || !ID.pid || !ID.tok) { ID = { pid: 'u' + rnd(15), tok: rnd(32), name: '' }; try { localStorage.setItem('ysw.team', JSON.stringify(ID)); } catch (e) {} }

  /* プロジェクト：?p=ID（なければ main） */
  var PJ = 'main';
  try { var q = new URLSearchParams(location.search).get('p'); if (q && /^[A-Za-z0-9_-]{1,40}$/.test(q)) PJ = q; } catch (e) {}
  function api(path, body) {
    if (/^(sync|write|presence)/.test(path)) path = 'p/' + PJ + '/' + path;
    var o = { method: body ? 'POST' : 'GET', headers: { 'x-pid': ID.pid, 'x-tok': ID.tok }, cache: 'no-store' };
    if (body) { o.headers['content-type'] = 'application/json'; o.body = JSON.stringify(body); }
    return fetch('api/' + path, o).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status)); return j; });
    });
  }

  /* 手元の写し：path → data */
  var CACHE = {}, VER = 0, MEMBER = null, LISTEN = [], PEERS = [], PEER_CB = [], first = null, timer = null;
  function fire() { LISTEN.slice().forEach(function (f) { try { f(); } catch (e) { console.error(e); } }); }
  function apply(docs) { docs.forEach(function (d) { if (d.data == null) delete CACHE[d.path]; else CACHE[d.path] = d.data; }); }
  function sync() {
    return api('sync?since=' + VER).then(function (j) {
      /* メンバーになったら、全部を取り直す */
      if (MEMBER === false && j.member) { MEMBER = true; VER = 0; return sync(); }
      MEMBER = j.member;
      apply(j.docs); VER = j.ver;
      PEERS = j.peers || [];
      if (j.docs.length) fire();
      PEER_CB.forEach(function (f) { f({ peers: PEERS }); });
    });
  }
  function loop() { clearTimeout(timer); timer = setTimeout(function () { sync().catch(function () {}).then(loop); }, document.hidden ? 6000 : 1500); }
  function ready() { if (!first) { first = sync().then(loop); } return first; }
  document.addEventListener('visibilitychange', function () { if (!document.hidden && first) { sync().catch(function () {}); } });

  function snap(path) { var v = CACHE[path]; return { id: path.split('/').pop(), exists: v !== undefined, data: function () { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); } }; }
  function write(b) {
    if (window.__yswInvite) { b.invite = window.__yswInvite; }
    return api('write', b).then(function (j) {
      if (j.data == null) delete CACHE[j.path]; else CACHE[j.path] = j.data;
      fire(); return j;
    });
  }
  function doc(p) {
    return {
      get: function () { return ready().then(function () { return snap(p); }); },
      set: function (o) { return write({ op: 'set', path: p, data: o }).then(function () {}); },
      update: function (o) { return write({ op: 'update', path: p, data: o }).then(function () {}); },
      delete: function () { return write({ op: 'delete', path: p }).then(function () {}); },
      onSnapshot: function (cb) {
        var last;
        function run() { var j = JSON.stringify(CACHE[p] === undefined ? null : CACHE[p]); if (last !== undefined && j === last) return; last = j; cb(snap(p)); }
        LISTEN.push(run); ready().then(run);
        return function () { LISTEN = LISTEN.filter(function (f) { return f !== run; }); };
      }
    };
  }
  function col(c, ord, lim) {
    function list() {
      var pf = c + '/', o = [];
      Object.keys(CACHE).forEach(function (k) { if (k.indexOf(pf) === 0 && k.slice(pf.length).indexOf('/') < 0) o.push(snap(k)); });
      if (ord) o.sort(function (a, b) { var x = a.data()[ord[0]], y = b.data()[ord[0]]; return (x < y ? -1 : x > y ? 1 : 0) * (ord[1] === 'desc' ? -1 : 1); });
      return lim ? o.slice(0, lim) : o;
    }
    return {
      get: function () { return ready().then(function () { return { docs: list() }; }); },
      add: function (o) { return write({ op: 'add', path: c, data: o }).then(function (j) { return { id: j.path.split('/').pop() }; }); },
      orderBy: function (f, d) { return col(c, [f, d], lim); },
      limit: function (n) { return col(c, ord, n); },
      onSnapshot: function (cb) {
        var last;
        function run() { var d = list(), j = JSON.stringify(d.map(function (x) { return [x.id, x.data()]; })); if (last !== undefined && j === last) return; last = j; cb({ docs: d }); }
        LISTEN.push(run); ready().then(run);
        return function () { LISTEN = LISTEN.filter(function (f) { return f !== run; }); };
      }
    };
  }
  var mine = null;
  function beat() { if (mine != null && MEMBER) api('presence', { p: mine }).catch(function () {}); }
  setInterval(beat, 4000);
  var room = {
    presence: function (p) { mine = p; beat(); return Promise.resolve(); },
    onPeers: function (f) { PEER_CB.push(f); setTimeout(function () { f({ peers: PEERS }); }, 0); return function () { PEER_CB = PEER_CB.filter(function (x) { return x !== f; }); }; }
  };
  var downloads = {
    save: function (o) {
      return new Promise(function (res) {
        var d = o.data, b = d instanceof Blob ? d : new Blob([d], { type: o.mimeType || 'application/octet-stream' }), a = document.createElement('a');
        a.href = URL.createObjectURL(b); a.download = o.filename; document.body.appendChild(a); a.click();
        setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500); res();
      });
    }
  };
  var C = {
    db: function () { return { doc: doc, collection: function (c) { return col(c); } }; },
    user: function () { return { id: function () { return Promise.resolve(ID.pid); }, me: function () { return Promise.resolve({ name: ID.name || '' }); } }; },
    room: function () { return room; },
    downloads: function () { return downloads; }
  };
  window.claude = { use: function (n) { return Promise.resolve(C[n] ? C[n]() : null); } };
})();
