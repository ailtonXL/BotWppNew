import { timingSafeEqual, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DomainError, getDefaultBranch, listCatalog } from '../services/catalog.js';
import { advanceOrderStatus, cancelOrder, getOrder } from '../services/orders.js';
import { checkPayment } from '../services/fulfillment.js';
import { recordIncoming, drainInbox } from '../services/inbox.js';
import { renderOrderPdf } from '../pdf/orderPdf.js';
import { toCents } from '../lib/money.js';
import { onlyPhoneDigits } from '../lib/text.js';

const ProductInput = z.object({
  code: z.string().trim().min(1).max(20).transform((s) => s.toUpperCase()),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(300).optional().nullable(),
  price: z.union([z.number().positive(), z.string().min(1)]).transform((v, c) => {
    try {
      return toCents(v);
    } catch (err) {
      c.addIssue({ code: 'custom', message: err.message });
      return z.NEVER;
    }
  }).pipe(z.number().int().positive()),
  active: z.boolean().optional(),
  aliases: z.array(z.string().trim().min(1)).max(20).optional(),
  stock: z.number().int().min(0).optional(),
});

const BranchInput = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  legalName: z.string().trim().max(160).optional().nullable(),
  document: z.string().trim().max(20).optional().nullable(),
  managerPhone: z.string().trim().max(20).optional().nullable().transform((v) => (v ? onlyPhoneDigits(v) : v)),
});

function sendDomainError(reply, err) {
  const status = err.code === 'NOT_FOUND' ? 404 : 409;
  return reply.code(status).send({ error: err.code, message: err.message, details: err.details });
}

export async function adminRoutes(app, { ctx }) {
  const { prisma, config, whatsapp, pix } = ctx;
  const expected = Buffer.from(config.adminToken);

  // Controle de acesso: todas as rotas /api/admin exigem o token.
  app.addHook('onRequest', async (req, reply) => {
    const header = req.headers.authorization ?? '';
    const token = Buffer.from(header.startsWith('Bearer ') ? header.slice(7) : '');
    if (token.length !== expected.length || !timingSafeEqual(token, expected)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof DomainError) return sendDomainError(reply, err);
    if (err instanceof z.ZodError) return reply.code(400).send({ error: 'VALIDATION', issues: err.issues });
    req.log.error({ err: err.message }, 'erro no painel');
    return reply.code(err.statusCode ?? 500).send({ error: 'INTERNAL', message: err.statusCode ? err.message : 'Erro interno' });
  });

  app.get('/summary', async () => {
    const [byStatus, pendingEvents, failedEvents] = await Promise.all([
      prisma.order.groupBy({ by: ['status'], _count: true, _sum: { totalCents: true } }),
      prisma.messageEvent.count({ where: { status: 'PENDING' } }),
      prisma.messageEvent.count({ where: { status: 'FAILED' } }),
    ]);
    return {
      orders: byStatus.map((s) => ({ status: s.status, count: s._count, totalCents: s._sum.totalCents ?? 0 })),
      pendingEvents,
      failedEvents,
      providers: { whatsapp: whatsapp.provider, pix: pix.name, ai: ctx.interpreter.enabled, transcription: ctx.transcriber.enabled },
    };
  });

  // ----- Filial -----
  app.get('/branch', async () => getDefaultBranch(prisma));
  app.put('/branch', async (req) => {
    const data = BranchInput.parse(req.body);
    const branch = await getDefaultBranch(prisma);
    return prisma.branch.update({ where: { id: branch.id }, data });
  });

  // ----- Catálogo e estoque -----
  app.get('/products', async () => {
    const branch = await getDefaultBranch(prisma);
    const products = await prisma.product.findMany({ orderBy: { code: 'asc' }, include: { stock: { where: { warehouseId: branch.warehouse.id } } } });
    return products.map((p) => ({
      ...p,
      quantity: p.stock[0]?.quantity ?? 0,
      reserved: p.stock[0]?.reserved ?? 0,
      available: Math.max((p.stock[0]?.quantity ?? 0) - (p.stock[0]?.reserved ?? 0), 0),
      stock: undefined,
    }));
  });

  app.post('/products', async (req, reply) => {
    const { stock = 0, price, ...rest } = ProductInput.parse(req.body);
    const branch = await getDefaultBranch(prisma);
    const exists = await prisma.product.findUnique({ where: { code: rest.code } });
    if (exists) throw new DomainError('DUPLICATE_CODE', 'Já existe um produto com esse código');
    const product = await prisma.product.create({
      data: { ...rest, priceCents: price, stock: { create: { warehouseId: branch.warehouse.id, quantity: stock } } },
    });
    return reply.code(201).send(product);
  });

  app.patch('/products/:id', async (req) => {
    const { stock, price, ...rest } = ProductInput.partial().parse(req.body);
    const data = { ...rest, ...(price !== undefined ? { priceCents: price } : {}) };
    // Preço e estoque entram juntos: se o estoque for recusado, nada é salvo.
    return prisma.$transaction(async (tx) => {
      const product = await tx.product.update({ where: { id: req.params.id }, data }).catch((err) => {
        if (err.code === 'P2025') throw new DomainError('NOT_FOUND', 'Produto não encontrado');
        if (err.code === 'P2002') throw new DomainError('DUPLICATE_CODE', 'Já existe um produto com esse código');
        throw err;
      });
      if (stock !== undefined) await setStock(tx, req.params.id, stock);
      return product;
    });
  });

  async function setStock(db, productId, quantity) {
    const branch = await getDefaultBranch(db);
    const key = { warehouseId: branch.warehouse.id, productId };
    // Atualização condicional: nunca deixa o saldo abaixo do que está reservado.
    const changed = await db.stockItem.updateMany({ where: { ...key, reserved: { lte: quantity } }, data: { quantity } });
    const current = await db.stockItem.findUnique({ where: { warehouseId_productId: key } });
    if (!current) return db.stockItem.create({ data: { ...key, quantity } });
    if (!changed.count) throw new DomainError('BELOW_RESERVED', `Há ${current.reserved} unidade(s) reservada(s) em pedidos aguardando pagamento`);
    return current;
  }

  app.put('/products/:id/stock', async (req) => {
    const { quantity } = z.object({ quantity: z.number().int().min(0) }).parse(req.body);
    return setStock(prisma, req.params.id, quantity);
  });

  // ----- Pedidos -----
  app.get('/orders', async (req) => {
    const { status, limit } = z.object({ status: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query ?? {});
    return prisma.order.findMany({
      where: status ? { status } : {},
      orderBy: { createdAt: 'desc' },
      take: limit,
      include: { items: true, customer: { select: { name: true, phone: true } }, payment: { select: { status: true, provider: true, expiresAt: true, lastError: true } } },
    });
  });

  app.get('/orders/:id', async (req) => {
    const order = await getOrder(prisma, req.params.id);
    if (!order) throw new DomainError('NOT_FOUND', 'Pedido não encontrado');
    return order;
  });

  app.get('/orders/:id/pdf', async (req, reply) => {
    const order = await getOrder(prisma, req.params.id);
    if (!order) throw new DomainError('NOT_FOUND', 'Pedido não encontrado');
    const pdf = await renderOrderPdf({ order, branch: order.branch, customer: order.customer, paymentStatus: order.payment?.status ?? 'Pendente' });
    return reply.type('application/pdf').header('Content-Disposition', `inline; filename="pedido-${order.number}.pdf"`).send(pdf);
  });

  app.post('/orders/:id/status', async (req) => {
    const { status } = z.object({ status: z.enum(['EM_PROCESSAMENTO', 'CONCLUIDO']) }).parse(req.body);
    const order = await advanceOrderStatus(prisma, req.params.id, status);
    const label = status === 'CONCLUIDO' ? 'concluído ✅' : 'em preparação 👨‍🍳';
    await whatsapp.sendText(order.customer.phone, `Seu pedido nº ${order.number} está ${label}.`).catch(() => {});
    return order;
  });

  app.post('/orders/:id/cancel', async (req) => {
    const { reason, force } = z.object({ reason: z.string().max(200).optional(), force: z.boolean().optional() }).parse(req.body ?? {});
    const { order, changed } = await cancelOrder(ctx, req.params.id, reason || 'Cancelado pela loja', { force });
    if (changed) await whatsapp.sendText(order.customer.phone, `Seu pedido nº ${order.number} foi cancelado pela loja.${reason ? ` Motivo: ${reason}` : ''}`).catch(() => {});
    return order;
  });

  app.post('/orders/:id/check-payment', async (req) => {
    const order = await getOrder(prisma, req.params.id);
    if (!order?.payment) throw new DomainError('NOT_FOUND', 'Pedido sem cobrança');
    return { status: await checkPayment(ctx, order.payment.id) };
  });

  app.get('/events', async (req) => {
    const { status } = z.object({ status: z.enum(['PENDING', 'PROCESSING', 'PROCESSED', 'FAILED']).optional() }).parse(req.query ?? {});
    return prisma.messageEvent.findMany({ where: status ? { status } : {}, orderBy: { createdAt: 'desc' }, take: 50 });
  });

  app.post('/events/:id/retry', async (req) => {
    return prisma.messageEvent.update({ where: { id: req.params.id }, data: { status: 'PENDING', attempts: 0, nextAttemptAt: null } });
  });

  // ----- Simulador (somente com provedores "fake") -----
  app.post('/simulate/message', async (req, reply) => {
    if (whatsapp.provider !== 'fake') return reply.code(400).send({ error: 'Simulador disponível só com WHATSAPP_PROVIDER=fake' });
    const { phone, text, name } = z.object({ phone: z.string().min(8).max(20), text: z.string().min(1).max(2000), name: z.string().max(60).optional() }).parse(req.body);
    const digits = onlyPhoneDigits(phone);
    await recordIncoming(prisma, [{ providerMessageId: `sim-${randomUUID()}`, phone: digits, type: 'text', text, mediaId: null, contactName: name ?? null }]);
    await drainInbox(ctx);
    return { replies: whatsapp.drain(digits) };
  });

  app.post('/simulate/pay/:orderId', async (req, reply) => {
    if (pix.name !== 'fake') return reply.code(400).send({ error: 'Disponível só com PIX_PROVIDER=fake' });
    const order = await getOrder(prisma, req.params.orderId);
    if (!order?.payment?.providerChargeId) throw new DomainError('NOT_FOUND', 'Pedido sem cobrança');
    pix.markPaid(order.payment.providerChargeId);
    const status = await checkPayment(ctx, order.payment.id);
    return { status, replies: whatsapp.drain(order.customer.phone) };
  });

  app.get('/catalog', async () => {
    const branch = await getDefaultBranch(prisma);
    return listCatalog(prisma, branch.warehouse.id);
  });
}
