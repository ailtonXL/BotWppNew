import { normalize } from '../lib/text.js';

export class DomainError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

/** Filial padrão (primeira cadastrada). O bot atende uma filial por número. */
export async function getDefaultBranch(prisma) {
  const branch = await prisma.branch.findFirst({ orderBy: { createdAt: 'asc' }, include: { warehouse: true } });
  if (!branch || !branch.warehouse) throw new DomainError('NO_BRANCH', 'Nenhuma filial com depósito cadastrada');
  return branch;
}

/** Produtos ativos com a quantidade disponível (estoque - reservado) no depósito. */
export async function listCatalog(prisma, warehouseId) {
  const products = await prisma.product.findMany({
    where: { active: true },
    orderBy: { code: 'asc' },
    include: { stock: { where: { warehouseId } } },
  });
  return products.map((p) => {
    const s = p.stock[0];
    return {
      id: p.id,
      code: p.code,
      name: p.name,
      description: p.description,
      priceCents: p.priceCents,
      aliases: p.aliases,
      available: s ? Math.max(s.quantity - s.reserved, 0) : 0,
    };
  });
}

const singular = (w) => (w.length > 3 ? w.replace(/(oes|aes)$/, 'ao').replace(/(ns)$/, 'm').replace(/(es|s)$/, '') : w);
const tokens = (s) => normalize(s).split(' ').filter((t) => t.length > 1).map(singular);

/**
 * Encontra o produto do catálogo que corresponde ao texto do cliente.
 * Retorna { product } | { ambiguous: [...] } | null.
 */
export function matchProduct(query, catalog) {
  const q = normalize(query);
  if (!q) return null;
  const byCode = catalog.find((p) => normalize(p.code) === q);
  if (byCode) return { product: byCode };

  const qTokens = tokens(q);
  if (!qTokens.length) return null;
  const scored = catalog
    .map((p) => {
      const names = [p.name, ...(p.aliases ?? [])];
      let best = 0;
      for (const name of names) {
        const n = normalize(name);
        if (n === q || singular(n) === qTokens.join(' ')) return { p, score: 100 };
        const nTokens = tokens(name);
        const hits = qTokens.filter((t) => nTokens.some((nt) => nt === t || (t.length >= 4 && (nt.startsWith(t) || t.startsWith(nt))))).length;
        if (hits) best = Math.max(best, (hits / qTokens.length) * 60 + (hits / nTokens.length) * 30);
      }
      return { p, score: best };
    })
    .filter((s) => s.score >= 45)
    .sort((a, b) => b.score - a.score);

  if (!scored.length) return null;
  if (scored.length > 1 && scored[0].score - scored[1].score < 10) {
    return { ambiguous: scored.slice(0, 4).map((s) => s.p) };
  }
  return { product: scored[0].p };
}
