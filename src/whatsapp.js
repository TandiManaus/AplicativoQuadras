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
