const express = require('express');
const crypto = require('node:crypto');
const path = require('node:path');
const { openDb, getSettings, expireStale } = require('./db');
const { nowLocal, addDays, isValidDate, priceFor } = require('./pricing');
const { createProvider } = require('./payments');

const MAX_SLOTS_PER_ORDER = 6;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function createApp({ db = openDb(), payments = createProvider(), adminPassword = process.env.ADMIN_PASSWORD || 'admin123' } = {}) {
  const app = express();
  app.use(express.json({ limit: '100kb' }));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  // ---------- Funções de domínio ----------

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

  function orderWithSlots(id) {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    if (!order) return null;
    order.slots = db.prepare(`SELECT s.id, s.court_id, c.name AS court_name, s.date, s.hour, s.price_cents, s.status
                              FROM slots s JOIN courts c ON c.id = s.court_id
                              WHERE s.order_id = ? ORDER BY s.date, s.hour, c.sort`).all(id);
    return order;
  }

  /** Confirma pagamento de um pedido (idempotente). */
  function markPaid(orderId, amount, ref) {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    if (!order || order.status === 'paid') return order;
    if (amount != null && Math.round(amount * 100) < order.total_cents) {
      db.prepare('UPDATE orders SET admin_note = ? WHERE id = ?')
        .run(`Valor pago (R$ ${amount}) menor que o total. Verificar.`, orderId);
      return order;
    }
    const paidAt = new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      if (order.status === 'pending') {
        db.prepare(`UPDATE slots SET status = 'paid' WHERE order_id = ? AND status = 'pending'`).run(orderId);
      } else {
        // Pagamento chegou depois que a reserva expirou: tenta recuperar os horários.
        db.prepare(`UPDATE slots SET status = 'paid' WHERE order_id = ?`).run(orderId);
      }
      db.prepare(`UPDATE orders SET status = 'paid', paid_at = ?, payment_ref = COALESCE(?, payment_ref) WHERE id = ?`)
        .run(paidAt, ref ?? null, orderId);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      if (!String(e.message).includes('UNIQUE')) throw e;
      // Alguém já reservou o horário nesse meio tempo -> precisa de estorno manual.
      db.prepare(`UPDATE orders SET admin_note = ? WHERE id = ?`)
        .run('PAGO APÓS EXPIRAR e horário já ocupado — realizar estorno.', orderId);
    }
    return db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  }

  // ---------- API pública ----------

  app.get('/api/config', (req, res) => {
    const s = getSettings(db);
    const today = nowLocal().date;
    res.json({ business_name: s.business_name, today, max_date: addDays(today, s.max_days_ahead), hold_minutes: s.hold_minutes, payment_provider: payments.name });
  });

  app.get('/api/availability', (req, res) => {
    const date = String(req.query.date || nowLocal().date);
    if (!isValidDate(date)) throw new HttpError(400, 'Data inválida.');
    res.json(availability(date));
  });

  app.post('/api/orders', wrap(async (req, res) => {
    const { name, phone, email, slots } = req.body || {};
    const cleanName = String(name || '').trim();
    const cleanPhone = String(phone || '').replace(/\D/g, '');
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (cleanName.length < 3) throw new HttpError(400, 'Informe seu nome completo.');
    if (cleanPhone.length < 10 || cleanPhone.length > 13) throw new HttpError(400, 'Telefone inválido (inclua o DDD).');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) throw new HttpError(400, 'E-mail inválido.');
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

    const order = {
      id: crypto.randomUUID(),
      customer_name: cleanName, customer_phone: cleanPhone, customer_email: cleanEmail,
      total_cents: items.reduce((a, i) => a + i.price_cents, 0),
      expires_at: new Date(Date.now() + s.hold_minutes * 60_000).toISOString(),
    };

    // Reserva provisória atômica: o índice único impede reserva dupla.
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`INSERT INTO orders(id, customer_name, customer_phone, customer_email, total_cents, status, payment_provider, expires_at)
                  VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`)
        .run(order.id, order.customer_name, order.customer_phone, order.customer_email, order.total_cents, payments.name, order.expires_at);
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
      db.prepare(`UPDATE orders SET status = 'cancelled' WHERE id = ?`).run(order.id);
      db.prepare(`UPDATE slots SET status = 'cancelled' WHERE order_id = ?`).run(order.id);
      console.error(e);
      throw new HttpError(502, 'Não foi possível iniciar o pagamento. Tente novamente.');
    }
  }));

  app.get('/api/orders/:id', wrap(async (req, res) => {
    expireStale(db);
    let order = orderWithSlots(req.params.id);
    if (!order) throw new HttpError(404, 'Reserva não encontrada.');
    // Ao voltar do checkout, confirma direto no provedor (caso o webhook ainda não tenha chegado).
    if (order.status !== 'paid' && payments.findApprovedForOrder) {
      const p = await payments.findApprovedForOrder(order.id).catch(() => null);
      if (p?.approved) { markPaid(order.id, p.amount); order = orderWithSlots(order.id); }
    }
    const { id, customer_name, total_cents, status, expires_at, paid_at, payment_url, slots } = order;
    res.json({ id, customer_name, total_cents, status, expires_at, paid_at, payment_url: status === 'pending' ? payment_url : null, slots });
  }));

  // Pagamento simulado (só existe quando não há provedor real configurado).
  app.post('/api/orders/:id/mock-pay', (req, res) => {
    if (payments.name !== 'mock') throw new HttpError(404, 'Indisponível.');
    expireStale(db);
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) throw new HttpError(404, 'Reserva não encontrada.');
    if (order.status !== 'pending' && order.status !== 'paid') throw new HttpError(409, 'Reserva expirada ou cancelada.');
    res.json(markPaid(order.id, order.total_cents / 100, `mock-pay-${Date.now()}`));
  });

  // Notificações do Mercado Pago. Sempre re-consulta o pagamento na API (não confia no corpo).
  app.post('/api/webhooks/mercadopago', wrap(async (req, res) => {
    const type = req.body?.type || req.query.type || req.query.topic;
    const paymentId = req.body?.data?.id || req.query['data.id'] || req.query.id;
    if (type === 'payment' && paymentId && payments.name === 'mercadopago') {
      const p = await payments.fetchPayment(paymentId);
      if (p?.approved && p.orderId) markPaid(p.orderId, p.amount, String(paymentId));
    }
    res.sendStatus(200);
  }));

  // ---------- API administrativa ----------

  const admin = express.Router();
  admin.use((req, res, next) => {
    const token = req.get('x-admin-token') || '';
    const a = Buffer.from(token), b = Buffer.from(adminPassword);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'Senha inválida.' });
    next();
  });

  admin.get('/summary', (req, res) => {
    expireStale(db);
    const date = String(req.query.date || nowLocal().date);
    if (!isValidDate(date)) throw new HttpError(400, 'Data inválida.');
    const bookings = db.prepare(`
      SELECT s.id AS slot_id, s.date, s.hour, s.status, s.price_cents, s.note, c.name AS court_name, s.court_id,
             o.id AS order_id, o.customer_name, o.customer_phone, o.customer_email, o.status AS order_status, o.admin_note
      FROM slots s JOIN courts c ON c.id = s.court_id LEFT JOIN orders o ON o.id = s.order_id
      WHERE s.date = ? AND s.status IN ('pending','paid','blocked')
      ORDER BY s.hour, c.sort`).all(date);
    const revenue = db.prepare(`SELECT COALESCE(SUM(price_cents),0) AS total FROM slots WHERE date = ? AND status = 'paid'`).get(date).total;
    const alerts = db.prepare(`SELECT id, customer_name, customer_phone, total_cents, admin_note FROM orders WHERE admin_note IS NOT NULL ORDER BY created_at DESC LIMIT 20`).all();
    res.json({ date, bookings, revenue_cents: revenue, alerts, availability: availability(date) });
  });

  admin.post('/orders/:id/cancel', (req, res) => {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) throw new HttpError(404, 'Pedido não encontrado.');
    db.prepare(`UPDATE orders SET status = 'cancelled', admin_note = ? WHERE id = ?`)
      .run(order.status === 'paid' ? 'Cancelado pelo admin — verificar estorno.' : null, order.id);
    db.prepare(`UPDATE slots SET status = 'cancelled' WHERE order_id = ?`).run(order.id);
    res.json({ ok: true });
  });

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

  admin.delete('/blocks/:slotId', (req, res) => {
    const r = db.prepare(`DELETE FROM slots WHERE id = ? AND status = 'blocked'`).run(Number(req.params.slotId));
    res.json({ deleted: Number(r.changes) });
  });

  admin.get('/courts', (req, res) => res.json(db.prepare('SELECT * FROM courts ORDER BY sort, id').all()));
  admin.put('/courts/:id', (req, res) => {
    const { name, surface, active } = req.body || {};
    if (surface && !['saibro', 'cimento'].includes(surface)) throw new HttpError(400, 'Piso inválido.');
    db.prepare(`UPDATE courts SET name = COALESCE(?, name), surface = COALESCE(?, surface), active = COALESCE(?, active) WHERE id = ?`)
      .run(name ?? null, surface ?? null, active == null ? null : (active ? 1 : 0), Number(req.params.id));
    res.json({ ok: true });
  });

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

  admin.get('/settings', (req, res) => res.json(getSettings(db)));
  admin.put('/settings', (req, res) => {
    const allowed = ['open_hour', 'close_hour', 'hold_minutes', 'max_days_ahead', 'business_name'];
    const next = { ...getSettings(db), ...req.body };
    const int = (v, lo, hi) => Number.isInteger(Number(v)) && Number(v) >= lo && Number(v) <= hi;
    if (!int(next.open_hour, 0, 23) || !int(next.close_hour, 1, 24) || Number(next.open_hour) >= Number(next.close_hour))
      throw new HttpError(400, 'Horário de funcionamento inválido.');
    if (!int(next.hold_minutes, 5, 120)) throw new HttpError(400, 'Tempo para pagar deve ser entre 5 e 120 minutos.');
    if (!int(next.max_days_ahead, 1, 365)) throw new HttpError(400, 'Antecedência deve ser entre 1 e 365 dias.');
    const up = db.prepare('UPDATE settings SET value = ? WHERE key = ?');
    for (const k of allowed) if (req.body?.[k] != null) up.run(String(req.body[k]), k);
    res.json(getSettings(db));
  });

  app.use('/api/admin', admin);

  app.use((err, req, res, next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: 'Erro interno.' });
  });

  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  const app = createApp();
  app.listen(port, () => {
    console.log(`Reservas rodando em http://localhost:${port}  (admin: /admin.html)`);
    if (!process.env.ADMIN_PASSWORD) console.warn('ATENÇÃO: defina ADMIN_PASSWORD em produção (senha padrão: admin123).');
    if (!process.env.MP_ACCESS_TOKEN) console.warn('Pagamento em modo SIMULADO. Defina MP_ACCESS_TOKEN e PUBLIC_URL para cobrar via Mercado Pago.');
  });
}

module.exports = { createApp };
