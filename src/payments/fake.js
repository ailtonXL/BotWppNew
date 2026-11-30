import { randomUUID } from 'node:crypto';

/** Provedor Pix simulado: as cobranças ficam em memória e podem ser pagas pelo painel. */
export function createFakePixProvider() {
  const charges = new Map();
  const byKey = new Map();
  return {
    name: 'fake',
    charges,
    async createCharge({ order, idempotencyKey }) {
      if (byKey.has(idempotencyKey)) return { ...charges.get(byKey.get(idempotencyKey)) };
      const chargeId = `fake_${randomUUID()}`;
      const charge = {
        chargeId,
        status: 'PENDENTE',
        amountCents: order.totalCents,
        paidCents: 0,
        pixCopyPaste: `00020126580014BR.GOV.BCB.PIX0136${chargeId.slice(5, 41)}5204000053039865802BR5913BOTWPP TESTE6009SAO PAULO62070503***6304ABCD`,
      };
      charges.set(chargeId, charge);
      byKey.set(idempotencyKey, chargeId);
      return { ...charge };
    },
    async getCharge(chargeId) {
      const c = charges.get(chargeId);
      if (!c) throw new Error('Cobrança simulada não encontrada');
      return { status: c.status, paidCents: c.paidCents, amountCents: c.amountCents };
    },
    async cancelCharge(chargeId) {
      const c = charges.get(chargeId);
      if (c && c.status === 'PENDENTE') c.status = 'CANCELADO';
    },
    /** Usado pelo simulador/testes para marcar a cobrança como paga. */
    markPaid(chargeId, paidCents) {
      const c = charges.get(chargeId);
      if (!c) throw new Error('Cobrança simulada não encontrada');
      c.status = 'PAGO';
      c.paidCents = paidCents ?? c.amountCents;
    },
  };
}
