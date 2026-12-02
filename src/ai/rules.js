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

const GREETING = '(oi+e?|ola|bom dia|boa tarde|boa noite|eai|e ai|opa|hey|hello)';
const GREETING_PREFIX = new RegExp(`^(${GREETING}( (tudo bem|tudo bom|blz|beleza|pessoal|gente))? )+`);

/** Acima disso, um número no fim da frase é parte do nome (ex.: "coca 350"), não quantidade. */
const MAX_TRAILING_QUANTITY = 50;

const INTENT_PATTERNS = [
  ['confirm', /^(confirmar|confirmo|confirma|sim|s|ok|pode confirmar|fechado|isso)$/],
  ['edit', /^(editar|alterar|mudar|corrigir)( pedido| carrinho)?$/],
  ['cancel', /^((quero |queria |pode )?(cancelar|cancela|cancele)( (o |a |meu |minha )?(pedido|compra|carrinho|tudo))?|desistir|nao quero mais( nada)?)$/],
  ['catalog', /^(1|menu|catalogo|cardapio|produtos|ver catalogo|ver produtos|ver cardapio|lista|o que tem|oque tem)$/],
  ['cart', /^(2|carrinho|ver carrinho|meu carrinho|meu pedido atual)$/],
  ['checkout', /^(3|finalizar|fechar|fechar pedido|finalizar pedido|concluir|checkout|e so isso|so isso|pagar)$/],
  ['status', /^(4|status|meu pedido|meus pedidos|acompanhar|situacao|pedido)$/],
  ['help', /^(ajuda|help|opcoes|0)$/],
  ['greeting', new RegExp(`^${GREETING}( (${GREETING}|tudo bem|tudo bom|blz|beleza|pessoal|gente|amigo|amiga))*$`)],
];

const LEADING_VERBS = /^(quero|queria|gostaria de|adicionar|adiciona|add|coloca|colocar|incluir|inclui|manda|pode me ver|me ve|me da|pode ser|vou querer|remover|remove|tirar|tira|retirar|excluir|cancelar|cancela|cancele)\s+/;

const REMOVE_VERBS = /^(remover|remove|tirar|tira|retirar|excluir|cancelar|cancela|cancele)\b/;

function parseQuantity(token) {
  if (/^\d+$/.test(token)) return Number(token);
  return NUMBER_WORDS[token] ?? null;
}

const expandDozens = (text) =>
  text
    .replace(/\bmeia duzia( de)?\b/g, '6')
    .replace(/\b(\d+) duzias?( de)?\b/g, (_, n) => String(Number(n) * 12))
    .replace(/\b(uma |um )?duzia( de)?\b/g, '12');

/** Quebra "2 cocas e uma pizza, 3x P01" em [{ product, quantity }]. */
export function extractItems(text) {
  const parts = String(text ?? '')
    .split(/[,;+\n]/)
    .map((chunk) => expandDozens(normalize(chunk)))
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
    } else if (last !== null && last <= MAX_TRAILING_QUANTITY && tokens.length > 1 && /^\d+$/.test(tokens[tokens.length - 1])) {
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
  let n = normalize(text);
  if (!n) return { intent: 'unknown', items: [] };
  const matched = matchIntent(n);
  if (matched) return { intent: matched, items: [] };

  // "oi, quero 2 pizzas": a saudação é descartada e o restante interpretado.
  const rest = n.replace(GREETING_PREFIX, '');
  if (rest !== n) {
    n = rest;
    const afterGreeting = matchIntent(n);
    if (afterGreeting) return { intent: afterGreeting, items: [] };
  }

  const body = stripGreeting(text);
  if (REMOVE_VERBS.test(n)) return { intent: 'remove', items: extractItems(body) };
  if (/^(nao|nunca)\b/.test(n)) return { intent: 'unknown', items: [] };
  if (/^(quanto (custa|e|ta|sai|esta)|(voces |vcs )?(tem|vendem)\b)/.test(n)) return { intent: 'catalog', items: [] };
  if (/^(qual|quais|quando|onde|como|que horas|porque|por que)\b/.test(n)) return { intent: 'unknown', items: [] };

  // Os itens saem do texto original para manter as vírgulas entre eles.
  const items = extractItems(body);
  if (items.length) return { intent: 'add', items };
  return { intent: 'unknown', items: [] };
}

/** Remove os trechos iniciais que são só saudação, preservando a pontuação do restante. */
function stripGreeting(text) {
  const chunks = String(text ?? '').split(/([,;!.\n])/);
  while (chunks.length > 1 && new RegExp(`^(${GREETING}|tudo bem|tudo bom)?$`).test(normalize(chunks[0]))) chunks.splice(0, 2);
  const joined = chunks.join('');
  return GREETING_PREFIX.test(normalize(joined)) ? normalize(joined).replace(GREETING_PREFIX, '') : joined;
}

function matchIntent(n) {
  return INTENT_PATTERNS.find(([, re]) => re.test(n))?.[0] ?? null;
}
