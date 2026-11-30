/** Normaliza texto para comparação: minúsculas, sem acentos e pontuação. */
export function normalize(text) {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Mascara telefone para logs: 5511*****4321 */
export function maskPhone(phone) {
  const p = String(phone ?? '');
  if (p.length < 8) return '***';
  return `${p.slice(0, 4)}${'*'.repeat(p.length - 8)}${p.slice(-4)}`;
}

export function onlyPhoneDigits(phone) {
  return String(phone ?? '').replace(/\D/g, '');
}
