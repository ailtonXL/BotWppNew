import { normalize } from '../lib/text.js';

/**
 * Interpretador por regras (sem custo, sempre disponível).
 * Retorna { intent, items: [{ product, quantity, explicitQuantity }] }.
 */

const NUMBER_WORDS = {
  um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7, oito: 8, nove: 9, dez: 10,
  onze: 11, doze: 12, meia: 6, 'meia duzia': 6, duzia: 12,
};

const STOPWORDS = new Set(['de', 'do', 'da', 'dos', 'das', 'o', 'a', 'os', 'as', 'um', 'uma', 'por', 'favor', 'pfv', 'pf', 'me', 'manda', 'mais', 'unidade', 'unidades', 'un', 'x']);

const INTENT_PATTERNS = [
  ['confirm', /^(confirmar|confirmo|confirma|sim|s|ok|pode confirmar|fechado|isso)$/],
  ['edit', /^(editar|alterar|mudar|corrigir)( pedido| carrinho)?$/],
  ['cancel', /^(cancelar|cancela|cancelar pedido|desistir|nao quero mais)$/],
  ['catalog', /^(1|menu|catalogo|cardapio|produtos|ver catalogo|ver produtos|ver cardapio|lista|o que tem|oque tem)$/],
  ['cart', /^(2|carrinho|ver carrinho|meu carrinho|meu pedido atual)$/],
  ['checkout', /^(3|finalizar|fechar|fechar pedido|finalizar pedido|concluir|checkout|e so isso|so isso|pagar)$/],
  ['status', /^(4|status|meu pedido|meus pedidos|acompanhar|situacao|pedido)$/],
  ['help', /^(ajuda|help|opcoes|0)$/],
  ['greeting', /^(oi|ola|bom dia|boa tarde|boa noite|eai|e ai|opa|hey|hello)( .*)?$/],
];

const LEADING_VERBS = /^(quero|queria|gostaria de|adicionar|adiciona|add|coloca|colocar|incluir|inclui|manda|me ve|me da|pode ser|vou querer|remover|remove|tirar|tira|retirar|excluir)\s+/;

function parseQuantity(token) {
  if (/^\d+$/.test(token)) return Number(token);
  return NUMBER_WORDS[token] ?? null;
}

/** Quebra "2 cocas e uma pizza, 3x P01" em [{ product, quantity }]. */
export function extractItems(text) {
  const parts = String(text ?? '')
    .split(/[,;+\n]/)
    .map((chunk) => normalize(chunk))
    .map((chunk, i) => (i === 0 ? chunk.replace(LEADING_VERBS, '') : chunk))
    .flatMap((chunk) => chunk.replace(/(\d+)\s*x\b/g, '$1 ').split(/\s+(?:e|mais)\s+/))
    .map((chunk) => chunk.trim())
    .filter(Boolean);
  const items = [];
  for (const part of parts) {
    const tokens = part.split(' ').filter(Boolean);
    if (!tokens.length) continue;
    let quantity = 1;
    let explicitQuantity = false;
    let nameTokens = tokens;
    const first = parseQuantity(tokens[0]);
    const last = parseQuantity(tokens[tokens.length - 1]);
    if (first !== null && tokens.length > 1) {
      quantity = first;
      explicitQuantity = true;
      nameTokens = tokens.slice(1);
    } else if (last !== null && tokens.length > 1 && /^\d+$/.test(tokens[tokens.length - 1])) {
      quantity = last;
      explicitQuantity = true;
      nameTokens = tokens.slice(0, -1);
    }
    const product = nameTokens.filter((t) => !STOPWORDS.has(t)).join(' ').trim();
    if (product && quantity > 0) items.push({ product, quantity, explicitQuantity });
  }
  return items;
}

export function interpretByRules(text) {
  const n = normalize(text);
  if (!n) return { intent: 'unknown', items: [] };
  for (const [intent, re] of INTENT_PATTERNS) {
    if (re.test(n)) return { intent, items: [] };
  }
  if (/^(remover|remove|tirar|tira|retirar|excluir)\b/.test(n)) {
    return { intent: 'remove', items: extractItems(n) };
  }
  if (/^(cancelar|cancela)\b/.test(n)) return { intent: 'cancel', items: [] };
  const items = extractItems(n);
  if (items.length) return { intent: 'add', items };
  return { intent: 'unknown', items: [] };
}
