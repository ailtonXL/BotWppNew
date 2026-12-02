import { request } from 'node:https';
import { randomUUID } from 'node:crypto';

/**
 * Provedor Pix da Cora (Integração Direta, autenticação mTLS + client_credentials).
 *
 * Endpoints usados (documentação: developers.cora.com.br):
 *   POST   /token                 -> access_token (grant_type=client_credentials)
 *   POST   /v2/invoices/          -> cria a cobrança com payment_forms ["PIX"] (cabeçalho Idempotency-Key)
 *   GET    /v2/invoices/{id}      -> consulta status e valor pago
 *   DELETE /v2/invoices/{id}      -> cancela a cobrança em aberto
 *
 * IMPORTANTE: valide estes contratos no ambiente "stage" da Cora antes de ir para produção.
 */

const HOSTS = {
  stage: 'matls-clients.api.stage.cora.com.br',
  production: 'matls-clients.api.cora.com.br',
};

export class CoraError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

const STATUS_MAP = {
  OPEN: 'PENDENTE',
  LATE: 'PENDENTE',
  IN_PAYMENT: 'PENDENTE',
  DRAFT: 'PENDENTE',
  PAID: 'PAGO',
  CANCELLED: 'CANCELADO',
};

export function mapCoraStatus(status) {
  return STATUS_MAP[String(status ?? '').toUpperCase()] ?? 'PENDENTE';
}

/** Monta o corpo da cobrança a partir do pedido (exportado para testes). */
export function buildInvoiceBody({ order, customer, document, expirationMinutes, now = new Date() }) {
  const due = new Date(now.getTime() + Math.max(expirationMinutes, 1) * 60_000);
  return {
    code: `PED-${order.number}`,
    customer: {
      name: (customer.name || 'Cliente WhatsApp').slice(0, 60),
      document: { identity: document.number, type: document.type },
    },
    services: [
      {
        name: `Pedido ${order.number}`,
        description: order.items.map((i) => `${i.quantity}x ${i.name}`).join(', ').slice(0, 100),
        amount: order.totalCents,
      },
    ],
    // A Cora aceita só a data; a validade em minutos é aplicada pelo bot (cancelamento).
    payment_terms: { due_date: due.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }) },
    payment_forms: ['PIX'],
  };
}

export function createCoraProvider({ env, clientId, cert, key }, { logger, requestImpl = request } = {}) {
  const host = HOSTS[env];
  let token = null;
  let tokenExpiresAt = 0;

  function httpCall(method, path, { body, form, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const payload = form ? new URLSearchParams(form).toString() : body ? JSON.stringify(body) : undefined;
      const req = requestImpl(
        {
          host,
          path,
          method,
          cert,
          key,
          headers: {
            Accept: 'application/json',
            ...(payload ? { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
            ...headers,
          },
          timeout: 15_000,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json = {};
            try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
            if (res.statusCode >= 200 && res.statusCode < 300) resolve(json);
            else reject(new CoraError(`Cora ${method} ${path} -> ${res.statusCode}`, res.statusCode, json));
          });
        },
      );
      req.on('timeout', () => req.destroy(new CoraError('Tempo esgotado na API Cora', 504)));
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async function getToken() {
    if (token && Date.now() < tokenExpiresAt - 30_000) return token;
    const res = await httpCall('POST', '/token', { form: { grant_type: 'client_credentials', client_id: clientId } });
    token = res.access_token;
    tokenExpiresAt = Date.now() + (Number(res.expires_in) || 3600) * 1000;
    return token;
  }

  async function authed(method, path, opts = {}, retried = false) {
    const t = await getToken();
    try {
      return await httpCall(method, path, { ...opts, headers: { ...(opts.headers ?? {}), Authorization: `Bearer ${t}` } });
    } catch (err) {
      if (err.status !== 401 || retried) throw err;
      token = null; // token revogado antes do prazo: pede outro e repete uma vez
      return authed(method, path, opts, true);
    }
  }

  return {
    name: 'cora',
    async createCharge({ order, customer, document, idempotencyKey, expirationMinutes }) {
      const body = buildInvoiceBody({ order, customer, document, expirationMinutes });
      const res = await authed('POST', '/v2/invoices/', { body, headers: { 'Idempotency-Key': idempotencyKey || randomUUID() } });
      const emv = res?.pix?.emv ?? res?.payment_options?.pix?.emv ?? null;
      if (!res?.id || !emv) {
        logger?.error({ keys: Object.keys(res ?? {}) }, 'resposta da Cora sem id ou Pix copia e cola');
        throw new CoraError('Cobrança criada sem Pix copia e cola', 502, res);
      }
      return { chargeId: res.id, pixCopyPaste: emv, status: mapCoraStatus(res.status) };
    },
    async getCharge(chargeId) {
      const res = await authed('GET', `/v2/invoices/${encodeURIComponent(chargeId)}`);
      const paidCents = Number(res.total_paid ?? res.paid_amount ?? (mapCoraStatus(res.status) === 'PAGO' ? res.total_amount : 0)) || 0;
      return { status: mapCoraStatus(res.status), paidCents, amountCents: Number(res.total_amount) || null };
    },
    async cancelCharge(chargeId) {
      await authed('DELETE', `/v2/invoices/${encodeURIComponent(chargeId)}`);
    },
  };
}
