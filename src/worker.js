import { drainInbox, requeueStale } from './services/inbox.js';
import { checkPayment, fulfillOrder } from './services/fulfillment.js';

/** Reenvia PDF/Pix de pedidos que falharam no meio do caminho. */
export async function retryFulfillment(ctx) {
  const pending = await ctx.prisma.order.findMany({
    where: {
      status: 'AGUARDANDO_PAGAMENTO',
      createdAt: { lt: new Date(Date.now() - 10_000) },
      OR: [{ pdfSentAt: null }, { payment: null }, { payment: { status: 'PENDENTE', pixSentAt: null } }],
    },
    select: { id: true },
    take: 20,
  });
  for (const o of pending) {
    try {
      await fulfillOrder(ctx, o.id);
    } catch (err) {
      ctx.logger.error({ orderId: o.id, err: err.message }, 'falha ao retomar pedido');
    }
  }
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
