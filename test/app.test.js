const test = require('node:test');
const assert = require('node:assert');
const { openDb } = require('../src/db');
const { createApp } = require('../src/server');
const { priceFor, nowLocal, addDays, weekdayOf, normalizePhone, slotStart } = require('../src/pricing');

function setup({ whatsapp, payments } = {}) {
  const db = openDb(':memory:');
  const sent = [];
  const wa = whatsapp || { name: 'log', async send(m) { sent.push(m); } };
  const app = createApp({ db, adminPassword: 'segredo', whatsapp: wa, exposeDevCodes: true, publicUrl: 'https://clube.test', ...(payments ? { payments } : {}) });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body, { admin, token } = {}) => {
    const headers = { 'Content-Type': 'application/json' };
    if (admin) headers['x-admin-token'] = 'segredo';
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(base + url, { method, headers, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const login = async (phone = '(92) 99123-4567') => {
    const r = await call('POST', '/api/auth/request-code', { phone });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const v = await call('POST', '/api/auth/verify', { phone, code: r.body.dev_code });
    assert.equal(v.status, 200);
    return v.body.token;
  };
  const tick = () => new Promise((r) => setTimeout(r, 20));
  return { db, server, call, login, sent, tick, app };
}

function nextWeekday(wd, from = 1) { let d = addDays(nowLocal().date, from); while (weekdayOf(d) !== wd) d = addDays(d, 1); return d; }
const profile = { name: 'Maria Silva', email: 'maria@example.com' };

test('quadras com os nomes do clube', () => {
  const db = openDb(':memory:');
  assert.deepEqual(db.prepare('SELECT name, surface FROM courts ORDER BY sort').all().map((r) => `${r.name}/${r.surface}`), [
    'Quadra 1 - PN Guga/saibro', 'Quadra 2 - PN 1/saibro', 'Quadra 3 - PN 2/saibro',
    'Quadra 4 - Alof 1/saibro', 'Quadra 5 - Alof 2/saibro', 'Quadra 6 - Alof Cimento/cimento',
  ]);
});

test('preços seguem quadra, dia e horário', () => {
  const db = openDb(':memory:');
  const rules = db.prepare('SELECT * FROM price_rules').all();
  const saibro = { id: 1, surface: 'saibro' }, cimento = { id: 6, surface: 'cimento' };
  const mon = nextWeekday(1), sat = nextWeekday(6);
  assert.equal(priceFor(rules, saibro, mon, 8), 8000);
  assert.equal(priceFor(rules, saibro, mon, 18), 12000);
  assert.equal(priceFor(rules, saibro, sat, 18), 11000);
  assert.equal(priceFor(rules, cimento, mon, 8), 6000);
  assert.equal(priceFor(rules, cimento, mon, 23), null);
  db.prepare(`INSERT INTO price_rules(label, court_id, weekdays, start_hour, end_hour, price_cents) VALUES ('promo', 1, '1', 6, 12, 5000)`).run();
  const rules2 = db.prepare('SELECT * FROM price_rules').all();
  assert.equal(priceFor(rules2, saibro, mon, 8), 5000);
  assert.equal(priceFor(rules2, { id: 2, surface: 'saibro' }, mon, 8), 8000);
});

test('telefone e fuso', () => {
  assert.equal(normalizePhone('(92) 99123-4567'), '5592991234567');
  assert.equal(normalizePhone('+55 11 3456-7890'), '551134567890');
  assert.equal(normalizePhone('12345'), null);
  assert.ok(slotStart('2026-12-07', 18) instanceof Date);
});

test('login por código no WhatsApp', async (t) => {
  const { server, call, sent } = setup(); t.after(() => server.close());
  assert.equal((await call('POST', '/api/orders', { ...profile, slots: [] })).status, 401);
  const r = await call('POST', '/api/auth/request-code', { phone: '92991234567' });
  assert.equal(r.status, 200);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, new RegExp(r.body.dev_code));
  assert.equal(sent[0].phone, '5592991234567');
  // reenvio imediato bloqueado
  assert.equal((await call('POST', '/api/auth/request-code', { phone: '92991234567' })).status, 429);
  // código errado conta tentativa; após 5 bloqueia
  for (let i = 0; i < 5; i++) assert.equal((await call('POST', '/api/auth/verify', { phone: '92991234567', code: '000000' === r.body.dev_code ? '111111' : '000000' })).status, 400);
  assert.equal((await call('POST', '/api/auth/verify', { phone: '92991234567', code: r.body.dev_code })).status, 429);
});

test('fluxo completo: reserva -> pagamento -> confirmação no WhatsApp', async (t) => {
  const { server, call, login, sent, tick } = setup(); t.after(() => server.close());
  const token = await login();
  const mon = nextWeekday(1);
  const o = await call('POST', '/api/orders', { ...profile, slots: [{ court_id: 1, date: mon, hour: 18 }, { court_id: 6, date: mon, hour: 8 }] }, { token });
  assert.equal(o.status, 201, JSON.stringify(o.body));
  assert.equal(o.body.total_cents, 12000 + 6000);

  const other = await login('11988887777');
  assert.equal((await call('POST', '/api/orders', { ...profile, slots: [{ court_id: 1, date: mon, hour: 18 }] }, { token: other })).status, 409);

  sent.length = 0;
  assert.equal((await call('POST', `/api/orders/${o.body.order_id}/mock-pay`)).body.status, 'paid');
  await tick();
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Reserva confirmada/);
  assert.match(sent[0].text, /R\$\s?180,00/);
  // pagamento repetido (webhook duplicado) não manda de novo
  await call('POST', `/api/orders/${o.body.order_id}/mock-pay`); await tick();
  assert.equal(sent.length, 1);

  const mine = await call('GET', '/api/me/orders', null, { token });
  assert.equal(mine.body.orders.length, 1);
  assert.equal(mine.body.orders[0].can_cancel, true);
  assert.equal((await call('GET', '/api/me/orders', null, { token: other })).body.orders.length, 0);
});

test('cancelamento pelo cliente com estorno e prazo', async (t) => {
  const refunds = [];
  const payments = { name: 'mock', async createCheckout(o) { return { ref: 'r', url: `/pagamento.html?pedido=${o.id}` }; }, async refund(id, c) { refunds.push([id, c]); } };
  const { server, call, login, sent, tick } = setup({ payments }); t.after(() => server.close());
  const token = await login();
  const mon = nextWeekday(1, 3);
  const o = await call('POST', '/api/orders', { ...profile, slots: [{ court_id: 2, date: mon, hour: 10 }] }, { token });
  await call('POST', `/api/orders/${o.body.order_id}/mock-pay`);

  // outro cliente não pode cancelar
  const intruder = await login('11977776666');
  assert.equal((await call('POST', `/api/me/orders/${o.body.order_id}/cancel`, {}, { token: intruder })).status, 404);

  sent.length = 0;
  const c = await call('POST', `/api/me/orders/${o.body.order_id}/cancel`, {}, { token });
  assert.equal(c.status, 200);
  assert.equal(c.body.refund_status, 'refunded');
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0][1], 8000);
  await tick();
  assert.match(sent[0].text, /cancelada/);
  assert.match(sent[0].text, /estornado/);
  // horário volta a ficar livre
  const av = await call('GET', `/api/availability?date=${mon}`);
  assert.equal(av.body.courts[1].slots.find((s) => s.hour === 10).status, 'free');

  // fora do prazo: não permite
  await call('PUT', '/api/admin/settings', { cancel_min_hours: 720 }, { admin: true });
  const o2 = await call('POST', '/api/orders', { ...profile, slots: [{ court_id: 3, date: mon, hour: 10 }] }, { token });
  await call('POST', `/api/orders/${o2.body.order_id}/mock-pay`);
  const c2 = await call('POST', `/api/me/orders/${o2.body.order_id}/cancel`, {}, { token });
  assert.equal(c2.status, 409);
  assert.match(c2.body.error, /720h/);
});

test('admin cancela com estorno; falha no estorno vira alerta', async (t) => {
  const payments = { name: 'mock', async createCheckout(o) { return { ref: 'r', url: '/x' }; }, async refund() { throw new Error('saldo insuficiente'); } };
  const { server, call, login } = setup({ payments }); t.after(() => server.close());
  const token = await login();
  const mon = nextWeekday(1);
  const o = await call('POST', '/api/orders', { ...profile, slots: [{ court_id: 4, date: mon, hour: 9 }] }, { token });
  await call('POST', `/api/orders/${o.body.order_id}/mock-pay`);
  const c = await call('POST', `/api/admin/orders/${o.body.order_id}/cancel`, { refund: true }, { admin: true });
  assert.equal(c.body.refund_status, 'failed');
  assert.match(c.body.admin_note, /saldo insuficiente/);
  const sum = await call('GET', `/api/admin/summary?date=${mon}`, null, { admin: true });
  assert.equal(sum.body.alerts.length, 1);
});

test('reserva não paga expira e libera o horário', async (t) => {
  const { db, server, call, login } = setup(); t.after(() => server.close());
  const token = await login();
  const mon = nextWeekday(1);
  const o = await call('POST', '/api/orders', { ...profile, slots: [{ court_id: 2, date: mon, hour: 10 }] }, { token });
  db.prepare(`UPDATE orders SET expires_at = '2000-01-01T00:00:00Z' WHERE id = ?`).run(o.body.order_id);
  const av = await call('GET', `/api/availability?date=${mon}`);
  assert.equal(av.body.courts[1].slots.find((s) => s.hour === 10).status, 'free');
  assert.equal((await call('GET', `/api/orders/${o.body.order_id}`)).body.status, 'expired');
  assert.equal((await call('POST', `/api/orders/${o.body.order_id}/mock-pay`)).status, 409);
});

test('lembrete por WhatsApp é enviado uma única vez', async (t) => {
  const { server, call, login, sent, tick, app } = setup(); t.after(() => server.close());
  const token = await login();
  const mon = nextWeekday(1);
  const o = await call('POST', '/api/orders', { ...profile, slots: [{ court_id: 1, date: mon, hour: 9 }, { court_id: 1, date: mon, hour: 10 }] }, { token });
  await call('POST', `/api/orders/${o.body.order_id}/mock-pay`); await tick();
  sent.length = 0;
  // janela pequena: jogo ainda longe, nada enviado
  await call('PUT', '/api/admin/settings', { reminder_hours: 1 }, { admin: true });
  assert.equal((await app.locals.jobs.runAll()).reminders, 0);
  // janela grande: envia 1 mensagem para os 2 horários do mesmo dia
  await call('PUT', '/api/admin/settings', { reminder_hours: 72 }, { admin: true });
  const at = new Date(slotStart(mon, 9).getTime() - 2 * 3600_000);
  assert.equal((await app.locals.jobs.sendReminders(at)), 1);
  assert.equal((await app.locals.jobs.sendReminders(at)), 0);
  assert.match(sent[0].text, /Lembrete/);
  assert.match(sent[0].text, /09:00–10:00/);
  assert.match(sent[0].text, /10:00–11:00/);
});

test('falha no envio é registrada e reenviada', async (t) => {
  let fail = true; const sent = [];
  const wa = { name: 'zapi', async send(m) { if (fail) throw new Error('fora do ar'); sent.push(m); } };
  const { server, call, app } = setup({ whatsapp: wa }); t.after(() => server.close());
  const r = await call('POST', '/api/admin/notifications/test', { phone: '92991234567' }, { admin: true });
  assert.equal(r.body.status, 'failed');
  fail = false;
  assert.equal((await app.locals.jobs.runAll()).retried, 1);
  assert.equal(sent.length, 1);
  const list = await call('GET', '/api/admin/notifications', null, { admin: true });
  assert.equal(list.body.items[0].status, 'sent');
});

test('mensalista: reserva semanal, conflitos e cobrança', async (t) => {
  const { server, call, login, sent, tick } = setup(); t.after(() => server.close());
  const tue = nextWeekday(2);
  // alguém já reservou a 2ª terça
  const token = await login('11955554444');
  const second = addDays(tue, 7);
  const o = await call('POST', '/api/orders', { ...profile, slots: [{ court_id: 5, date: second, hour: 19 }] }, { token });
  assert.equal(o.status, 201);

  const plan = await call('POST', '/api/admin/plans', {
    phone: '92981112222', name: 'João Mensalista', court_id: 5, weekday: 2, start_hour: 19, duration: 1,
    start_date: tue, end_date: addDays(tue, 27), monthly_price_cents: 40000,
  }, { admin: true });
  assert.equal(plan.status, 201, JSON.stringify(plan.body));
  assert.equal(plan.body.created, 3);
  assert.equal(plan.body.conflicts.length, 1);

  const av = await call('GET', `/api/availability?date=${tue}`);
  assert.equal(av.body.courts[4].slots.find((s) => s.hour === 19).status, 'busy');

  sent.length = 0;
  const period = tue.slice(0, 7);
  const ch = await call('POST', `/api/admin/plans/${plan.body.id}/charge`, { period }, { admin: true });
  assert.equal(ch.status, 200, JSON.stringify(ch.body));
  assert.match(ch.body.payment_url, /^https:\/\/clube\.test\/pagamento\.html/);
  assert.match(sent[0].text, /Mensalidade/);
  assert.match(sent[0].text, /R\$\s?400,00/);

  await call('POST', `/api/orders/${ch.body.order_id}/mock-pay`); await tick();
  assert.match(sent.at(-1).text, /Pagamento recebido/);
  assert.equal((await call('POST', `/api/admin/plans/${plan.body.id}/charge`, { period }, { admin: true })).status, 409);

  // o mensalista entra e vê o plano
  const jt = await login('92981112222');
  const mine = await call('GET', '/api/me/orders', null, { token: jt });
  assert.equal(mine.body.plans.length, 1);
  assert.equal(mine.body.orders[0].kind, 'mensalidade');
  assert.equal(mine.body.orders[0].can_cancel, false);

  const del = await call('DELETE', `/api/admin/plans/${plan.body.id}`, null, { admin: true });
  assert.equal(del.body.released, 3);
});

test('logo e anunciantes', async (t) => {
  const { server, call } = setup(); t.after(() => server.close());
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  assert.deepEqual((await call('GET', '/api/branding')).body, { logo: null, sponsors: [] });
  assert.equal((await call('PUT', '/api/admin/branding/logo', { image: png })).status, 401);
  assert.equal((await call('PUT', '/api/admin/branding/logo', { image: png }, { admin: true })).status, 200);
  assert.equal((await call('PUT', '/api/admin/branding/anunciante2', { image: png, name: 'Loja X', url: 'lojax.com.br' }, { admin: true })).status, 200);
  // só imagens; nada de svg/html; links só http(s)
  assert.equal((await call('PUT', '/api/admin/branding/anunciante1', { image: 'data:image/svg+xml;base64,PHN2Zz4=' }, { admin: true })).status, 400);
  assert.equal((await call('PUT', '/api/admin/branding/anunciante1', { image: png, url: 'javascript:alert(1)' }, { admin: true })).status, 400);
  assert.equal((await call('PUT', '/api/admin/branding/outro', { image: png }, { admin: true })).status, 404);
  const b = (await call('GET', '/api/branding')).body;
  assert.equal(b.logo.image, png);
  assert.equal(b.sponsors.length, 1);
  const x = b.sponsors.find((s) => s.slot === 'anunciante2');
  assert.equal(x.url, 'https://lojax.com.br');
  await call('DELETE', '/api/admin/branding/logo', null, { admin: true });
  assert.equal((await call('GET', '/api/branding')).body.logo, null);
});

test('validações e bloqueios do admin', async (t) => {
  const { server, call, login } = setup(); t.after(() => server.close());
  const token = await login();
  const mon = nextWeekday(1);
  assert.equal((await call('POST', '/api/orders', { ...profile, email: 'x', slots: [{ court_id: 1, date: mon, hour: 9 }] }, { token })).status, 400);
  assert.equal((await call('POST', '/api/orders', { ...profile, slots: [{ court_id: 1, date: '2000-01-03', hour: 9 }] }, { token })).status, 400);
  assert.equal((await call('POST', '/api/orders', { ...profile, slots: [{ court_id: 6, date: mon, hour: 23 }] }, { token })).status, 400);
  assert.equal((await call('GET', '/api/admin/summary')).status, 401);
  const b = await call('POST', '/api/admin/blocks', { court_id: 'all', date: mon, start_hour: 7, end_hour: 9, note: 'Torneio' }, { admin: true });
  assert.equal(b.body.created, 12);
  assert.equal((await call('POST', '/api/orders', { ...profile, slots: [{ court_id: 3, date: mon, hour: 8 }] }, { token })).status, 409);
  const r = await call('POST', '/api/admin/price-rules', { label: 'Promo', court_id: 6, weekdays: [1], start_hour: 6, end_hour: 12, price_cents: 4500 }, { admin: true });
  assert.equal(r.status, 201);
  const av = await call('GET', `/api/availability?date=${mon}`);
  assert.equal(av.body.courts[5].slots.find((s) => s.hour === 10).price_cents, 4500);
});

test('banco da versão anterior é atualizado sem perder reservas', () => {
  const { DatabaseSync } = require('node:sqlite');
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const { MIGRATIONS } = require('../src/db');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'q-')), 'old.db');
  // banco como era criado pela 1ª versão (sem user_version)
  const raw = new DatabaseSync(file);
  MIGRATIONS[0](raw);
  raw.exec(`INSERT INTO courts(name, surface, sort) VALUES ('Quadra 1 (Saibro)', 'saibro', 1);
            INSERT INTO courts(name, surface, sort) VALUES ('Quadra Central', 'saibro', 2);
            INSERT INTO orders(id, customer_name, customer_phone, customer_email, total_cents, status, payment_provider, expires_at)
              VALUES ('abc', 'Ana', '92991234567', 'a@b.com', 8000, 'paid', 'mock', '2030-01-01');
            INSERT INTO slots(order_id, court_id, date, hour, price_cents, status) VALUES ('abc', 1, '2030-01-01', 8, 8000, 'paid');`);
  raw.close();
  const db = openDb(file);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, MIGRATIONS.length);
  const o = db.prepare("SELECT * FROM orders WHERE id = 'abc'").get();
  assert.equal(o.status, 'paid');
  assert.equal(o.kind, 'avulsa');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM slots').get().n, 1);
  // nome padrão vira o nome oficial; nome personalizado no painel é mantido
  assert.deepEqual(db.prepare('SELECT name FROM courts ORDER BY sort').all().map((r) => r.name), ['Quadra 1 - PN Guga', 'Quadra Central']);
  db.close();
  openDb(file).close(); // reabrir não reaplica migrações
});
