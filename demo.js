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

  define("admin", function (require, module, exports, __dirname, process, Buffer) {
const express = require('express');
const crypto = require('node:crypto');
const { getSettings, expireStale } = require('./db');
const { nowLocal, addDays, isValidDate, weekdayOf, normalizePhone } = require('./pricing');
const { HttpError, periodLabel } = require('./orders');
const { WEEKDAYS, hh } = require('./whatsapp');

const MONTHLY_LINK_DAYS = 7;

function createAdminRouter({ db, payments, notifier, msgs, orders, adminPassword, availability, activeCourts, absoluteUrl }) {
  const admin = express.Router();
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  admin.use((req, res, next) => {
    const a = Buffer.from(req.get('x-admin-token') || ''), b = Buffer.from(adminPassword);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'Senha inválida.' });
    next();
  });

  // ---------- Agenda ----------

  admin.get('/summary', (req, res) => {
    expireStale(db);
    const date = String(req.query.date || nowLocal().date);
    if (!isValidDate(date)) throw new HttpError(400, 'Data inválida.');
    const bookings = db.prepare(`
      SELECT s.id AS slot_id, s.date, s.hour, s.status, s.price_cents, s.note, s.plan_id, c.name AS court_name, s.court_id,
             o.id AS order_id, o.customer_name, o.customer_phone, o.customer_email, o.status AS order_status, o.admin_note,
             cu.name AS plan_customer, cu.phone AS plan_phone
      FROM slots s JOIN courts c ON c.id = s.court_id
      LEFT JOIN orders o ON o.id = s.order_id
      LEFT JOIN fixed_plans p ON p.id = s.plan_id LEFT JOIN customers cu ON cu.id = p.customer_id
      WHERE s.date = ? AND s.status IN ('pending','paid','blocked')
      ORDER BY s.hour, c.sort`).all(date);
    const revenue = db.prepare(`SELECT COALESCE(SUM(price_cents),0) AS total FROM slots WHERE date = ? AND status = 'paid'`).get(date).total;
    const alerts = db.prepare(`SELECT id, customer_name, customer_phone, total_cents, admin_note FROM orders WHERE admin_note IS NOT NULL ORDER BY created_at DESC LIMIT 20`).all();
    res.json({ date, bookings, revenue_cents: revenue, alerts, availability: availability(date) });
  });

  admin.post('/orders/:id/cancel', wrap(async (req, res) => {
    const o = await orders.cancelOrder(req.params.id, { by: 'admin', refund: !!req.body?.refund });
    res.json({ status: o.status, refund_status: o.refund_status, admin_note: o.admin_note });
  }));

  admin.post('/orders/:id/clear-note', (req, res) => {
    db.prepare('UPDATE orders SET admin_note = NULL WHERE id = ?').run(req.params.id);
    res.json({ ok: true });
  });

  // Bloqueio de horário (manutenção, aula, torneio...)
  admin.post('/blocks', (req, res) => {
    const { court_id, date, start_hour, end_hour, note } = req.body || {};
    if (!isValidDate(String(date))) throw new HttpError(400, 'Data inválida.');
    const start = Number(start_hour), end = Number(end_hour ?? start + 1);
    if (!(start >= 0 && end <= 24 && start < end)) throw new HttpError(400, 'Intervalo inválido.');
    const courtIds = court_id === 'all' ? activeCourts().map((c) => c.id) : [Number(court_id)];
    const ins = db.prepare(`INSERT OR IGNORE INTO slots(court_id, date, hour, status, note) VALUES (?, ?, ?, 'blocked', ?)`);
    let created = 0;
    for (const cid of courtIds) for (let h = start; h < end; h++) created += Number(ins.run(cid, date, h, note || 'Bloqueado').changes);
    res.json({ created });
  });

  // Remove um bloqueio (inclusive um dia avulso de mensalista, ex.: falta avisada).
  admin.delete('/blocks/:slotId', (req, res) => {
    const r = db.prepare(`DELETE FROM slots WHERE id = ? AND status = 'blocked'`).run(Number(req.params.slotId));
    res.json({ deleted: Number(r.changes) });
  });

  // ---------- Quadras ----------

  admin.get('/courts', (req, res) => res.json(db.prepare('SELECT * FROM courts ORDER BY sort, id').all()));
  admin.put('/courts/:id', (req, res) => {
    const { name, surface, active } = req.body || {};
    if (surface && !['saibro', 'cimento'].includes(surface)) throw new HttpError(400, 'Piso inválido.');
    db.prepare(`UPDATE courts SET name = COALESCE(?, name), surface = COALESCE(?, surface), active = COALESCE(?, active) WHERE id = ?`)
      .run(name ?? null, surface ?? null, active == null ? null : (active ? 1 : 0), Number(req.params.id));
    res.json({ ok: true });
  });

  // ---------- Preços ----------

  function validateRule(b) {
    const r = {
      label: String(b.label || '').slice(0, 100),
      court_id: b.court_id ? Number(b.court_id) : null,
      surface: b.surface || null,
      weekdays: (Array.isArray(b.weekdays) ? b.weekdays : String(b.weekdays || '').split(','))
        .map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6),
      start_hour: Number(b.start_hour), end_hour: Number(b.end_hour),
      price_cents: Math.round(Number(b.price_cents)), priority: Number(b.priority || 0),
    };
    if (r.surface && !['saibro', 'cimento'].includes(r.surface)) throw new HttpError(400, 'Piso inválido.');
    if (!r.weekdays.length) throw new HttpError(400, 'Escolha ao menos um dia da semana.');
    if (!(r.start_hour >= 0 && r.end_hour <= 24 && r.start_hour < r.end_hour)) throw new HttpError(400, 'Faixa de horário inválida.');
    if (!(r.price_cents >= 0)) throw new HttpError(400, 'Preço inválido.');
    r.weekdays = [...new Set(r.weekdays)].sort().join(',');
    return r;
  }

  admin.get('/price-rules', (req, res) => res.json(db.prepare('SELECT * FROM price_rules ORDER BY court_id IS NOT NULL, surface, start_hour, id').all()));
  admin.post('/price-rules', (req, res) => {
    const r = validateRule(req.body || {});
    const info = db.prepare(`INSERT INTO price_rules(label, court_id, surface, weekdays, start_hour, end_hour, price_cents, priority)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(r.label, r.court_id, r.surface, r.weekdays, r.start_hour, r.end_hour, r.price_cents, r.priority);
    res.status(201).json({ id: Number(info.lastInsertRowid) });
  });
  admin.put('/price-rules/:id', (req, res) => {
    const r = validateRule(req.body || {});
    db.prepare(`UPDATE price_rules SET label=?, court_id=?, surface=?, weekdays=?, start_hour=?, end_hour=?, price_cents=?, priority=? WHERE id=?`)
      .run(r.label, r.court_id, r.surface, r.weekdays, r.start_hour, r.end_hour, r.price_cents, r.priority, Number(req.params.id));
    res.json({ ok: true });
  });
  admin.delete('/price-rules/:id', (req, res) => {
    db.prepare('DELETE FROM price_rules WHERE id = ?').run(Number(req.params.id));
    res.json({ ok: true });
  });

  // ---------- Configurações ----------

  admin.get('/settings', (req, res) => res.json({ ...getSettings(db), payment_provider: payments.name, whatsapp_provider: notifier.provider }));
  admin.put('/settings', (req, res) => {
    const allowed = ['open_hour', 'close_hour', 'hold_minutes', 'max_days_ahead', 'business_name', 'cancel_min_hours', 'reminder_hours', 'club_phone'];
    const next = { ...getSettings(db), ...req.body };
    const int = (v, lo, hi) => Number.isInteger(Number(v)) && Number(v) >= lo && Number(v) <= hi;
    if (!int(next.open_hour, 0, 23) || !int(next.close_hour, 1, 24) || Number(next.open_hour) >= Number(next.close_hour))
      throw new HttpError(400, 'Horário de funcionamento inválido.');
    if (!int(next.hold_minutes, 5, 120)) throw new HttpError(400, 'Tempo para pagar deve ser entre 5 e 120 minutos.');
    if (!int(next.max_days_ahead, 1, 365)) throw new HttpError(400, 'Antecedência deve ser entre 1 e 365 dias.');
    if (!int(next.cancel_min_hours, 0, 720)) throw new HttpError(400, 'Prazo de cancelamento deve ser entre 0 e 720 horas.');
    if (!int(next.reminder_hours, 0, 72)) throw new HttpError(400, 'Lembrete deve ser entre 0 (desligado) e 72 horas.');
    if (!String(next.business_name || '').trim()) throw new HttpError(400, 'Informe o nome do clube.');
    const up = db.prepare('UPDATE settings SET value = ? WHERE key = ?');
    for (const k of allowed) if (req.body?.[k] != null) up.run(String(req.body[k]).trim().slice(0, 100), k);
    res.json(getSettings(db));
  });

  // ---------- Logo e anunciantes ----------

  const SLOTS = ['logo', 'anunciante1', 'anunciante2', 'anunciante3'];
  const MAX_IMAGE_CHARS = 700_000; // ~500 KB de imagem

  admin.put('/branding/:slot', (req, res) => {
    const slot = req.params.slot;
    if (!SLOTS.includes(slot)) throw new HttpError(404, 'Espaço inválido.');
    const image = String(req.body?.image || '');
    const name = String(req.body?.name || '').trim().slice(0, 80);
    let url = String(req.body?.url || '').trim().slice(0, 300);
    if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(image)) throw new HttpError(400, 'Envie uma imagem PNG, JPG ou WEBP.');
    if (image.length > MAX_IMAGE_CHARS) throw new HttpError(400, 'Imagem muito grande (máximo ~500 KB).');
    if (url && !/^https?:\/\//i.test(url)) url = `https://${url}`;
    if (url) { try { new URL(url); } catch { throw new HttpError(400, 'Link inválido.'); } }
    db.prepare(`INSERT INTO branding(slot, image, name, url, updated_at) VALUES (?, ?, ?, ?, datetime('now'))
                ON CONFLICT(slot) DO UPDATE SET image = excluded.image, name = excluded.name, url = excluded.url, updated_at = excluded.updated_at`)
      .run(slot, image, name, url);
    res.json({ ok: true });
  });

  admin.delete('/branding/:slot', (req, res) => {
    db.prepare('DELETE FROM branding WHERE slot = ?').run(req.params.slot);
    res.json({ ok: true });
  });

  // ---------- WhatsApp ----------

  admin.get('/notifications', (req, res) => {
    res.json({
      provider: notifier.provider,
      items: db.prepare(`SELECT id, phone, kind, body, status, attempts, error, created_at, sent_at FROM notifications
                         WHERE kind != 'codigo' ORDER BY id DESC LIMIT 100`).all(),
    });
  });

  admin.post('/notifications/test', wrap(async (req, res) => {
    const phone = normalizePhone(req.body?.phone);
    if (!phone) throw new HttpError(400, 'Celular inválido.');
    const n = await notifier.send({ phone, ...msgs.test() });
    res.json({ status: n.status, error: n.error });
  }));

  admin.post('/notifications/:id/retry', wrap(async (req, res) => {
    db.prepare(`UPDATE notifications SET attempts = 0 WHERE id = ? AND status = 'failed'`).run(Number(req.params.id));
    await notifier.retryFailed();
    res.json(db.prepare('SELECT status, error FROM notifications WHERE id = ?').get(Number(req.params.id)));
  }));

  // ---------- Mensalistas (horário fixo semanal) ----------

  const planDescription = (p) => `${p.court_name}, ${WEEKDAYS[p.weekday]}s ${hh(p.start_hour)}–${hh(p.start_hour + p.duration)}`;

  admin.get('/plans', (req, res) => {
    const today = nowLocal().date;
    const plans = db.prepare(`
      SELECT p.*, c.name AS court_name, cu.name AS customer_name, cu.phone AS customer_phone
      FROM fixed_plans p JOIN courts c ON c.id = p.court_id JOIN customers cu ON cu.id = p.customer_id
      WHERE p.active = 1 AND p.end_date >= ? ORDER BY p.weekday, p.start_hour`).all(today);
    const charges = db.prepare(`SELECT id, period, status, total_cents, payment_url, created_at FROM orders
                                WHERE plan_id = ? AND kind = 'mensalidade' AND status IN ('pending','paid') ORDER BY period DESC`);
    res.json(plans.map((p) => ({ ...p, description: planDescription(p), charges: charges.all(p.id) })));
  });

  admin.post('/plans', (req, res) => {
    const b = req.body || {};
    const phone = normalizePhone(b.phone);
    const name = String(b.name || '').trim().slice(0, 100);
    const p = {
      court_id: Number(b.court_id), weekday: Number(b.weekday), start_hour: Number(b.start_hour),
      duration: Number(b.duration || 1), start_date: String(b.start_date), end_date: String(b.end_date),
      monthly_price_cents: Math.round(Number(b.monthly_price_cents)), note: String(b.note || '').slice(0, 200),
    };
    const s = getSettings(db);
    if (!phone) throw new HttpError(400, 'Celular do mensalista inválido.');
    if (name.length < 3) throw new HttpError(400, 'Informe o nome do mensalista.');
    if (!activeCourts().some((c) => c.id === p.court_id)) throw new HttpError(400, 'Quadra inválida.');
    if (!(Number.isInteger(p.weekday) && p.weekday >= 0 && p.weekday <= 6)) throw new HttpError(400, 'Dia da semana inválido.');
    if (!(Number.isInteger(p.duration) && p.duration >= 1 && p.duration <= 4)) throw new HttpError(400, 'Duração deve ser de 1 a 4 horas.');
    if (!(p.start_hour >= s.open_hour && p.start_hour + p.duration <= s.close_hour)) throw new HttpError(400, 'Horário fora do funcionamento.');
    if (!isValidDate(p.start_date) || !isValidDate(p.end_date) || p.end_date < p.start_date) throw new HttpError(400, 'Período inválido.');
    if (p.end_date > addDays(p.start_date, 366)) throw new HttpError(400, 'O período máximo é de 1 ano (depois é só renovar).');
    if (!(p.monthly_price_cents >= 0)) throw new HttpError(400, 'Valor mensal inválido.');

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`INSERT INTO customers(phone, name) VALUES (?, ?) ON CONFLICT(phone) DO UPDATE SET name = excluded.name`).run(phone, name);
      const customerId = db.prepare('SELECT id FROM customers WHERE phone = ?').get(phone).id;
      const planId = Number(db.prepare(`INSERT INTO fixed_plans(customer_id, court_id, weekday, start_hour, duration, start_date, end_date, monthly_price_cents, note)
                                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(customerId, p.court_id, p.weekday, p.start_hour, p.duration, p.start_date, p.end_date, p.monthly_price_cents, p.note).lastInsertRowid);

      // Reserva todas as semanas do período. Datas já ocupadas são informadas como conflito.
      const ins = db.prepare(`INSERT OR IGNORE INTO slots(court_id, date, hour, status, note, plan_id) VALUES (?, ?, ?, 'blocked', ?, ?)`);
      const today = nowLocal().date;
      let d = p.start_date < today ? today : p.start_date;
      while (weekdayOf(d) !== p.weekday) d = addDays(d, 1);
      let created = 0; const conflicts = [];
      for (; d <= p.end_date; d = addDays(d, 7)) {
        for (let h = p.start_hour; h < p.start_hour + p.duration; h++) {
          if (ins.run(p.court_id, d, h, `Mensalista: ${name}`, planId).changes) created++;
          else conflicts.push(`${d.split('-').reverse().join('/')} ${hh(h)}`);
        }
      }
      db.exec('COMMIT');
      res.status(201).json({ id: planId, created, conflicts });
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  });

  admin.delete('/plans/:id', (req, res) => {
    const id = Number(req.params.id);
    const today = nowLocal().date;
    db.prepare(`UPDATE fixed_plans SET active = 0 WHERE id = ?`).run(id);
    const r = db.prepare(`DELETE FROM slots WHERE plan_id = ? AND status = 'blocked' AND date >= ?`).run(id, today);
    res.json({ released: Number(r.changes) });
  });

  // Gera o link de pagamento da mensalidade e manda pelo WhatsApp.
  admin.post('/plans/:id/charge', wrap(async (req, res) => {
    const period = String(req.body?.period || '');
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new HttpError(400, 'Mês inválido.');
    expireStale(db);
    const plan = db.prepare(`SELECT p.*, c.name AS court_name, cu.name AS customer_name, cu.phone AS customer_phone, cu.email AS customer_email
                             FROM fixed_plans p JOIN courts c ON c.id = p.court_id JOIN customers cu ON cu.id = p.customer_id
                             WHERE p.id = ? AND p.active = 1`).get(Number(req.params.id));
    if (!plan) throw new HttpError(404, 'Mensalista não encontrado.');
    const description = planDescription(plan);
    const label = periodLabel(period);

    let order = db.prepare(`SELECT * FROM orders WHERE plan_id = ? AND period = ? AND kind = 'mensalidade' AND status IN ('pending','paid')`).get(plan.id, period);
    if (order?.status === 'paid') throw new HttpError(409, `A mensalidade de ${label} já foi paga.`);

    if (!order) {
      order = {
        id: crypto.randomUUID(), customer_id: plan.customer_id, customer_name: plan.customer_name,
        customer_phone: plan.customer_phone, customer_email: plan.customer_email || '',
        total_cents: plan.monthly_price_cents, expires_at: new Date(Date.now() + MONTHLY_LINK_DAYS * 86400_000).toISOString(),
      };
      db.prepare(`INSERT INTO orders(id, customer_id, customer_name, customer_phone, customer_email, total_cents, status, payment_provider, expires_at, kind, plan_id, period)
                  VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, 'mensalidade', ?, ?)`)
        .run(order.id, order.customer_id, order.customer_name, order.customer_phone, order.customer_email, order.total_cents,
             payments.name, order.expires_at, plan.id, period);
      try {
        const checkout = await payments.createCheckout(order, [{ slot_id: `mensal-${plan.id}-${period}`, title: `Mensalidade ${label} — ${description}`, price_cents: order.total_cents }]);
        db.prepare('UPDATE orders SET payment_ref = ?, payment_url = ? WHERE id = ?').run(checkout.ref, checkout.url, order.id);
        order.payment_url = checkout.url;
      } catch (e) {
        db.prepare(`UPDATE orders SET status = 'cancelled', cancelled_by = 'sistema' WHERE id = ?`).run(order.id);
        console.error(e);
        throw new HttpError(502, 'Não foi possível gerar o link de pagamento.');
      }
    }

    const url = absoluteUrl(order.payment_url, req);
    const m = msgs.monthlyCharge(plan.customer_name, label, description, order.total_cents, url);
    const n = await notifier.send({ phone: plan.customer_phone, ...m });
    res.json({ order_id: order.id, payment_url: url, whatsapp_status: n?.status });
  }));

  // Pagamento recebido fora do sistema (dinheiro, Pix direto na conta do clube).
  admin.post('/orders/:id/mark-paid', (req, res) => {
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!o) throw new HttpError(404, 'Pedido não encontrado.');
    if (o.status !== 'pending' && o.status !== 'expired') throw new HttpError(409, 'Pedido não está aguardando pagamento.');
    const paid = orders.markPaid(o.id, null, `manual-${Date.now()}`);
    res.json({ status: paid.status });
  });

  return admin;
}

module.exports = { createAdminRouter };

});

define("db", function (require, module, exports, __dirname, process, Buffer) {
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'quadras.db');

function openDb(file = DB_PATH) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  migrate(db);
  seed(db);
  return db;
}

// Migrações versionadas: cada função roda uma única vez (controle via PRAGMA user_version).
// Nunca altere uma migração já publicada — crie uma nova no fim da lista.
const MIGRATIONS = [schemaV1, schemaV2, schemaV3, schemaV4];

function migrate(db) {
  const current = db.prepare('PRAGMA user_version').get().user_version;
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try {
      MIGRATIONS[v](db);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
}

function schemaV1(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS courts (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      name      TEXT NOT NULL,
      surface   TEXT NOT NULL CHECK (surface IN ('saibro','cimento')),
      active    INTEGER NOT NULL DEFAULT 1,
      sort      INTEGER NOT NULL DEFAULT 0
    );

    -- Regras de preço. Campos nulos = "vale para qualquer".
    -- Prioridade de aplicação: regra da quadra > regra do piso > regra geral;
    -- empate resolvido por 'priority' (maior vence) e depois pela regra mais nova.
    CREATE TABLE IF NOT EXISTS price_rules (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      label       TEXT NOT NULL DEFAULT '',
      court_id    INTEGER REFERENCES courts(id) ON DELETE CASCADE,
      surface     TEXT CHECK (surface IN ('saibro','cimento')),
      weekdays    TEXT NOT NULL DEFAULT '0,1,2,3,4,5,6', -- 0=domingo ... 6=sábado
      start_hour  INTEGER NOT NULL,                     -- inclusivo
      end_hour    INTEGER NOT NULL,                     -- exclusivo
      price_cents INTEGER NOT NULL,
      priority    INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS orders (
      id               TEXT PRIMARY KEY,
      customer_name    TEXT NOT NULL,
      customer_phone   TEXT NOT NULL,
      customer_email   TEXT NOT NULL,
      total_cents      INTEGER NOT NULL,
      status           TEXT NOT NULL CHECK (status IN ('pending','paid','cancelled','expired')),
      payment_provider TEXT NOT NULL,
      payment_ref      TEXT,
      payment_url      TEXT,
      expires_at       TEXT NOT NULL,
      paid_at          TEXT,
      admin_note       TEXT,
      created_at       TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Cada linha é 1 hora de 1 quadra. Bloqueios do admin têm order_id nulo.
    CREATE TABLE IF NOT EXISTS slots (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id    TEXT REFERENCES orders(id) ON DELETE CASCADE,
      court_id    INTEGER NOT NULL REFERENCES courts(id),
      date        TEXT NOT NULL,       -- YYYY-MM-DD
      hour        INTEGER NOT NULL,    -- 0..23
      price_cents INTEGER NOT NULL DEFAULT 0,
      status      TEXT NOT NULL CHECK (status IN ('pending','paid','blocked','cancelled','expired')),
      note        TEXT
    );

    -- Garante no banco que nunca existam duas reservas ativas no mesmo horário/quadra.
    CREATE UNIQUE INDEX IF NOT EXISTS ux_slot_active
      ON slots(court_id, date, hour) WHERE status IN ('pending','paid','blocked');
    CREATE INDEX IF NOT EXISTS ix_slots_date ON slots(date);
    CREATE INDEX IF NOT EXISTS ix_orders_status ON orders(status, expires_at);
  `);
}

// v2: clientes com login por WhatsApp, notificações, cancelamento/estorno e mensalistas.
function schemaV2(db) {
  db.exec(`
    CREATE TABLE customers (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      phone      TEXT NOT NULL UNIQUE,   -- só dígitos, com DDI (ex.: 5592991234567)
      name       TEXT NOT NULL DEFAULT '',
      email      TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE login_codes (
      phone      TEXT PRIMARY KEY,
      code_hash  TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      attempts   INTEGER NOT NULL DEFAULT 0,
      sent_at    TEXT NOT NULL
    );

    CREATE TABLE sessions (
      token_hash  TEXT PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      expires_at  TEXT NOT NULL
    );

    CREATE TABLE notifications (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      dedupe_key TEXT UNIQUE,            -- evita mandar a mesma mensagem duas vezes
      phone      TEXT NOT NULL,
      kind       TEXT NOT NULL,
      body       TEXT NOT NULL,
      template   TEXT,                   -- JSON do template (WhatsApp oficial)
      status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed')),
      attempts   INTEGER NOT NULL DEFAULT 0,
      error      TEXT,
      provider   TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      sent_at    TEXT
    );
    CREATE INDEX ix_notifications_status ON notifications(status, attempts);

    -- Mensalistas: horário fixo semanal.
    CREATE TABLE fixed_plans (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id         INTEGER NOT NULL REFERENCES customers(id),
      court_id            INTEGER NOT NULL REFERENCES courts(id),
      weekday             INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),
      start_hour          INTEGER NOT NULL,
      duration            INTEGER NOT NULL DEFAULT 1,
      start_date          TEXT NOT NULL,
      end_date            TEXT NOT NULL,
      monthly_price_cents INTEGER NOT NULL,
      note                TEXT NOT NULL DEFAULT '',
      active              INTEGER NOT NULL DEFAULT 1,
      created_at          TEXT NOT NULL DEFAULT (datetime('now'))
    );

    ALTER TABLE orders ADD COLUMN customer_id INTEGER REFERENCES customers(id);
    ALTER TABLE orders ADD COLUMN kind TEXT NOT NULL DEFAULT 'avulsa';   -- 'avulsa' | 'mensalidade'
    ALTER TABLE orders ADD COLUMN plan_id INTEGER REFERENCES fixed_plans(id);
    ALTER TABLE orders ADD COLUMN period TEXT;                           -- 'YYYY-MM' da mensalidade
    ALTER TABLE orders ADD COLUMN payment_id TEXT;                       -- id do pagamento aprovado
    ALTER TABLE orders ADD COLUMN cancelled_at TEXT;
    ALTER TABLE orders ADD COLUMN cancelled_by TEXT;                     -- 'cliente' | 'admin'
    ALTER TABLE orders ADD COLUMN refund_status TEXT;                    -- null | 'refunded' | 'failed'
    ALTER TABLE orders ADD COLUMN refund_cents INTEGER;
    ALTER TABLE slots  ADD COLUMN plan_id INTEGER REFERENCES fixed_plans(id);

    CREATE INDEX ix_orders_customer ON orders(customer_id, created_at);
    CREATE INDEX ix_slots_plan ON slots(plan_id, date);
  `);
}

function seed(db) {
  const defaults = {
    open_hour: '6',
    close_hour: '23',
    hold_minutes: '15',
    max_days_ahead: '30',
    business_name: 'Clube de Tênis',
    cancel_min_hours: '24',   // cliente pode cancelar (com estorno) até X horas antes
    reminder_hours: '3',      // lembrete por WhatsApp X horas antes (0 = desligado)
    club_phone: '',           // WhatsApp do clube, mostrado nas mensagens
  };
  const ins = db.prepare('INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(defaults)) ins.run(k, v);

  const { n } = db.prepare('SELECT COUNT(*) AS n FROM courts').get();
  if (n > 0) return;

  const addCourt = db.prepare('INSERT INTO courts(name, surface, sort) VALUES (?, ?, ?)');
  COURTS.forEach(([name, surface], i) => addCourt.run(name, surface, i + 1));

  // Tabela inicial de preços — ajuste no painel /admin.
  const addRule = db.prepare(`INSERT INTO price_rules(label, surface, weekdays, start_hour, end_hour, price_cents)
                              VALUES (?, ?, ?, ?, ?, ?)`);
  const WEEK = '1,2,3,4,5', WEEKEND = '0,6';
  addRule.run('Saibro – dia útil (manhã/tarde)', 'saibro', WEEK, 6, 17, 8000);
  addRule.run('Saibro – dia útil (horário nobre)', 'saibro', WEEK, 17, 23, 12000);
  addRule.run('Saibro – fim de semana', 'saibro', WEEKEND, 6, 23, 11000);
  addRule.run('Cimento – dia útil (manhã/tarde)', 'cimento', WEEK, 6, 17, 6000);
  addRule.run('Cimento – dia útil (horário nobre)', 'cimento', WEEK, 17, 23, 9000);
  addRule.run('Cimento – fim de semana', 'cimento', WEEKEND, 6, 23, 8000);
}

// Nomes oficiais das quadras (ordem = número da quadra).
const COURTS = [
  ['Quadra 1 - PN Guga', 'saibro'],
  ['Quadra 2 - PN 1', 'saibro'],
  ['Quadra 3 - PN 2', 'saibro'],
  ['Quadra 4 - Alof 1', 'saibro'],
  ['Quadra 5 - Alof 2', 'saibro'],
  ['Quadra 6 - Alof Cimento', 'cimento'],
];

// v3: aplica os nomes oficiais às quadras que ainda estão com o nome padrão da primeira versão.
function schemaV3(db) {
  const up = db.prepare('UPDATE courts SET name = ? WHERE sort = ? AND name = ?');
  COURTS.forEach(([name, surface], i) => {
    up.run(name, i + 1, `Quadra ${i + 1} (${surface === 'saibro' ? 'Saibro' : 'Cimento'})`);
  });
}

// v4: logo do clube e espaços de anunciantes (imagem guardada no próprio banco).
function schemaV4(db) {
  db.exec(`
    CREATE TABLE branding (
      slot       TEXT PRIMARY KEY CHECK (slot IN ('logo','anunciante1','anunciante2','anunciante3')),
      image      TEXT NOT NULL,          -- data URL (png/jpeg/webp), já reduzida no navegador
      name       TEXT NOT NULL DEFAULT '',
      url        TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

function getSettings(db) {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const s = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    open_hour: Number(s.open_hour),
    close_hour: Number(s.close_hour),
    hold_minutes: Number(s.hold_minutes),
    max_days_ahead: Number(s.max_days_ahead),
    business_name: s.business_name,
    cancel_min_hours: Number(s.cancel_min_hours),
    reminder_hours: Number(s.reminder_hours),
    club_phone: s.club_phone,
  };
}

/** Libera horários de pedidos que não foram pagos dentro do prazo. */
function expireStale(db) {
  const now = new Date().toISOString();
  const stale = db.prepare(`SELECT id FROM orders WHERE status = 'pending' AND expires_at < ?`).all(now);
  if (!stale.length) return 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    const o = db.prepare(`UPDATE orders SET status = 'expired' WHERE id = ? AND status = 'pending'`);
    const s = db.prepare(`UPDATE slots SET status = 'expired' WHERE order_id = ? AND status = 'pending'`);
    for (const { id } of stale) { o.run(id); s.run(id); }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return stale.length;
}

module.exports = { openDb, getSettings, expireStale, MIGRATIONS };

});

define("jobs", function (require, module, exports, __dirname, process, Buffer) {
/**
 * Tarefas periódicas (rodam a cada minuto):
 * - libera reservas não pagas no prazo
 * - envia lembretes de jogo pelo WhatsApp
 * - reenvia mensagens que falharam
 */
const { getSettings, expireStale } = require('./db');
const { slotStart, addDays, nowLocal } = require('./pricing');

function createJobs({ db, notifier, msgs }) {
  /** Envia lembretes para jogos que começam dentro de `reminder_hours`. */
  async function sendReminders(now = new Date()) {
    const { reminder_hours } = getSettings(db);
    if (!(reminder_hours > 0)) return 0;
    const limit = now.getTime() + reminder_hours * 3600_000;
    const today = nowLocal().date;
    const until = addDays(today, Math.ceil(reminder_hours / 24) + 1);

    // Reservas avulsas pagas + horários de mensalistas.
    const rows = db.prepare(`
      SELECT s.date, s.hour, s.court_id, c.name AS court_name,
             o.id AS order_id, o.customer_name AS name, o.customer_phone AS phone, NULL AS plan_id
        FROM slots s JOIN orders o ON o.id = s.order_id JOIN courts c ON c.id = s.court_id
       WHERE s.status = 'paid' AND s.date BETWEEN ? AND ?
      UNION ALL
      SELECT s.date, s.hour, s.court_id, c.name, NULL, cu.name, cu.phone, s.plan_id
        FROM slots s JOIN fixed_plans p ON p.id = s.plan_id JOIN customers cu ON cu.id = p.customer_id JOIN courts c ON c.id = s.court_id
       WHERE s.status = 'blocked' AND s.plan_id IS NOT NULL AND s.date BETWEEN ? AND ?
      ORDER BY 1, 2`).all(today, until, today, until);

    // Agrupa por pedido/mensalista + dia: uma mensagem por dia de jogo.
    const groups = new Map();
    for (const r of rows) {
      const key = r.order_id ? `lembrete:${r.order_id}:${r.date}` : `lembrete-plano:${r.plan_id}:${r.date}`;
      if (!groups.has(key)) groups.set(key, { ...r, slots: [] });
      groups.get(key).slots.push(r);
    }

    let sent = 0;
    for (const [key, g] of groups) {
      const start = slotStart(g.date, g.slots[0].hour).getTime();
      if (start <= now.getTime() || start > limit) continue;
      const m = msgs.reminder(g.name, g.slots);
      if (await notifier.send({ phone: g.phone, dedupeKey: key, ...m })) sent++;
    }
    return sent;
  }

  async function runAll(now = new Date()) {
    expireStale(db);
    const reminders = await sendReminders(now);
    const retried = await notifier.retryFailed();
    db.prepare(`DELETE FROM sessions WHERE expires_at < ?`).run(now.toISOString());
    db.prepare(`DELETE FROM login_codes WHERE expires_at < ?`).run(new Date(now.getTime() - 3600_000).toISOString());
    return { reminders, retried };
  }

  function start(intervalMs = 60_000) {
    let running = false;
    const tick = async () => {
      if (running) return;
      running = true;
      try { await runAll(); } catch (e) { console.error('Tarefas periódicas:', e); } finally { running = false; }
    };
    tick();
    return setInterval(tick, intervalMs);
  }

  return { sendReminders, runAll, start };
}

module.exports = { createJobs };

});

define("orders", function (require, module, exports, __dirname, process, Buffer) {
/**
 * Regras de negócio dos pedidos: confirmação de pagamento, cancelamento e estorno.
 */
const { brl } = require('./whatsapp');

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function createOrderService({ db, payments, notifier, msgs }) {
  function orderWithSlots(id) {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    if (!order) return null;
    order.slots = db.prepare(`SELECT s.id, s.court_id, c.name AS court_name, s.date, s.hour, s.price_cents, s.status
                              FROM slots s JOIN courts c ON c.id = s.court_id
                              WHERE s.order_id = ? ORDER BY s.date, s.hour, c.sort`).all(id);
    return order;
  }

  const fireAndForget = (p) => Promise.resolve(p).catch((e) => console.error('Notificação:', e.message));

  /** Confirma o pagamento de um pedido (idempotente) e avisa o cliente pelo WhatsApp. */
  function markPaid(orderId, amount, paymentId) {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    if (!order || order.status === 'paid' || order.status === 'cancelled') return order;
    if (amount != null && Math.round(amount * 100) < order.total_cents) {
      db.prepare('UPDATE orders SET admin_note = ? WHERE id = ?')
        .run(`Valor pago (R$ ${amount}) menor que o total. Verificar.`, orderId);
      return order;
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      // Se expirou, tenta recuperar os horários (só funciona se ninguém os pegou).
      const from = order.status === 'pending' ? `status = 'pending'` : `status IN ('pending','expired')`;
      db.prepare(`UPDATE slots SET status = 'paid' WHERE order_id = ? AND ${from}`).run(orderId);
      db.prepare(`UPDATE orders SET status = 'paid', paid_at = ?, payment_id = COALESCE(?, payment_id) WHERE id = ?`)
        .run(new Date().toISOString(), paymentId ?? null, orderId);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      if (!String(e.message).includes('UNIQUE')) throw e;
      db.prepare(`UPDATE orders SET payment_id = COALESCE(?, payment_id), admin_note = ? WHERE id = ?`)
        .run(paymentId ?? null, 'PAGO APÓS EXPIRAR e horário já ocupado — realizar estorno.', orderId);
      return db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    }

    const paid = orderWithSlots(orderId);
    if (paid.kind === 'mensalidade') {
      const m = msgs.monthlyPaid(paid.customer_name, periodLabel(paid.period), paid.total_cents);
      fireAndForget(notifier.send({ phone: paid.customer_phone, dedupeKey: `mensalidade_paga:${orderId}`, ...m }));
    } else {
      const m = msgs.bookingConfirmed(paid, paid.slots);
      fireAndForget(notifier.send({ phone: paid.customer_phone, dedupeKey: `confirmacao:${orderId}`, ...m }));
    }
    return paid;
  }

  /**
   * Cancela um pedido inteiro e libera os horários.
   * Se `refund` e o pedido estiver pago, estorna automaticamente pelo provedor de pagamento.
   */
  async function cancelOrder(orderId, { by, refund }) {
    const order = orderWithSlots(orderId);
    if (!order) throw new HttpError(404, 'Pedido não encontrado.');
    if (order.status === 'cancelled' || order.status === 'expired') throw new HttpError(409, 'Este pedido já está cancelado/expirado.');

    let refundStatus = null, refundCents = null, note = null;
    let refundText = 'Não houve cobrança a estornar.';
    if (order.status === 'paid') {
      const autoRefundable = order.payment_id && !order.payment_id.startsWith('manual-');
      if (refund && autoRefundable) {
        try {
          await payments.refund(order.payment_id, order.total_cents);
          refundStatus = 'refunded'; refundCents = order.total_cents;
          refundText = `O valor de ${brl(order.total_cents)} foi estornado. No Pix volta na hora; no cartão aparece na fatura em alguns dias.`;
        } catch (e) {
          refundStatus = 'failed';
          note = `Estorno automático falhou (${String(e.message).slice(0, 120)}). Fazer estorno manual de ${brl(order.total_cents)}.`;
          refundText = `O estorno de ${brl(order.total_cents)} será feito pela nossa equipe em breve.`;
        }
      } else if (refund) {
        refundStatus = 'failed';
        note = `Pagamento recebido fora do sistema — devolver ${brl(order.total_cents)} manualmente.`;
        refundText = `O estorno de ${brl(order.total_cents)} será feito pela nossa equipe em breve.`;
      } else {
        note = `Cancelado sem estorno automático (${by}). Verificar se é preciso devolver ${brl(order.total_cents)}.`;
        refundText = 'Sobre o valor pago, nossa equipe vai entrar em contato.';
      }
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`UPDATE orders SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?, refund_status = ?, refund_cents = ?, admin_note = ? WHERE id = ?`)
        .run(new Date().toISOString(), by, refundStatus, refundCents, note, orderId);
      db.prepare(`UPDATE slots SET status = 'cancelled' WHERE order_id = ?`).run(orderId);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }

    // Só avisa quem chegou a ter reserva (pedido pago) ou quem cancelou por conta própria.
    if (order.kind !== 'mensalidade' && (order.status === 'paid' || by === 'cliente')) {
      const m = msgs.cancelled(order, order.slots, refundText);
      fireAndForget(notifier.send({ phone: order.customer_phone, dedupeKey: `cancelamento:${orderId}`, ...m }));
    }
    return orderWithSlots(orderId);
  }

  return { orderWithSlots, markPaid, cancelOrder };
}

const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
function periodLabel(period) {
  if (!period) return '';
  const [y, m] = period.split('-').map(Number);
  return `${MONTHS[m - 1]}/${y}`;
}

module.exports = { createOrderService, HttpError, periodLabel };

});

define("payments", function (require, module, exports, __dirname, process, Buffer) {
/**
 * Provedores de pagamento.
 *
 * - "mercadopago": Checkout Pro do Mercado Pago (Pix, cartão de crédito/débito, boleto).
 *   Ativado quando MP_ACCESS_TOKEN está definido.
 * - "mock": pagamento simulado para desenvolvimento/testes (sem cobrança real).
 */

const MP_API = 'https://api.mercadopago.com';

function createProvider(env = process.env) {
  if (env.MP_ACCESS_TOKEN) return mercadoPago(env.MP_ACCESS_TOKEN, env.PUBLIC_URL);
  return mock();
}

function mock() {
  return {
    name: 'mock',
    async createCheckout(order) {
      return { ref: `mock-${order.id}`, url: `/pagamento.html?pedido=${order.id}` };
    },
    // No modo simulado a confirmação vem do botão da página de pagamento.
    async fetchPayment() { return null; },
    async refund() { return { ok: true }; },
  };
}

function mercadoPago(token, publicUrl) {
  if (!publicUrl) throw new Error('Defina PUBLIC_URL (ex.: https://reservas.seuclube.com.br) para usar o Mercado Pago.');
  const base = publicUrl.replace(/\/$/, '');
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  return {
    name: 'mercadopago',
    async createCheckout(order, items) {
      const body = {
        items: items.map((it) => ({
          id: String(it.slot_id ?? `${it.court_id}-${it.date}-${it.hour}`),
          title: it.title,
          quantity: 1,
          currency_id: 'BRL',
          unit_price: it.price_cents / 100,
        })),
        payer: { name: order.customer_name, ...(order.customer_email ? { email: order.customer_email } : {}) },
        external_reference: order.id,
        notification_url: `${base}/api/webhooks/mercadopago`,
        back_urls: {
          success: `${base}/pedido.html?pedido=${order.id}`,
          pending: `${base}/pedido.html?pedido=${order.id}`,
          failure: `${base}/pedido.html?pedido=${order.id}`,
        },
        auto_return: 'approved',
        // O link de pagamento expira junto com a reserva provisória.
        expires: true,
        date_of_expiration: order.expires_at,
      };
      const res = await fetch(`${MP_API}/checkout/preferences`, {
        method: 'POST', headers, body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`Mercado Pago: ${res.status} ${await res.text()}`);
      const pref = await res.json();
      return { ref: pref.id, url: pref.init_point };
    },
    /** Consulta um pagamento pelo id recebido no webhook. */
    async fetchPayment(paymentId) {
      const res = await fetch(`${MP_API}/v1/payments/${encodeURIComponent(paymentId)}`, { headers });
      if (!res.ok) throw new Error(`Mercado Pago: ${res.status}`);
      const p = await res.json();
      return { id: String(p.id), orderId: p.external_reference, approved: p.status === 'approved', status: p.status, amount: p.transaction_amount };
    },
    /** Procura pagamentos aprovados de um pedido (usado ao voltar do checkout). */
    async findApprovedForOrder(orderId) {
      const url = `${MP_API}/v1/payments/search?external_reference=${encodeURIComponent(orderId)}&status=approved`;
      const res = await fetch(url, { headers });
      if (!res.ok) return null;
      const { results = [] } = await res.json();
      return results[0] ? { id: String(results[0].id), orderId, approved: true, amount: results[0].transaction_amount } : null;
    },
    /** Estorno total ou parcial (valor em centavos) de um pagamento aprovado. */
    async refund(paymentId, amountCents) {
      const res = await fetch(`${MP_API}/v1/payments/${encodeURIComponent(paymentId)}/refunds`, {
        method: 'POST',
        headers: { ...headers, 'X-Idempotency-Key': `refund-${paymentId}-${amountCents}` },
        body: JSON.stringify(amountCents != null ? { amount: amountCents / 100 } : {}),
      });
      if (!res.ok) throw new Error(`Mercado Pago estorno: ${res.status} ${(await res.text()).slice(0, 300)}`);
      return { ok: true };
    },
  };
}

module.exports = { createProvider };

});

define("pricing", function (require, module, exports, __dirname, process, Buffer) {
// Fuso do clube (ex.: America/Manaus, America/Sao_Paulo). Define o que é "hoje" e "agora".
const TZ = process.env.CLUB_TIMEZONE || 'America/Sao_Paulo';

/** Dia da semana (0=domingo) de uma data YYYY-MM-DD, independente de fuso. */
function weekdayOf(date) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Data e hora atuais no fuso do clube. */
function nowLocal() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t).value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) };
}

function addDays(date, n) {
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}

function isValidDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function specificity(rule) {
  return rule.court_id != null ? 2 : rule.surface != null ? 1 : 0;
}

/**
 * Retorna o preço (em centavos) de uma quadra em data/hora, ou null se não houver regra
 * (horário sem preço = indisponível para reserva).
 */
function priceFor(rules, court, date, hour) {
  const wd = weekdayOf(date);
  let best = null;
  for (const r of rules) {
    if (r.court_id != null && r.court_id !== court.id) continue;
    if (r.surface != null && r.surface !== court.surface) continue;
    if (!r.weekdays.split(',').map(Number).includes(wd)) continue;
    if (hour < r.start_hour || hour >= r.end_hour) continue;
    if (
      !best ||
      specificity(r) > specificity(best) ||
      (specificity(r) === specificity(best) &&
        (r.priority > best.priority || (r.priority === best.priority && r.id > best.id)))
    ) best = r;
  }
  return best ? best.price_cents : null;
}

module.exports = { TZ, weekdayOf, nowLocal, addDays, isValidDate, priceFor };

/** Diferença (em minutos) entre o fuso do clube e UTC num dado instante. */
function tzOffsetMinutes(instant) {
  const name = new Intl.DateTimeFormat('en-US', { timeZone: TZ, timeZoneName: 'longOffset' })
    .formatToParts(instant).find((p) => p.type === 'timeZoneName').value; // ex.: "GMT-04:00"
  const m = name.match(/GMT([+-])(\d{2}):?(\d{2})?/);
  if (!m) return 0;
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] || 0));
}

/** Instante (Date) em que começa o horário `hour` do dia `date` no fuso do clube. */
function slotStart(date, hour) {
  const [y, mo, d] = date.split('-').map(Number);
  const asUtc = Date.UTC(y, mo - 1, d, hour);
  return new Date(asUtc - tzOffsetMinutes(new Date(asUtc)) * 60_000);
}

/** Normaliza telefone brasileiro para só dígitos com DDI 55. Retorna null se inválido. */
function normalizePhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length === 10 || d.length === 11) d = '55' + d;
  if (!/^55\d{10,11}$/.test(d)) return null;
  return d;
}

module.exports.slotStart = slotStart;
module.exports.normalizePhone = normalizePhone;

});

define("server", function (require, module, exports, __dirname, process, Buffer) {
const express = require('express');
const crypto = require('node:crypto');
const path = require('node:path');
const { openDb, getSettings, expireStale } = require('./db');
const { nowLocal, addDays, isValidDate, priceFor, slotStart, normalizePhone } = require('./pricing');
const { createProvider } = require('./payments');
const { createWhatsApp, createNotifier, messages } = require('./whatsapp');
const { createOrderService, HttpError } = require('./orders');
const { createJobs } = require('./jobs');
const { createAdminRouter } = require('./admin');

const MAX_SLOTS_PER_ORDER = 6;
const CODE_TTL_MIN = 10;
const CODE_RESEND_SEC = 60;
const CODE_MAX_ATTEMPTS = 5;
const SESSION_DAYS = 60;

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function createApp({
  db = openDb(),
  payments = createProvider(),
  whatsapp = createWhatsApp(),
  adminPassword = process.env.ADMIN_PASSWORD || 'admin123',
  publicUrl = process.env.PUBLIC_URL,
  exposeDevCodes = process.env.NODE_ENV !== 'production',
} = {}) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' })); // imagens do logo/anunciantes
  app.use(express.static(path.join(__dirname, '..', 'public')));

  const notifier = createNotifier(db, whatsapp);
  const msgs = messages(db);
  const orders = createOrderService({ db, payments, notifier, msgs });
  const jobs = createJobs({ db, notifier, msgs });
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  const absoluteUrl = (url, req) => /^https?:\/\//.test(url) ? url
    : `${(publicUrl || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '')}${url}`;

  // ---------- Disponibilidade ----------

  const activeCourts = () => db.prepare('SELECT * FROM courts WHERE active = 1 ORDER BY sort, id').all();
  const allRules = () => db.prepare('SELECT * FROM price_rules').all();

  function availability(date) {
    expireStale(db);
    const s = getSettings(db);
    const now = nowLocal();
    const rules = allRules();
    const taken = db.prepare(`SELECT court_id, hour, status FROM slots
                              WHERE date = ? AND status IN ('pending','paid','blocked')`).all(date);
    const takenMap = new Map(taken.map((t) => [`${t.court_id}:${t.hour}`, t.status]));
    const hours = [];
    for (let h = s.open_hour; h < s.close_hour; h++) hours.push(h);

    const courts = activeCourts().map((c) => ({
      id: c.id, name: c.name, surface: c.surface,
      slots: hours.map((hour) => {
        const price = priceFor(rules, c, date, hour);
        let status = 'free';
        if (date < now.date || (date === now.date && hour <= now.hour)) status = 'past';
        else if (takenMap.has(`${c.id}:${hour}`)) status = 'busy';
        else if (price == null) status = 'closed';
        return { hour, price_cents: price, status };
      }),
    }));
    return { date, hours, courts };
  }

  app.get('/healthz', (req, res) => { db.prepare('SELECT 1').get(); res.json({ ok: true }); });

  // Logo e anunciantes (públicos). Só devolve os espaços preenchidos.
  app.get('/api/branding', (req, res) => {
    const rows = db.prepare('SELECT slot, image, name, url FROM branding').all();
    const by = Object.fromEntries(rows.map((r) => [r.slot, r]));
    res.json({
      logo: by.logo ? { image: by.logo.image, name: by.logo.name } : null,
      sponsors: ['anunciante1', 'anunciante2', 'anunciante3'].filter((k) => by[k]).map((k) => ({ slot: k, image: by[k].image, name: by[k].name, url: by[k].url })),
    });
  });

  app.get('/api/config', (req, res) => {
    const s = getSettings(db);
    const today = nowLocal().date;
    res.json({
      business_name: s.business_name, today, max_date: addDays(today, s.max_days_ahead), hold_minutes: s.hold_minutes,
      cancel_min_hours: s.cancel_min_hours, club_phone: s.club_phone, payment_provider: payments.name, whatsapp_provider: whatsapp.name,
    });
  });

  app.get('/api/availability', (req, res) => {
    const date = String(req.query.date || nowLocal().date);
    if (!isValidDate(date)) throw new HttpError(400, 'Data inválida.');
    res.json(availability(date));
  });

  // ---------- Login do cliente por código no WhatsApp ----------

  app.post('/api/auth/request-code', wrap(async (req, res) => {
    const phone = normalizePhone(req.body?.phone);
    if (!phone) throw new HttpError(400, 'Informe um celular válido com DDD.');
    const prev = db.prepare('SELECT sent_at FROM login_codes WHERE phone = ?').get(phone);
    if (prev && Date.now() - Date.parse(prev.sent_at) < CODE_RESEND_SEC * 1000) {
      throw new HttpError(429, `Aguarde ${CODE_RESEND_SEC} segundos para pedir um novo código.`);
    }
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    db.prepare(`INSERT INTO login_codes(phone, code_hash, expires_at, attempts, sent_at) VALUES (?, ?, ?, 0, ?)
                ON CONFLICT(phone) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0, sent_at = excluded.sent_at`)
      .run(phone, sha256(`${phone}:${code}`), new Date(Date.now() + CODE_TTL_MIN * 60_000).toISOString(), new Date().toISOString());

    const n = await notifier.send({ phone, ...msgs.loginCode(code) });
    if (n?.status === 'failed') {
      db.prepare('DELETE FROM login_codes WHERE phone = ?').run(phone);
      throw new HttpError(502, 'Não conseguimos enviar a mensagem no WhatsApp. Confira o número e tente de novo.');
    }
    // Em modo de teste (sem WhatsApp configurado) o código é devolvido para facilitar os testes.
    res.json({ ok: true, phone, ...(whatsapp.name === 'log' && exposeDevCodes ? { dev_code: code } : {}) });
  }));

  app.post('/api/auth/verify', (req, res) => {
    const phone = normalizePhone(req.body?.phone);
    const code = String(req.body?.code || '').replace(/\D/g, '');
    const row = phone && db.prepare('SELECT * FROM login_codes WHERE phone = ?').get(phone);
    if (!row || Date.parse(row.expires_at) < Date.now()) throw new HttpError(400, 'Código expirado. Peça um novo.');
    if (row.attempts >= CODE_MAX_ATTEMPTS) throw new HttpError(429, 'Muitas tentativas. Peça um novo código.');
    const ok = crypto.timingSafeEqual(Buffer.from(row.code_hash), Buffer.from(sha256(`${phone}:${code}`)));
    if (!ok) {
      db.prepare('UPDATE login_codes SET attempts = attempts + 1 WHERE phone = ?').run(phone);
      throw new HttpError(400, 'Código incorreto.');
    }
    db.prepare('DELETE FROM login_codes WHERE phone = ?').run(phone);
    db.prepare('INSERT OR IGNORE INTO customers(phone) VALUES (?)').run(phone);
    const customer = db.prepare('SELECT id, phone, name, email FROM customers WHERE phone = ?').get(phone);
    const token = crypto.randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO sessions(token_hash, customer_id, expires_at) VALUES (?, ?, ?)')
      .run(sha256(token), customer.id, new Date(Date.now() + SESSION_DAYS * 86400_000).toISOString());
    res.json({ token, customer });
  });

  function customerAuth(req, res, next) {
    const token = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const row = token && db.prepare(`SELECT c.id, c.phone, c.name, c.email FROM sessions s JOIN customers c ON c.id = s.customer_id
                                     WHERE s.token_hash = ? AND s.expires_at > ?`).get(sha256(token), new Date().toISOString());
    if (!row) return res.status(401).json({ error: 'Entre com seu WhatsApp para continuar.' });
    req.customer = row;
    req.sessionHash = sha256(token);
    next();
  }

  app.post('/api/auth/logout', customerAuth, (req, res) => {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(req.sessionHash);
    res.json({ ok: true });
  });

  app.get('/api/me', customerAuth, (req, res) => res.json(req.customer));

  function validateProfile(body) {
    const name = String(body?.name || '').trim().slice(0, 100);
    const email = String(body?.email || '').trim().toLowerCase().slice(0, 200);
    if (name.length < 3) throw new HttpError(400, 'Informe seu nome completo.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'E-mail inválido.');
    return { name, email };
  }

  app.put('/api/me', customerAuth, (req, res) => {
    const { name, email } = validateProfile(req.body);
    db.prepare('UPDATE customers SET name = ?, email = ? WHERE id = ?').run(name, email, req.customer.id);
    res.json({ ...req.customer, name, email });
  });

  // ---------- Reservas ----------

  app.post('/api/orders', customerAuth, wrap(async (req, res) => {
    const { name, email } = validateProfile(req.body);
    const { slots } = req.body || {};
    if (!Array.isArray(slots) || slots.length === 0) throw new HttpError(400, 'Selecione ao menos um horário.');
    if (slots.length > MAX_SLOTS_PER_ORDER) throw new HttpError(400, `Máximo de ${MAX_SLOTS_PER_ORDER} horários por reserva.`);

    expireStale(db);
    const s = getSettings(db);
    const now = nowLocal();
    const maxDate = addDays(now.date, s.max_days_ahead);
    const courts = new Map(activeCourts().map((c) => [c.id, c]));
    const rules = allRules();
    const seen = new Set();

    const items = slots.map((sl) => {
      const courtId = Number(sl.court_id), hour = Number(sl.hour), date = String(sl.date);
      const court = courts.get(courtId);
      if (!court) throw new HttpError(400, 'Quadra inválida.');
      if (!isValidDate(date) || date > maxDate) throw new HttpError(400, 'Data fora do período de reservas.');
      if (!Number.isInteger(hour) || hour < s.open_hour || hour >= s.close_hour) throw new HttpError(400, 'Horário inválido.');
      if (date < now.date || (date === now.date && hour <= now.hour)) throw new HttpError(400, 'Esse horário já passou.');
      const key = `${courtId}:${date}:${hour}`;
      if (seen.has(key)) throw new HttpError(400, 'Horário duplicado na seleção.');
      seen.add(key);
      const price = priceFor(rules, court, date, hour);
      if (price == null) throw new HttpError(400, `${court.name} não está disponível às ${hour}h.`);
      const [y, m, d] = date.split('-');
      return { court_id: courtId, date, hour, price_cents: price,
               title: `${court.name} — ${d}/${m}/${y} ${String(hour).padStart(2, '0')}:00` };
    });

    db.prepare('UPDATE customers SET name = ?, email = ? WHERE id = ?').run(name, email, req.customer.id);
    const order = {
      id: crypto.randomUUID(), customer_id: req.customer.id,
      customer_name: name, customer_phone: req.customer.phone, customer_email: email,
      total_cents: items.reduce((a, i) => a + i.price_cents, 0),
      expires_at: new Date(Date.now() + s.hold_minutes * 60_000).toISOString(),
    };

    // Reserva provisória atômica: o índice único impede reserva dupla.
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`INSERT INTO orders(id, customer_id, customer_name, customer_phone, customer_email, total_cents, status, payment_provider, expires_at)
                  VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
        .run(order.id, order.customer_id, order.customer_name, order.customer_phone, order.customer_email, order.total_cents, payments.name, order.expires_at);
      const ins = db.prepare(`INSERT INTO slots(order_id, court_id, date, hour, price_cents, status) VALUES (?, ?, ?, ?, ?, 'pending')`);
      for (const it of items) it.slot_id = Number(ins.run(order.id, it.court_id, it.date, it.hour, it.price_cents).lastInsertRowid);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      if (String(e.message).includes('UNIQUE')) throw new HttpError(409, 'Um dos horários escolhidos acabou de ser reservado. Atualize e escolha outro.');
      throw e;
    }

    try {
      const checkout = await payments.createCheckout(order, items);
      db.prepare('UPDATE orders SET payment_ref = ?, payment_url = ? WHERE id = ?').run(checkout.ref, checkout.url, order.id);
      res.status(201).json({ order_id: order.id, payment_url: checkout.url, total_cents: order.total_cents, expires_at: order.expires_at });
    } catch (e) {
      db.prepare(`UPDATE orders SET status = 'cancelled', cancelled_by = 'sistema' WHERE id = ?`).run(order.id);
      db.prepare(`UPDATE slots SET status = 'cancelled' WHERE order_id = ?`).run(order.id);
      console.error(e);
      throw new HttpError(502, 'Não foi possível iniciar o pagamento. Tente novamente.');
    }
  }));

  /** Se o provedor permite, confirma direto com ele (caso o webhook ainda não tenha chegado). */
  async function syncPayment(order) {
    if (order.status === 'paid' || order.status === 'cancelled' || !payments.findApprovedForOrder) return false;
    const p = await payments.findApprovedForOrder(order.id).catch(() => null);
    if (p?.approved) { orders.markPaid(order.id, p.amount, p.id); return true; }
    return false;
  }

  app.get('/api/orders/:id', wrap(async (req, res) => {
    expireStale(db);
    let order = orders.orderWithSlots(req.params.id);
    if (!order) throw new HttpError(404, 'Reserva não encontrada.');
    if (await syncPayment(order)) order = orders.orderWithSlots(order.id);
    const { id, kind, period, customer_name, total_cents, status, expires_at, paid_at, payment_url, slots, refund_status } = order;
    res.json({ id, kind, period, customer_name, total_cents, status, expires_at, paid_at, refund_status,
               payment_url: status === 'pending' ? payment_url : null, slots });
  }));

  /** Regra de cancelamento pelo cliente. */
  function cancelPolicy(order, s = getSettings(db)) {
    if (order.kind !== 'avulsa') return { allowed: false, reason: 'Mensalidades são tratadas com o clube.' };
    if (order.status === 'pending') return { allowed: true, refund: false };
    if (order.status !== 'paid') return { allowed: false };
    const first = order.slots.reduce((min, sl) => Math.min(min, slotStart(sl.date, sl.hour).getTime()), Infinity);
    const hoursLeft = (first - Date.now()) / 3600_000;
    if (hoursLeft >= s.cancel_min_hours) return { allowed: true, refund: true };
    return { allowed: false, reason: `Cancelamento online só até ${s.cancel_min_hours}h antes do jogo. Fale com o clube.` };
  }

  app.get('/api/me/orders', customerAuth, wrap(async (req, res) => {
    expireStale(db);
    const ids = db.prepare(`SELECT id FROM orders WHERE customer_id = ? OR (customer_id IS NULL AND customer_phone = ?)
                            ORDER BY created_at DESC LIMIT 50`).all(req.customer.id, req.customer.phone);
    const s = getSettings(db);
    const list = [];
    for (const { id } of ids) {
      let o = orders.orderWithSlots(id);
      if (o.status === 'pending' && await syncPayment(o)) o = orders.orderWithSlots(id);
      const policy = cancelPolicy(o, s);
      list.push({
        id: o.id, kind: o.kind, period: o.period, status: o.status, total_cents: o.total_cents, created_at: o.created_at,
        expires_at: o.expires_at, refund_status: o.refund_status, refund_cents: o.refund_cents,
        payment_url: o.status === 'pending' ? o.payment_url : null, slots: o.slots,
        can_cancel: policy.allowed, cancel_refund: !!policy.refund, cancel_reason: policy.reason || null,
      });
    }
    const plans = db.prepare(`SELECT p.id, p.weekday, p.start_hour, p.duration, p.start_date, p.end_date, p.monthly_price_cents, c.name AS court_name
                              FROM fixed_plans p JOIN courts c ON c.id = p.court_id
                              WHERE p.customer_id = ? AND p.active = 1 AND p.end_date >= ?`).all(req.customer.id, nowLocal().date);
    res.json({ orders: list, plans, cancel_min_hours: s.cancel_min_hours });
  }));

  app.post('/api/me/orders/:id/cancel', customerAuth, wrap(async (req, res) => {
    const order = orders.orderWithSlots(req.params.id);
    if (!order || (order.customer_id !== req.customer.id && order.customer_phone !== req.customer.phone)) {
      throw new HttpError(404, 'Reserva não encontrada.');
    }
    const policy = cancelPolicy(order);
    if (!policy.allowed) throw new HttpError(409, policy.reason || 'Esta reserva não pode mais ser cancelada.');
    const updated = await orders.cancelOrder(order.id, { by: 'cliente', refund: policy.refund });
    res.json({ status: updated.status, refund_status: updated.refund_status, refund_cents: updated.refund_cents });
  }));

  // ---------- Pagamentos ----------

  // Pagamento simulado (só existe quando não há provedor real configurado).
  app.post('/api/orders/:id/mock-pay', (req, res) => {
    if (payments.name !== 'mock') throw new HttpError(404, 'Indisponível.');
    expireStale(db);
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) throw new HttpError(404, 'Reserva não encontrada.');
    if (order.status !== 'pending' && order.status !== 'paid') throw new HttpError(409, 'Reserva expirada ou cancelada.');
    const paid = orders.markPaid(order.id, order.total_cents / 100, `mock-${crypto.randomUUID()}`);
    res.json({ id: paid.id, status: paid.status });
  });

  // Notificações do Mercado Pago. Sempre re-consulta o pagamento na API (não confia no corpo).
  app.post('/api/webhooks/mercadopago', wrap(async (req, res) => {
    const type = req.body?.type || req.query.type || req.query.topic;
    const paymentId = req.body?.data?.id || req.query['data.id'] || req.query.id;
    if (type === 'payment' && paymentId && payments.name === 'mercadopago') {
      const p = await payments.fetchPayment(paymentId);
      if (p?.approved && p.orderId) orders.markPaid(p.orderId, p.amount, p.id);
    }
    res.sendStatus(200);
  }));

  // ---------- Painel administrativo ----------

  app.use('/api/admin', createAdminRouter({
    db, payments, notifier, msgs, orders, adminPassword, availability, activeCourts, absoluteUrl,
  }));

  app.use((err, req, res, next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON inválido.' });
    console.error(err);
    res.status(500).json({ error: 'Erro interno.' });
  });

  app.locals.jobs = jobs;
  app.locals.notifier = notifier;
  return app;
}

if (require.main === module) {
  if (process.env.NODE_ENV === 'production' && !process.env.ADMIN_PASSWORD) {
    console.error('Defina ADMIN_PASSWORD (senha do painel) antes de iniciar em produção.');
    process.exit(1);
  }
  const port = Number(process.env.PORT || 3000);
  const app = createApp();
  app.locals.jobs.start();
  app.listen(port, () => {
    console.log(`Reservas rodando em http://localhost:${port}  (admin: /admin.html)`);
    if (!process.env.ADMIN_PASSWORD) console.warn('ATENÇÃO: defina ADMIN_PASSWORD em produção (senha padrão: admin123).');
    if (!process.env.MP_ACCESS_TOKEN) console.warn('Pagamento em modo SIMULADO. Defina MP_ACCESS_TOKEN e PUBLIC_URL para cobrar via Mercado Pago.');
    if (app.locals.notifier.provider === 'log') {
      console.warn('WhatsApp em modo SIMULADO (mensagens só no log). Configure Z-API ou a API oficial — ver README.');
      if (process.env.NODE_ENV === 'production') console.warn('ATENÇÃO: em produção sem WhatsApp configurado, os clientes não recebem o código de acesso e não conseguem reservar.');
    }
  });
}

module.exports = { createApp };

});

define("whatsapp", function (require, module, exports, __dirname, process, Buffer) {
/**
 * Envio de mensagens por WhatsApp.
 *
 * Provedores (escolhidos pelas variáveis de ambiente):
 * - "meta":  API oficial do WhatsApp Business (Cloud API da Meta). Mensagens iniciadas pela empresa
 *            precisam de TEMPLATES aprovados — ver README, seção WhatsApp.
 *            Variáveis: WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID, [WHATSAPP_TEMPLATE_LANG=pt_BR]
 * - "zapi":  Z-API (z-api.io), conecta um número comum de WhatsApp lendo um QR Code. Envia texto livre.
 *            Variáveis: ZAPI_INSTANCE_ID, ZAPI_TOKEN, ZAPI_CLIENT_TOKEN
 * - "log":   modo de teste — nada é enviado, as mensagens só aparecem no log e no painel.
 */

const { getSettings } = require('./db');

function createWhatsApp(env = process.env) {
  if (env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID) return metaCloud(env);
  if (env.ZAPI_INSTANCE_ID && env.ZAPI_TOKEN) return zapi(env);
  return logOnly();
}

function logOnly() {
  return {
    name: 'log',
    async send({ phone, text }) {
      console.log(`[WhatsApp simulado] para ${phone}:\n${text}\n`);
    },
  };
}

function zapi(env) {
  const url = `https://api.z-api.io/instances/${encodeURIComponent(env.ZAPI_INSTANCE_ID)}/token/${encodeURIComponent(env.ZAPI_TOKEN)}/send-text`;
  return {
    name: 'zapi',
    async send({ phone, text }) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(env.ZAPI_CLIENT_TOKEN ? { 'Client-Token': env.ZAPI_CLIENT_TOKEN } : {}) },
        body: JSON.stringify({ phone, message: text }),
      });
      if (!res.ok) throw new Error(`Z-API ${res.status}: ${(await res.text()).slice(0, 300)}`);
    },
  };
}

function metaCloud(env) {
  const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(env.WHATSAPP_PHONE_NUMBER_ID)}/messages`;
  const lang = env.WHATSAPP_TEMPLATE_LANG || 'pt_BR';
  return {
    name: 'meta',
    async send({ phone, template }) {
      if (!template) throw new Error('Mensagem sem template (obrigatório na API oficial).');
      const components = !template.params.length ? [] : [{
        type: 'body',
        parameters: template.params.map((p) => ({ type: 'text', text: String(p).replace(/\s*\n\s*/g, ' · ').slice(0, 1000) })),
      }];
      // Templates de autenticação exigem o código também no botão "copiar código".
      if (template.button_code) {
        components.push({ type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: template.button_code }] });
      }
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp', to: phone, type: 'template',
          template: { name: template.name, language: { code: template.lang || lang }, components },
        }),
      });
      if (!res.ok) throw new Error(`WhatsApp Cloud API ${res.status}: ${(await res.text()).slice(0, 300)}`);
    },
  };
}

// ---------------------------------------------------------------------------
// Fila de notificações: grava tudo no banco (auditoria + painel) e evita duplicidade.

const MAX_ATTEMPTS = 3;

function createNotifier(db, wa) {
  async function deliver(id) {
    const n = db.prepare('SELECT * FROM notifications WHERE id = ?').get(id);
    if (!n || n.status === 'sent') return n;
    try {
      await wa.send({ phone: n.phone, text: n.body, template: n.template ? JSON.parse(n.template) : null });
      db.prepare(`UPDATE notifications SET status = 'sent', attempts = attempts + 1, sent_at = datetime('now'), error = NULL, provider = ? WHERE id = ?`)
        .run(wa.name, id);
    } catch (e) {
      db.prepare(`UPDATE notifications SET status = 'failed', attempts = attempts + 1, error = ?, provider = ? WHERE id = ?`)
        .run(String(e.message).slice(0, 500), wa.name, id);
      console.error(`Falha ao enviar WhatsApp #${id}:`, e.message);
    }
    return db.prepare('SELECT * FROM notifications WHERE id = ?').get(id);
  }

  return {
    provider: wa.name,
    /**
     * Enfileira e envia. Se `dedupeKey` já existir, não envia de novo.
     * Retorna a notificação (com status) ou null se era duplicada.
     */
    async send({ phone, kind, text, template, dedupeKey = null }) {
      const info = db.prepare(`INSERT OR IGNORE INTO notifications(dedupe_key, phone, kind, body, template) VALUES (?, ?, ?, ?, ?)`)
        .run(dedupeKey, phone, kind, text, template ? JSON.stringify(template) : null);
      if (!info.changes) return null;
      return deliver(Number(info.lastInsertRowid));
    },
    /** Reenvia as que falharam (chamado periodicamente). */
    async retryFailed() {
      const failed = db.prepare(`SELECT id FROM notifications WHERE status = 'failed' AND attempts < ? ORDER BY id LIMIT 20`).all(MAX_ATTEMPTS);
      for (const { id } of failed) await deliver(id);
      return failed.length;
    },
  };
}

// ---------------------------------------------------------------------------
// Textos das mensagens. `template` = nome e parâmetros do template equivalente na API oficial.

const brl = (c) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const hh = (h) => `${String(h).padStart(2, '0')}:00`;
const fmtDate = (d) => { const [y, m, dd] = d.split('-'); return `${dd}/${m}/${y}`; };
const WEEKDAYS = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
const weekdayName = (d) => { const [y, m, dd] = d.split('-').map(Number); return WEEKDAYS[new Date(Date.UTC(y, m - 1, dd)).getUTCDay()]; };
const shortCode = (id) => id.slice(0, 8).toUpperCase();
const firstName = (n) => String(n || '').trim().split(/\s+/)[0] || 'tudo bem';

function slotLines(slots) {
  return slots.map((s) => `• ${s.court_name} — ${weekdayName(s.date)}, ${fmtDate(s.date)}, ${hh(s.hour)}–${hh(s.hour + 1)}`).join('\n');
}

function messages(db) {
  const biz = () => getSettings(db).business_name;
  const footer = () => { const p = getSettings(db).club_phone; return p ? `\n\nDúvidas: ${p}` : ''; };

  return {
    loginCode(code) {
      return {
        kind: 'codigo',
        text: `${code} é o seu código de acesso ao ${biz()}. Vale por 10 minutos. Não compartilhe.`,
        template: { name: 'codigo_acesso', params: [code], button_code: code },
      };
    },
    bookingConfirmed(order, slots) {
      return {
        kind: 'confirmacao',
        text: `✅ *Reserva confirmada — ${biz()}*\n\nOlá, ${firstName(order.customer_name)}! Recebemos seu pagamento de ${brl(order.total_cents)}.\n\n${slotLines(slots)}\n\nCódigo: *${shortCode(order.id)}*\nBom jogo! 🎾${footer()}`,
        template: { name: 'reserva_confirmada', params: [firstName(order.customer_name), slotLines(slots), brl(order.total_cents), shortCode(order.id)] },
      };
    },
    reminder(name, slots) {
      return {
        kind: 'lembrete',
        text: `⏰ *Lembrete — ${biz()}*\n\nOlá, ${firstName(name)}! Sua quadra está reservada:\n\n${slotLines(slots)}\n\nTe esperamos! 🎾${footer()}`,
        template: { name: 'lembrete_reserva', params: [firstName(name), slotLines(slots)] },
      };
    },
    cancelled(order, slots, refundText) {
      return {
        kind: 'cancelamento',
        text: `❌ *Reserva cancelada — ${biz()}*\n\nOlá, ${firstName(order.customer_name)}. A reserva ${shortCode(order.id)} foi cancelada:\n\n${slotLines(slots)}\n\n${refundText}${footer()}`,
        template: { name: 'reserva_cancelada', params: [firstName(order.customer_name), shortCode(order.id), refundText] },
      };
    },
    monthlyCharge(name, periodLabel, description, totalCents, url) {
      return {
        kind: 'mensalidade',
        text: `💳 *Mensalidade ${periodLabel} — ${biz()}*\n\nOlá, ${firstName(name)}! Segue o link para pagamento do seu horário fixo (${description}): ${brl(totalCents)}.\n\n${url}${footer()}`,
        template: { name: 'cobranca_mensalidade', params: [firstName(name), periodLabel, description, brl(totalCents), url] },
      };
    },
    monthlyPaid(name, periodLabel, totalCents) {
      return {
        kind: 'mensalidade_paga',
        text: `✅ *Pagamento recebido — ${biz()}*\n\nOlá, ${firstName(name)}! Confirmamos o pagamento da mensalidade de ${periodLabel} (${brl(totalCents)}). Obrigado!${footer()}`,
        template: { name: 'mensalidade_paga', params: [firstName(name), periodLabel, brl(totalCents)] },
      };
    },
    test() {
      return { kind: 'teste', text: `Mensagem de teste do ${biz()}. Se você recebeu, o WhatsApp está funcionando! ✅`, template: { name: 'hello_world', lang: 'en_US', params: [] } };
    },
  };
}

module.exports = { createWhatsApp, createNotifier, messages, WEEKDAYS, fmtDate, hh, brl };

});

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
