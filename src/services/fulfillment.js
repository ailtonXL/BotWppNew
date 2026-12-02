import { randomUUID } from 'node:crypto';
import { renderOrderPdf } from '../pdf/orderPdf.js';
import { parseDocument } from '../lib/document.js';
import { maskPhone } from '../lib/text.js';
import { formatBRL } from '../lib/money.js';
import { getOrder, markOrderPaid, cancelOrder, lockOrder } from './orders.js';
import { DomainError } from './catalog.js';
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

  // 1) PDF (uma falha aqui não segura o Pix; o worker tenta o PDF de novo)
  if (!order.pdfSentAt) {
    try {
      const pdf = await renderOrderPdf({ order, branch: order.branch, customer: order.customer, paymentStatus: 'Pendente' });
      await whatsapp.sendDocument(phone, pdf, `pedido-${order.number}.pdf`, `Resumo do pedido nº ${order.number}`);
      await prisma.order.update({ where: { id: order.id }, data: { pdfSentAt: new Date() } });
    } catch (err) {
      logger.error({ orderId, err: err.message }, 'falha ao gerar/enviar PDF; será tentado novamente');
    }
  }

  // 2) Cobrança Pix (só enquanto o pedido ainda aguarda pagamento)
  let payment = await prisma.$transaction(async (tx) => {
    await lockOrder(tx, order.id);
    const current = await tx.order.findUnique({ where: { id: order.id }, include: { payment: true } });
    if (current.status !== 'AGUARDANDO_PAGAMENTO') return null;
    return current.payment ?? tx.payment.create({
      data: {
        orderId: order.id,
        warehouseId: order.branch.warehouse.id,
        provider: pix.name,
        idempotencyKey: randomUUID(),
        amountCents: order.totalCents,
      },
    });
  });
  if (!payment || payment.status !== 'PENDENTE') return getOrder(prisma, orderId);

  if (!payment.providerChargeId) {
    let charge;
    try {
      charge = await pix.createCharge({
        order,
        customer: order.customer,
        document: parseDocument(order.customer.document),
        idempotencyKey: payment.idempotencyKey,
        expirationMinutes: config.pix.expirationMinutes,
      });
    } catch (err) {
      const attempts = payment.attempts + 1;
      await prisma.payment.update({ where: { id: payment.id }, data: { attempts, lastError: String(err.message).slice(0, 500) } });
      logger.error({ orderId, attempts, err: err.message }, 'falha ao gerar Pix');
      if (attempts >= MAX_PIX_ATTEMPTS) {
        // Cancelamento e liberação do estoque em uma única transação.
        const { changed } = await cancelOrder(ctx, order.id, 'Falha ao gerar Pix', { paymentStatus: 'FALHOU' });
        if (changed) await whatsapp.sendText(phone, `😕 Não consegui gerar o Pix do pedido nº ${order.number}. O pedido foi cancelado; tente novamente em alguns minutos.`);
      }
      return getOrder(prisma, orderId);
    }

    const { saved, stillOpen } = await prisma.$transaction(async (tx) => {
      await lockOrder(tx, order.id);
      const current = await tx.order.findUnique({ where: { id: order.id } });
      const row = await tx.payment.update({
        where: { id: payment.id },
        data: {
          providerChargeId: charge.chargeId,
          pixCopyPaste: charge.pixCopyPaste,
          status: 'PENDENTE', // pedido cancelado no meio: segue pendente até a cobrança ser cancelada
          attempts: { increment: 1 },
          lastError: null,
          expiresAt: new Date(Date.now() + config.pix.expirationMinutes * 60_000),
        },
      });
      return { saved: row, stillOpen: current.status === 'AGUARDANDO_PAGAMENTO' };
    });
    payment = saved;
    if (!stillOpen) {
      await checkPayment(ctx, payment.id).catch((err) => logger.error({ orderId, err: err.message }, 'cobrança órfã; o worker tentará cancelar'));
      return getOrder(prisma, orderId);
    }
  }

  // 3) Enviar Pix (texto explicativo + código em mensagem separada, fácil de copiar)
  order = await getOrder(prisma, orderId);
  if (order.status === 'AGUARDANDO_PAGAMENTO' && payment.pixCopyPaste && !payment.pixSentAt) {
    await whatsapp.sendText(phone, pixText(order, payment.pixCopyPaste, config.pix.expirationMinutes));
    await whatsapp.sendText(phone, payment.pixCopyPaste);
    await prisma.payment.update({ where: { id: payment.id }, data: { pixSentAt: new Date() } });
  }
  return order;
}

/**
 * Notifica cliente e responsável após a confirmação do pagamento.
 * Cada aviso é independente e fica registrado; o worker reenvia o que falhar.
 */
export async function notifyPaid(ctx, order) {
  const { prisma, whatsapp, logger } = ctx;
  const send = async (field, fn) => {
    if (order[field]) return;
    try {
      await fn();
      await prisma.order.update({ where: { id: order.id }, data: { [field]: new Date() } });
    } catch (err) {
      logger.error({ orderNumber: order.number, field, err: err.message }, 'falha ao avisar sobre o pagamento');
    }
  };
  await send('paidNotifiedAt', () => whatsapp.sendText(order.customer.phone, `✅ Pagamento confirmado! Pedido nº ${order.number} (${formatBRL(order.totalCents)}) está *pago* e já vai ser preparado. Obrigado!`));
  await send('managerNotifiedAt', async () => {
    if (!order.branch.managerPhone) return;
    const lines = order.items.map((i) => `• ${i.quantity}x ${i.name}`).join('\n');
    const text = `💰 Pedido nº ${order.number} pago – ${formatBRL(order.totalCents)}\nCliente: ${order.customer.name ?? ''} (${order.customer.phone})\n${lines}`;
    await whatsapp.sendManagerNotice(order.branch.managerPhone, text, [order.number, formatBRL(order.totalCents), order.customer.phone]);
  });
}

/** Aviso ao responsável sobre situações que exigem ação manual (nunca interrompe o fluxo). */
async function alertManager(ctx, order, text) {
  ctx.logger.error({ orderNumber: order.number }, 'pagamento exige ação manual');
  const phone = order.branch.managerPhone;
  if (!phone) return;
  try {
    // Texto livre: o template de "pedido pago" daria a informação errada.
    await ctx.whatsapp.sendText(phone, `⚠️ ${text}`);
  } catch (err) {
    ctx.logger.error({ orderNumber: order.number, err: err.message }, 'falha ao alertar o responsável');
  }
}

/**
 * Consulta a cobrança no provedor e atualiza o pedido.
 * Só considera pago se o PROVEDOR informar PAGO com valor >= ao cobrado.
 */
export async function checkPayment(ctx, paymentId) {
  const { prisma, pix, whatsapp, logger } = ctx;
  const payment = await prisma.payment.findUnique({ where: { id: paymentId } });
  if (!payment || payment.status !== 'PENDENTE' || !payment.providerChargeId) return payment?.status ?? null;

  // Marca antes de consultar: uma cobrança que sempre falha não prende o começo da fila.
  await prisma.payment.update({ where: { id: payment.id }, data: { lastCheckedAt: new Date() } });
  const remote = await pix.getCharge(payment.providerChargeId);
  const order = await getOrder(prisma, payment.orderId);

  if (remote.status === 'PAGO') {
    if (remote.paidCents < payment.amountCents) {
      if (!payment.lastError?.startsWith('DIVERGENTE')) {
        await prisma.payment.update({ where: { id: payment.id }, data: { lastError: `DIVERGENTE: pago ${formatBRL(remote.paidCents)} de ${formatBRL(payment.amountCents)}` } });
        await alertManager(ctx, order, `Pedido nº ${order.number}: valor pago (${formatBRL(remote.paidCents)}) menor que o cobrado (${formatBRL(payment.amountCents)}). Resolva pelo painel.`);
      }
      return 'DIVERGENTE';
    }
    const paid = await markOrderPaid(prisma, payment.id);
    if (paid?.late) {
      await alertManager(ctx, paid, `Pagamento recebido no pedido cancelado nº ${paid.number} (${formatBRL(paid.totalCents)}). Devolva o valor ao cliente ${paid.customer.phone}.`);
      await whatsapp.sendText(paid.customer.phone, `Recebemos o pagamento do pedido nº ${paid.number}, que já estava cancelado. A loja vai entrar em contato sobre a devolução.`).catch(() => {});
    } else if (paid) {
      logger.info({ orderNumber: paid.number, phone: maskPhone(paid.customer.phone) }, 'pagamento confirmado');
      await notifyPaid(ctx, paid);
    }
    return 'PAGO';
  }

  // Cobrança que sobrou de um pedido já cancelado: garante o cancelamento.
  if (order.status === 'CANCELADO') {
    if (remote.status !== 'CANCELADO') await pix.cancelCharge(payment.providerChargeId);
    await prisma.payment.update({ where: { id: payment.id }, data: { status: 'CANCELADO' } });
    return 'CANCELADO';
  }

  if (remote.status === 'CANCELADO') {
    const { changed } = await cancelOrder(ctx, payment.orderId, 'Cobrança cancelada no provedor');
    if (changed) await whatsapp.sendText(order.customer.phone, `A cobrança do pedido nº ${order.number} foi cancelada e o pedido também.`);
    return 'CANCELADO';
  }

  if (payment.expiresAt && payment.expiresAt < new Date()) {
    try {
      const { changed } = await cancelOrder(ctx, payment.orderId, 'Pix expirado', { paymentStatus: 'EXPIRADO' });
      if (changed) {
        await whatsapp.sendText(order.customer.phone, `⌛ O Pix do pedido nº ${order.number} expirou e o pedido foi cancelado. Se ainda quiser, é só montar o carrinho de novo.`);
      }
      return 'EXPIRADO';
    } catch (err) {
      if (!(err instanceof DomainError)) throw err;
      logger.warn({ orderNumber: order.number, code: err.code }, 'pedido expirado ainda não pôde ser cancelado');
    }
  }
  return 'PENDENTE';
}
