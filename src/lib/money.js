const brl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });

/** Formata centavos como "R$ 12,34". */
export function formatBRL(cents) {
  return brl.format(cents / 100).replace(/ /g, ' ');
}

/** Converte "12,34", "12.34" ou 12.34 em centavos (inteiro). */
export function toCents(value) {
  if (typeof value === 'number') return Math.round(value * 100);
  const normalized = String(value).trim().replace(/[R$\s]/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.');
  const n = Number(normalized);
  if (!Number.isFinite(n)) throw new Error(`Valor inválido: ${value}`);
  return Math.round(n * 100);
}

/** Valor mínimo aceito pela Cora para emitir um Pix. */
export const PIX_MIN_CENTS = 500;
