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
