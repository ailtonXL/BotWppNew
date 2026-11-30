import { formatBRL } from '../lib/money.js';
import { orderStatusLabel } from '../pdf/orderPdf.js';

/** Textos enviados pelo bot (centralizados para facilitar ajustes). */

export const MENU = [
  '*1* – Ver catálogo',
  '*2* – Ver carrinho',
  '*3* – Finalizar pedido',
  '*4* – Status do pedido',
].join('\n');

export const welcome = (name) =>
  `Olá${name ? `, ${name.split(' ')[0]}` : ''}! 👋 Sou o assistente de vendas.\n\nVocê pode escrever o que deseja (ex.: "2 refrigerantes e 1 pizza") ou enviar um áudio.\n\n${MENU}`;

export const help = () =>
  `Como posso ajudar:\n${MENU}\n\nPara adicionar: "2 coca" ou "P01 3".\nPara remover: "remover coca".\nPara cancelar: "cancelar".`;

export function catalogText(catalog) {
  const available = catalog.filter((p) => p.available > 0);
  if (!available.length) return 'No momento não há produtos disponíveis. 😕';
  const lines = available.map((p) => `*${p.code}* – ${p.name} – ${formatBRL(p.priceCents)}${p.description ? `\n   _${p.description}_` : ''}`);
  return `📋 *Catálogo*\n\n${lines.join('\n')}\n\nPara adicionar, envie a quantidade e o nome ou código. Ex.: "2 ${available[0].code}".`;
}

export function cartText({ lines, totalCents }) {
  if (!lines.length) return '🛒 Seu carrinho está vazio. Envie *1* para ver o catálogo.';
  const items = lines.map((l) => `• ${l.quantity}x ${l.name} – ${formatBRL(l.totalCents)}`);
  return `🛒 *Seu carrinho*\n\n${items.join('\n')}\n\n*Total: ${formatBRL(totalCents)}*\n\nEnvie mais itens, "remover <item>" ou *3* para finalizar.`;
}

export function summaryText({ lines, totalCents }) {
  const items = lines.map((l) => `• ${l.quantity}x ${l.name} (${formatBRL(l.unitPriceCents)}) = ${formatBRL(l.totalCents)}`);
  return `🧾 *Resumo do pedido*\n\n${items.join('\n')}\n\n*Total: ${formatBRL(totalCents)}*\nPagamento: Pix\n\nConfirma o pedido?`;
}

export const confirmButtons = [
  { id: 'confirmar', title: 'Confirmar' },
  { id: 'editar', title: 'Editar' },
  { id: 'cancelar', title: 'Cancelar' },
];

export const askDocument = () =>
  'Para emitir o Pix, preciso do seu *CPF ou CNPJ* (somente números). Ele é usado apenas na cobrança.';

export const pixText = (order, pixCopyPaste, expirationMinutes) =>
  `💠 *Pix do pedido nº ${order.number}* – ${formatBRL(order.totalCents)}\n\nCopie o código abaixo e cole no app do seu banco (Pix Copia e Cola). Ele vale por ${expirationMinutes} minutos.\n\nAssim que o pagamento for confirmado pelo banco, eu te aviso aqui. ✅`;

export const orderStatusText = (order) =>
  `📦 Pedido nº ${order.number} – ${formatBRL(order.totalCents)}\nSituação: *${orderStatusLabel(order.status)}*`;
