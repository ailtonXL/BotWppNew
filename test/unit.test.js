import { describe, it, expect } from 'vitest';
import { interpretByRules, extractItems } from '../src/ai/rules.js';
import { createInterpreter } from '../src/ai/interpreter.js';
import { matchProduct } from '../src/services/catalog.js';
import { parseDocument, isValidCPF, isValidCNPJ, maskDocument } from '../src/lib/document.js';
import { formatBRL, toCents } from '../src/lib/money.js';
import { isValidMetaSignature, signMetaPayload } from '../src/whatsapp/signature.js';
import { extractIncomingMessages } from '../src/whatsapp/payload.js';
import { buildInvoiceBody, mapCoraStatus } from '../src/payments/cora.js';
import { loadConfig } from '../src/config.js';
import { cartTotals } from '../src/services/cart.js';
import { renderOrderPdf } from '../src/pdf/orderPdf.js';

const catalog = [
  { id: '1', code: 'P01', name: 'Pizza Calabresa', aliases: ['pizza'], available: 5 },
  { id: '2', code: 'P02', name: 'Pizza Mussarela', aliases: [], available: 5 },
  { id: '3', code: 'B01', name: 'Refrigerante Lata', aliases: ['refri', 'coca'], available: 5 },
  { id: '4', code: 'B02', name: 'Suco Natural', aliases: [], available: 5 },
];

describe('interpretador por regras', () => {
  it('reconhece comandos do menu', () => {
    expect(interpretByRules('1').intent).toBe('catalog');
    expect(interpretByRules('Cardápio').intent).toBe('catalog');
    expect(interpretByRules('ver carrinho').intent).toBe('cart');
    expect(interpretByRules('Finalizar pedido').intent).toBe('checkout');
    expect(interpretByRules('SIM').intent).toBe('confirm');
    expect(interpretByRules('cancelar').intent).toBe('cancel');
    expect(interpretByRules('Bom dia!').intent).toBe('greeting');
    expect(interpretByRules('').intent).toBe('unknown');
  });

  it('extrai produtos e quantidades em linguagem natural', () => {
    expect(interpretByRules('Quero dois refrigerantes e uma pizza')).toEqual({
      intent: 'add',
      items: [
        { product: 'refrigerantes', quantity: 2, explicitQuantity: true },
        { product: 'pizza', quantity: 1, explicitQuantity: true },
      ],
    });
    expect(extractItems('3x P01, 2 coca')).toEqual([
      { product: 'p01', quantity: 3, explicitQuantity: true },
      { product: 'coca', quantity: 2, explicitQuantity: true },
    ]);
    expect(extractItems('P01 4')).toEqual([{ product: 'p01', quantity: 4, explicitQuantity: true }]);
  });

  it('remove com ou sem quantidade', () => {
    expect(interpretByRules('remover coca')).toEqual({ intent: 'remove', items: [{ product: 'coca', quantity: 1, explicitQuantity: false }] });
    expect(interpretByRules('tirar 2 coca').items[0]).toMatchObject({ quantity: 2, explicitQuantity: true });
  });

  it('sem chave de IA usa somente regras', async () => {
    const interpreter = createInterpreter({});
    expect(interpreter.enabled).toBe(false);
    expect(await interpreter.interpret('2 coca', catalog)).toMatchObject({ intent: 'add', source: 'rules' });
  });

  it('IA com erro cai de volta nas regras', async () => {
    const failing = { beta: { messages: { parse: async () => { throw new Error('rede'); } } } };
    const interpreter = createInterpreter({ model: 'x' }, { client: failing, logger: { warn() {} } });
    expect(await interpreter.interpret('quero 2 coca', catalog)).toMatchObject({ intent: 'add', source: 'rules' });
  });

  it('usa a saída estruturada da IA quando disponível', async () => {
    let request;
    const client = { beta: { messages: { parse: async (req) => {
      request = req;
      return { stop_reason: 'end_turn', parsed_output: { intent: 'add', items: [{ product: 'Pizza Calabresa', quantity: 2, quantity_mentioned: true }] } };
    } } } };
    const interpreter = createInterpreter({ model: 'claude-opus-5-5' }, { client });
    const out = await interpreter.interpret('me vê duas daquelas de calabresa', catalog);
    expect(out).toEqual({ intent: 'add', items: [{ product: 'Pizza Calabresa', quantity: 2, explicitQuantity: true }], source: 'ai' });
    expect(request.model).toBe('claude-opus-5-5');
    expect(request.messages[0].content).toContain('P01: Pizza Calabresa');
    // comandos simples não gastam chamadas de IA
    request = null;
    await interpreter.interpret('carrinho', catalog);
    expect(request).toBeNull();
  });
});

describe('busca de produtos', () => {
  it('por código, nome, apelido e plural', () => {
    expect(matchProduct('p01', catalog).product.code).toBe('P01');
    expect(matchProduct('refrigerantes', catalog).product.code).toBe('B01');
    expect(matchProduct('coca', catalog).product.code).toBe('B01');
    expect(matchProduct('calabresa', catalog).product.code).toBe('P01');
    expect(matchProduct('suco', catalog).product.code).toBe('B02');
  });
  it('não inventa produtos e sinaliza ambiguidade', () => {
    expect(matchProduct('hamburguer', catalog)).toBeNull();
    const amb = matchProduct('pizzas', [catalog[1], { ...catalog[0], aliases: [] }]);
    expect(amb.ambiguous?.length).toBe(2);
  });
});

describe('CPF/CNPJ', () => {
  it('valida dígitos verificadores', () => {
    expect(isValidCPF('529.982.247-25')).toBe(true);
    expect(isValidCPF('111.111.111-11')).toBe(false);
    expect(isValidCPF('529.982.247-26')).toBe(false);
    expect(isValidCNPJ('11.222.333/0001-81')).toBe(true);
    expect(isValidCNPJ('11.222.333/0001-80')).toBe(false);
    expect(parseDocument('52998224725')).toEqual({ type: 'CPF', number: '52998224725' });
    expect(parseDocument('11222333000181')).toEqual({ type: 'CNPJ', number: '11222333000181' });
    expect(maskDocument('52998224725')).toBe('***.982.247-**');
  });
});

describe('dinheiro', () => {
  it('formata e converte', () => {
    expect(formatBRL(123456)).toBe('R$ 1.234,56');
    expect(toCents('12,50')).toBe(1250);
    expect(toCents('1.234,56')).toBe(123456);
    expect(toCents(9.99)).toBe(999);
  });
  it('calcula totais do carrinho com o preço cadastrado', () => {
    const t = cartTotals({ items: [
      { productId: 'a', quantity: 2, product: { code: 'A', name: 'A', priceCents: 350, active: true } },
      { productId: 'b', quantity: 1, product: { code: 'B', name: 'B', priceCents: 1000, active: true } },
    ] });
    expect(t.subtotalCents).toBe(1700);
    expect(t.totalCents).toBe(1700);
  });
});

describe('webhook da Meta', () => {
  it('valida a assinatura HMAC', () => {
    const raw = Buffer.from('{"a":1}');
    const sig = signMetaPayload(raw, 'segredo');
    expect(isValidMetaSignature(raw, sig, 'segredo')).toBe(true);
    expect(isValidMetaSignature(raw, sig, 'outro')).toBe(false);
    expect(isValidMetaSignature(raw, 'sha256=abc', 'segredo')).toBe(false);
    expect(isValidMetaSignature(raw, undefined, 'segredo')).toBe(false);
  });

  it('extrai texto, áudio e botões e ignora status', () => {
    const body = {
      object: 'whatsapp_business_account',
      entry: [{ changes: [{ field: 'messages', value: {
        contacts: [{ wa_id: '5511', profile: { name: 'Ana' } }],
        messages: [
          { id: 'm1', from: '5511', type: 'text', text: { body: 'oi' } },
          { id: 'm2', from: '5511', type: 'audio', audio: { id: 'media1' } },
          { id: 'm3', from: '5511', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'confirmar', title: 'Confirmar' } } },
        ],
        statuses: [{ id: 'x', status: 'read' }],
      } }] }],
    };
    const msgs = extractIncomingMessages(body);
    expect(msgs.map((m) => [m.type, m.text, m.mediaId])).toEqual([
      ['text', 'oi', null],
      ['audio', null, 'media1'],
      ['text', 'confirmar', null],
    ]);
    expect(msgs[0].contactName).toBe('Ana');
    expect(extractIncomingMessages({ object: 'page' })).toEqual([]);
  });
});

describe('Cora', () => {
  it('monta a cobrança Pix a partir do pedido', () => {
    const body = buildInvoiceBody({
      order: { number: 42, totalCents: 5100, items: [{ quantity: 1, name: 'Pizza' }, { quantity: 1, name: 'Refri' }] },
      customer: { name: 'Ana' },
      document: { type: 'CPF', number: '52998224725' },
      expirationMinutes: 60,
      now: new Date('2026-01-10T12:00:00Z'),
    });
    expect(body).toEqual({
      code: 'PED-42',
      customer: { name: 'Ana', document: { identity: '52998224725', type: 'CPF' } },
      services: [{ name: 'Pedido 42', description: '1x Pizza, 1x Refri', amount: 5100 }],
      payment_terms: { due_date: '2026-01-10' },
      payment_forms: ['PIX'],
    });
  });
  it('mapeia status', () => {
    expect(mapCoraStatus('PAID')).toBe('PAGO');
    expect(mapCoraStatus('OPEN')).toBe('PENDENTE');
    expect(mapCoraStatus('CANCELLED')).toBe('CANCELADO');
  });
});

describe('configuração', () => {
  const base = { DATABASE_URL: 'postgresql://x', ADMIN_TOKEN: '1234567890123456' };
  it('carrega padrões seguros', () => {
    const c = loadConfig(base);
    expect(c.whatsapp.provider).toBe('fake');
    expect(c.pix.provider).toBe('fake');
  });
  it('exige credenciais reais em produção', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production' })).toThrow(/WHATSAPP_PROVIDER=meta/);
    expect(() => loadConfig({ ...base, WHATSAPP_PROVIDER: 'meta' })).toThrow(/WHATSAPP_TOKEN/);
    expect(() => loadConfig({ ...base, ADMIN_TOKEN: 'curto' })).toThrow(/ADMIN_TOKEN/);
  });
});

describe('PDF', () => {
  it('gera um PDF válido', async () => {
    const pdf = await renderOrderPdf({
      order: { number: 7, createdAt: new Date(), status: 'AGUARDANDO_PAGAMENTO', subtotalCents: 1200, totalCents: 1200,
        items: [{ name: 'Brownie', quantity: 1, unitPriceCents: 1200, totalCents: 1200 }] },
      branch: { name: 'Loja' },
      customer: { name: 'Ana' },
    });
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(1000);
  });
});
