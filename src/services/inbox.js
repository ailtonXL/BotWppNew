import { Prisma } from '@prisma/client';
import { handleMessage } from './conversation.js';
import { maskPhone } from '../lib/text.js';

const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 5_000;

/**
 * Registra mensagens recebidas. O ID da Meta é único, então webhooks reenviados
 * são ignorados (idempotência). Retorna quantas mensagens novas foram gravadas.
 */
export async function recordIncoming(prisma, messages) {
  let created = 0;
  for (const m of messages) {
    try {
      await prisma.messageEvent.create({
        data: {
          providerMessageId: m.providerMessageId,
          direction: 'IN',
          phone: m.phone,
          type: m.type,
          text: m.text,
          mediaId: m.mediaId,
          contactName: m.contactName,
        },
      });
      created++;
    } catch (err) {
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
    }
  }
  return created;
}

/** Pega o próximo evento pendente, travando a linha para não haver processamento duplo. */
async function claimNext(prisma) {
  // Um evento aguardando nova tentativa segura os posteriores do mesmo telefone (ordem da conversa).
  const rows = await prisma.$queryRaw`
    UPDATE message_events SET status = 'PROCESSING', attempts = attempts + 1, claimed_at = (now() AT TIME ZONE 'UTC')
    WHERE id = (
      SELECT e.id FROM message_events e
      WHERE e.status = 'PENDING'
        AND (e.next_attempt_at IS NULL OR e.next_attempt_at <= (now() AT TIME ZONE 'UTC'))
        AND NOT EXISTS (
          SELECT 1 FROM message_events p WHERE p.phone = e.phone AND (
            p.status = 'PROCESSING'
            OR (p.status = 'PENDING' AND p.created_at < e.created_at AND p.next_attempt_at > (now() AT TIME ZONE 'UTC'))
          )
        )
      ORDER BY e.created_at ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    RETURNING id, provider_message_id AS "providerMessageId", phone, type, text, media_id AS "mediaId",
              contact_name AS "contactName", attempts`;
  return rows[0] ?? null;
}

export async function processEvent(ctx, event) {
  const { whatsapp, transcriber, prisma } = ctx;
  let text = event.text;

  if (event.type === 'audio') {
    if (!transcriber.enabled || !event.mediaId) {
      await whatsapp.sendText(event.phone, 'Recebi seu áudio, mas no momento só consigo ler mensagens de texto. Pode escrever o pedido? 🙏');
      return;
    }
    const media = await whatsapp.downloadMedia(event.mediaId);
    text = await transcriber.transcribe(media.buffer, media.mimeType);
    await prisma.messageEvent.update({ where: { id: event.id }, data: { text } });
    if (!text) {
      await whatsapp.sendText(event.phone, 'Não consegui entender o áudio. Pode repetir ou escrever? 🙏');
      return;
    }
    await whatsapp.sendText(event.phone, `🎙️ Entendi: "${text}"`);
  } else if (event.type !== 'text') {
    await whatsapp.sendText(event.phone, 'Por enquanto consigo entender apenas mensagens de texto e áudio. 🙂');
    return;
  }

  await handleMessage(ctx, { phone: event.phone, text: text ?? '', contactName: event.contactName, eventId: event.providerMessageId });
}

/** Processa os eventos pendentes até esvaziar a fila (ou atingir o limite). */
export async function drainInbox(ctx, limit = 50) {
  const { prisma, logger, whatsapp } = ctx;
  let processed = 0;
  for (; processed < limit; processed++) {
    const event = await claimNext(prisma);
    if (!event) break;
    if (event.providerMessageId && !event.providerMessageId.startsWith('sim-')) await whatsapp.markAsRead(event.providerMessageId);
    try {
      await processEvent(ctx, event);
      await prisma.messageEvent.update({ where: { id: event.id }, data: { status: 'PROCESSED', processedAt: new Date(), error: null } });
    } catch (err) {
      const failed = event.attempts >= MAX_ATTEMPTS;
      logger.error({ phone: maskPhone(event.phone), attempts: event.attempts, err: err.message }, 'erro ao processar mensagem');
      await prisma.messageEvent.update({
        where: { id: event.id },
        data: {
          status: failed ? 'FAILED' : 'PENDING',
          error: String(err.message).slice(0, 500),
          nextAttemptAt: failed ? null : new Date(Date.now() + event.attempts * RETRY_DELAY_MS),
        },
      });
      if (failed) {
        await whatsapp.sendText(event.phone, 'Desculpe, tive um problema para processar sua mensagem. Tente novamente em instantes. 🙏').catch(() => {});
      }
    }
  }
  return processed;
}

/** Eventos presos em PROCESSING (ex.: servidor reiniciou no meio) voltam para a fila. */
export async function requeueStale(prisma, olderThanMs = 5 * 60_000) {
  const cutoff = new Date(Date.now() - olderThanMs);
  const stale = { status: 'PROCESSING', OR: [{ claimedAt: null }, { claimedAt: { lt: cutoff } }] };
  // Quem já esgotou as tentativas (ex.: derruba o processo) não volta para a fila.
  await prisma.messageEvent.updateMany({ where: { ...stale, attempts: { gte: MAX_ATTEMPTS } }, data: { status: 'FAILED' } });
  const res = await prisma.messageEvent.updateMany({ where: stale, data: { status: 'PENDING' } });
  return res.count;
}
