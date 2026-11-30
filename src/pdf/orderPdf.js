import PDFDocument from 'pdfkit';
import { formatBRL } from '../lib/money.js';

const STATUS_LABEL = {
  RASCUNHO: 'Rascunho',
  AGUARDANDO_PAGAMENTO: 'Aguardando pagamento',
  PAGO: 'Pago',
  EM_PROCESSAMENTO: 'Em processamento',
  CONCLUIDO: 'Concluído',
  CANCELADO: 'Cancelado',
  FALHA_PAGAMENTO: 'Falha no pagamento',
};

export const orderStatusLabel = (s) => STATUS_LABEL[s] ?? s;

/**
 * Gera o PDF de resumo do pedido. Não é comprovante bancário de pagamento.
 * @returns {Promise<Buffer>}
 */
export function renderOrderPdf({ order, branch, customer, paymentStatus }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50, info: { Title: `Pedido ${order.number}` } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const created = new Date(order.createdAt).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });

    doc.fontSize(18).font('Helvetica-Bold').text(branch?.legalName || branch?.name || 'Loja');
    if (branch?.document) doc.fontSize(9).font('Helvetica').text(`CNPJ/CPF: ${branch.document}`);
    doc.moveDown();
    doc.fontSize(14).font('Helvetica-Bold').text(`Pedido nº ${order.number}`);
    doc.fontSize(10).font('Helvetica');
    doc.text(`Data e hora: ${created}`);
    doc.text(`Cliente: ${customer?.name || 'Cliente WhatsApp'}`);
    doc.text(`Status do pedido: ${orderStatusLabel(order.status)}`);
    doc.text(`Status do pagamento: ${paymentStatus ?? 'Pendente'}`);
    doc.moveDown();

    const cols = { item: 50, qty: 320, unit: 380, total: 470 };
    const header = doc.y;
    doc.font('Helvetica-Bold');
    doc.text('Produto', cols.item, header);
    doc.text('Qtd', cols.qty, header);
    doc.text('Unitário', cols.unit, header);
    doc.text('Total', cols.total, header);
    doc.moveTo(50, doc.y + 4).lineTo(545, doc.y + 4).stroke();
    doc.moveDown(0.6);
    doc.font('Helvetica');
    for (const item of order.items) {
      const y = doc.y;
      doc.text(item.name, cols.item, y, { width: 260 });
      const afterName = doc.y;
      doc.text(String(item.quantity), cols.qty, y);
      doc.text(formatBRL(item.unitPriceCents), cols.unit, y);
      doc.text(formatBRL(item.totalCents), cols.total, y);
      doc.y = Math.max(afterName, doc.y) + 4;
    }
    doc.moveTo(50, doc.y).lineTo(545, doc.y).stroke();
    doc.moveDown(0.6);
    doc.text(`Subtotal: ${formatBRL(order.subtotalCents)}`, cols.unit - 40, doc.y, { align: 'right', width: 545 - cols.unit + 40 });
    doc.font('Helvetica-Bold').fontSize(12);
    doc.text(`Total: ${formatBRL(order.totalCents)}`, cols.unit - 40, doc.y, { align: 'right', width: 545 - cols.unit + 40 });
    doc.moveDown(2);
    doc.font('Helvetica').fontSize(8).fillColor('#555');
    doc.text('Este documento é um resumo do pedido e não substitui o comprovante bancário de pagamento.', 50, doc.y, { width: 495 });
    doc.end();
  });
}
