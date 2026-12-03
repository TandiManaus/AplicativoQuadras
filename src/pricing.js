const TZ = 'America/Sao_Paulo';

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
