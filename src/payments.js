/**
 * Provedores de pagamento.
 *
 * - "mercadopago": Checkout Pro do Mercado Pago (Pix, cartão de crédito/débito, boleto).
 *   Ativado quando MP_ACCESS_TOKEN está definido.
 * - "mock": pagamento simulado para desenvolvimento/testes (sem cobrança real).
 */

const MP_API = 'https://api.mercadopago.com';

function createProvider(env = process.env) {
  if (env.MP_ACCESS_TOKEN) return mercadoPago(env.MP_ACCESS_TOKEN, env.PUBLIC_URL);
  return mock();
}

function mock() {
  return {
    name: 'mock',
    async createCheckout(order) {
      return { ref: `mock-${order.id}`, url: `/pagamento.html?pedido=${order.id}` };
    },
    // No modo simulado a confirmação vem do botão da página de pagamento.
    async fetchPayment() { return null; },
    async refund() { return { ok: true }; },
  };
}

function mercadoPago(token, publicUrl) {
  if (!publicUrl) throw new Error('Defina PUBLIC_URL (ex.: https://reservas.seuclube.com.br) para usar o Mercado Pago.');
  const base = publicUrl.replace(/\/$/, '');
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  return {
    name: 'mercadopago',
    async createCheckout(order, items) {
      const body = {
        items: items.map((it) => ({
          id: String(it.slot_id ?? `${it.court_id}-${it.date}-${it.hour}`),
          title: it.title,
          quantity: 1,
          currency_id: 'BRL',
          unit_price: it.price_cents / 100,
        })),
        payer: { name: order.customer_name, ...(order.customer_email ? { email: order.customer_email } : {}) },
        external_reference: order.id,
        notification_url: `${base}/api/webhooks/mercadopago`,
        back_urls: {
          success: `${base}/pedido.html?pedido=${order.id}`,
          pending: `${base}/pedido.html?pedido=${order.id}`,
          failure: `${base}/pedido.html?pedido=${order.id}`,
        },
        auto_return: 'approved',
        // O link de pagamento expira junto com a reserva provisória.
        expires: true,
        date_of_expiration: order.expires_at,
      };
      const res = await fetch(`${MP_API}/checkout/preferences`, {
        method: 'POST', headers, body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`Mercado Pago: ${res.status} ${await res.text()}`);
      const pref = await res.json();
      return { ref: pref.id, url: pref.init_point };
    },
    /** Consulta um pagamento pelo id recebido no webhook. */
    async fetchPayment(paymentId) {
      const res = await fetch(`${MP_API}/v1/payments/${encodeURIComponent(paymentId)}`, { headers });
      if (!res.ok) throw new Error(`Mercado Pago: ${res.status}`);
      const p = await res.json();
      return { id: String(p.id), orderId: p.external_reference, approved: p.status === 'approved', status: p.status, amount: p.transaction_amount };
    },
    /** Procura pagamentos aprovados de um pedido (usado ao voltar do checkout). */
    async findApprovedForOrder(orderId) {
      const url = `${MP_API}/v1/payments/search?external_reference=${encodeURIComponent(orderId)}&status=approved`;
      const res = await fetch(url, { headers });
      if (!res.ok) return null;
      const { results = [] } = await res.json();
      return results[0] ? { id: String(results[0].id), orderId, approved: true, amount: results[0].transaction_amount } : null;
    },
    /** Estorno total ou parcial (valor em centavos) de um pagamento aprovado. */
    async refund(paymentId, amountCents) {
      const res = await fetch(`${MP_API}/v1/payments/${encodeURIComponent(paymentId)}/refunds`, {
        method: 'POST',
        headers: { ...headers, 'X-Idempotency-Key': `refund-${paymentId}-${amountCents}` },
        body: JSON.stringify(amountCents != null ? { amount: amountCents / 100 } : {}),
      });
      if (!res.ok) throw new Error(`Mercado Pago estorno: ${res.status} ${(await res.text()).slice(0, 300)}`);
      return { ok: true };
    },
  };
}

module.exports = { createProvider };
