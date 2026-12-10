/**
 * Conector MCP remoto da Cloudbeds — Hotel Britânico.
 *
 * Camadas, de fora para dentro:
 *   1. OAuthProvider (workers-oauth-provider): o Worker é o servidor OAuth 2.1
 *      que o Claude enxerga (descoberta, /register, /token, PKCE).
 *   2. Login delegado ao GitHub (src/auth/github-handler.ts); só contas em
 *      ALLOWED_GITHUB_LOGINS recebem token.
 *   3. apiHandler confere a allowlist de novo a cada chamada — tirar alguém da
 *      lista corta o acesso na hora, sem esperar o token expirar.
 *   4. Ferramentas: dados de hóspede completos e cartão nunca (src/privacy.ts).
 *   5. Toda chamada à Cloudbeds passa pelo portão único (Durable Object
 *      PortaoCloudbeds): taxa, concorrência, 429, disjuntor, deduplicação e cache.
 *      Inclusive as do cron e dos webhooks do espelho.
 *
 * Fora do OAuth, só duas entradas:
 *   - POST /webhooks/cloudbeds: avisos da Cloudbeds, autenticados pelo cabeçalho
 *     combinado na assinatura (src/espelho/webhook.ts);
 *   - o cron de 15 em 15 minutos, que mantém o espelho no D1 (src/espelho/).
 */
import { env } from "cloudflare:workers";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { withAllowlist } from "./auth/gate";
import { GitHubHandler } from "./auth/github-handler";
import type { Props } from "./auth/utils";
import type { Auditoria } from "./tools/escrita";
import { clienteDoAmbiente } from "./cloudbeds/fabrica";
import { executarCron, processarEvento, type Dependencias } from "./espelho/sincronizar";
import { receberWebhook, ROTA_WEBHOOK } from "./espelho/webhook";
import { registerTools } from "./tools/register";

export { PortaoCloudbeds } from "./cloudbeds/portao-do";

const SERVER_INSTRUCTIONS = `Conector da Cloudbeds do Hotel Britânico (Gramado/RS, fuso America/Sao_Paulo, moeda BRL).
- Comece por cloudbeds_visao_geral_hotel para saber a capacidade.
- Para ocupação, ADR, RevPAR e comparação com o ano anterior use cloudbeds_desempenho_periodo; para carteira futura, cloudbeds_pace.
- Cada chamada aceita no máximo ${env.MAX_PERIOD_DAYS || 62} noites; para um ano, chame mês a mês e some.
- A receita é a de diárias registradas na Cloudbeds, sem consumos e sem a taxa de serviço de 10%.
- Para qualquer outro dado da Cloudbeds: cloudbeds_catalogo acha o endpoint (palavras em inglês) e cloudbeds_ler executa a leitura.
- Dados de hóspede vêm completos (contato, documento, endereço, nascimento). Dados de cartão nunca saem do conector.`;

/** Auditoria das escritas no D1 (migrations/0001_escritas.sql). */
const auditoriaD1: Auditoria = {
	async registrar(r) {
		await env.DB.prepare(
			"INSERT INTO escritas (quando, login, endpoint, metodo, caminho, parametros, antes, depois, status, request_id, detalhe) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		)
			.bind(r.quando, r.login, r.endpoint, r.metodo, r.caminho, r.parametros, r.antes, r.depois, r.status, r.request_id, r.detalhe)
			.run();
	},
};

function createServer() {
	// Uma instância por requisição: o SDK v2 não aceita instância global reaproveitada.
	const server = new McpServer(
		{ name: "cloudbeds-britanico", version: "0.1.0" },
		{ instructions: SERVER_INSTRUCTIONS },
	);
	registerTools(server, {
		env,
		makeClient: () => clienteDoAmbiente(env),
		// Cache de cadastros (prefixo "cache:") e tokens de escrita (prefixo "escrita:").
		kv: env.OAUTH_KV,
		// Dentro da ferramenta o contexto de autenticação existe (é montado pelo
		// handler MCP); fora dele, não — por isso a allowlist usa ctx.props (gate.ts).
		quemChama: () => (getMcpAuthContext()?.props as Props | undefined)?.login,
		auditoria: auditoriaD1,
		// Espelho das reservas: as análises leem dele quando ele cobre o período.
		db: env.DB,
	});
	return server;
}

const mcpHandler = createMcpHandler(createServer);

const apiHandler = {
	fetch: withAllowlist((request, bindings, ctx) => mcpHandler(request, bindings, ctx)),
} satisfies ExportedHandler<Env>;

const oauth = new OAuthProvider<Env>({
	apiHandler,
	apiRoute: "/mcp",
	authorizeEndpoint: "/authorize",
	clientRegistrationEndpoint: "/register",
	defaultHandler: GitHubHandler as any,
	tokenEndpoint: "/token",
	// Todo token fica amarrado a esta URL (RFC 8707). Precisa ser a URL exata do deploy.
	resourceMetadata: { resource: env.MCP_RESOURCE },
	// Tokens de acesso curtos; o Claude renova sozinho com o refresh token.
	accessTokenTTL: 3600,
	// Client ID Metadata Document: o Claude se identifica por uma URL publicada
	// pela Anthropic, sem criar um cliente novo no KV a cada conexão (DCR segue
	// disponível como alternativa).
	clientIdMetadataDocumentEnabled: true,
});

/** O espelho fala com a Cloudbeds pelo mesmo portão das ferramentas. */
function dependenciasDoEspelho(e: Env): Dependencias {
	return {
		db: e.DB,
		makeClient: () => clienteDoAmbiente(e),
		temChave: !!e.CLOUDBEDS_API_KEY?.trim(),
		tz: e.HOTEL_TIMEZONE || "America/Sao_Paulo",
	};
}

export default {
	fetch(request, e, ctx) {
		if (new URL(request.url).pathname === ROTA_WEBHOOK) {
			return receberWebhook(request, {
				db: e.DB,
				segredo: e.CLOUDBEDS_WEBHOOK_SECRET,
				propertyId: e.CLOUDBEDS_PROPERTY_ID,
				processar: (id, ev) => processarEvento(dependenciasDoEspelho(e), id, ev),
				waitUntil: (p) => ctx.waitUntil(p),
			});
		}
		return oauth.fetch(request, e, ctx);
	},
	scheduled(_controller, e, ctx) {
		ctx.waitUntil(
			executarCron(dependenciasDoEspelho(e)).then((rel) =>
				// Só contagens, cursores e mensagens de erro: nenhum dado de hóspede.
				console.log(JSON.stringify({ evento: "espelho_cron", ...rel })),
			),
		);
	},
} satisfies ExportedHandler<Env>;
