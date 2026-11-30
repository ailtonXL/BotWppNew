import { createPrisma } from './db.js';
import { createMetaWhatsApp, createFakeWhatsApp } from './whatsapp/client.js';
import { createCoraProvider } from './payments/cora.js';
import { createFakePixProvider } from './payments/fake.js';
import { createInterpreter } from './ai/interpreter.js';
import { createTranscriber } from './ai/transcriber.js';

/** Cria as dependências da aplicação a partir da configuração. */
export function createContext(config, { logger, prisma } = {}) {
  const log = logger ?? console;
  return {
    config,
    logger: log,
    prisma: prisma ?? createPrisma(),
    whatsapp: config.whatsapp.provider === 'meta' ? createMetaWhatsApp(config.whatsapp, { logger: log }) : createFakeWhatsApp({ logger: log }),
    pix: config.pix.provider === 'cora' ? createCoraProvider(config.pix.cora, { logger: log }) : createFakePixProvider(),
    interpreter: createInterpreter(config.ai, { logger: log }),
    transcriber: createTranscriber(config.transcription),
  };
}
