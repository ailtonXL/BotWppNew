import { Prisma } from '@prisma/client';
import { DomainError } from './catalog.js';
import { cartTotals, loadCart } from './cart.js';
import { PIX_MIN_CENTS } from '../lib/money.js';

const orderInclude = { items: true, payment: true, customer: true, branch: { include: { warehouse: true } } };

export function getOrder(prisma, orderId) {
  return prisma.order.findUnique({ where: { id: orderId }, include: orderInclude });
}

/**
 * Cria o pedido a partir do carrinho em uma única transação:
 * valida preços e estoque atuais, reserva o estoque, grava o pedido e esvazia o carrinho.
 * A chave de idempotência impede pedidos duplicados para a mesma confirmação.
 */
export async function createOrderFromCart(prisma, { cartId, idempotencyKey }) {
  const already = await prisma.order.findUnique({ where: { idempotencyKey }, include: orderInclude });
  if (already) return { order: already, created: false };

  try {
    return await prisma.$transaction(async (tx) => {
      // Trava o carrinho: confirmações concorrentes do mesmo cliente são serializadas.
      await tx.$queryRaw`SELECT id FROM carts WHERE id = ${cartId} FOR UPDATE`;
      const existing = await tx.order.findUnique({ where: { idempotencyKey }, include: orderInclude });
      if (existing) return { order: existing, created: false };
      const cart = await loadCart(tx, cartId);
      if (!cart || !cart.items.length) throw new DomainError('EMPTY_CART', 'Carrinho vazio');
      const branch = await tx.branch.findUnique({ where: { id: cart.branchId }, include: { warehouse: true } });
      const { lines, subtotalCents, totalCents } = cartTotals(cart);

      const inactive = lines.filter((l) => !l.active);
      if (inactive.length) throw new DomainError('PRODUCT_UNAVAILABLE', 'Produto indisponível', { items: inactive.map((l) => l.name) });
      if (cart.summaryTotalCents !== null && cart.summaryTotalCents !== totalCents) throw new DomainError('PRICE_CHANGED', 'O preço mudou desde o resumo');
      if (totalCents < PIX_MIN_CENTS) throw new DomainError('BELOW_MINIMUM', 'Valor abaixo do mínimo para Pix', { minCents: PIX_MIN_CENTS });

      // Reserva condicional: só atualiza se ainda houver saldo disponível.
      for (const l of lines) {
        const updated = await tx.$executeRaw`
          UPDATE stock_items SET reserved = reserved + ${l.quantity}
          WHERE warehouse_id = ${branch.warehouse.id} AND product_id = ${l.productId}
            AND quantity - reserved >= ${l.quantity}`;
        if (updated !== 1) throw new DomainError('OUT_OF_STOCK', 'Estoque insuficiente', { items: [l.name] });
      }

      const order = await tx.order.create({
        data: {
          customerId: cart.customerId,
          branchId: cart.branchId,
          status: 'AGUARDANDO_PAGAMENTO',
          subtotalCents,
          totalCents,
          idempotencyKey,
          items: {
            create: lines.map((l) => ({
              productId: l.productId,
              name: l.name,
              unitPriceCents: l.unitPriceCents,
              quantity: l.quantity,
              totalCents: l.totalCents,
            })),
          },
        },
        include: orderInclude,
      });
      await tx.cartItem.deleteMany({ where: { cartId } });
      await tx.cart.update({ where: { id: cartId }, data: { state: 'IDLE', summaryTotalCents: null } });
      return { order, created: true };
    });
  } catch (err) {
    // Duas confirmações simultâneas: a segunda encontra o pedido da primeira.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const order = await prisma.order.findUnique({ where: { idempotencyKey }, include: orderInclude });
      if (order) return { order, created: false };
    }
    throw err;
  }
}

/** Libera a reserva de estoque de um pedido (dentro de uma transação). */
async function releaseReservation(tx, order) {
  for (const item of order.items) {
    await tx.$executeRaw`
      UPDATE stock_items SET reserved = GREATEST(reserved - ${item.quantity}, 0)
      WHERE warehouse_id = ${order.branch.warehouse.id} AND product_id = ${item.productId}`;
  }
}

const CANCELLABLE = ['RASCUNHO', 'AGUARDANDO_PAGAMENTO', 'FALHA_PAGAMENTO'];

/** Trava a linha do pedido até o fim da transação (serializa cancelamento, cobrança e pagamento). */
export const lockOrder = (tx, orderId) => tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;

/** Cancela a cobrança no provedor. Só retorna quando o cancelamento está garantido. */
async function cancelAtProvider({ pix, logger }, chargeId) {
  try {
    const remote = await pix.getCharge(chargeId);
    if (remote.status === 'PAGO') throw new DomainError('ALREADY_PAID', 'Pagamento já confirmado');
    if (remote.status !== 'CANCELADO') await pix.cancelCharge(chargeId);
  } catch (err) {
    if (err instanceof DomainError) throw err;
    logger?.warn({ err: err.message }, 'falha ao cancelar cobrança no provedor');
    throw new DomainError('CANCEL_FAILED', 'Não foi possível cancelar a cobrança no banco. Tente novamente.');
  }
}

/**
 * Cancela um pedido aguardando pagamento: cancela a cobrança (se houver),
 * libera o estoque reservado e muda o status. Idempotente.
 * Se o provedor não confirmar o cancelamento, nada muda (o dinheiro ainda pode entrar).
 * `force` ignora o provedor e é reservado à decisão manual pelo painel.
 */
export async function cancelOrder(ctx, orderId, reason = 'Cancelado pelo cliente', { paymentStatus = 'CANCELADO', force = false } = {}) {
  const { prisma } = ctx;
  const order = await getOrder(prisma, orderId);
  if (!order) throw new DomainError('NOT_FOUND', 'Pedido não encontrado');
  if (order.status === 'CANCELADO') return { order, changed: false };
  if (!CANCELLABLE.includes(order.status)) {
    throw new DomainError('CANNOT_CANCEL', 'Pedido já pago não pode ser cancelado pelo bot');
  }

  const chargeId = order.payment?.status === 'PENDENTE' ? order.payment.providerChargeId : null;
  if (chargeId && !force) await cancelAtProvider(ctx, chargeId);

  const updated = await prisma.$transaction(async (tx) => {
    const changed = await tx.order.updateMany({
      where: { id: orderId, status: { in: CANCELLABLE } },
      data: { status: 'CANCELADO', cancelledAt: new Date(), cancelReason: reason },
    });
    if (changed.count !== 1) return null;
    await releaseReservation(tx, order);
    const payment = await tx.payment.findUnique({ where: { orderId } });
    // Uma cobrança anexada depois da leitura acima continua PENDENTE: o worker a cancela.
    const unseenCharge = payment?.status === 'PENDENTE' && payment.providerChargeId && payment.providerChargeId !== chargeId;
    if (payment && payment.status !== 'PAGO' && !unseenCharge) {
      await tx.payment.update({ where: { id: payment.id }, data: { status: paymentStatus } });
    }
    return tx.order.findUnique({ where: { id: orderId }, include: orderInclude });
  });
  return { order: updated ?? (await getOrder(prisma, orderId)), changed: Boolean(updated) };
}

/**
 * Confirma o pagamento: baixa o estoque reservado e marca pedido/cobrança como pagos. Idempotente.
 * Se o pedido já não aguarda pagamento, registra só o pagamento e devolve `late: true`.
 */
export async function markOrderPaid(prisma, paymentId) {
  return prisma.$transaction(async (tx) => {
    const payment = await tx.payment.findUnique({ where: { id: paymentId } });
    if (!payment) return null;
    await lockOrder(tx, payment.orderId);
    const changed = await tx.payment.updateMany({
      where: { id: paymentId, status: 'PENDENTE' },
      data: { status: 'PAGO', paidAt: new Date() },
    });
    if (changed.count !== 1) return null;
    const order = await tx.order.findUnique({ where: { id: payment.orderId }, include: orderInclude });
    if (order.status !== 'AGUARDANDO_PAGAMENTO') {
      await tx.payment.update({ where: { id: paymentId }, data: { lastError: 'Pago após o cancelamento do pedido: devolver o valor' } });
      return { ...order, late: true };
    }
    for (const item of order.items) {
      await tx.$executeRaw`
        UPDATE stock_items
        SET quantity = quantity - ${item.quantity}, reserved = GREATEST(reserved - ${item.quantity}, 0)
        WHERE warehouse_id = ${payment.warehouseId} AND product_id = ${item.productId}`;
    }
    return tx.order.update({
      where: { id: order.id },
      data: { status: 'PAGO', paidAt: new Date() },
      include: orderInclude,
    });
  });
}

const TRANSITIONS = {
  PAGO: ['EM_PROCESSAMENTO', 'CONCLUIDO'],
  EM_PROCESSAMENTO: ['CONCLUIDO'],
};

/** Avanço manual feito pelo painel (PAGO -> EM_PROCESSAMENTO -> CONCLUÍDO). */
export async function advanceOrderStatus(prisma, orderId, status) {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw new DomainError('NOT_FOUND', 'Pedido não encontrado');
  if (!(TRANSITIONS[order.status] ?? []).includes(status)) {
    throw new DomainError('INVALID_TRANSITION', `Não é possível mudar de ${order.status} para ${status}`);
  }
  return prisma.order.update({ where: { id: orderId }, data: { status }, include: orderInclude });
}
