import { DomainError, getDefaultBranch } from './catalog.js';

/** Busca (ou cria) cliente e carrinho a partir do telefone do WhatsApp. */
export async function getConversation(prisma, phone, contactName) {
  const branch = await getDefaultBranch(prisma);
  const customer = await prisma.customer.upsert({
    where: { phone },
    update: {},
    create: { phone, name: contactName ?? null },
  });
  if (!customer.name && contactName) {
    await prisma.customer.update({ where: { id: customer.id }, data: { name: contactName } });
    customer.name = contactName;
  }
  const cart = await prisma.cart.upsert({
    where: { customerId: customer.id },
    update: {},
    create: { customerId: customer.id, branchId: branch.id },
  });
  return { branch, customer, cart };
}

export async function loadCart(prisma, cartId) {
  return prisma.cart.findUnique({
    where: { id: cartId },
    include: { items: { include: { product: true }, orderBy: { product: { code: 'asc' } } } },
  });
}

export function cartTotals(cart) {
  const lines = cart.items.map((i) => ({
    productId: i.productId,
    code: i.product.code,
    name: i.product.name,
    quantity: i.quantity,
    unitPriceCents: i.product.priceCents,
    totalCents: i.product.priceCents * i.quantity,
    active: i.product.active,
  }));
  const subtotalCents = lines.reduce((s, l) => s + l.totalCents, 0);
  return { lines, subtotalCents, totalCents: subtotalCents };
}

/** Adiciona quantidade ao carrinho respeitando o disponível em estoque. */
export async function addToCart(prisma, { cartId, product, quantity }) {
  if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 999) {
    throw new DomainError('INVALID_QUANTITY', 'Quantidade inválida');
  }
  const existing = await prisma.cartItem.findUnique({ where: { cartId_productId: { cartId, productId: product.id } } });
  const newQty = (existing?.quantity ?? 0) + quantity;
  if (newQty > product.available) {
    throw new DomainError('OUT_OF_STOCK', 'Estoque insuficiente', { available: product.available, inCart: existing?.quantity ?? 0 });
  }
  await prisma.cartItem.upsert({
    where: { cartId_productId: { cartId, productId: product.id } },
    update: { quantity: newQty },
    create: { cartId, productId: product.id, quantity: newQty },
  });
  await prisma.cart.update({ where: { id: cartId }, data: { state: 'IDLE' } });
  return newQty;
}

/** Remove a quantidade informada (ou o item inteiro se quantity for null). */
export async function removeFromCart(prisma, { cartId, productId, quantity }) {
  const existing = await prisma.cartItem.findUnique({ where: { cartId_productId: { cartId, productId } } });
  if (!existing) return null;
  const remaining = quantity ? existing.quantity - quantity : 0;
  if (remaining > 0) {
    await prisma.cartItem.update({ where: { id: existing.id }, data: { quantity: remaining } });
  } else {
    await prisma.cartItem.delete({ where: { id: existing.id } });
  }
  await prisma.cart.update({ where: { id: cartId }, data: { state: 'IDLE' } });
  return Math.max(remaining, 0);
}
