import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { createContext } from './context.js';
import { buildApp } from './app.js';
import { startWorker } from './worker.js';

const config = loadConfig();
const logger = createLogger(config.logLevel);
const ctx = createContext(config, { logger });

let worker;
const app = await buildApp(ctx, { onIncoming: () => setImmediate(() => worker?.tick()) });
worker = startWorker(ctx);

await app.listen({ port: config.port, host: '0.0.0.0' });
logger.info(
  { whatsapp: config.whatsapp.provider, pix: config.pix.provider, ai: ctx.interpreter.enabled, audio: ctx.transcriber.enabled },
  `BotWpp no ar em ${config.publicUrl} (painel: ${config.publicUrl}/admin)`,
);

async function shutdown(signal) {
  logger.info(`${signal} recebido, encerrando...`);
  await worker.stop();
  await app.close();
  await ctx.prisma.$disconnect();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
