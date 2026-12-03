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
