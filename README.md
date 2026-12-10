# cloudbeds-mcp — conector MCP da Cloudbeds do Hotel Britânico

Servidor MCP remoto, hospedado no Cloudflare Workers (plano gratuito), que dá ao
Claude leitura e escrita na Cloudbeds do hotel:

- ferramentas dedicadas para reservas, movimento do dia, tarifas e
  disponibilidade, desempenho comparado ao ano anterior, pace e Insights;
- leitura de qualquer endpoint da documentação, pelo catálogo;
- escrita com prévia e confirmação.

Financeiro, exclusões, cartões, usuários e credenciais, fechaduras,
anonimização e webhooks ficam bloqueados (CLAUDE.md, regra 1).

```
Claude ──OAuth 2.1──▶ Worker (este repositório) ──RPC──▶ Durable Object PortaoCloudbeds ──x-api-key──▶ api.cloudbeds.com
                       │  login delegado ao GitHub,       (um só: 3 req/s, 2 simultâneas, pausa em 429,
                       │  só logins da allowlist           disjuntor, deduplicação, cache no SQLite)
                       ├─ KV: estado do OAuth, cache de cadastros, confirmações de escrita
                       └─ D1: auditoria das escritas e espelho das reservas (sem dado pessoal)

Cron de 15 em 15 min ──▶ espelho no D1 ◀── POST /webhooks/cloudbeds (avisos da Cloudbeds)
      (também pelo portão)
```

### Como uma escrita acontece pelo chat

1. Você pede, por exemplo: "põe na reserva 123 a nota 'chega às 22h'".
2. O Claude chama `cloudbeds_escrever` **sem** confirmação. Nada muda ainda: ele
   mostra o que vai enviar e como está hoje na Cloudbeds.
3. Você confirma, e o Claude chama de novo com o código da prévia. O código vale
   10 minutos, uma vez, só para o seu login.
4. O conector executa, relê, mostra o resultado e registra no D1 quem, quando,
   o quê, antes e depois, sem dado pessoal de hóspede.

## Ferramentas

| Ferramenta | O que faz | Chamadas à Cloudbeds |
|---|---|---|
| `cloudbeds_visao_geral_hotel` | propriedade e quartos físicos por tipo | 2 |
| `cloudbeds_listar_reservas` | reservas por check-in/out, criação, status | 1 |
| `cloudbeds_detalhe_reserva` | uma reserva pelo ID | 1 |
| `cloudbeds_movimento_do_dia` | chegadas, saídas e hospedados | 3 |
| `cloudbeds_tarifas_disponibilidade` | tarifa diária, disponíveis e restrições (≤31 noites) | 1 |
| `cloudbeds_disponibilidade_venda` | tipos disponíveis para uma estadia | 1 |
| `cloudbeds_origens` | origens/canais cadastrados | 1 |
| `cloudbeds_desempenho_periodo` | ocupação, ADR, RevPAR, receita, room nights + ano anterior + quebras | 1 + páginas |
| `cloudbeds_pace` | carteira futura vs mesma antecedência do ano anterior + pickup | 1 + páginas |
| `cloudbeds_insights_status` | o hotel tem Insights API? datasets e relatórios-padrão | 3 |
| `cloudbeds_insights_consulta` | ReportQuery direto na Insights API | 1 |
| `cloudbeds_catalogo` | procura entre os endpoints da documentação (leitura, escrita, bloqueado) | 0 |
| `cloudbeds_ler` | executa qualquer leitura do catálogo, com paginação e cache de cadastros | 1 + páginas |
| `cloudbeds_escrever` | escrita da faixa liberada: prévia (lê o estado) → confirmação → executa, relê, audita | prévia 1; execução 2 |

Toda resposta, de sucesso ou de erro, traz um segundo bloco
`diagnostico_cloudbeds` com as requisições que chegaram à Cloudbeds, as que
saíram do cache, as deduplicadas, a espera na fila em ms e os 429 recebidos.
`cloudbeds_desempenho_periodo` e `cloudbeds_pace` reaproveitam leituras: período
aberto ou recente fica 3 min em cache, período fechado há mais de 30 dias fica
24 h, e o cadastro de quartos 6 h. `ignorar_cache: true` lê tudo de novo.

## Espelho das reservas no D1

`cloudbeds_desempenho_periodo` e `cloudbeds_pace` leem de um espelho no D1
quando ele cobre o período, sem chamar a Cloudbeds. O campo `fonte` da resposta
diz de onde veio (`espelho_d1`, com a hora da sincronização, ou `api_cloudbeds`,
com o motivo).

- **O que guarda:** reservas, quartos de cada reserva, uma diária por noite e
  quarto, o cadastro de quartos e as origens. Nada de nome, contato, documento,
  endereço, notas ou cartão: a gravação é por lista de permitidos.
- **Cron de 15 em 15 min** (pelo portão), em quatro partes:
  - **incremental:** reservas modificadas desde a última execução, com 10 min
    de margem;
  - **cadastros:** quartos e origens, uma vez por dia;
  - **backfill:** meses de check-out do mês atual + 24 para trás até jan/2023,
    2 páginas por execução;
  - **revisão:** todo dia a partir das 4h, relê o mês passado e os 3 próximos,
    porque nem toda mudança atualiza a data de modificação.
- **Webhooks:** criação, status, datas, quartos, exclusão e mudança de origem
  de reserva, e a auditoria noturna. Cada aviso relê a reserva na hora. A
  Cloudbeds manda o cabeçalho `X-Britanico-Webhook` combinado na assinatura;
  sem ele, a resposta é 401.
- **Quando o espelho não é usado:**
  - a última sincronização tem mais de 1 h;
  - o backfill ainda não chegou ao período (o do ano anterior também conta);
  - foi pedido `ignorar_cache: true`.

  Em todos esses casos, a leitura vai direto à Cloudbeds, como antes.
- **Plano Free do D1:** 100 mil linhas gravadas por dia. Reserva igual não é
  regravada. Acima de 80 mil linhas no dia, backfill e revisão esperam o dia
  seguinte.

Definições das métricas (também vão na resposta de cada ferramenta):

- **Receita:** soma das diárias `detailedRoomRates` registradas na Cloudbeds, sem
  consumos nem taxa de serviço. Em out/2026 ela bateu com a contabilidade
  (Accounting API) ao centavo, ajustes inclusive. A exceção são as origens que
  embutem imposto na diária: 180,40 em 173.638,73, ou 0,1% (ver `ESTADO.md`).
- **Ocupação:** usa os quartos físicos do cadastro atual. É a mesma "Occupancy" da
  Cloudbeds, que não desconta quartos bloqueados nem fora de serviço.
- **Canceladas e no-show:** ficam fora do desempenho.
- **Ano anterior:** a comparação padrão recua 364 dias (segunda com segunda).

## Limites que moldaram o desenho

- **Plano Free do Workers**: 100 mil requisições/dia, **10 ms de CPU** e **50
  subrequisições** por requisição. O cliente para em 40 chamadas e as análises
  aceitam no máximo `MAX_PERIOD_DAYS` (62) noites por chamada — para um ano, o
  Claude chama mês a mês. Se aparecer erro 1102 (CPU), o caminho é o plano Paid
  (US$ 5/mês, 30 s de CPU), sem mudar código.
- **Cloudbeds**: a especificação técnica fala em 10 req/s, o FAQ em 5 req/s por
  propriedade, com risco de suspender a chave; páginas de 100. Em 09/12/2026,
  ferramentas em paralelo levaram 429. Desde 10/12 toda chamada passa por um
  portão único (Durable Object `PortaoCloudbeds`):
  - no máximo **3 req/s** em qualquer janela de 1 s e **2 simultâneas**. Pelas
    variáveis `CLOUDBEDS_RPS`, `CLOUDBEDS_BURST` e `CLOUDBEDS_MAX_CONCORRENCIA`
    dá para mudar, mas nunca passa de 5 req/s;
  - um 429 pausa **todas** as chamadas: pelo Retry-After, se vier, ou 1, 2 e
    4 s com variação, com no máximo 3 novas tentativas;
  - depois de 3 falhas seguidas (429 ou 5xx), a proteção abre por 60 s e as
    ferramentas respondem "Cloudbeds em limite de taxa; tente novamente em N s"
    sem chamar a Cloudbeds. O mesmo erro sai para quem esperaria mais de 20 s
    na fila;
  - leituras são repetidas em 429, 5xx e tempo esgotado (15 s). Escritas só em
    429: nos outros casos voltam "RESULTADO INCERTO" com o estado atual, para
    conferir antes de tentar de novo;
  - leituras idênticas ao mesmo tempo viram uma requisição;
  - cada 429 e cada abertura da proteção ficam no log do Worker, sem dado de
    hóspede.

  A chave deste conector deve ser **separada** da do hub, para poder ser
  revogada sozinha. Se o limite da Cloudbeds for por propriedade, as duas
  dividem os 5 req/s: o portão só controla o que passa por ele. Os scripts
  locais também usam a chave por fora do portão, e por isso chamam em série,
  com 340 ms de intervalo.
- **Dados pessoais**: os dados de hóspede saem completos. Dados de cartão nunca
  saem, por nenhuma ferramenta (`src/privacy.ts`, `removerCartoes`).

## Implantação, passo a passo

Pré-requisitos: Node 22+, conta Cloudflare, conta GitHub, chave da Cloudbeds.

1. **Chave da Cloudbeds** — Account → Apps & Marketplace → aba API Credentials →
   **+ New Credentials** (nome "Claude MCP", redirect `https://localhost`,
   "Enable for Entire Organization" desligado) → na tabela, **Create** na coluna
   API Key → escopos só de leitura: reservas, quartos, tarifas, hotel e, se
   aparecerem, os de Data Insights. Nenhum de escrita ou exclusão. Conecte só a
   propriedade 7830 e copie a chave (`cbat_...`) — ela não é exibida de novo.
   Para mudar escopos depois é preciso apagar a chave e criar outra. A chave
   expira se ficar 30 dias sem uso.
2. **Instalar e testar**: `npm install && npm run check`.
3. **Login na Cloudflare**: `npx wrangler login`.
4. **KV do OAuth**: `npx wrangler kv namespace create OAUTH_KV` e coloque o `id`
   devolvido em `wrangler.jsonc`.
5. **Primeiro deploy** (para descobrir a URL): `npx wrangler deploy`. A URL será
   `https://cloudbeds-mcp.<subdominio>.workers.dev`. Ajuste em `wrangler.jsonc`:
   `MCP_RESOURCE` = `https://cloudbeds-mcp.<subdominio>.workers.dev/mcp` e
   `ALLOWED_GITHUB_LOGINS` = seu login do GitHub.
6. **OAuth App no GitHub** — github.com/settings/developers → New OAuth App:
   Homepage `https://cloudbeds-mcp.<subdominio>.workers.dev`, callback
   `https://cloudbeds-mcp.<subdominio>.workers.dev/callback`. Gere o secret.
7. **Segredos** (cada comando pede o valor; nunca passe na linha de comando):
   ```
   npx wrangler secret put CLOUDBEDS_API_KEY
   npx wrangler secret put GITHUB_CLIENT_ID
   npx wrangler secret put GITHUB_CLIENT_SECRET
   npx wrangler secret put COOKIE_ENCRYPTION_KEY   # valor: openssl rand -hex 32
   ```
8. **Deploy final**: `npx wrangler d1 migrations apply cloudbeds_mcp --remote` e
   `npm run deploy` (roda tipos e testes antes).
   - **Webhooks do espelho:** grave um valor aleatório em `CLOUDBEDS_WEBHOOK_SECRET`
     no `.dev.vars` e mande-o ao Worker por pipe. Depois, com o ok do dono:
     `node scripts/assinar-webhooks.mjs --executar`. Sem o segredo, o webhook
     responde 503 e o espelho segue só pelo cron.
9. **Conectar no Claude** — Personalizar → Conectores → Adicionar conector
   personalizado → URL `https://cloudbeds-mcp.<subdominio>.workers.dev/mcp`, sem
   preencher OAuth Client ID/Secret. O Claude descobre o servidor OAuth sozinho,
   abre o login do GitHub e volta conectado. No Claude Code:
   `claude mcp add --transport http cloudbeds https://cloudbeds-mcp.<subdominio>.workers.dev/mcp`.
10. **Conferência** com o MCP Inspector (`npx @modelcontextprotocol/inspector@latest`)
    e, no Claude, peça a visão geral do hotel: tem de dar 21 quartos físicos.

Para revogar o acesso de alguém: tire o login de `ALLOWED_GITHUB_LOGINS` e faça
deploy — a próxima chamada já volta 403. Para cortar tudo: revogue a chave na
Cloudbeds.

## Desenvolvimento local

`cp .dev.vars.example .dev.vars`, preencha (OAuth App de desenvolvimento com
callback `http://localhost:8788/callback`) e `npm run dev`. Endpoint local:
`http://localhost:8788/mcp`.

## Conferência contra a Cloudbeds real

`node scripts/verificar-cloudbeds.mjs` lê a chave do `.dev.vars` e chama cada
endpoint uma vez. Ele imprime só nomes de campo, tipos, contagens e status,
nunca dado de hóspede. A rodada de 24/11/2026 está em `ESTADO.md`, com o
resultado de cada ponto. Resumo:

- `getRooms`: a paginação vale para quartos (o padrão de 20 perderia 1 dos 21;
  pedimos 100).
- `detailedRoomRates` vem como número; `dateCancelled` vem em toda cancelada;
  `endDate` de `getRatePlans` e `getAvailableRoomTypes` é o check-out.
- O fuso está em `getHotels` (`getHotelDetails` não tem esse campo).
- **Insights:** o hotel tem acesso, e os relatórios-padrão (stock reports)
  funcionam. A consulta livre e os relatórios salvos exigem que o usuário dono
  da chave tenha permissão de ver relatórios no Insights; sem ela, dão 403.
- **Em aberto:** paginação acima de 100 reservas; capacidade histórica (tipos
  de quarto que não existem mais); se o `endDate` de `getRoomBlocks` é
  inclusivo.
