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
