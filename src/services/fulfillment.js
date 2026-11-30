import { renderOrderPdf } from '../pdf/orderPdf.js';
import { parseDocument } from '../lib/document.js';
import { maskPhone } from '../lib/text.js';
import { formatBRL } from '../lib/money.js';
import { getOrder, markOrderPaid, cancelOrder } from './orders.js';
import { pixText } from './messages.js';

const MAX_PIX_ATTEMPTS = 5;

/**
 * Etapas após a confirmação (diagrama do Notion): enviar PDF -> gerar Pix -> enviar Pix.
 * É idempotente e pode ser chamada de novo pelo worker se algo falhar no meio.
 */
export async function fulfillOrder(ctx, orderId) {
  const { prisma, whatsapp, pix, config, logger } = ctx;
  let order = await getOrder(prisma, orderId);
  if (!order || order.status !== 'AGUARDANDO_PAGAMENTO') return order;
  const phone = order.customer.phone;

  // 1) PDF
  if (!order.pdfSentAt) {
    try {
      const pdf = await renderOrderPdf({ order, branch: order.branch, customer: order.customer, paymentStatus: 'Pendente' });
      await whatsapp.sendDocument(phone, pdf, `pedido-${order.number}.pdf`, `Resumo do pedido nº ${order.number}`);
      order = await prisma.order.update({ where: { id: order.id }, data: { pdfSentAt: new Date() }, include: { items: true, payment: true, customer: true, branch: { include: { warehouse: true } } } });
    } catch (err) {
      logger.error({ orderId, err: err.message }, 'falha ao gerar/enviar PDF; será tentado novamente');
      return order;
    }
  }

  // 2) Cobrança Pix
  let payment = order.payment;
  if (!payment) {
    payment = await prisma.payment.create({
      data: {
        orderId: order.id,
        warehouseId: order.branch.warehouse.id,
        provider: pix.name,
        idempotencyKey: `order-${order.id}`,
        amountCents: order.totalCents,
      },
    });
  }
  if (payment.status !== 'PENDENTE') return order;

  if (!payment.providerChargeId) {
    if (payment.attempts >= MAX_PIX_ATTEMPTS) return order;
    const document = parseDocument(order.customer.document);
    try {
      const charge = await pix.createCharge({
        order,
        customer: order.customer,
        document,
        idempotencyKey: payment.idempotencyKey,
        expirationMinutes: config.pix.expirationMinutes,
      });
      payment = await prisma.payment.update({
        where: { id: payment.id },
        data: {
          providerChargeId: charge.chargeId,
          pixCopyPaste: charge.pixCopyPaste,
          attempts: { increment: 1 },
          lastError: null,
          expiresAt: new Date(Date.now() + config.pix.expirationMinutes * 60_000),
        },
      });
    } catch (err) {
      const attempts = payment.attempts + 1;
      payment = await prisma.payment.update({
        where: { id: payment.id },
        data: { attempts, lastError: String(err.message).slice(0, 500) },
      });
      logger.error({ orderId, attempts, err: err.message }, 'falha ao gerar Pix');
      if (attempts >= MAX_PIX_ATTEMPTS) {
        await prisma.$transaction([
          prisma.payment.update({ where: { id: payment.id }, data: { status: 'FALHOU' } }),
          prisma.order.update({ where: { id: order.id }, data: { status: 'FALHA_PAGAMENTO' } }),
        ]);
        await cancelOrder(ctx, order.id, 'Falha ao gerar Pix', { paymentStatus: 'FALHOU' }).catch(() => {});
        await whatsapp.sendText(phone, `😕 Não consegui gerar o Pix do pedido nº ${order.number}. O pedido foi cancelado; tente novamente em alguns minutos.`);
      }
      return order;
    }
  }

  // 3) Enviar Pix (texto explicativo + código em mensagem separada, fácil de copiar)
  if (payment.pixCopyPaste && !payment.pixSentAt) {
    await whatsapp.sendText(phone, pixText(order, payment.pixCopyPaste, config.pix.expirationMinutes));
    await whatsapp.sendText(phone, payment.pixCopyPaste);
    await prisma.payment.update({ where: { id: payment.id }, data: { pixSentAt: new Date() } });
  }
  return order;
}

/** Notifica cliente e responsável após a confirmação do pagamento. */
async function notifyPaid(ctx, order) {
  const { whatsapp, logger } = ctx;
  await whatsapp.sendText(order.customer.phone, `✅ Pagamento confirmado! Pedido nº ${order.number} (${formatBRL(order.totalCents)}) está *pago* e já vai ser preparado. Obrigado!`);
  if (order.branch.managerPhone) {
    const lines = order.items.map((i) => `• ${i.quantity}x ${i.name}`).join('\n');
    const text = `💰 Pedido nº ${order.number} pago – ${formatBRL(order.totalCents)}\nCliente: ${order.customer.name ?? ''} (${order.customer.phone})\n${lines}`;
    try {
      await whatsapp.sendManagerNotice(order.branch.managerPhone, text, [order.number, formatBRL(order.totalCents), order.customer.phone]);
    } catch (err) {
      logger.error({ orderNumber: order.number, err: err.message }, 'falha ao avisar o responsável');
    }
  }
}

/**
 * Consulta a cobrança no provedor e atualiza o pedido.
 * Só considera pago se o PROVEDOR informar PAGO com valor >= ao cobrado.
 */
export async function checkPayment(ctx, paymentId) {
  const { prisma, pix, whatsapp, logger } = ctx;
  const payment = await prisma.payment.findUnique({ where: { id: paymentId }, include: { order: { include: { customer: true } } } });
  if (!payment || payment.status !== 'PENDENTE' || !payment.providerChargeId) return payment?.status ?? null;

  const remote = await pix.getCharge(payment.providerChargeId);
  await prisma.payment.update({ where: { id: payment.id }, data: { lastCheckedAt: new Date() } });

  if (remote.status === 'PAGO') {
    if (remote.paidCents < payment.amountCents) {
      logger.error({ orderNumber: payment.order.number, paid: remote.paidCents, expected: payment.amountCents }, 'valor pago menor que o cobrado');
      return 'DIVERGENTE';
    }
    const order = await markOrderPaid(prisma, payment.id);
    if (order) {
      logger.info({ orderNumber: order.number, phone: maskPhone(order.customer.phone) }, 'pagamento confirmado');
      await notifyPaid(ctx, order);
    }
    return 'PAGO';
  }

  if (remote.status === 'CANCELADO') {
    const { changed, order } = await cancelOrder(ctx, payment.orderId, 'Cobrança cancelada no provedor');
    if (changed) await whatsapp.sendText(order.customer.phone, `A cobrança do pedido nº ${order.number} foi cancelada e o pedido também.`);
    return 'CANCELADO';
  }

  if (payment.expiresAt && payment.expiresAt < new Date()) {
    const { changed, order } = await cancelOrder(ctx, payment.orderId, 'Pix expirado', { paymentStatus: 'EXPIRADO' });
    if (changed) {
      await whatsapp.sendText(order.customer.phone, `⌛ O Pix do pedido nº ${order.number} expirou e o pedido foi cancelado. Se ainda quiser, é só montar o carrinho de novo.`);
    }
    return 'EXPIRADO';
  }
  return 'PENDENTE';
}
