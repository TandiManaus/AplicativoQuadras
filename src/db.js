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

function migrate(db) {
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

function seed(db) {
  const defaults = {
    open_hour: '6',
    close_hour: '23',
    hold_minutes: '15',
    max_days_ahead: '30',
    business_name: 'Clube de Tênis',
  };
  const ins = db.prepare('INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(defaults)) ins.run(k, v);

  const { n } = db.prepare('SELECT COUNT(*) AS n FROM courts').get();
  if (n > 0) return;

  const addCourt = db.prepare('INSERT INTO courts(name, surface, sort) VALUES (?, ?, ?)');
  for (let i = 1; i <= 5; i++) addCourt.run(`Quadra ${i} (Saibro)`, 'saibro', i);
  addCourt.run('Quadra 6 (Cimento)', 'cimento', 6);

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

function getSettings(db) {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const s = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    open_hour: Number(s.open_hour),
    close_hour: Number(s.close_hour),
    hold_minutes: Number(s.hold_minutes),
    max_days_ahead: Number(s.max_days_ahead),
    business_name: s.business_name,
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

module.exports = { openDb, getSettings, expireStale };
