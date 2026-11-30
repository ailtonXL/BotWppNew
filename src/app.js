import Fastify from 'fastify';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { webhookRoutes } from './routes/webhooks.js';
import { adminRoutes } from './routes/admin.js';

const adminHtml = fileURLToPath(new URL('../public/admin.html', import.meta.url));

/**
 * Monta a aplicação Fastify. `ctx` reúne dependências (prisma, whatsapp, pix, ia...)
 * para facilitar testes com implementações falsas.
 */
export async function buildApp(ctx, { onIncoming } = {}) {
  const app = Fastify({
    loggerInstance: ctx.logger,
    bodyLimit: 1024 * 1024,
    trustProxy: true,
  });

  // Guarda o corpo bruto para validar a assinatura da Meta.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    req.rawBody = body;
    if (!body.length) return done(null, {});
    try {
      done(null, JSON.parse(body.toString('utf8')));
    } catch {
      const err = new Error('JSON inválido');
      err.statusCode = 400;
      done(err);
    }
  });

  app.get('/health', async () => {
    await ctx.prisma.$queryRaw`SELECT 1`;
    return { ok: true };
  });

  app.get('/', async (req, reply) => reply.redirect('/admin'));
  app.get('/admin', async (req, reply) => reply.type('text/html; charset=utf-8').send(await readFile(adminHtml, 'utf8')));

  await app.register(webhookRoutes, { ctx, onIncoming });
  await app.register(adminRoutes, { ctx, prefix: '/api/admin' });
  return app;
}
