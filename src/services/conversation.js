import { DomainError, listCatalog, matchProduct } from './catalog.js';
import { getConversation, loadCart, cartTotals, addToCart, removeFromCart } from './cart.js';
import { createOrderFromCart, cancelOrder } from './orders.js';
import { fulfillOrder } from './fulfillment.js';
import { parseDocument, onlyDigits } from '../lib/document.js';
import { formatBRL, PIX_MIN_CENTS } from '../lib/money.js';
import * as msg from './messages.js';

/**
 * Processa uma mensagem de texto do cliente seguindo o fluxo do diagrama do Notion.
 * `eventId` identifica a mensagem de origem (usado na idempotência do pedido).
 */
export async function handleMessage(ctx, { phone, text, contactName, eventId }) {
  const { prisma, whatsapp, interpreter } = ctx;
  const { branch, customer, cart } = await getConversation(prisma, phone, contactName);
  const reply = (body) => whatsapp.sendText(phone, body);

  // Reprocessamento: o que já alterou dados não é refeito, apenas respondido de novo.
  const event = await prisma.messageEvent.findUnique({ where: { providerMessageId: eventId }, select: { reply: true } });
  if (event?.reply) return reply(event.reply);
  const confirmed = await prisma.order.findUnique({ where: { idempotencyKey: `confirm-${eventId}` }, select: { id: true } });
  if (confirmed) return fulfillOrder(ctx, confirmed.id);
  const catalog = await listCatalog(prisma, branch.warehouse.id);

  // --- Aguardando CPF/CNPJ ---
  if (cart.state === 'AWAITING_DOCUMENT') {
    const doc = parseDocument(text);
    if (doc) {
      await prisma.customer.update({ where: { id: customer.id }, data: { document: doc.number } });
      return showSummary(ctx, { phone, cartId: cart.id });
    }
    if (/^[\d.\-/\s]+$/.test(text.trim()) && onlyDigits(text).length >= 3) {
      return reply('Esse CPF/CNPJ não é válido. Confira os números e envie de novo, ou "cancelar".');
    }
  }

  const parsed = await interpreter.interpret(text, catalog);
  const { intent, items } = parsed;

  // --- Aguardando confirmação do resumo ---
  if (cart.state === 'AWAITING_CONFIRMATION') {
    if (intent === 'confirm') return confirmOrder(ctx, { phone, cart, eventId });
    if (intent === 'edit') {
      await prisma.cart.update({ where: { id: cart.id }, data: { state: 'IDLE' } });
      return reply(msg.cartText(cartTotals(await loadCart(prisma, cart.id))));
    }
    if (intent === 'cancel') {
      return applyAndReply(ctx, { phone, eventId }, async (tx) => {
        await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
        await tx.cart.update({ where: { id: cart.id }, data: { state: 'IDLE' } });
        return 'Pedido cancelado e carrinho esvaziado. Quando quiser, é só chamar. 👋';
      });
    }
    if (intent !== 'add' && intent !== 'remove') {
      return whatsapp.sendButtons(phone, 'Responda *Confirmar*, *Editar* ou *Cancelar*.', msg.confirmButtons);
    }
  }

  if (cart.state === 'AWAITING_DOCUMENT') {
    if (intent === 'cancel') {
      return applyAndReply(ctx, { phone, eventId }, async (tx) => {
        await tx.cart.update({ where: { id: cart.id }, data: { state: 'IDLE' } });
        return 'Tudo bem, voltamos ao carrinho. Envie *3* quando quiser finalizar.';
      });
    }
    if (intent !== 'add' && intent !== 'remove' && intent !== 'catalog' && intent !== 'cart') return reply(msg.askDocument());
  }

  switch (intent) {
    case 'greeting':
      return reply(msg.welcome(customer.name));
    case 'help':
      return reply(msg.help());
    case 'catalog':
      return reply(msg.catalogText(catalog));
    case 'cart':
      return reply(msg.cartText(cartTotals(await loadCart(prisma, cart.id))));
    case 'add':
      return handleAdd(ctx, { phone, eventId, cartId: cart.id, items, catalog });
    case 'remove':
      return handleRemove(ctx, { phone, eventId, cartId: cart.id, items, catalog });
    case 'checkout':
      return startCheckout(ctx, { phone, cart, customer, catalog });
    case 'confirm':
      return reply('Não há resumo aguardando confirmação. Envie *3* para finalizar o pedido.');
    case 'status':
      return handleStatus(ctx, { phone, customerId: customer.id });
    case 'cancel':
      return handleCancelPending(ctx, { phone, eventId, customerId: customer.id });
    case 'edit':
      return reply(msg.cartText(cartTotals(await loadCart(prisma, cart.id))));
    default:
      return reply(`Desculpe, não entendi. 🤔\n\n${msg.help()}`);
  }
}

/** Guarda a resposta no evento de origem, para o reprocessamento só reenviá-la. */
const saveReply = (db, eventId, body) => db.messageEvent.updateMany({ where: { providerMessageId: eventId }, data: { reply: body } });

/** Altera os dados e grava a resposta na mesma transação; o envio acontece depois. */
async function applyAndReply(ctx, { phone, eventId }, change) {
  const body = await ctx.prisma.$transaction(async (tx) => {
    const text = await change(tx);
    await saveReply(tx, eventId, text);
    return text;
  });
  return ctx.whatsapp.sendText(phone, body);
}

async function handleAdd(ctx, { phone, eventId, cartId, items, catalog }) {
  const { whatsapp } = ctx;
  if (!items.length) return whatsapp.sendText(phone, 'Qual produto e quantidade? Ex.: "2 refrigerantes". Envie *1* para ver o catálogo.');
  return applyAndReply(ctx, { phone, eventId }, async (tx) => {
  const notes = [];
  for (const item of items) {
    const match = matchProduct(item.product, catalog);
    if (!match) {
      notes.push(`❓ Não encontrei "${item.product}" no catálogo.`);
      continue;
    }
    if (match.ambiguous) {
      notes.push(`❓ "${item.product}" pode ser: ${match.ambiguous.map((p) => `${p.name} (*${p.code}*)`).join(', ')}. Envie com o código.`);
      continue;
    }
    const product = match.product;
    try {
      const qty = await addToCart(tx, { cartId, product, quantity: item.quantity });
      notes.push(`✅ ${item.quantity}x ${product.name} adicionado (total no carrinho: ${qty}).`);
    } catch (err) {
      if (err instanceof DomainError && err.code === 'OUT_OF_STOCK') {
        const left = err.details.available - err.details.inCart;
        notes.push(left > 0 ? `⚠️ ${product.name}: só temos mais ${left} disponível(is).` : `⚠️ ${product.name} está indisponível no momento.`);
      } else if (err instanceof DomainError) {
        notes.push(`⚠️ ${product.name}: ${err.message}.`);
      } else throw err;
    }
  }
  const totals = cartTotals(await loadCart(tx, cartId));
  const footer = totals.lines.length ? `\n\n🛒 Total atual: *${formatBRL(totals.totalCents)}*. Envie mais itens, *2* para ver o carrinho ou *3* para finalizar.` : '';
  return notes.join('\n') + footer;
  });
}

async function handleRemove(ctx, { phone, eventId, cartId, items, catalog }) {
  const { prisma, whatsapp } = ctx;
  const cart = await loadCart(prisma, cartId);
  if (!cart.items.length) return whatsapp.sendText(phone, msg.cartText(cartTotals(cart)));
  if (!items.length) return whatsapp.sendText(phone, `Qual item deseja remover?\n\n${msg.cartText(cartTotals(cart))}`);
  const inCart = cart.items.map((i) => ({ ...i.product, available: Infinity }));
  return applyAndReply(ctx, { phone, eventId }, async (tx) => {
  const notes = [];
  for (const item of items) {
    const match = matchProduct(item.product, inCart) ?? matchProduct(item.product, catalog);
    if (!match || match.ambiguous) {
      notes.push(`❓ Não identifiquei "${item.product}" no seu carrinho.`);
      continue;
    }
    // "remover coca" tira tudo; "remover 1 coca" tira só a quantidade informada.
    const quantity = item.explicitQuantity ? item.quantity : null;
    const left = await removeFromCart(tx, { cartId, productId: match.product.id, quantity });
    if (left === null) notes.push(`${match.product.name} não está no carrinho.`);
    else notes.push(left > 0 ? `➖ ${match.product.name}: agora ${left} no carrinho.` : `🗑️ ${match.product.name} removido.`);
  }
  return `${notes.join('\n')}\n\n${msg.cartText(cartTotals(await loadCart(tx, cartId)))}`;
  });
}

async function startCheckout(ctx, { phone, cart, customer, catalog }) {
  const { prisma, whatsapp } = ctx;
  const full = await loadCart(prisma, cart.id);
  const totals = cartTotals(full);
  if (!totals.lines.length) {
    await whatsapp.sendText(phone, 'Seu carrinho está vazio. Escolha os produtos primeiro:');
    return whatsapp.sendText(phone, msg.catalogText(catalog));
  }
  if (totals.totalCents < PIX_MIN_CENTS) {
    return whatsapp.sendText(phone, `O valor mínimo para pagamento via Pix é ${formatBRL(PIX_MIN_CENTS)}. Seu total está em ${formatBRL(totals.totalCents)} – adicione mais itens.`);
  }
  if (!parseDocument(customer.document)) {
    await prisma.cart.update({ where: { id: cart.id }, data: { state: 'AWAITING_DOCUMENT' } });
    return whatsapp.sendText(phone, msg.askDocument());
  }
  return showSummary(ctx, { phone, cartId: cart.id });
}

async function showSummary(ctx, { phone, cartId, notice = '' }) {
  const { prisma, whatsapp } = ctx;
  const totals = cartTotals(await loadCart(prisma, cartId));
  await prisma.cart.update({ where: { id: cartId }, data: { state: 'AWAITING_CONFIRMATION', summaryTotalCents: totals.totalCents } });
  return whatsapp.sendButtons(phone, notice + msg.summaryText(totals), msg.confirmButtons);
}

async function confirmOrder(ctx, { phone, cart, eventId }) {
  const { prisma, whatsapp } = ctx;
  try {
    const { order, created } = await createOrderFromCart(prisma, { cartId: cart.id, idempotencyKey: `confirm-${eventId}` });
    if (created) await whatsapp.sendText(phone, `🎉 Pedido nº *${order.number}* criado! Vou te enviar o resumo em PDF e o Pix.`);
    await fulfillOrder(ctx, order.id);
  } catch (err) {
    if (!(err instanceof DomainError)) throw err;
    await prisma.cart.update({ where: { id: cart.id }, data: { state: 'IDLE' } });
    if (err.code === 'OUT_OF_STOCK') return whatsapp.sendText(phone, `⚠️ Estoque insuficiente para: ${err.details.items.join(', ')}. Ajuste o carrinho (envie *2*) e finalize de novo.`);
    if (err.code === 'PRODUCT_UNAVAILABLE') return whatsapp.sendText(phone, `⚠️ Indisponível agora: ${err.details.items.join(', ')}. Remova do carrinho e finalize de novo.`);
    if (err.code === 'PRICE_CHANGED') return showSummary(ctx, { phone, cartId: cart.id, notice: '⚠️ Os preços mudaram. Confira de novo:\n\n' });
    if (err.code === 'EMPTY_CART') return whatsapp.sendText(phone, 'Seu carrinho está vazio. Envie *1* para ver o catálogo.');
    if (err.code === 'BELOW_MINIMUM') return whatsapp.sendText(phone, `O valor mínimo para Pix é ${formatBRL(PIX_MIN_CENTS)}.`);
    throw err;
  }
}

async function handleStatus(ctx, { phone, customerId }) {
  const { prisma, whatsapp } = ctx;
  const orders = await prisma.order.findMany({ where: { customerId }, orderBy: { createdAt: 'desc' }, take: 3 });
  if (!orders.length) return whatsapp.sendText(phone, 'Você ainda não tem pedidos. Envie *1* para ver o catálogo.');
  return whatsapp.sendText(phone, orders.map(msg.orderStatusText).join('\n\n'));
}

async function handleCancelPending(ctx, { phone, eventId, customerId }) {
  const { prisma, whatsapp } = ctx;
  const pending = await prisma.order.findFirst({ where: { customerId, status: 'AGUARDANDO_PAGAMENTO' }, orderBy: { createdAt: 'desc' } });
  if (!pending) return whatsapp.sendText(phone, 'Não há pedido aguardando pagamento para cancelar.');
  try {
    const { order } = await cancelOrder(ctx, pending.id, 'Cancelado pelo cliente');
    const body = `Pedido nº ${order.number} cancelado. ❌`;
    await saveReply(prisma, eventId, body);
    return whatsapp.sendText(phone, body);
  } catch (err) {
    if (err instanceof DomainError && err.code === 'ALREADY_PAID') {
      return whatsapp.sendText(phone, 'O pagamento desse pedido já foi identificado, então ele não pode mais ser cancelado por aqui. Fale com a loja.');
    }
    if (err instanceof DomainError && err.code === 'CANCEL_FAILED') {
      return whatsapp.sendText(phone, 'Não consegui cancelar a cobrança no banco agora. Tente de novo em alguns minutos.');
    }
    throw err;
  }
}
