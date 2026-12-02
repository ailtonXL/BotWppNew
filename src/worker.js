import { drainInbox, requeueStale } from './services/inbox.js';
import { checkPayment, fulfillOrder, notifyPaid } from './services/fulfillment.js';
import { getOrder } from './services/orders.js';

/** Espera crescente entre tentativas de gerar o Pix: imediata, 1, 2 e 4 minutos. */
function waitingBackoff(payment) {
  if (!payment || payment.providerChargeId || payment.attempts < 2) return false;
  return Date.now() - payment.updatedAt.getTime() < 2 ** (payment.attempts - 2) * 60_000;
}

/** Reenvia PDF/Pix de pedidos que falharam no meio do caminho. */
export async function retryFulfillment(ctx) {
  const pending = await ctx.prisma.order.findMany({
    where: {
      status: 'AGUARDANDO_PAGAMENTO',
      createdAt: { lt: new Date(Date.now() - 10_000) },
      OR: [{ pdfSentAt: null }, { payment: null }, { payment: { status: 'PENDENTE', pixSentAt: null } }],
    },
    select: { id: true, payment: true },
    orderBy: { createdAt: 'asc' },
    take: 200,
  });
  const due = pending.filter((o) => !waitingBackoff(o.payment));
  for (const o of due) {
    try {
      await fulfillOrder(ctx, o.id);
    } catch (err) {
      ctx.logger.error({ orderId: o.id, err: err.message }, 'falha ao retomar pedido');
    }
  }
  return due.length;
}

/** Reenvia avisos de pagamento que falharam (últimas 24 h). */
export async function retryNotifications(ctx) {
  const now = Date.now();
  const pending = await ctx.prisma.order.findMany({
    where: {
      status: { in: ['PAGO', 'EM_PROCESSAMENTO', 'CONCLUIDO'] },
      paidAt: { gt: new Date(now - 24 * 3600_000), lt: new Date(now - 60_000) },
      OR: [{ paidNotifiedAt: null }, { managerNotifiedAt: null }],
    },
    select: { id: true },
    take: 50,
  });
  for (const o of pending) await notifyPaid(ctx, await getOrder(ctx.prisma, o.id));
  return pending.length;
}

/** Consulta no provedor todas as cobranças pendentes. */
export async function pollPayments(ctx) {
  const pending = await ctx.prisma.payment.findMany({
    where: { status: 'PENDENTE', providerChargeId: { not: null } },
    select: { id: true },
    orderBy: { lastCheckedAt: { sort: 'asc', nulls: 'first' } },
    take: 50,
  });
  for (const p of pending) {
    try {
      await checkPayment(ctx, p.id);
    } catch (err) {
      ctx.logger.error({ paymentId: p.id, err: err.message }, 'falha ao consultar pagamento');
    }
  }
  return pending.length;
}

/** Laço do worker (no mesmo processo do servidor). */
export function startWorker(ctx) {
  const { config, logger } = ctx;
  let stopped = false;
  let busy = false;
  let lastPoll = 0;

  async function tick() {
    if (busy || stopped) return;
    busy = true;
    try {
      await requeueStale(ctx.prisma);
      await drainInbox(ctx);
      if (Date.now() - lastPoll >= config.worker.paymentPollMs) {
        lastPoll = Date.now();
        await retryFulfillment(ctx);
        await pollPayments(ctx);
        await retryNotifications(ctx);
      }
    } catch (err) {
      logger.error({ err: err.message }, 'erro no worker');
    } finally {
      busy = false;
    }
  }

  const timer = setInterval(tick, config.worker.intervalMs);
  timer.unref?.();
  logger.info('worker iniciado');
  return {
    tick,
    async stop() {
      stopped = true;
      clearInterval(timer);
      while (busy) await new Promise((r) => setTimeout(r, 50));
    },
  };
}
