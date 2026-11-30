import { timingSafeEqual } from 'node:crypto';
import { isValidMetaSignature } from '../whatsapp/signature.js';
import { extractIncomingMessages } from '../whatsapp/payload.js';
import { recordIncoming } from '../services/inbox.js';
import { checkPayment } from '../services/fulfillment.js';

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && timingSafeEqual(x, y);
};

export async function webhookRoutes(app, { ctx, onIncoming }) {
  const { config, prisma } = ctx;

  // Verificação do webhook (configuração no painel da Meta).
  app.get('/webhook/whatsapp', async (req, reply) => {
    const q = req.query ?? {};
    if (q['hub.mode'] === 'subscribe' && config.whatsapp.verifyToken && safeEqual(q['hub.verify_token'], config.whatsapp.verifyToken)) {
      return reply.type('text/plain').send(q['hub.challenge']);
    }
    return reply.code(403).send({ error: 'forbidden' });
  });

  // Recebe mensagens: valida assinatura, grava o evento e responde 200 rápido.
  app.post('/webhook/whatsapp', async (req, reply) => {
    const mustVerify = config.whatsapp.provider === 'meta' || Boolean(config.whatsapp.appSecret);
    if (mustVerify && !isValidMetaSignature(req.rawBody, req.headers['x-hub-signature-256'], config.whatsapp.appSecret)) {
      req.log.warn('assinatura inválida no webhook do WhatsApp');
      return reply.code(401).send({ error: 'invalid signature' });
    }
    const messages = extractIncomingMessages(req.body);
    const created = await recordIncoming(prisma, messages);
    if (created) onIncoming?.();
    return reply.code(200).send({ received: messages.length });
  });

  // Aviso de pagamento da Cora. O corpo não é confiável: sempre reconsulta a cobrança na API.
  app.post('/webhook/cora', async (req, reply) => {
    const expected = config.pix.cora.webhookToken;
    if (expected && !safeEqual(req.query?.token, expected)) return reply.code(401).send({ error: 'unauthorized' });
    const body = req.body ?? {};
    const chargeId = body.id ?? body.invoice_id ?? body.resource?.id ?? body.data?.id ?? req.headers['webhook-resource-id'];
    if (!chargeId) return reply.code(200).send({ ignored: true });
    const payment = await prisma.payment.findUnique({ where: { providerChargeId: String(chargeId) } });
    if (!payment) return reply.code(200).send({ ignored: true });
    const status = await checkPayment(ctx, payment.id);
    return reply.code(200).send({ status });
  });
}
