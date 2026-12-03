/**
 * Regras de negócio dos pedidos: confirmação de pagamento, cancelamento e estorno.
 */
const { brl } = require('./whatsapp');

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function createOrderService({ db, payments, notifier, msgs }) {
  function orderWithSlots(id) {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    if (!order) return null;
    order.slots = db.prepare(`SELECT s.id, s.court_id, c.name AS court_name, s.date, s.hour, s.price_cents, s.status
                              FROM slots s JOIN courts c ON c.id = s.court_id
                              WHERE s.order_id = ? ORDER BY s.date, s.hour, c.sort`).all(id);
    return order;
  }

  const fireAndForget = (p) => Promise.resolve(p).catch((e) => console.error('Notificação:', e.message));

  /** Confirma o pagamento de um pedido (idempotente) e avisa o cliente pelo WhatsApp. */
  function markPaid(orderId, amount, paymentId) {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    if (!order || order.status === 'paid' || order.status === 'cancelled') return order;
    if (amount != null && Math.round(amount * 100) < order.total_cents) {
      db.prepare('UPDATE orders SET admin_note = ? WHERE id = ?')
        .run(`Valor pago (R$ ${amount}) menor que o total. Verificar.`, orderId);
      return order;
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      // Se expirou, tenta recuperar os horários (só funciona se ninguém os pegou).
      const from = order.status === 'pending' ? `status = 'pending'` : `status IN ('pending','expired')`;
      db.prepare(`UPDATE slots SET status = 'paid' WHERE order_id = ? AND ${from}`).run(orderId);
      db.prepare(`UPDATE orders SET status = 'paid', paid_at = ?, payment_id = COALESCE(?, payment_id) WHERE id = ?`)
        .run(new Date().toISOString(), paymentId ?? null, orderId);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      if (!String(e.message).includes('UNIQUE')) throw e;
      db.prepare(`UPDATE orders SET payment_id = COALESCE(?, payment_id), admin_note = ? WHERE id = ?`)
        .run(paymentId ?? null, 'PAGO APÓS EXPIRAR e horário já ocupado — realizar estorno.', orderId);
      return db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    }

    const paid = orderWithSlots(orderId);
    if (paid.kind === 'mensalidade') {
      const m = msgs.monthlyPaid(paid.customer_name, periodLabel(paid.period), paid.total_cents);
      fireAndForget(notifier.send({ phone: paid.customer_phone, dedupeKey: `mensalidade_paga:${orderId}`, ...m }));
    } else {
      const m = msgs.bookingConfirmed(paid, paid.slots);
      fireAndForget(notifier.send({ phone: paid.customer_phone, dedupeKey: `confirmacao:${orderId}`, ...m }));
    }
    return paid;
  }

  /**
   * Cancela um pedido inteiro e libera os horários.
   * Se `refund` e o pedido estiver pago, estorna automaticamente pelo provedor de pagamento.
   */
  async function cancelOrder(orderId, { by, refund }) {
    const order = orderWithSlots(orderId);
    if (!order) throw new HttpError(404, 'Pedido não encontrado.');
    if (order.status === 'cancelled' || order.status === 'expired') throw new HttpError(409, 'Este pedido já está cancelado/expirado.');

    let refundStatus = null, refundCents = null, note = null;
    let refundText = 'Não houve cobrança a estornar.';
    if (order.status === 'paid') {
      const autoRefundable = order.payment_id && !order.payment_id.startsWith('manual-');
      if (refund && autoRefundable) {
        try {
          await payments.refund(order.payment_id, order.total_cents);
          refundStatus = 'refunded'; refundCents = order.total_cents;
          refundText = `O valor de ${brl(order.total_cents)} foi estornado. No Pix volta na hora; no cartão aparece na fatura em alguns dias.`;
        } catch (e) {
          refundStatus = 'failed';
          note = `Estorno automático falhou (${String(e.message).slice(0, 120)}). Fazer estorno manual de ${brl(order.total_cents)}.`;
          refundText = `O estorno de ${brl(order.total_cents)} será feito pela nossa equipe em breve.`;
        }
      } else if (refund) {
        refundStatus = 'failed';
        note = `Pagamento recebido fora do sistema — devolver ${brl(order.total_cents)} manualmente.`;
        refundText = `O estorno de ${brl(order.total_cents)} será feito pela nossa equipe em breve.`;
      } else {
        note = `Cancelado sem estorno automático (${by}). Verificar se é preciso devolver ${brl(order.total_cents)}.`;
        refundText = 'Sobre o valor pago, nossa equipe vai entrar em contato.';
      }
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`UPDATE orders SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?, refund_status = ?, refund_cents = ?, admin_note = ? WHERE id = ?`)
        .run(new Date().toISOString(), by, refundStatus, refundCents, note, orderId);
      db.prepare(`UPDATE slots SET status = 'cancelled' WHERE order_id = ?`).run(orderId);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }

    // Só avisa quem chegou a ter reserva (pedido pago) ou quem cancelou por conta própria.
    if (order.kind !== 'mensalidade' && (order.status === 'paid' || by === 'cliente')) {
      const m = msgs.cancelled(order, order.slots, refundText);
      fireAndForget(notifier.send({ phone: order.customer_phone, dedupeKey: `cancelamento:${orderId}`, ...m }));
    }
    return orderWithSlots(orderId);
  }

  return { orderWithSlots, markPaid, cancelOrder };
}

const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
function periodLabel(period) {
  if (!period) return '';
  const [y, m] = period.split('-').map(Number);
  return `${MONTHS[m - 1]}/${y}`;
}

module.exports = { createOrderService, HttpError, periodLabel };
