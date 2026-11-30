import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Valida o cabeçalho X-Hub-Signature-256 enviado pela Meta:
 * "sha256=" + HMAC-SHA256(app secret, corpo bruto).
 */
export function isValidMetaSignature(rawBody, header, appSecret) {
  if (!header || !appSecret || !rawBody) return false;
  const [algo, received] = String(header).split('=');
  if (algo !== 'sha256' || !received) return false;
  const expected = createHmac('sha256', appSecret).update(rawBody).digest('hex');
  const a = Buffer.from(received, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function signMetaPayload(rawBody, appSecret) {
  return `sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
}
