const test = require('node:test');
const assert = require('node:assert');
const { openDb } = require('../src/db');
const { createApp } = require('../src/server');
const { priceFor, nowLocal, addDays, weekdayOf } = require('../src/pricing');

function setup() {
  const db = openDb(':memory:');
  const app = createApp({ db, adminPassword: 'segredo' });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body, admin) => {
    const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(admin ? { 'x-admin-token': 'segredo' } : {}) }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { db, server, call };
}
// próxima segunda e próximo sábado a partir de amanhã
function nextWeekday(wd) { let d = addDays(nowLocal().date, 1); while (weekdayOf(d) !== wd) d = addDays(d, 1); return d; }
const customer = { name: 'Maria Silva', phone: '(11) 98765-4321', email: 'maria@example.com' };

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
  // regra específica da quadra vence a regra do piso
  db.prepare(`INSERT INTO price_rules(label, court_id, weekdays, start_hour, end_hour, price_cents) VALUES ('promo', 1, '1', 6, 12, 5000)`).run();
  const rules2 = db.prepare('SELECT * FROM price_rules').all();
  assert.equal(priceFor(rules2, saibro, mon, 8), 5000);
  assert.equal(priceFor(rules2, { id: 2, surface: 'saibro' }, mon, 8), 8000);
});

test('fluxo completo: disponibilidade -> reserva -> pagamento', async (t) => {
  const { server, call } = setup(); t.after(() => server.close());
  const mon = nextWeekday(1);
  let av = await call('GET', `/api/availability?date=${mon}`);
  assert.equal(av.body.courts.length, 6);
  assert.equal(av.body.courts[0].slots.find((s) => s.hour === 18).status, 'free');

  const o = await call('POST', '/api/orders', { ...customer, slots: [{ court_id: 1, date: mon, hour: 18 }, { court_id: 6, date: mon, hour: 8 }] });
  assert.equal(o.status, 201);
  assert.equal(o.body.total_cents, 12000 + 6000);

  av = await call('GET', `/api/availability?date=${mon}`);
  assert.equal(av.body.courts[0].slots.find((s) => s.hour === 18).status, 'busy');

  // segunda pessoa tenta o mesmo horário
  const dup = await call('POST', '/api/orders', { ...customer, slots: [{ court_id: 1, date: mon, hour: 18 }] });
  assert.equal(dup.status, 409);

  const pay = await call('POST', `/api/orders/${o.body.order_id}/mock-pay`);
  assert.equal(pay.body.status, 'paid');
  const st = await call('GET', `/api/orders/${o.body.order_id}`);
  assert.equal(st.body.status, 'paid');
  assert.ok(st.body.slots.every((s) => s.status === 'paid'));
});

test('reserva não paga expira e libera o horário', async (t) => {
  const { db, server, call } = setup(); t.after(() => server.close());
  const mon = nextWeekday(1);
  const o = await call('POST', '/api/orders', { ...customer, slots: [{ court_id: 2, date: mon, hour: 10 }] });
  db.prepare(`UPDATE orders SET expires_at = '2000-01-01T00:00:00Z' WHERE id = ?`).run(o.body.order_id);
  const av = await call('GET', `/api/availability?date=${mon}`);
  assert.equal(av.body.courts[1].slots.find((s) => s.hour === 10).status, 'free');
  assert.equal((await call('GET', `/api/orders/${o.body.order_id}`)).body.status, 'expired');
  assert.equal((await call('POST', `/api/orders/${o.body.order_id}/mock-pay`)).status, 409);
  assert.equal((await call('POST', '/api/orders', { ...customer, slots: [{ court_id: 2, date: mon, hour: 10 }] })).status, 201);
});

test('validações e bloqueios do admin', async (t) => {
  const { server, call } = setup(); t.after(() => server.close());
  const mon = nextWeekday(1);
  assert.equal((await call('POST', '/api/orders', { ...customer, email: 'x', slots: [{ court_id: 1, date: mon, hour: 9 }] })).status, 400);
  assert.equal((await call('POST', '/api/orders', { ...customer, slots: [{ court_id: 1, date: '2000-01-03', hour: 9 }] })).status, 400);
  assert.equal((await call('POST', '/api/orders', { ...customer, slots: [{ court_id: 6, date: mon, hour: 23 }] })).status, 400);
  assert.equal((await call('GET', '/api/admin/summary')).status, 401);

  const b = await call('POST', '/api/admin/blocks', { court_id: 'all', date: mon, start_hour: 7, end_hour: 9, note: 'Torneio' }, true);
  assert.equal(b.body.created, 12);
  assert.equal((await call('POST', '/api/orders', { ...customer, slots: [{ court_id: 3, date: mon, hour: 8 }] })).status, 409);

  const r = await call('POST', '/api/admin/price-rules', { label: 'Promo', court_id: 6, weekdays: [1], start_hour: 6, end_hour: 12, price_cents: 4500 }, true);
  assert.equal(r.status, 201);
  const av = await call('GET', `/api/availability?date=${mon}`);
  assert.equal(av.body.courts[5].slots.find((s) => s.hour === 10).price_cents, 4500);
});
