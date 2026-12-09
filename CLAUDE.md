# CLAUDE.md — cloudbeds-mcp

Conector MCP remoto (Cloudflare Workers, plano Free) que dá ao Claude leitura e
escrita na Cloudbeds do Hotel Britânico (propriedade 7830). Instruções de
implantação no `README.md`.

## Regras invioláveis

1. **Leitura livre; escrita só por `cloudbeds_escrever`, com prévia e
   confirmação.** Por decisão do dono (09/12/2026), há **uma chave só**,
   `CLOUDBEDS_API_KEY`, com todos os escopos, e **um MCP só**. A proteção está
   no código, não na chave. Toda escrita segue o mesmo caminho:
   - o endpoint precisa estar no catálogo (`src/cloudbeds/catalogo.json`, gerado
     da documentação) na faixa `escrita`;
   - a prévia lê o estado atual e emite um token de uso único no KV, válido por
     10 minutos e preso ao login e ao pedido;
   - só com o token a escrita executa; depois relê e confirma;
   - fica registrada no D1 (tabela `escritas`), sem dado pessoal de hóspede.

   A faixa `bloqueada` nunca executa:
   - cartões; usuários, credenciais, chaves e OAuth; fechaduras;
   - anonimização e exclusão de hóspede;
   - financeiro: pagamentos, estornos, void, ajustes, lançamento de itens,
     depósitos, contas a receber e configuração contábil;
   - exclusões em geral (método DELETE e métodos `delete*`);
   - assinatura de webhooks, que manda dados para fora.

   Liberar qualquer item dessa faixa exige decisão explícita do dono.
   `postRoomAssign` nunca vai com `adjustPrice` ou `overrideRates` verdadeiro,
   porque trocar o preço junto é ajuste financeiro.
2. **Dados de hóspede completos; cartão nunca** (decisão 1). Toda saída de
   toda ferramenta passa por `removerCartoes` (`src/privacy.ts`), uma lista de
   bloqueio que vence qualquer lista de permitidos:
   - campos de cartão saem em qualquer nível (`cardsOnFile`,
     `channelProvidedCreditCard`, número, validade, CVV, `last4`);
   - número de cartão dentro de texto livre vira "[cartão removido]" (prefixo
     de bandeira + Luhn);
   - as mensagens de erro passam pelo mesmo filtro.

   As ferramentas de reserva ainda usam a lista de permitidos de
   `sanitizeReservation`, agora com os dados completos do hóspede. Dado
   pessoal de hóspede não vai para o D1 (decisão 2).
3. **A allowlist do GitHub barra antes de emitir token** (`/callback`) e de novo
   a cada chamada (`withAllowlist` em `src/auth/gate.ts`). A segunda barreira
   lê as props do token em `ctx.props`: `getMcpAuthContext()` devolve undefined
   nesse ponto, e foi isso que barrou todo mundo até 24/11/2026. Não voltar ao
   comportamento do template, que emitia token para qualquer conta.
4. **Limites do plano Free**: orçamento de 40 chamadas por requisição e
   `MAX_PERIOD_DAYS` por análise. Ferramenta nova que pagina precisa respeitar
   `client.callsRemaining`.
5. **Credencial nunca em argumento de linha de comando, log ou mensagem de
   erro.** Segredos só por `wrangler secret put` (que pergunta o valor), por
   pipe ou pelo painel da Cloudflare, sempre como tipo **Secret**.
   `secrets.required` no `wrangler.jsonc` lista só GITHUB_CLIENT_ID,
   GITHUB_CLIENT_SECRET e COOKIE_ENCRYPTION_KEY. A lista controla ao mesmo
   tempo a trava do deploy, os tipos gerados e a leitura do `.dev.vars`.
   CLOUDBEDS_API_KEY e CLOUDBEDS_WEBHOOK_SECRET podem faltar e ficam fora dela,
   tipados como opcionais em `src/env.d.ts`.
6. **Documentação da Cloudbeds é a fonte da verdade, e a resposta real é o
   juiz.** Divergência entre a documentação e a resposta real: pare e reporte,
   não adapte em silêncio. A lista de pontos em aberto está no fim do README.

## Comandos

- `npm run check` — tipos + testes (obrigatório verde antes de deploy)
- `npm run dev` — Worker local em `http://localhost:8788/mcp`
- `npm run deploy` — check + deploy
- `npm run cf-typegen` — regenerar `worker-configuration.d.ts` após mudar `wrangler.jsonc`
- `npm run catalogo` — regenerar `src/cloudbeds/catalogo.json` da documentação
  (`-- --baixar` força baixar de novo). Revisar a lista de escritas e bloqueados
  antes de commitar: a faixa é decidida por padrões em `scripts/gerar-catalogo.mjs`.
- `npm run verificar` — conferência contra a Cloudbeds real com a chave do `.dev.vars`
  (só nomes de campo, tipos e contagens; `-- --apenas=pms|fuso|insights|receita|bloqueios`)

## Estrutura

- `ESTADO.md` — onde parou, fases, decisões e suposições a verificar com a chave
- `src/index.ts` — OAuthProvider e criação do servidor MCP
- `src/env.d.ts` — segredos opcionais, tipados à mão (fora de `secrets.required`)
- `src/auth/` — login via GitHub (adaptado do template oficial da Cloudflare) e
  `gate.ts`, a allowlist por chamada
- `src/cloudbeds/client.ts` — HTTP, orçamento de chamadas, espaçamento, erros;
  `chamar` fala com qualquer API (form-urlencoded na clássica, JSON nas demais)
- `src/cloudbeds/catalogo.json` — os endpoints da documentação com a faixa
  (gerado; não editar à mão) e `catalogo.ts`, que resolve e monta as chamadas
- `src/cloudbeds/endpoints.ts` — endpoints usados pelas ferramentas dedicadas
- `src/analytics/` — datas e métricas (funções puras)
- `src/tools/register.ts` — ferramentas dedicadas (análises, reservas, tarifas)
- `src/tools/generico.ts` — `cloudbeds_catalogo` e `cloudbeds_ler`
- `src/tools/escrita.ts` — `cloudbeds_escrever` (prévia, token, auditoria)
- `src/tools/resultado.ts` — formato de resposta; toda saída passa por `removerCartoes`
- `src/privacy.ts` — dados de hóspede completos, cartão nunca
- `scripts/` — gerador do catálogo e verificação contra a Cloudbeds real
- `migrations/` — schema do D1 (`0001_escritas.sql`: auditoria das escritas);
  aplicar com `npx wrangler d1 migrations apply cloudbeds_mcp --remote`
- `test/` — testes com Cloudbeds simulada
