import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { createMetaWhatsApp } from '../src/whatsapp/client.js';
import { createCoraProvider } from '../src/payments/cora.js';
import { createTranscriber } from '../src/ai/transcriber.js';

const json = (body, status = 200) => ({ ok: status < 300, status, json: async () => body, arrayBuffer: async () => new ArrayBuffer(4) });

describe('cliente WhatsApp Cloud API', () => {
  const cfg = { token: 'TOKEN', phoneNumberId: '123', apiVersion: 'v23.0' };

  it('envia texto, documento e template no formato da Meta', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return url.endsWith('/media') ? json({ id: 'MEDIA1' }) : json({ messages: [{ id: 'x' }] });
    };
    const wa = createMetaWhatsApp({ ...cfg, managerTemplate: 'pedido_pago', templateLanguage: 'pt_BR' }, { fetchImpl });
    await wa.sendText('5511', 'olá');
    await wa.sendDocument('5511', Buffer.from('%PDF'), 'pedido-1.pdf', 'Resumo');
    await wa.sendManagerNotice('5599', 'texto', [1, 'R$ 10,00', '5511']);

    expect(calls[0].url).toBe('https://graph.facebook.com/v23.0/123/messages');
    expect(calls[0].init.headers.Authorization).toBe('Bearer TOKEN');
    expect(JSON.parse(calls[0].init.body)).toMatchObject({ messaging_product: 'whatsapp', to: '5511', type: 'text', text: { body: 'olá' } });
    expect(calls[1].url).toBe('https://graph.facebook.com/v23.0/123/media');
    expect(JSON.parse(calls[2].init.body)).toMatchObject({ type: 'document', document: { id: 'MEDIA1', filename: 'pedido-1.pdf' } });
    expect(JSON.parse(calls[3].init.body)).toMatchObject({
      type: 'template',
      template: { name: 'pedido_pago', language: { code: 'pt_BR' }, components: [{ type: 'body', parameters: [{ type: 'text', text: '1' }, { type: 'text', text: 'R$ 10,00' }, { type: 'text', text: '5511' }] }] },
    });
  });

  it('propaga erros da API', async () => {
    const wa = createMetaWhatsApp(cfg, { fetchImpl: async () => json({ error: { message: 'Invalid token' } }, 401) });
    await expect(wa.sendText('5511', 'x')).rejects.toThrow(/401: Invalid token/);
  });
});

/** Simula node:https.request para a Cora. */
function fakeHttps(routes, seen) {
  return (opts, cb) => {
    const req = new EventEmitter();
    let body = '';
    req.write = (c) => { body += c; };
    req.end = () => {
      seen.push({ ...opts, body });
      const route = routes[`${opts.method} ${opts.path}`];
      const res = new EventEmitter();
      res.statusCode = route ? route.status ?? 200 : 404;
      cb(res);
      res.emit('data', Buffer.from(JSON.stringify(route?.body ?? {})));
      res.emit('end');
    };
    return req;
  };
}

describe('provedor Cora', () => {
  const order = { number: 9, totalCents: 2500, items: [{ quantity: 1, name: 'Pizza' }] };

  it('autentica com mTLS, cria cobrança idempotente e consulta status', async () => {
    const seen = [];
    const requestImpl = fakeHttps({
      'POST /token': { body: { access_token: 'AT', expires_in: 3600 } },
      'POST /v2/invoices/': { body: { id: 'inv_1', status: 'OPEN', pix: { emv: '000201PIX' } } },
      'GET /v2/invoices/inv_1': { body: { id: 'inv_1', status: 'PAID', total_amount: 2500, total_paid: 2500 } },
      'DELETE /v2/invoices/inv_1': { body: {} },
    }, seen);
    const cora = createCoraProvider({ env: 'stage', clientId: 'CID', cert: 'CERT', key: 'KEY' }, { requestImpl });

    const charge = await cora.createCharge({ order, customer: { name: 'Ana' }, document: { type: 'CPF', number: '52998224725' }, idempotencyKey: 'order-1', expirationMinutes: 60 });
    expect(charge).toEqual({ chargeId: 'inv_1', pixCopyPaste: '000201PIX', status: 'PENDENTE' });
    expect(await cora.getCharge('inv_1')).toEqual({ status: 'PAGO', paidCents: 2500, amountCents: 2500 });
    await cora.cancelCharge('inv_1');

    expect(seen[0]).toMatchObject({ host: 'matls-clients.api.stage.cora.com.br', path: '/token', cert: 'CERT', key: 'KEY' });
    expect(seen[0].body).toBe('grant_type=client_credentials&client_id=CID');
    expect(seen[1].headers).toMatchObject({ Authorization: 'Bearer AT', 'Idempotency-Key': 'order-1' });
    expect(JSON.parse(seen[1].body).payment_forms).toEqual(['PIX']);
    // token reaproveitado
    expect(seen.filter((s) => s.path === '/token')).toHaveLength(1);
  });

  it('falha se a Cora não devolver o Pix copia e cola', async () => {
    const requestImpl = fakeHttps({
      'POST /token': { body: { access_token: 'AT' } },
      'POST /v2/invoices/': { body: { id: 'inv_2', status: 'OPEN' } },
    }, []);
    const cora = createCoraProvider({ env: 'production', clientId: 'C', cert: 'c', key: 'k' }, { requestImpl, logger: { error() {} } });
    await expect(cora.createCharge({ order, customer: {}, document: { type: 'CPF', number: '1' }, idempotencyKey: 'k', expirationMinutes: 5 })).rejects.toThrow(/copia e cola/);
  });
});

describe('transcrição', () => {
  it('envia o áudio e devolve o texto', async () => {
    let sent;
    const t = createTranscriber({ apiKey: 'sk', model: 'gpt-4o-mini-transcribe' }, { fetchImpl: async (url, init) => { sent = { url, init }; return json({ text: ' dois refrigerantes ' }); } });
    expect(await t.transcribe(Buffer.from('ogg'), 'audio/ogg; codecs=opus')).toBe('dois refrigerantes');
    expect(sent.url).toBe('https://api.openai.com/v1/audio/transcriptions');
    expect(sent.init.body.get('model')).toBe('gpt-4o-mini-transcribe');
  });
  it('desligada sem chave', async () => {
    expect(createTranscriber({}).enabled).toBe(false);
  });
});
