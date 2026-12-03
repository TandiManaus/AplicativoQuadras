/*
 * Demonstração no navegador: roda o servidor REAL (src/*.js) dentro da página.
 * - SQLite via sql.js (mesmo banco/SQL do servidor)
 * - "express" mínimo que despacha as chamadas fetch('/api/...')
 * - pagamento e WhatsApp simulados; as mensagens aparecem na tela
 * Os dados ficam no navegador de quem está testando (localStorage).
 * Gerado por demo/build.js — não edite demo/dist à mão.
 */
(function () {
  'use strict';
  window.DEMO_MODE = true; // mostra os espaços de logo/anunciantes mesmo vazios
  const STORE_KEY = 'quadras-demo-db-v1';
  const MSG_KEY = 'quadras-demo-msgs-v1';
  const ADMIN_PASSWORD = 'demo';
  const ls = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); return true; } catch { return false; } },
    del(k) { try { localStorage.removeItem(k); } catch { /* sem armazenamento */ } },
  };

  // ---------------------------------------------------------------- sha256 síncrono
  function sha256(str) {
    const ascii = unescape(encodeURIComponent(str));
    const rr = (v, a) => (v >>> a) | (v << (32 - a));
    const maxWord = 2 ** 32;
    let i, j, result = '';
    const words = [];
    const bitLen = ascii.length * 8;
    let hash = [];
    const k = [];
    let primes = 0;
    const isComposite = {};
    for (let c = 2; primes < 64; c++) {
      if (!isComposite[c]) {
        for (i = 0; i < 313; i += c) isComposite[i] = c;
        hash[primes] = (c ** 0.5 * maxWord) | 0;
        k[primes++] = (c ** (1 / 3) * maxWord) | 0;
      }
    }
    let s = ascii + '\x80';
    while (s.length % 64 - 56) s += '\x00';
    for (i = 0; i < s.length; i++) { j = s.charCodeAt(i); words[i >> 2] |= j << ((3 - i) % 4) * 8; }
    words[words.length] = (bitLen / maxWord) | 0;
    words[words.length] = bitLen;
    for (j = 0; j < words.length;) {
      const w = words.slice(j, j += 16);
      const old = hash;
      hash = hash.slice(0, 8);
      for (i = 0; i < 64; i++) {
        const w15 = w[i - 15], w2 = w[i - 2], a = hash[0], e = hash[4];
        const t1 = hash[7] + (rr(e, 6) ^ rr(e, 11) ^ rr(e, 25)) + ((e & hash[5]) ^ (~e & hash[6])) + k[i]
          + (w[i] = i < 16 ? w[i] : (w[i - 16] + (rr(w15, 7) ^ rr(w15, 18) ^ (w15 >>> 3)) + w[i - 7] + (rr(w2, 17) ^ rr(w2, 19) ^ (w2 >>> 10))) | 0);
        const t2 = (rr(a, 2) ^ rr(a, 13) ^ rr(a, 22)) + ((a & hash[1]) ^ (a & hash[2]) ^ (hash[1] & hash[2]));
        hash = [(t1 + t2) | 0].concat(hash);
        hash[4] = (hash[4] + t1) | 0;
      }
      for (i = 0; i < 8; i++) hash[i] = (hash[i] + old[i]) | 0;
    }
    for (i = 0; i < 8; i++) for (j = 3; j + 1; j--) { const b = (hash[i] >> (j * 8)) & 255; result += (b < 16 ? '0' : '') + b.toString(16); }
    return result;
  }

  // ---------------------------------------------------------------- Node shims
  const toB64 = (bytes) => { let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(bin); };
  const fromB64 = (b64) => { const bin = atob(b64); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; };

  const nodeCrypto = {
    randomUUID: () => crypto.randomUUID(),
    randomInt(min, max) { const a = new Uint32Array(1); crypto.getRandomValues(a); return min + (a[0] % (max - min)); },
    randomBytes(n) {
      const b = new Uint8Array(n); crypto.getRandomValues(b);
      return { toString: () => toB64(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') };
    },
    createHash() { let data = ''; return { update(x) { data += x; return this; }, digest() { return sha256(data); } }; },
    timingSafeEqual: (a, b) => a.s === b.s,
  };
  const BufferShim = { from: (s) => ({ s: String(s), length: String(s).length }) };
  const pathShim = { join: (...p) => p.join('/'), dirname: (p) => p.split('/').slice(0, -1).join('/') || '/' };
  const fsShim = { mkdirSync() {} };
  const processShim = { env: { CLUB_TIMEZONE: 'America/Manaus' }, exit() {} };

  // SQLite (sql.js) com a mesma interface do node:sqlite usada no servidor.
  let SQLdb = null;
  const norm = (p) => p.map((v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v));
  class DatabaseSync {
    exec(sql) { SQLdb.exec(sql); }
    prepare(sql) {
      return {
        run(...p) {
          SQLdb.run(sql, norm(p));
          const changes = SQLdb.getRowsModified();
          const id = SQLdb.exec('SELECT last_insert_rowid()')[0].values[0][0];
          return { changes, lastInsertRowid: id };
        },
        get(...p) {
          const st = SQLdb.prepare(sql);
          try { st.bind(norm(p)); return st.step() ? st.getAsObject() : undefined; } finally { st.free(); }
        },
        all(...p) {
          const st = SQLdb.prepare(sql); const out = [];
          try { st.bind(norm(p)); while (st.step()) out.push(st.getAsObject()); } finally { st.free(); }
          return out;
        },
      };
    }
    close() {}
  }

  // Express mínimo: rotas, parâmetros, middlewares, routers montados e tratador de erros.
  function makeRouter() {
    const stack = [];
    const r = {
      stack,
      use(a, b) { if (typeof a === 'string') stack.push({ type: 'mount', prefix: a, target: b }); else stack.push({ type: 'mw', fn: a }); return r; },
    };
    for (const m of ['get', 'post', 'put', 'delete']) {
      r[m] = (path, ...fns) => {
        const keys = [];
        const re = new RegExp('^' + path.replace(/:(\w+)/g, (_, key) => { keys.push(key); return '([^/]+)'; }) + '/?$');
        for (const fn of fns) stack.push({ type: 'route', method: m.toUpperCase(), re, keys, fn });
        return r;
      };
    }
    return r;
  }
  function invoke(f, next) {
    try { const ret = f(); if (ret && typeof ret.catch === 'function') ret.catch(next); } catch (e) { next(e); }
  }
  function run(stack, base, req, res, out) {
    let i = 0;
    const next = (err) => {
      if (res.finished) return;
      while (i < stack.length) {
        const l = stack[i++];
        const rel = req.path.slice(base.length) || '/';
        if (l.type === 'mount') {
          if (!err && (rel === l.prefix || rel.startsWith(l.prefix + '/'))) return run(l.target.stack, base + l.prefix, req, res, next);
          continue;
        }
        if (l.type === 'route') {
          if (err || l.method !== req.method) continue;
          const m = rel.match(l.re);
          if (!m) continue;
          req.params = Object.fromEntries(l.keys.map((key, j) => [key, decodeURIComponent(m[j + 1])]));
          return invoke(() => l.fn(req, res, next), next);
        }
        if (err) { if (l.fn.length === 4) return invoke(() => l.fn(err, req, res, next), next); continue; }
        if (l.fn.length < 4) return invoke(() => l.fn(req, res, next), next);
      }
      out(err);
    };
    next();
  }
  function expressShim() {
    const app = makeRouter();
    app.locals = {};
    app.set = () => app;
    app.listen = () => ({ close() {} });
    app.handle = (reqData) => new Promise((resolve) => {
      const res = {
        statusCode: 200, finished: false,
        status(c) { this.statusCode = c; return this; },
        json(o) { if (!this.finished) { this.finished = true; resolve({ status: this.statusCode, body: o }); } return this; },
        sendStatus(c) { this.statusCode = c; return this.json({}); },
        set() { return this; },
      };
      const req = { ...reqData, params: {}, protocol: 'https', get: (h) => reqData.headers[h.toLowerCase()] };
      run(app.stack, '', req, res, (err) => {
        if (err) console.error(err);
        res.status(err ? 500 : 404).json({ error: err ? 'Erro interno.' : 'Não encontrado.' });
      });
    });
    return app;
  }
  const passThrough = () => (req, res, next) => next();
  expressShim.Router = makeRouter;
  expressShim.json = passThrough;
  expressShim.static = passThrough;

  // ---------------------------------------------------------------- módulos do servidor
  const factories = {};
  const cache = {};
  const builtins = { express: expressShim, 'node:crypto': nodeCrypto, 'node:path': pathShim, 'node:fs': fsShim, 'node:sqlite': { DatabaseSync } };
  function define(name, factory) { factories[name] = factory; }
  function requireModule(name) {
    if (builtins[name]) return builtins[name];
    const key = name.replace(/^\.\//, '');
    if (cache[key]) return cache[key].exports;
    if (!factories[key]) throw new Error('Módulo não encontrado: ' + name);
    const module = { exports: {} };
    cache[key] = module;
    factories[key](requireModule, module, module.exports, '/src', processShim, BufferShim);
    return module.exports;
  }

  /*__MODULES__*/

  // ---------------------------------------------------------------- mensagens de WhatsApp na tela
  const readMsgs = () => { try { return JSON.parse(ls.get(MSG_KEY) || '[]'); } catch { return []; } };
  const writeMsgs = (list) => ls.set(MSG_KEY, JSON.stringify(list.slice(-40)));
  function pushMsg(m) {
    const list = readMsgs();
    list.push({ phone: m.phone, text: m.text, at: Date.now(), seen: false });
    writeMsgs(list);
    if (!seeding) showUnseen();
  }
  const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const waFormat = (t) => escHtml(t).replace(/\*([^*\n]+)\*/g, '<b>$1</b>').replace(/\n/g, '<br>');
  const phoneFmt = (p) => { const d = String(p).replace(/^55/, ''); return `(${d.slice(0, 2)}) ${d.slice(2, -4)}-${d.slice(-4)}`; };

  function ensureUi() {
    if (document.getElementById('demo-ui')) return;
    const style = document.createElement('style');
    style.textContent = `
      #demo-bar{background:#1d2320;color:#f6f4ef;font:600 13px/1.3 system-ui,sans-serif;padding:8px max(16px,env(safe-area-inset-left,0px));display:flex;gap:6px 14px;flex-wrap:wrap;align-items:center}
      #demo-bar b{color:#ffd166}#demo-bar a,#demo-bar button{color:#f6f4ef;font:inherit;background:none;border:0;padding:2px 0;cursor:pointer;text-decoration:underline;text-underline-offset:3px}
      #demo-toasts{position:fixed;right:12px;bottom:calc(12px + env(safe-area-inset-bottom,0px));display:grid;gap:8px;z-index:50;width:min(340px,calc(100vw - 24px))}
      .demo-wa{background:#e7ffdb;color:#111b21;border-radius:12px;box-shadow:0 6px 24px rgba(0,0,0,.25);font:14px/1.4 system-ui,sans-serif;overflow:hidden;cursor:pointer}
      .demo-wa header{background:#075e54;color:#fff;padding:6px 10px;font-size:12px;display:flex;justify-content:space-between;gap:8px}
      .demo-wa div{padding:8px 10px;max-height:40vh;overflow:auto}
      .demo-note{background:#fff8e1;color:#3d2e00;border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.2);padding:10px 12px;font:14px/1.4 system-ui,sans-serif;cursor:pointer}`;
    document.head.appendChild(style);
    const bar = document.createElement('div');
    bar.id = 'demo-ui';
    bar.innerHTML = `<div id="demo-bar"><span><b>DEMONSTRAÇÃO</b> · pagamentos e WhatsApp simulados</span>
      <a href="reservar.html">Reservar</a><a href="minhas-reservas.html">Minhas reservas</a>
      <a href="admin.html">Painel do clube (senha: demo)</a><button type="button" id="demo-reset">Reiniciar demonstração</button></div>
      <div id="demo-toasts"></div>`;
    document.body.prepend(bar);
    document.getElementById('demo-reset').onclick = () => {
      ls.del(STORE_KEY); ls.del(MSG_KEY); ls.del('clienteToken');
      try { sessionStorage.clear(); } catch { /* ignore */ }
      location.href = 'reservar.html';
    };
    const pwd = document.getElementById('pwd');
    if (pwd) pwd.value = ADMIN_PASSWORD;
  }

  function toast(html, cls, ms, onClose) {
    ensureUi();
    const el = document.createElement('div');
    el.className = cls;
    el.innerHTML = html;
    el.onclick = () => { el.remove(); if (onClose) onClose(); };
    document.getElementById('demo-toasts').appendChild(el);
    if (ms) setTimeout(() => el.remove(), ms);
  }

  // Só marca como vista depois de alguns segundos na tela (ou ao tocar): se a página
  // mudar antes disso, a mensagem aparece de novo na próxima página.
  const shownHere = new Set();
  function markSeen(at) { writeMsgs(readMsgs().map((m) => (m.at === at ? { ...m, seen: true } : m))); }
  function showUnseen() {
    if (document.readyState === 'loading') return;
    for (const m of readMsgs()) {
      if (m.seen || shownHere.has(m.at)) continue;
      shownHere.add(m.at);
      toast(`<header><span>📱 WhatsApp para ${escHtml(phoneFmt(m.phone))}</span><span>toque para fechar</span></header><div>${waFormat(m.text)}</div>`,
        'demo-wa', 25000, () => markSeen(m.at));
      setTimeout(() => markSeen(m.at), 3500);
    }
  }

  // Diálogos nativos não funcionam aqui: confirma automaticamente e mostra o aviso na tela.
  window.alert = (m) => toast(waFormat(m), 'demo-note', 8000);
  window.confirm = (m) => { toast(`✔ Confirmado automaticamente (demonstração):<br>${escHtml(String(m).split('\n')[0])}`, 'demo-note', 6000); return true; };

  // ---------------------------------------------------------------- inicialização
  let app = null;
  let seeding = false;
  let persistTimer = null;
  // Salva na hora (a página pode navegar logo em seguida) e de novo um pouco depois,
  // para pegar gravações assíncronas (ex.: registro das mensagens de WhatsApp).
  const saveNow = () => { if (SQLdb) ls.set(STORE_KEY, toB64(SQLdb.export())); };
  const persist = () => { saveNow(); clearTimeout(persistTimer); persistTimer = setTimeout(saveNow, 60); };
  window.addEventListener('pagehide', saveNow);

  async function call(method, path, body, headers = {}) {
    const [p, qs] = path.split('?');
    const r = await app.handle({ method, path: p, query: Object.fromEntries(new URLSearchParams(qs || '')), headers, body: body || {} });
    if (r.status >= 400) throw new Error(`${method} ${path}: ${r.body?.error}`);
    return r.body;
  }

  // Dados de exemplo para a agenda não começar vazia.
  async function seed() {
    seeding = true;
    const { nowLocal, addDays, weekdayOf } = requireModule('pricing');
    const today = nowLocal().date;
    const d1 = addDays(today, 1), d2 = addDays(today, 2);
    const people = {
      carlos: ['Carlos Andrade', '92991110001', 'carlos@example.com'],
      fernanda: ['Fernanda Lima', '92991110002', 'fernanda@example.com'],
      rafael: ['Rafael Souza', '92991110003', 'rafael@example.com'],
      juliana: ['Juliana Costa', '92991110004', 'juliana@example.com'],
    };
    const tokens = {};
    for (const [key, [, phone]] of Object.entries(people)) {
      const r = await call('POST', '/api/auth/request-code', { phone });
      tokens[key] = (await call('POST', '/api/auth/verify', { phone, code: r.dev_code })).token;
    }
    const book = async (who, slots, pay = true) => {
      const [name, , email] = people[who];
      const o = await call('POST', '/api/orders', { name, email, slots }, { authorization: `Bearer ${tokens[who]}` });
      if (pay) await call('POST', `/api/orders/${o.order_id}/mock-pay`);
    };
    await book('carlos', [{ court_id: 1, date: d1, hour: 18 }, { court_id: 1, date: d1, hour: 19 }]);
    await book('fernanda', [{ court_id: 3, date: d1, hour: 7 }]);
    await book('rafael', [{ court_id: 6, date: d1, hour: 20 }]);
    await book('juliana', [{ court_id: 2, date: d2, hour: 9 }, { court_id: 4, date: d2, hour: 17 }]);
    await book('fernanda', [{ court_id: 5, date: d2, hour: 18 }]);
    const admin = { 'x-admin-token': ADMIN_PASSWORD };
    await call('POST', '/api/admin/blocks', { court_id: 6, date: d1, start_hour: 8, end_hour: 10, note: 'Aula — Prof. Ricardo' }, admin);
    const plan = await call('POST', '/api/admin/plans', {
      name: 'Marcos Pereira', phone: '92991110005', court_id: 2, weekday: weekdayOf(d1), start_hour: 19, duration: 1,
      start_date: today, end_date: addDays(today, 90), monthly_price_cents: 40000, note: 'Dupla com o irmão',
    }, admin);
    await call('POST', `/api/admin/plans/${plan.id}/charge`, { period: today.slice(0, 7) }, admin);
    writeMsgs(readMsgs().map((m) => ({ ...m, seen: true })));
    seeding = false;
  }

  const ready = (async () => {
    const SQL = await window.initSqlJs();
    const saved = ls.get(STORE_KEY);
    try { SQLdb = saved ? new SQL.Database(fromB64(saved)) : new SQL.Database(); } catch { SQLdb = new SQL.Database(); }
    const { openDb } = requireModule('db');
    const { createApp } = requireModule('server');
    const db = openDb(':memory:');
    app = createApp({
      db, adminPassword: ADMIN_PASSWORD, publicUrl: 'https://reservas.seuclube.com.br', exposeDevCodes: true,
      whatsapp: { name: 'log', async send(m) { pushMsg(m); } },
    });
    const empty = !db.prepare('SELECT COUNT(*) AS n FROM orders').get().n;
    if (empty) await seed();
    persist();
  })();
  ready.catch((e) => { console.error(e); toast('Não foi possível iniciar a demonstração neste navegador.', 'demo-note'); });

  // Intercepta as chamadas da interface para /api/... e responde com o servidor local.
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url, location.href);
    const at = url.pathname.indexOf('/api/');
    if (at < 0) return realFetch(input, init);
    await ready;
    const headers = {};
    const h = init.headers || {};
    if (typeof h.forEach === 'function') h.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    else for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v;
    let body = {};
    if (init.body) { try { body = JSON.parse(init.body); } catch { body = {}; } }
    const r = await app.handle({
      method: (init.method || 'GET').toUpperCase(), path: url.pathname.slice(at),
      query: Object.fromEntries(url.searchParams), headers, body,
    });
    persist();
    // Links internos sem "/" inicial (a demonstração roda numa subpasta).
    const text = JSON.stringify(r.body ?? {}).replace(/"payment_url":"\/(?!\/)/g, '"payment_url":"');
    return new Response(text, { status: r.status, headers: { 'Content-Type': 'application/json' } });
  };

  const onReady = () => { ensureUi(); showUnseen(); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', onReady); else onReady();
})();
