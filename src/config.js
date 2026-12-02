import 'dotenv/config';
import { readFileSync, existsSync } from 'node:fs';
import { z } from 'zod';

const optional = z.string().trim().optional().transform((v) => (v ? v : undefined));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  PUBLIC_URL: z.string().default('http://localhost:3000'),
  LOG_LEVEL: z.string().default('info'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL é obrigatório'),
  ADMIN_TOKEN: z.string().min(16, 'ADMIN_TOKEN precisa de ao menos 16 caracteres'),

  WHATSAPP_PROVIDER: z.enum(['meta', 'fake']).default('fake'),
  WHATSAPP_TOKEN: optional,
  WHATSAPP_PHONE_NUMBER_ID: optional,
  WHATSAPP_APP_SECRET: optional,
  WHATSAPP_VERIFY_TOKEN: z.string().default(''),
  WHATSAPP_API_VERSION: z.string().default('v23.0'),
  WHATSAPP_MANAGER_TEMPLATE: optional,
  WHATSAPP_TEMPLATE_LANGUAGE: z.string().default('pt_BR'),

  PIX_PROVIDER: z.enum(['cora', 'fake']).default('fake'),
  CORA_ENV: z.enum(['stage', 'production']).default('stage'),
  CORA_CLIENT_ID: optional,
  CORA_CERT: optional,
  CORA_PRIVATE_KEY: optional,
  CORA_WEBHOOK_TOKEN: optional,
  PIX_EXPIRATION_MINUTES: z.coerce.number().int().positive().default(60),

  ANTHROPIC_API_KEY: optional,
  ANTHROPIC_MODEL: z.string().default('claude-opus-5-5'),

  OPENAI_API_KEY: optional,
  TRANSCRIPTION_MODEL: z.string().default('gpt-4o-mini-transcribe'),

  WORKER_INTERVAL_MS: z.coerce.number().int().positive().default(2000),
  PAYMENT_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(30000),
});

/** Aceita o conteúdo PEM direto na variável ou um caminho para o arquivo. */
function pem(value) {
  if (!value) return undefined;
  if (value.includes('-----BEGIN')) return value.replace(/\\n/g, '\n');
  if (existsSync(value)) return readFileSync(value, 'utf8');
  throw new Error('Certificado/chave da Cora inválido: informe o PEM ou um caminho existente');
}

export function loadConfig(env = process.env) {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Configuração inválida:\n${issues}`);
  }
  const c = parsed.data;

  if (c.WHATSAPP_PROVIDER === 'meta') {
    for (const k of ['WHATSAPP_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_APP_SECRET']) {
      if (!c[k]) throw new Error(`${k} é obrigatório quando WHATSAPP_PROVIDER=meta`);
    }
  }
  if (c.PIX_PROVIDER === 'cora') {
    for (const k of ['CORA_CLIENT_ID', 'CORA_CERT', 'CORA_PRIVATE_KEY']) {
      if (!c[k]) throw new Error(`${k} é obrigatório quando PIX_PROVIDER=cora`);
    }
  }
  if (c.NODE_ENV === 'production') {
    if (c.WHATSAPP_PROVIDER === 'fake') throw new Error('Em produção use WHATSAPP_PROVIDER=meta');
    if (c.PIX_PROVIDER === 'fake') throw new Error('Em produção use PIX_PROVIDER=cora');
    if (!c.CORA_WEBHOOK_TOKEN) throw new Error('CORA_WEBHOOK_TOKEN é obrigatório em produção');
  }

  return {
    env: c.NODE_ENV,
    port: c.PORT,
    publicUrl: c.PUBLIC_URL.replace(/\/$/, ''),
    logLevel: c.LOG_LEVEL,
    adminToken: c.ADMIN_TOKEN,
    whatsapp: {
      provider: c.WHATSAPP_PROVIDER,
      token: c.WHATSAPP_TOKEN,
      phoneNumberId: c.WHATSAPP_PHONE_NUMBER_ID,
      appSecret: c.WHATSAPP_APP_SECRET,
      verifyToken: c.WHATSAPP_VERIFY_TOKEN,
      apiVersion: c.WHATSAPP_API_VERSION,
      managerTemplate: c.WHATSAPP_MANAGER_TEMPLATE,
      templateLanguage: c.WHATSAPP_TEMPLATE_LANGUAGE,
    },
    pix: {
      provider: c.PIX_PROVIDER,
      expirationMinutes: c.PIX_EXPIRATION_MINUTES,
      cora: {
        env: c.CORA_ENV,
        clientId: c.CORA_CLIENT_ID,
        cert: pem(c.CORA_CERT),
        key: pem(c.CORA_PRIVATE_KEY),
        webhookToken: c.CORA_WEBHOOK_TOKEN,
      },
    },
    ai: { apiKey: c.ANTHROPIC_API_KEY, model: c.ANTHROPIC_MODEL },
    transcription: { apiKey: c.OPENAI_API_KEY, model: c.TRANSCRIPTION_MODEL },
    worker: {
      intervalMs: c.WORKER_INTERVAL_MS,
      paymentPollMs: c.PAYMENT_POLL_INTERVAL_MS,
    },
  };
}
