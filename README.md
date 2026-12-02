# BotWpp — Bot de vendas pelo WhatsApp

Bot que atende clientes pelo WhatsApp: mostra o catálogo, monta o carrinho por texto ou áudio, fecha o pedido, envia o **PDF** do pedido e a cobrança **Pix (Cora)**, confirma o pagamento direto no banco, dá baixa no estoque e avisa o cliente e o responsável. Inclui um **painel web** para pedidos, catálogo, estoque e simulação de conversas.

Implementa a documentação do Notion (*BotWpp → Diagrama, Stack e Custos*).

## Stack

| Camada | Tecnologia |
| --- | --- |
| Backend | Node.js 22 (JavaScript, ESM) + Fastify 5 |
| Banco | PostgreSQL 16 + Prisma ORM / Prisma Migrate |
| Mensagens | WhatsApp Business Platform — Cloud API (webhooks assinados) |
| Pagamentos | Cora SCFI — Integração Direta (mTLS), Pix copia e cola |
| IA | Claude (Anthropic) só para interpretar mensagens livres; regras locais como base |
| Áudio | Transcrição via API da OpenAI (`gpt-4o-mini-transcribe`) |
| Documentos | PDFKit |
| Validação | Zod |
| Testes | Vitest (unitários + integração com PostgreSQL real) |
| Hospedagem | Render (Blueprint `render.yaml` com PostgreSQL gerenciado) |

## Fluxo

```
Cliente ──► Meta ──► POST /webhook/whatsapp (assinatura HMAC validada)
                        │  grava o evento pelo ID da Meta (idempotência) e responde 200
                        ▼
                     Worker ──► áudio? transcreve ──► interpreta (regras / IA)
                        │
      catálogo · adicionar · remover · carrinho · finalizar
                        │
          finalizar ──► pede CPF/CNPJ (exigido pela Cora) ──► resumo ──► Confirmar / Editar / Cancelar
                        │
          confirmar ──► transação: valida preços e estoque, RESERVA estoque, cria pedido (AGUARDANDO_PAGAMENTO)
                        ──► envia PDF ──► cria cobrança Pix (Idempotency-Key) ──► envia Pix copia e cola
                        │
          Worker consulta a Cora (e/ou webhook /webhook/cora, que sempre reconsulta a API)
                        ──► PAGO e valor conferido ──► baixa estoque, pedido PAGO, avisa cliente + responsável
                        ──► expirado/cancelado ──► libera reserva, pedido CANCELADO, avisa cliente
```

Estados do pedido: `RASCUNHO → AGUARDANDO_PAGAMENTO → PAGO → EM_PROCESSAMENTO → CONCLUIDO`, além de `CANCELADO` e `FALHA_PAGAMENTO`.

Regras importantes (página *Segurança e validação*):
- A IA **não** define preço, estoque nem confirma pagamento — só extrai intenção, produto e quantidade. O backend confere tudo no catálogo.
- Pagamento só é confirmado quando a **Cora** informa `PAID` com valor ≥ ao cobrado. Comprovante enviado pelo cliente não vale.
- Webhooks repetidos não duplicam nada (ID da Meta único; chave de idempotência no pedido e na cobrança; transições condicionais no banco).
- Segredos só em variáveis de ambiente; logs mascaram telefone, documento, tokens e Pix.

## Rodando localmente

Pré-requisitos: Node 20+ e PostgreSQL.

```bash
cp .env.example .env          # ajuste DATABASE_URL e ADMIN_TOKEN
npm install
npx prisma migrate dev        # cria as tabelas
npm run db:seed               # filial, depósito e produtos de exemplo
npm run dev
```

Abra `http://localhost:3000/admin`, entre com o `ADMIN_TOKEN` e use a aba **Simulador**: com `WHATSAPP_PROVIDER=fake` e `PIX_PROVIDER=fake` dá para testar o fluxo inteiro sem contas externas (inclusive "Simular pagamento" na aba Pedidos).

Exemplos de mensagens: `oi`, `1`, `quero 2 refrigerantes e uma pizza`, `remover 1 refri`, `3`, `529.982.247-25`, `confirmar`, `status`, `cancelar`.

### Testes

```bash
# unitários (sem banco)
npm test
# + integração (usa um banco separado, que é migrado automaticamente)
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/botwpp_test npm test
```

O GitHub Actions (`.github/workflows/ci.yml`) roda todos os testes com PostgreSQL 16.

## Variáveis de ambiente

Veja `.env.example`. Principais:

| Variável | Descrição |
| --- | --- |
| `DATABASE_URL` | Conexão PostgreSQL |
| `ADMIN_TOKEN` | Token do painel (`Authorization: Bearer`) — mín. 16 caracteres |
| `WHATSAPP_PROVIDER` | `meta` (real) ou `fake` (simulador) |
| `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET` | Credenciais do app na Meta |
| `WHATSAPP_VERIFY_TOKEN` | Texto combinado na verificação do webhook |
| `WHATSAPP_MANAGER_TEMPLATE` | Template aprovado para avisar o responsável fora da janela de 24 h |
| `PIX_PROVIDER` | `cora` (real) ou `fake` |
| `CORA_ENV` | `stage` (homologação) ou `production` |
| `CORA_CLIENT_ID`, `CORA_CERT`, `CORA_PRIVATE_KEY` | Integração Direta (certificado e chave em PEM ou caminho do arquivo) |
| `CORA_WEBHOOK_TOKEN` | Segredo exigido em `?token=` no webhook da Cora (obrigatório em produção) |
| `PIX_EXPIRATION_MINUTES` | Validade da cobrança (padrão 60) |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | IA para frases livres (opcional; padrão `claude-opus-5-5` — troque por `claude-haiku-5-5` para reduzir custo) |
| `OPENAI_API_KEY`, `TRANSCRIPTION_MODEL` | Transcrição de áudio (opcional) |

Em `NODE_ENV=production` o sistema se recusa a subir com provedores `fake`.

## Colocando em produção

### 1. Render
1. No Render, **New → Blueprint** e selecione este repositório (`render.yaml`).
2. Preencha as variáveis marcadas como *sync: false* (tokens da Meta, Cora, IA, `PUBLIC_URL`).
3. O build roda `prisma migrate deploy`. Depois, rode o seed uma vez pelo Shell do Render (`npm run db:seed`) e ajuste filial/produtos pelo painel.

> O plano gratuito do Render hiberna sem tráfego e perde webhooks; o blueprint usa `starter`.

### 2. WhatsApp Cloud API (Meta)
1. Crie o app em developers.facebook.com, adicione o produto WhatsApp e um número.
2. Webhook: URL `https://SEU-DOMINIO/webhook/whatsapp`, token de verificação = `WHATSAPP_VERIFY_TOKEN`; assine o campo **messages**.
3. Use um **token permanente** (usuário de sistema) e o **App Secret** (para validar a assinatura).
4. Crie e aprove o template do responsável (corpo com `{{1}}` nº do pedido, `{{2}}` valor, `{{3}}` telefone) e informe o nome em `WHATSAPP_MANAGER_TEMPLATE`.

### 3. Cora (conta do cliente)
1. Contratar o plano com API (Cora Pro) e solicitar a **Integração Direta**; gerar certificado/chave e obter o `client_id`.
2. Homologar em `CORA_ENV=stage`, depois trocar para `production`.
3. (Opcional) cadastrar o webhook `https://SEU-DOMINIO/webhook/cora?token=CORA_WEBHOOK_TOKEN`. Mesmo sem webhook, o worker consulta as cobranças pendentes a cada `PAYMENT_POLL_INTERVAL_MS`.

> ⚠️ Os contratos da API Cora usados (`/token`, `/v2/invoices`) seguem a documentação pública e estão cobertos por testes com respostas simuladas, mas **precisam ser validados no ambiente stage da Cora** com as credenciais reais. A Cora exige CPF/CNPJ do pagador e valor mínimo de R$ 5,00 — o bot já trata os dois.

## Painel (`/admin`)

- **Pedidos**: resumo por status, filtro, PDF, consultar Pix, cancelar (libera estoque), avançar para *Em processamento* / *Concluído* (o cliente é avisado).
- **Catálogo e estoque**: cadastro de produtos (código, preço, apelidos para busca), ajuste de estoque, ativar/desativar.
- **Simulador**: conversa com o bot sem a Meta.
- **Configuração**: dados da filial para o PDF, WhatsApp do responsável, mensagens com erro (reprocessar).

API do painel (todas com `Authorization: Bearer ADMIN_TOKEN`): `GET /api/admin/summary`, `GET|PUT /api/admin/branch`, `GET|POST /api/admin/products`, `PATCH /api/admin/products/:id`, `PUT /api/admin/products/:id/stock`, `GET /api/admin/orders`, `GET /api/admin/orders/:id`, `GET /api/admin/orders/:id/pdf`, `POST /api/admin/orders/:id/status`, `POST /api/admin/orders/:id/cancel`, `POST /api/admin/orders/:id/check-payment`, `GET /api/admin/events`, `POST /api/admin/events/:id/retry`, `POST /api/admin/simulate/message`, `POST /api/admin/simulate/pay/:orderId`.

## Estrutura

```
prisma/schema.prisma      modelo (filial, depósito, estoque, produtos, clientes, carrinhos, pedidos, pagamentos, eventos)
prisma/seed.js            dados iniciais
src/server.js             entrada (HTTP + worker)
src/app.js                Fastify e rotas
src/routes/               webhooks (Meta/Cora) e painel
src/services/             conversa, carrinho, pedidos, pagamento/entrega, fila de mensagens, textos
src/whatsapp/             cliente Cloud API, assinatura, leitura do webhook
src/payments/             Cora (mTLS) e Pix simulado
src/ai/                   regras, IA (Claude) e transcrição
src/pdf/                  PDF do pedido
src/worker.js             fila de mensagens, consulta de pagamentos e retomada de falhas
public/admin.html         painel
test/                     testes
```

## Limitações conhecidas
- Uma filial por número de WhatsApp (o modelo já suporta várias filiais/depósitos).
- O worker roda no mesmo processo do servidor; use **uma** instância (a fila já usa `FOR UPDATE SKIP LOCKED`, mas a ordem por cliente pressupõe um worker).
- Descontos ainda não foram implementados (subtotal = total).
