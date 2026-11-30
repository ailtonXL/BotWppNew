import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { hasDb, createTestContext, resetDb, metaTextWebhook, signedPost, auth } from './helpers.js';
import { drainInbox } from '../src/services/inbox.js';
import { checkPayment } from '../src/services/fulfillment.js';
import { pollPayments, retryFulfillment } from '../src/worker.js';
import { createOrderFromCart } from '../src/services/orders.js';

const PHONE = '5511988887777';
const CPF = '52998224725';

describe.skipIf(!hasDb)('fluxo completo com PostgreSQL', () => {
  let ctx, app, prisma, seed;

  beforeAll(async () => {
    ({ ctx, app, prisma } = await createTestContext());
  });
  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
  });
  beforeEach(async () => {
    seed = await resetDb(prisma);
    ctx.whatsapp.outbox.length = 0;
  });

  /** Envia uma mensagem pelo webhook assinado, processa a fila e devolve as respostas do bot. */
  async function say(text, phone = PHONE) {
    const res = await signedPost(app, metaTextWebhook(phone, text));
    expect(res.statusCode).toBe(200);
    await drainInbox(ctx);
    return ctx.whatsapp.drain(phone);
  }
  const bodies = (msgs) => msgs.map((m) => m.body ?? m.caption ?? '').join('\n---\n');
  const stockOf = async (code) => {
    const p = await prisma.product.findUnique({ where: { code }, include: { stock: true } });
    return { quantity: p.stock[0].quantity, reserved: p.stock[0].reserved };
  };

  it('do catálogo ao pagamento: PDF, Pix, baixa de estoque e avisos', async () => {
    expect(bodies(await say('oi'))).toContain('Sou o assistente de vendas');
    expect(bodies(await say('1'))).toContain('P01');
    expect(bodies(await say('quero 2 refri e uma pizza'))).toContain('Total atual: *R$ 57,00*');
    expect(bodies(await say('3'))).toContain('CPF ou CNPJ');
    expect(bodies(await say('111.111.111-11'))).toContain('não é válido');
    const summary = await say(CPF);
    expect(summary[0].type).toBe('buttons');
    expect(summary[0].body).toContain('Total: R$ 57,00');

    const confirm = await say('confirmar');
    expect(confirm.map((m) => m.type)).toEqual(['text', 'document', 'text', 'text']);
    expect(confirm[1].filename).toBe('pedido-1.pdf');
    expect(confirm[3].body).toMatch(/^000201/);

    const order = await prisma.order.findFirst({ include: { payment: true, items: true } });
    expect(order.status).toBe('AGUARDANDO_PAGAMENTO');
    expect(order.totalCents).toBe(5700);
    expect(order.pdfSentAt).not.toBeNull();
    expect(order.payment.status).toBe('PENDENTE');
    expect(await stockOf('B01')).toEqual({ quantity: 10, reserved: 2 });

    // Carrinho foi esvaziado.
    expect(bodies(await say('carrinho'))).toContain('vazio');

    // Ainda não pago: polling não muda nada.
    await pollPayments(ctx);
    expect((await prisma.order.findUnique({ where: { id: order.id } })).status).toBe('AGUARDANDO_PAGAMENTO');

    // Pago na Cora (simulado) -> worker confirma.
    ctx.pix.markPaid(order.payment.providerChargeId);
    await pollPayments(ctx);
    const paid = await prisma.order.findUnique({ where: { id: order.id }, include: { payment: true } });
    expect(paid.status).toBe('PAGO');
    expect(paid.payment.status).toBe('PAGO');
    expect(await stockOf('B01')).toEqual({ quantity: 8, reserved: 0 });
    expect(await stockOf('P01')).toEqual({ quantity: 4, reserved: 0 });
    expect(bodies(ctx.whatsapp.drain(PHONE))).toContain('Pagamento confirmado');
    expect(bodies(ctx.whatsapp.drain('5511900000000'))).toContain('Pedido nº 1 pago');

    // Idempotente: rodar de novo não baixa o estoque duas vezes.
    await checkPayment(ctx, paid.payment.id);
    expect(await stockOf('B01')).toEqual({ quantity: 8, reserved: 0 });

    // Painel avança o status e avisa o cliente.
    const r1 = await app.inject({ method: 'POST', url: `/api/admin/orders/${order.id}/status`, headers: auth, payload: { status: 'EM_PROCESSAMENTO' } });
    expect(r1.statusCode).toBe(200);
    const r2 = await app.inject({ method: 'POST', url: `/api/admin/orders/${order.id}/status`, headers: auth, payload: { status: 'CONCLUIDO' } });
    expect(r2.json().status).toBe('CONCLUIDO');
    expect(bodies(await say('status'))).toContain('Concluído');
  });

  it('webhook repetido pela Meta não gera processamento duplicado', async () => {
    const body = metaTextWebhook(PHONE, '2 coca', 'wamid.duplicado');
    await signedPost(app, body);
    await signedPost(app, body);
    await drainInbox(ctx);
    expect(await prisma.messageEvent.count()).toBe(1);
    const item = await prisma.cartItem.findFirst();
    expect(item.quantity).toBe(2);
  });

  it('rejeita webhook sem assinatura válida e valida o verify token', async () => {
    const res = await app.inject({ method: 'POST', url: '/webhook/whatsapp', headers: { 'content-type': 'application/json' }, payload: metaTextWebhook(PHONE, 'oi') });
    expect(res.statusCode).toBe(401);
    const ok = await app.inject({ method: 'GET', url: '/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=abc' });
    expect(ok.body).toBe('abc');
    const bad = await app.inject({ method: 'GET', url: '/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=errado&hub.challenge=abc' });
    expect(bad.statusCode).toBe(403);
  });

  it('respeita o estoque disponível e o valor mínimo do Pix', async () => {
    expect(bodies(await say('6 pizza'))).toContain('só temos mais 5');
    expect(bodies(await say('2 bala'))).toContain('R$ 2,00');
    expect(bodies(await say('finalizar'))).toContain('valor mínimo');
    expect(bodies(await say('remover bala'))).toContain('removido');
    expect(bodies(await say('xyz123 abacaxi'))).toContain('Não encontrei');
  });

  it('cancelar pedido aguardando pagamento libera o estoque reservado', async () => {
    await prisma.customer.create({ data: { phone: PHONE, document: CPF } });
    await say('2 pizza');
    await say('3');
    await say('confirmar');
    expect(await stockOf('P01')).toEqual({ quantity: 5, reserved: 2 });
    expect(bodies(await say('cancelar'))).toContain('cancelado');
    expect(await stockOf('P01')).toEqual({ quantity: 5, reserved: 0 });
    const order = await prisma.order.findFirst({ include: { payment: true } });
    expect(order.status).toBe('CANCELADO');
    expect(order.payment.status).toBe('CANCELADO');
    expect(ctx.pix.charges.get(order.payment.providerChargeId).status).toBe('CANCELADO');
  });

  it('não confirma pagamento com valor menor que o cobrado', async () => {
    await prisma.customer.create({ data: { phone: PHONE, document: CPF } });
    await say('1 pizza');
    await say('3');
    await say('sim');
    const order = await prisma.order.findFirst({ include: { payment: true } });
    ctx.pix.markPaid(order.payment.providerChargeId, 100);
    expect(await checkPayment(ctx, order.payment.id)).toBe('DIVERGENTE');
    expect((await prisma.order.findUnique({ where: { id: order.id } })).status).toBe('AGUARDANDO_PAGAMENTO');
  });

  it('Pix expirado cancela o pedido e avisa o cliente', async () => {
    await prisma.customer.create({ data: { phone: PHONE, document: CPF } });
    await say('1 pizza');
    await say('3');
    await say('confirmar');
    const order = await prisma.order.findFirst({ include: { payment: true } });
    await prisma.payment.update({ where: { id: order.payment.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await checkPayment(ctx, order.payment.id)).toBe('EXPIRADO');
    const after = await prisma.order.findUnique({ where: { id: order.id }, include: { payment: true } });
    expect(after.status).toBe('CANCELADO');
    expect(after.payment.status).toBe('EXPIRADO');
    expect(await stockOf('P01')).toEqual({ quantity: 5, reserved: 0 });
    expect(bodies(ctx.whatsapp.drain(PHONE))).toContain('expirou');
  });

  it('confirmações simultâneas criam um único pedido', async () => {
    await prisma.customer.create({ data: { phone: PHONE, document: CPF } });
    await say('3 pizza');
    const cart = await prisma.cart.findFirst();
    const results = await Promise.all([
      createOrderFromCart(prisma, { cartId: cart.id, idempotencyKey: 'k1' }),
      createOrderFromCart(prisma, { cartId: cart.id, idempotencyKey: 'k1' }),
    ]);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(await prisma.order.count()).toBe(1);
    expect(await stockOf('P01')).toEqual({ quantity: 5, reserved: 3 });
  });

  it('falha ao gerar Pix é retomada pelo worker', async () => {
    await prisma.customer.create({ data: { phone: PHONE, document: CPF } });
    const original = ctx.pix.createCharge;
    ctx.pix.createCharge = async () => { throw new Error('Cora fora do ar'); };
    await say('1 pizza');
    await say('3');
    await say('confirmar');
    let order = await prisma.order.findFirst({ include: { payment: true } });
    expect(order.payment.providerChargeId).toBeNull();
    expect(order.payment.lastError).toContain('Cora fora do ar');

    ctx.pix.createCharge = original;
    await prisma.order.update({ where: { id: order.id }, data: { createdAt: new Date(Date.now() - 60_000) } });
    await retryFulfillment(ctx);
    order = await prisma.order.findFirst({ include: { payment: true } });
    expect(order.payment.providerChargeId).toMatch(/^fake_/);
    expect(order.payment.pixSentAt).not.toBeNull();
  });

  it('painel: exige token, cadastra produto e ajusta estoque', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/admin/products' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/admin/products', headers: { authorization: 'Bearer errado' } })).statusCode).toBe(401);

    const created = await app.inject({ method: 'POST', url: '/api/admin/products', headers: auth, payload: { code: 'x01', name: 'Hambúrguer', price: '25,90', stock: 7, aliases: ['burger'] } });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ code: 'X01', priceCents: 2590 });
    const dup = await app.inject({ method: 'POST', url: '/api/admin/products', headers: auth, payload: { code: 'X01', name: 'Outro', price: 1 } });
    expect(dup.statusCode).toBe(409);
    const invalid = await app.inject({ method: 'POST', url: '/api/admin/products', headers: auth, payload: { code: '', name: 'x', price: -1 } });
    expect(invalid.statusCode).toBe(400);

    expect(bodies(await say('2 burger'))).toContain('Hambúrguer');

    const id = created.json().id;
    const stock = await app.inject({ method: 'PUT', url: `/api/admin/products/${id}/stock`, headers: auth, payload: { quantity: 3 } });
    expect(stock.json().quantity).toBe(3);

    const pdfOrder = await prisma.customer.create({ data: { phone: '5511000000001', document: CPF } });
    expect(pdfOrder).toBeTruthy();
    const summary = await app.inject({ method: 'GET', url: '/api/admin/summary', headers: auth });
    expect(summary.json().providers).toMatchObject({ whatsapp: 'fake', pix: 'fake' });
  });

  it('simulador do painel conversa e simula pagamento', async () => {
    await say('oi', '5511000000002');
    const r = await app.inject({ method: 'POST', url: '/api/admin/simulate/message', headers: auth, payload: { phone: '5511000000002', text: '1 pizza' } });
    expect(r.json().replies[0].body).toContain('Pizza Calabresa');
    await app.inject({ method: 'POST', url: '/api/admin/simulate/message', headers: auth, payload: { phone: '5511000000002', text: '3' } });
    await app.inject({ method: 'POST', url: '/api/admin/simulate/message', headers: auth, payload: { phone: '5511000000002', text: CPF } });
    await app.inject({ method: 'POST', url: '/api/admin/simulate/message', headers: auth, payload: { phone: '5511000000002', text: 'confirmar' } });
    const order = await prisma.order.findFirst();
    const pdf = await app.inject({ method: 'GET', url: `/api/admin/orders/${order.id}/pdf`, headers: auth });
    expect(pdf.headers['content-type']).toBe('application/pdf');
    const pay = await app.inject({ method: 'POST', url: `/api/admin/simulate/pay/${order.id}`, headers: auth });
    expect(pay.json().status).toBe('PAGO');
  });

  it('webhook da Cora reconsulta a cobrança antes de confirmar', async () => {
    await prisma.customer.create({ data: { phone: PHONE, document: CPF } });
    await say('1 pizza');
    await say('3');
    await say('confirmar');
    const order = await prisma.order.findFirst({ include: { payment: true } });
    // Aviso falso (cobrança ainda não paga no provedor) não muda nada.
    let res = await app.inject({ method: 'POST', url: '/webhook/cora', payload: { id: order.payment.providerChargeId, status: 'PAID' } });
    expect(res.json().status).toBe('PENDENTE');
    ctx.pix.markPaid(order.payment.providerChargeId);
    res = await app.inject({ method: 'POST', url: '/webhook/cora', payload: { id: order.payment.providerChargeId } });
    expect(res.json().status).toBe('PAGO');
  });
});
