import { z } from 'zod';

const message = z.object({
  id: z.string(),
  from: z.string(),
  timestamp: z.string().optional(),
  type: z.string(),
  text: z.object({ body: z.string() }).optional(),
  audio: z.object({ id: z.string(), mime_type: z.string().optional() }).optional(),
  button: z.object({ text: z.string().optional(), payload: z.string().optional() }).optional(),
  interactive: z
    .object({
      type: z.string(),
      button_reply: z.object({ id: z.string(), title: z.string() }).optional(),
      list_reply: z.object({ id: z.string(), title: z.string() }).optional(),
    })
    .optional(),
});

const webhook = z.object({
  object: z.string(),
  entry: z.array(
    z.object({
      changes: z.array(
        z.object({
          field: z.string(),
          value: z.object({
            contacts: z.array(z.object({ wa_id: z.string(), profile: z.object({ name: z.string() }).partial().optional() })).optional(),
            messages: z.array(message).optional(),
            statuses: z.array(z.any()).optional(),
          }).passthrough(),
        }),
      ),
    }),
  ),
});

/**
 * Converte o webhook da Meta em uma lista de mensagens recebidas normalizadas.
 * Atualizações de status (entregue/lido) são ignoradas.
 */
export function extractIncomingMessages(body) {
  const parsed = webhook.safeParse(body);
  if (!parsed.success || parsed.data.object !== 'whatsapp_business_account') return [];
  const out = [];
  for (const entry of parsed.data.entry) {
    for (const change of entry.changes) {
      if (change.field !== 'messages') continue;
      const names = new Map((change.value.contacts ?? []).map((c) => [c.wa_id, c.profile?.name]));
      for (const m of change.value.messages ?? []) {
        let text = null;
        let mediaId = null;
        let type = m.type;
        if (m.type === 'text') text = m.text?.body ?? '';
        else if (m.type === 'audio') mediaId = m.audio?.id ?? null;
        else if (m.type === 'button') text = m.button?.payload || m.button?.text || '';
        else if (m.type === 'interactive') {
          const reply = m.interactive?.button_reply ?? m.interactive?.list_reply;
          text = reply?.id || reply?.title || '';
          type = 'text';
        }
        out.push({ providerMessageId: m.id, phone: m.from, type, text, mediaId, contactName: names.get(m.from) ?? null });
      }
    }
  }
  return out;
}
