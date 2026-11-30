import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

/** Dados iniciais: uma filial com depósito e alguns produtos de exemplo. */
const prisma = new PrismaClient();

const PRODUCTS = [
  { code: 'P01', name: 'Pizza Calabresa', priceCents: 4500, aliases: ['pizza', 'calabresa'], stock: 20 },
  { code: 'P02', name: 'Pizza Mussarela', priceCents: 4200, aliases: ['mussarela', 'muçarela'], stock: 20 },
  { code: 'B01', name: 'Refrigerante Lata 350ml', priceCents: 600, aliases: ['refrigerante', 'refri', 'coca', 'lata'], stock: 100 },
  { code: 'B02', name: 'Suco Natural 500ml', priceCents: 900, aliases: ['suco'], stock: 30 },
  { code: 'S01', name: 'Brownie', priceCents: 1200, aliases: ['sobremesa', 'doce'], stock: 15 },
];

async function main() {
  let branch = await prisma.branch.findFirst({ include: { warehouse: true } });
  if (!branch) {
    branch = await prisma.branch.create({
      data: { name: 'Loja Principal', legalName: 'Loja Principal', warehouse: { create: { name: 'Depósito Principal' } } },
      include: { warehouse: true },
    });
  }
  for (const { stock, ...p } of PRODUCTS) {
    const product = await prisma.product.upsert({ where: { code: p.code }, update: {}, create: p });
    await prisma.stockItem.upsert({
      where: { warehouseId_productId: { warehouseId: branch.warehouse.id, productId: product.id } },
      update: {},
      create: { warehouseId: branch.warehouse.id, productId: product.id, quantity: stock },
    });
  }
  console.log(`Seed concluído: filial "${branch.name}" e ${PRODUCTS.length} produtos.`);
}

main().finally(() => prisma.$disconnect());
