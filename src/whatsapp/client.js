/**
 * Cliente da WhatsApp Cloud API (Meta) e uma versão "fake" para desenvolvimento.
 * Todas as funções recebem o telefone em dígitos com DDI (ex.: 5511999998888).
 */

export class WhatsAppError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

const TIMEOUT_MS = 15_000;

export function createMetaWhatsApp({ token, phoneNumberId, apiVersion, managerTemplate, templateLanguage }, { fetchImpl = fetch, logger } = {}) {
  const base = `https://graph.facebook.com/${apiVersion}`;
  const auth = { Authorization: `Bearer ${token}` };

  async function call(path, init) {
    const res = await fetchImpl(`${base}${path}`, { signal: AbortSignal.timeout(TIMEOUT_MS), ...init, headers: { ...auth, ...(init?.headers ?? {}) } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new WhatsAppError(`Meta API ${res.status}: ${body?.error?.message ?? 'erro'}`, res.status, body);
    return body;
  }

  const send = (to, payload) =>
    call(`/${phoneNumberId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to, ...payload }),
    });

  return {
    provider: 'meta',
    async sendText(to, body) {
      // A API aceita até 4096 caracteres por mensagem de texto.
      for (let i = 0; i < body.length; i += 4000) {
        await send(to, { type: 'text', text: { body: body.slice(i, i + 4000), preview_url: false } });
      }
    },
    async sendButtons(to, body, buttons) {
      // O corpo com botões aceita 1024 caracteres: textos maiores vão antes, inteiros.
      if (body.length > 1024) {
        await this.sendText(to, body);
        body = 'Confirma o pedido?';
      }
      await send(to, {
        type: 'interactive',
        interactive: {
          type: 'button',
          body: { text: body },
          action: { buttons: buttons.slice(0, 3).map((b) => ({ type: 'reply', reply: { id: b.id, title: b.title.slice(0, 20) } })) },
        },
      });
    },
    async sendDocument(to, buffer, filename, caption) {
      const form = new FormData();
      form.append('messaging_product', 'whatsapp');
      form.append('type', 'application/pdf');
      form.append('file', new Blob([buffer], { type: 'application/pdf' }), filename);
      const media = await call(`/${phoneNumberId}/media`, { method: 'POST', body: form });
      await send(to, { type: 'document', document: { id: media.id, filename, caption } });
      return media.id;
    },
    /** Envia ao responsável: usa template aprovado (fora da janela de 24h) se configurado. */
    async sendManagerNotice(to, text, params) {
      if (managerTemplate) {
        await send(to, {
          type: 'template',
          template: {
            name: managerTemplate,
            language: { code: templateLanguage },
            components: [{ type: 'body', parameters: params.map((p) => ({ type: 'text', text: String(p) })) }],
          },
        });
      } else {
        await this.sendText(to, text);
      }
    },
    async downloadMedia(mediaId) {
      const info = await call(`/${mediaId}`, { method: 'GET' });
      const res = await fetchImpl(info.url, { headers: auth, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) throw new WhatsAppError(`Falha ao baixar mídia: ${res.status}`, res.status);
      return { buffer: Buffer.from(await res.arrayBuffer()), mimeType: info.mime_type ?? 'audio/ogg' };
    },
    async markAsRead(messageId) {
      try {
        await call(`/${phoneNumberId}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ messaging_product: 'whatsapp', status: 'read', message_id: messageId }),
        });
      } catch (err) {
        logger?.warn({ err: err.message }, 'não foi possível marcar como lida');
      }
    },
  };
}

/** Implementação em memória: guarda as mensagens enviadas (usada no simulador e nos testes). */
export function createFakeWhatsApp({ logger } = {}) {
  const outbox = [];
  const push = (to, msg) => {
    outbox.push({ to, at: new Date().toISOString(), ...msg });
    logger?.info({ to: to.slice(-4), type: msg.type }, '[whatsapp-fake] mensagem enviada');
  };
  return {
    provider: 'fake',
    outbox,
    async sendText(to, body) { push(to, { type: 'text', body }); },
    async sendButtons(to, body, buttons) { push(to, { type: 'buttons', body, buttons }); },
    async sendDocument(to, buffer, filename, caption) {
      push(to, { type: 'document', filename, caption, size: buffer.length });
      return `fake-media-${outbox.length}`;
    },
    async sendManagerNotice(to, text) { push(to, { type: 'text', body: text, manager: true }); },
    async downloadMedia() { return { buffer: Buffer.alloc(0), mimeType: 'audio/ogg' }; },
    async markAsRead() {},
    /** Retorna e limpa as mensagens enviadas para um telefone. */
    drain(to) {
      const mine = outbox.filter((m) => m.to === to);
      for (const m of mine) outbox.splice(outbox.indexOf(m), 1);
      return mine;
    },
  };
}
