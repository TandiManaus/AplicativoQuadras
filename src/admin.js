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
