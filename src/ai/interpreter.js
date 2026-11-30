import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import { interpretByRules } from './rules.js';

/**
 * Interpretação de mensagens.
 * A IA só extrai intenção, nomes de produtos e quantidades. Preços, estoque,
 * totais e confirmação de pagamento são sempre decididos pelo backend.
 */

export const INTENTS = ['catalog', 'add', 'remove', 'cart', 'checkout', 'confirm', 'edit', 'cancel', 'status', 'help', 'greeting', 'unknown'];

const IntentSchema = z.object({
  intent: z.enum(INTENTS),
  items: z.array(z.object({ product: z.string(), quantity: z.number().int(), quantity_mentioned: z.boolean() })),
});

const SYSTEM = `Você interpreta mensagens de clientes de uma loja que vende pelo WhatsApp.
Classifique a intenção e extraia os produtos e quantidades mencionados.

Intenções:
- catalog: quer ver produtos/cardápio/preços.
- add: quer comprar ou adicionar itens ao carrinho.
- remove: quer tirar itens do carrinho.
- cart: quer ver o carrinho.
- checkout: quer fechar/finalizar o pedido ou pagar.
- confirm: confirma o resumo apresentado ("sim", "pode confirmar").
- edit: quer alterar o pedido antes de confirmar.
- cancel: quer cancelar o pedido ou desistir.
- status: pergunta sobre a situação de um pedido já feito.
- help / greeting: pede ajuda ou apenas cumprimenta.
- unknown: nenhuma das anteriores.

Regras:
- Em "items", use o nome do produto como o cliente escreveu ou o nome/código do catálogo quando houver correspondência clara.
- Nunca invente produtos que o cliente não mencionou. Quantidade padrão é 1.
- quantity_mentioned indica se o cliente disse explicitamente a quantidade ("remover a coca" = false; "tira 1 coca" = true).
- Itens só fazem sentido para "add" e "remove"; nos demais casos devolva lista vazia.`;

export function createInterpreter({ apiKey, model } = {}, { logger, client } = {}) {
  const anthropic = client ?? (apiKey ? new Anthropic({ apiKey, maxRetries: 2, timeout: 30_000 }) : null);

  async function interpretWithAI(text, catalog) {
    const catalogText = catalog.map((p) => `${p.code}: ${p.name}`).join('\n');
    const response = await anthropic.beta.messages.parse({
      model,
      max_tokens: 2048,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'low', format: betaZodOutputFormat(IntentSchema) },
      system: SYSTEM,
      messages: [
        {
          role: 'user',
          content: `Catálogo atual:\n${catalogText || '(vazio)'}\n\nMensagem do cliente:\n${text}`,
        },
      ],
    });
    if (response.stop_reason === 'refusal' || !response.parsed_output) return null;
    const out = response.parsed_output;
    return {
      intent: out.intent,
      items: out.items.filter((i) => i.product && i.quantity > 0).map((i) => ({ product: i.product, quantity: Math.min(i.quantity, 999), explicitQuantity: i.quantity_mentioned })),
    };
  }

  return {
    enabled: Boolean(anthropic),
    /**
     * Comandos curtos e claros são resolvidos por regras; frases livres vão para a IA
     * (quando configurada). Qualquer falha da IA cai de volta nas regras.
     */
    async interpret(text, catalog = []) {
      const byRules = interpretByRules(text);
      const simple = byRules.intent !== 'unknown' && byRules.intent !== 'add' && byRules.intent !== 'remove';
      if (!anthropic || simple) return { ...byRules, source: 'rules' };
      try {
        const ai = await interpretWithAI(text, catalog);
        if (ai) return { ...ai, source: 'ai' };
      } catch (err) {
        if (err instanceof Anthropic.RateLimitError) logger?.warn('IA com limite de requisições; usando regras');
        else if (err instanceof Anthropic.APIError) logger?.warn({ status: err.status }, 'erro na API de IA; usando regras');
        else logger?.warn({ err: err.message }, 'falha ao interpretar com IA; usando regras');
      }
      return { ...byRules, source: 'rules' };
    },
  };
}
