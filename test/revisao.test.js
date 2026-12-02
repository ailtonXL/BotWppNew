import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { interpretByRules } from '../src/ai/rules.js';
import { createMetaWhatsApp } from '../src/whatsapp/client.js';
import { createTranscriber } from '../src/ai/transcriber.js';
import { createCoraProvider, buildInvoiceBody } from '../src/payments/cora.js';
import { createLogger } from '../src/logger.js';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

describe('interpretador: frases comuns', () => {
  const first = (t) => interpretByRules(t);

  it('saudação seguida de pedido não descarta o pedido', () => {
    expect(first('oi, quero 2 pizzas')).toMatchObject({ intent: 'add', items: [{ product: 'pizzas', quantity: 2 }] });
    expect(first('boa noite quero 3 refrigerantes')).toMatchObject({ intent: 'add', items: [{ product: 'refrigerantes', quantity: 3 }] });
    expect(first('oi tudo bem').intent).toBe('greeting');
    expect(first('Bom dia!').intent).toBe('greeting');
  });

  it('"cancela a coca" remove só o item', () => {
    expect(first('cancela a coca')).toMatchObject({ intent: 'remove', items: [{ product: 'coca' }] });
    for (const t of ['cancelar', 'cancela o pedido', 'quero cancelar meu pedido', 'cancelar tudo', 'nao quero mais']) {
      expect(first(t).intent, t).toBe('cancel');
    }
  });

  it('negações e perguntas não viram compra', () => {
    expect(first('não quero pizza').intent).toBe('unknown');
    expect(first('qual o horario de voces?').intent).toBe('unknown');
    expect(first('onde fica a loja').intent).toBe('unknown');
    expect(first('tem pizza?').intent).toBe('catalog');
    expect(first('quanto custa o suco?').intent).toBe('catalog');
    expect(first('pode me ver 2 pizzas?').intent).toBe('add');
  });

  it('número grande no fim faz parte do nome', () => {
    expect(first('coca 350').items).toEqual([{ product: 'coca 350', quantity: 1, explicitQuantity: false }]);
    expect(first('P01 3').items).toEqual([{ product: 'p01', quantity: 3, explicitQuantity: true }]);
  });

  it('entende dúzia', () => {
    expect(first('meia duzia de refrigerantes').items).toEqual([{ product: 'refrigerantes', quantity: 6, explicitQuantity: true }]);
    expect(first('uma dúzia de refrigerantes').items).toEqual([{ product: 'refrigerantes', quantity: 12, explicitQuantity: true }]);
    expect(first('2 duzias de ovos').items).toEqual([{ product: 'ovos', quantity: 24, explicitQuantity: true }]);
  });
});

const ok = (body = {}) => ({ ok: true, status: 200, json: async () => body, arrayBuffer: async () => new ArrayBuffer(1) });

describe('WhatsApp e transcrição', () => {
  const cfg = { token: 'T', phoneNumberId: '1', apiVersion: 'v23.0' };

  it('resumo longo é enviado inteiro antes dos botões', async () => {
    const sent = [];
    const wa = createMetaWhatsApp(cfg, { fetchImpl: async (url, init) => { sent.push(JSON.parse(init.body)); return ok(); } });
    const body = `${'x'.repeat(1500)}\nTotal: R$ 10,00`;
    await wa.sendButtons('55', body, [{ id: 'confirmar', title: 'Confirmar' }]);
    expect(sent[0].text.body).toContain('Total: R$ 10,00');
    expect(sent[1].interactive.body.text).toBe('Confirma o pedido?');
  });

  it('chamadas externas têm tempo limite', async () => {
    const signals = [];
    const fetchImpl = async (url, init) => { signals.push(init.signal); return ok({ url: 'https://m', text: 'a' }); };
    const wa = createMetaWhatsApp(cfg, { fetchImpl });
    await wa.sendText('55', 'x');
    await wa.downloadMedia('m1');
    await createTranscriber({ apiKey: 'k', model: 'm' }, { fetchImpl }).transcribe(Buffer.from('a'));
    expect(signals).toHaveLength(4);
    for (const s of signals) expect(s).toBeInstanceOf(AbortSignal);
  });
});

function https(handler, seen) {
  return (opts, cb) => {
    const req = new EventEmitter();
    req.write = () => {};
    req.end = () => {
      seen.push(`${opts.method} ${opts.path}`);
      const { status = 200, body = {} } = handler(opts, seen);
      const res = new EventEmitter();
      res.statusCode = status;
      cb(res);
      res.emit('data', Buffer.from(JSON.stringify(body)));
      res.emit('end');
    };
    return req;
  };
}

describe('Cora', () => {
  it('renova o token quando a API responde 401', async () => {
    const seen = [];
    let tokens = 0;
    const requestImpl = https((o) => {
      if (o.path === '/token') return { body: { access_token: `AT${++tokens}`, expires_in: 3600 } };
      return o.headers.Authorization === 'Bearer AT1' ? { status: 401 } : { body: { status: 'OPEN', total_amount: 1 } };
    }, seen);
    const cora = createCoraProvider({ env: 'stage', clientId: 'C', cert: 'c', key: 'k' }, { requestImpl });
    expect((await cora.getCharge('a')).status).toBe('PENDENTE');
    expect(tokens).toBe(2);
  });

  it('vencimento usa a data de São Paulo', () => {
    const body = buildInvoiceBody({
      order: { number: 1, totalCents: 1000, items: [] }, customer: {}, document: { number: '1', type: 'CPF' },
      expirationMinutes: 60, now: new Date('2026-12-03T01:00:00Z'),
    });
    expect(body.payment_terms.due_date).toBe('2026-12-02');
  });
});

describe('segredos', () => {
  it('não grava a query string (tokens) no log de requisições', async () => {
    let out = '';
    const stream = new Writable({ write(c, _e, cb) { out += c; cb(); } });
    const app = await buildApp({ logger: createLogger('info', stream), prisma: {}, whatsapp: {}, pix: {}, config: { adminToken: 'x'.repeat(20), whatsapp: {}, pix: { cora: { webhookToken: 'SEGREDO' } } } });
    await app.inject({ method: 'POST', url: '/webhook/cora?token=SEGREDO', payload: {} });
    await app.close();
    expect(out).toContain('/webhook/cora');
    expect(out).not.toContain('SEGREDO');
  });

  it('exige o segredo do webhook da Cora em produção', () => {
    const env = { NODE_ENV: 'production', DATABASE_URL: 'postgresql://x', ADMIN_TOKEN: 'a'.repeat(20), WHATSAPP_PROVIDER: 'meta', WHATSAPP_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: 'p', WHATSAPP_APP_SECRET: 's', PIX_PROVIDER: 'cora', CORA_CLIENT_ID: 'c', CORA_CERT: '-----BEGIN X', CORA_PRIVATE_KEY: '-----BEGIN Y' };
    expect(() => loadConfig(env)).toThrow(/CORA_WEBHOOK_TOKEN/);
    expect(() => loadConfig({ ...env, CORA_WEBHOOK_TOKEN: 'z' })).not.toThrow();
  });
});
