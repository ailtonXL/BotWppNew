import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { hasDb, createTestContext, resetDb, metaTextWebhook, signedPost, auth } from './helpers.js';
import { drainInbox } from '../src/services/inbox.js';
import { checkPayment, fulfillOrder } from '../src/services/fulfillment.js';
import { cancelOrder, createOrderFromCart } from '../src/services/orders.js';
import { retryNotifications } from '../src/worker.js';

const PHONE = '5511977776666';
const MANAGER = '5511900000000';
const CPF = '52998224725';

// Os dois arquivos de integração usam o mesmo banco: rode com --no-file-parallelism (npm test já faz).
describe.skipIf(!hasDb)('correções da revisão (PostgreSQL)', () => {
  let ctx, app, prisma, originals;

  beforeAll(async () => {
    ({ ctx, app, prisma } = await createTestContext());
    originals = { pix: { ...ctx.pix }, wa: { ...ctx.whatsapp } };
  });
  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
  });
  beforeEach(async () => {
    await resetDb(prisma);
    Object.assign(ctx.pix, originals.pix);
    Object.assign(ctx.whatsapp, originals.wa);
    ctx.whatsapp.outbox.length = 0;
    await prisma.customer.create({ data: { phone: PHONE, document: CPF } });
  });

  async function say(text) {
    await signedPost(app, metaTextWebhook(PHONE, text));
    await drainInbox(ctx);
    return ctx.whatsapp.drain(PHONE);
  }
  const bodies = (msgs) => msgs.map((m) => m.body ?? m.caption ?? '').join('\n');
  const order = () => prisma.order.findFirst({ include: { payment: true } });
  const pizza = async () => (await prisma.product.findUnique({ where: { code: 'P01' }, include: { stock: true } })).stock[0];
  async function buy(qty = 1) {
    await say(`${qty} pizza`);
    await say('3');
    await say('confirmar');
    return order();
  }
  async function draftOrder() {
    await say('1 pizza');
    const cart = await prisma.cart.findFirst();
    return (await createOrderFromCart(prisma, { cartId: cart.id, idempotencyKey: 'k' })).order;
  }
  /** Simula um cancelamento que chega enquanto a cobrança está sendo criada. */
  function cancelDuringCharge(orderId) {
    ctx.pix.createCharge = async (args) => {
      await cancelOrder(ctx, orderId);
      return originals.pix.createCharge(args);
    };
  }

  it('não cancela o pedido se a Cora não confirmar o cancelamento', async () => {
    const o = await buy();
    ctx.pix.cancelCharge = async () => { throw new Error('timeout'); };
    await expect(cancelOrder(ctx, o.id)).rejects.toMatchObject({ code: 'CANCEL_FAILED' });
    await prisma.payment.update({ where: { id: o.payment.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await checkPayment(ctx, o.payment.id)).toBe('PENDENTE');
    expect(await order()).toMatchObject({ status: 'AGUARDANDO_PAGAMENTO', payment: { status: 'PENDENTE' } });
    expect((await pizza()).reserved).toBe(1);
  });

  it('cobrança criada durante um cancelamento é cancelada e o Pix não é enviado', async () => {
    const draft = await draftOrder();
    cancelDuringCharge(draft.id);
    ctx.whatsapp.drain(PHONE);
    await fulfillOrder(ctx, draft.id);
    const o = await order();
    expect(o).toMatchObject({ status: 'CANCELADO', payment: { status: 'CANCELADO' } });
    expect(ctx.pix.charges.get(o.payment.providerChargeId).status).toBe('CANCELADO');
    expect(bodies(ctx.whatsapp.drain(PHONE))).not.toContain('000201');
  });

  it('pagamento em pedido cancelado não mexe no estoque e avisa o responsável', async () => {
    const draft = await draftOrder();
    cancelDuringCharge(draft.id);
    ctx.pix.cancelCharge = async () => { throw new Error('fora do ar'); };
    await fulfillOrder(ctx, draft.id);
    let o = await order();
    expect(o.payment.status).toBe('PENDENTE');
    ctx.pix.markPaid(o.payment.providerChargeId);
    await checkPayment(ctx, o.payment.id);
    o = await order();
    expect(o).toMatchObject({ status: 'CANCELADO', payment: { status: 'PAGO' } });
    expect(await pizza()).toMatchObject({ quantity: 5, reserved: 0 });
    expect(bodies(ctx.whatsapp.drain(MANAGER))).toContain('cancelado');
  });

  it('PDF que falha não impede o Pix', async () => {
    ctx.whatsapp.sendDocument = async () => { throw new Error('mídia recusada'); };
    const o = await buy();
    expect(o.pdfSentAt).toBeNull();
    expect(o.payment.pixSentAt).not.toBeNull();
  });

  it('reprocessar uma mensagem não repete a alteração do carrinho', async () => {
    let fail = true;
    ctx.whatsapp.sendText = async (...args) => {
      if (fail) { fail = false; throw new Error('Meta 500'); }
      return originals.wa.sendText(...args);
    };
    await say('2 pizza');
    await prisma.messageEvent.updateMany({ data: { nextAttemptAt: null } });
    await drainInbox(ctx);
    expect((await prisma.cartItem.findFirst()).quantity).toBe(2);
    expect(bodies(ctx.whatsapp.drain(PHONE))).toContain('2x Pizza Calabresa');
  });

  it('preço alterado depois do resumo pede nova confirmação', async () => {
    await say('1 pizza');
    await say('3');
    await prisma.product.update({ where: { code: 'P01' }, data: { priceCents: 5000 } });
    const reply = await say('confirmar');
    expect(bodies(reply)).toContain('R$ 50,00');
    expect(await prisma.order.count()).toBe(0);
    await say('confirmar');
    expect((await order()).totalCents).toBe(5000);
  });

  it('valor divergente avisa o responsável uma vez e permite cancelamento forçado', async () => {
    const o = await buy();
    ctx.pix.markPaid(o.payment.providerChargeId, 100);
    ctx.whatsapp.drain(MANAGER);
    await checkPayment(ctx, o.payment.id);
    await checkPayment(ctx, o.payment.id);
    expect(ctx.whatsapp.drain(MANAGER)).toHaveLength(1);
    const res = await app.inject({ method: 'POST', url: `/api/admin/orders/${o.id}/cancel`, headers: auth, payload: { force: true } });
    expect(res.statusCode).toBe(200);
    expect((await pizza()).reserved).toBe(0);
  });

  it('aviso de pagamento que falhou é reenviado pelo worker', async () => {
    const o = await buy();
    ctx.pix.markPaid(o.payment.providerChargeId);
    ctx.whatsapp.sendText = async () => { throw new Error('Meta 500'); };
    ctx.whatsapp.drain(MANAGER);
    await checkPayment(ctx, o.payment.id);
    expect(ctx.whatsapp.drain(MANAGER)).toHaveLength(1);
    ctx.whatsapp.sendText = originals.wa.sendText;
    await prisma.order.update({ where: { id: o.id }, data: { paidAt: new Date(Date.now() - 120_000) } });
    await retryNotifications(ctx);
    expect(bodies(ctx.whatsapp.drain(PHONE))).toContain('Pagamento confirmado');
  });

  it('estoque abaixo do reservado é recusado sem salvar o preço', async () => {
    await buy(2);
    const p = await prisma.product.findUnique({ where: { code: 'P01' } });
    const res = await app.inject({ method: 'PATCH', url: `/api/admin/products/${p.id}`, headers: auth, payload: { price: '99,00', stock: 1 } });
    expect(res.statusCode).toBe(409);
    expect((await prisma.product.findUnique({ where: { id: p.id } })).priceCents).toBe(4500);
  });
});
