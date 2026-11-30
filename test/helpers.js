import pino from 'pino';
import { createPrisma } from '../src/db.js';
import { createFakeWhatsApp } from '../src/whatsapp/client.js';
import { createFakePixProvider } from '../src/payments/fake.js';
import { createInterpreter } from '../src/ai/interpreter.js';
import { createTranscriber } from '../src/ai/transcriber.js';
import { buildApp } from '../src/app.js';
import { signMetaPayload } from '../src/whatsapp/signature.js';

export const hasDb = Boolean(process.env.TEST_DATABASE_URL);
export const ADMIN_TOKEN = 'test-admin-token-123456';
export const APP_SECRET = 'test-app-secret';

export function testConfig() {
  return {
    env: 'test',
    adminToken: ADMIN_TOKEN,
    publicUrl: 'http://localhost',
    whatsapp: { provider: 'fake', appSecret: APP_SECRET, verifyToken: 'verify-me' },
    pix: { provider: 'fake', expirationMinutes: 60, cora: {} },
    ai: {},
    transcription: {},
    worker: { intervalMs: 1000, paymentPollMs: 1000 },
  };
}

export async function createTestContext() {
  const prisma = createPrisma(process.env.TEST_DATABASE_URL);
  const logger = pino({ level: 'silent' });
  const ctx = {
    config: testConfig(),
    logger,
    prisma,
    whatsapp: createFakeWhatsApp(),
    pix: createFakePixProvider(),
    interpreter: createInterpreter({}),
    transcriber: createTranscriber({}),
  };
  const app = await buildApp(ctx);
  return { ctx, app, prisma };
}

export async function resetDb(prisma) {
  await prisma.$executeRawUnsafe(
    'TRUNCATE message_events, payments, order_items, orders, cart_items, carts, customers, stock_items, products, warehouses, branches RESTART IDENTITY CASCADE',
  );
  const branch = await prisma.branch.create({
    data: { name: 'Loja Teste', managerPhone: '5511900000000', warehouse: { create: { name: 'Depósito' } } },
    include: { warehouse: true },
  });
  const products = {};
  for (const [code, name, priceCents, qty, aliases] of [
    ['P01', 'Pizza Calabresa', 4500, 5, ['pizza']],
    ['B01', 'Refrigerante Lata', 600, 10, ['refri', 'coca']],
    ['S01', 'Bala', 100, 50, []],
  ]) {
    products[code] = await prisma.product.create({
      data: { code, name, priceCents, aliases, stock: { create: { warehouseId: branch.warehouse.id, quantity: qty } } },
    });
  }
  return { branch, products };
}

let seq = 0;
/** Monta um webhook da Meta com uma mensagem de texto. */
export function metaTextWebhook(phone, text, id = `wamid.${Date.now()}.${++seq}`) {
  return {
    object: 'whatsapp_business_account',
    entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp',
      contacts: [{ wa_id: phone, profile: { name: 'Cliente Teste' } }],
      messages: [{ id, from: phone, timestamp: '1700000000', type: 'text', text: { body: text } }],
    } }] }],
  };
}

export function signedPost(app, body) {
  const raw = JSON.stringify(body);
  return app.inject({
    method: 'POST',
    url: '/webhook/whatsapp',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': signMetaPayload(raw, APP_SECRET) },
    payload: raw,
  });
}

export const auth = { authorization: `Bearer ${ADMIN_TOKEN}` };
