/**
 * Ferramentas genéricas sobre o catálogo (src/cloudbeds/catalogo.ts):
 *   cloudbeds_catalogo  procura endpoints e mostra parâmetros
 *   cloudbeds_ler       executa qualquer leitura do catálogo
 *   cloudbeds_escrever  escrita com prévia, token e auditoria (src/tools/escrita.ts)
 *
 * Endpoint fora do catálogo é recusado. Faixa bloqueada nunca executa.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { APIS, buscarNoCatalogo, CATALOGO, ESTATICOS, montarChamada, resolverEndpoint, type EntradaCatalogo } from "../cloudbeds/catalogo";
import type { ToolContext } from "./register";
import { registrarEscrever } from "./escrita";
import { rodar } from "./resultado";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const CACHE_TTL_S = 6 * 3600;
const PAGINACAO = new Set(["pageNumber", "pageSize"]);

/** Entrada resolvida e liberada para a faixa pedida, ou erro explicativo. */
export function exigirFaixa(ref: string, metodo: string | undefined, faixa: "leitura" | "escrita") {
	const r = resolverEndpoint(ref, metodo);
	if ("erro" in r) throw new Error(r.erro);
	const e = r.entrada;
	if (e.faixa === "bloqueada") {
		throw new Error(`${e.metodo} ${e.caminho} está BLOQUEADO (${e.motivo}). Liberar exige decisão explícita do dono (CLAUDE.md, regra 1).`);
	}
	if (faixa === "leitura" && e.faixa === "escrita") {
		throw new Error(`${e.metodo} ${e.caminho} altera dados: use cloudbeds_escrever, que mostra a prévia e pede confirmação.`);
	}
	if (faixa === "escrita" && e.faixa === "leitura") {
		throw new Error(`${e.metodo} ${e.caminho} só lê: use cloudbeds_ler.`);
	}
	return r;
}

function resumoDaEntrada(e: EntradaCatalogo) {
	return { id: e.id, api: e.api, metodo: e.metodo, caminho: e.caminho, faixa: e.faixa, resumo: e.resumo };
}

export function registerGenericTools(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"cloudbeds_catalogo",
		{
			title: "Catálogo da API da Cloudbeds",
			description:
				`Procura entre os ${CATALOGO.total} endpoints da Cloudbeds (gerados da documentação oficial em ${CATALOGO.gerado_em}) por palavras em inglês do nome/caminho/resumo, API ou faixa. ` +
				"Faixas: leitura (use cloudbeds_ler), escrita (use cloudbeds_escrever, com prévia e confirmação) e bloqueada (financeiro, exclusões, cartões, usuários/credenciais, fechaduras, anonimização, webhooks: não executa). " +
				"Com `detalhe` (id ou caminho), devolve parâmetros, corpo, escopos e o link da documentação.",
			inputSchema: z.object({
				busca: z.string().optional().describe("palavras em inglês, ex.: 'reservation note', 'housekeeping', 'rate'"),
				api: z.enum(APIS as [string, ...string[]]).optional(),
				faixa: z.enum(["leitura", "escrita", "bloqueada"]).optional(),
				detalhe: z.string().optional().describe("id (ex.: postReservationNote) ou caminho: devolve a entrada completa"),
				limite: z.number().int().min(1).max(200).default(40),
			}),
			annotations: READ_ONLY,
		},
		(a) =>
			rodar(ctx, async (ctx) => {
				if (a.detalhe) {
					const r = resolverEndpoint(a.detalhe);
					if ("erro" in r) throw new Error(r.erro);
					return r.entrada;
				}
				const achados = buscarNoCatalogo({ busca: a.busca, api: a.api, faixa: a.faixa });
				return {
					catalogo: { gerado_em: CATALOGO.gerado_em, total: CATALOGO.total, por_api: CATALOGO.por_api, por_faixa: CATALOGO.por_faixa },
					encontrados: achados.length,
					mostrando: Math.min(achados.length, a.limite),
					entradas: achados.slice(0, a.limite).map(resumoDaEntrada),
				};
			}),
	);

	server.registerTool(
		"cloudbeds_ler",
		{
			title: "Ler qualquer endpoint da Cloudbeds",
			description:
				"Executa uma leitura do catálogo (GET, ou POST de busca/consulta como a busca de transações da contabilidade e as consultas do Insights). " +
				"`endpoint` é o id do catálogo (ex.: getReservations), o caminho (ex.: /accounting/v1.0/transactions) ou 'MÉTODO caminho'. " +
				"propertyID e X-PROPERTY-ID são preenchidos sozinhos. Pagina a API clássica até `paginas` páginas, dentro do limite de chamadas por requisição. " +
				"Cadastros (quartos, tipos, origens, itens...) vêm de cache por 6 h; use ignorar_cache para forçar. Dados de cartão nunca saem.",
			inputSchema: z.object({
				endpoint: z.string().min(1),
				metodo: z.enum(["GET", "POST"]).optional().describe("só quando o caminho tiver mais de um método"),
				parametros: z.record(z.string(), z.unknown()).default({}).describe("query e parâmetros de caminho, ex.: { reservationID: '123' }"),
				corpo: z.record(z.string(), z.unknown()).optional().describe("corpo JSON, só para POST de busca/consulta"),
				paginas: z.number().int().min(1).max(10).default(1).describe("API clássica: quantas páginas ler; contabilidade: segue o nextPageToken"),
				ignorar_cache: z.boolean().default(false),
			}),
			annotations: READ_ONLY,
		},
		(a) =>
			rodar(ctx, async (ctx) => {
				const { entrada, doCaminho } = exigirFaixa(a.endpoint, a.metodo, "leitura");
				const { caminho, query } = montarChamada(entrada, doCaminho, a.parametros);
				const base = { endpoint: entrada.id, metodo: entrada.metodo, caminho, doc: entrada.doc };

				// Cache de cadastros: só sem filtros (além de paginação) e sem corpo.
				const cacheavel = !!ctx.kv && ESTATICOS.has(entrada.id) && !a.corpo && Object.keys(query).every((k) => PAGINACAO.has(k));
				const chaveCache = `cache:v1:${entrada.id}:${new URLSearchParams(query).toString()}:${a.paginas}`;
				if (cacheavel && !a.ignorar_cache) {
					const guardado = await ctx.kv!.get(chaveCache);
					if (guardado) return { ...base, cache: "hit", chamadas_cloudbeds: 0, resposta: JSON.parse(guardado) };
				}

				const client = ctx.makeClient();
				let resposta: unknown;
				let paginasLidas = 1;
				const classica = entrada.caminho.startsWith("/api/v1.");
				const aceitaPagina = entrada.parametros.some((p) => p.nome === "pageNumber");
				if (entrada.metodo === "GET" && classica && aceitaPagina && a.paginas > 1) {
					// Junta as páginas de `data` enquanto vierem cheias.
					const tamanho = Number(query.pageSize ?? 100);
					const itens: unknown[] = [];
					let ultima: Record<string, unknown> = {};
					let lidas = 0;
					for (let p = Number(query.pageNumber ?? 1); lidas < a.paginas && client.callsRemaining > 0; p++) {
						ultima = await client.chamar<Record<string, unknown>>({ metodo: "GET", caminho, query: { ...query, pageNumber: p, pageSize: tamanho } });
						lidas++;
						const dados = Array.isArray(ultima.data) ? ultima.data : [];
						itens.push(...dados);
						const total = typeof ultima.total === "number" ? ultima.total : null;
						if (dados.length < tamanho || (total !== null && itens.length >= total)) break;
					}
					paginasLidas = lidas;
					resposta = { ...ultima, data: itens, count: itens.length };
				} else if (entrada.metodo === "POST" && a.paginas > 1) {
					// Contabilidade: segue o nextPageToken.
					const itens: unknown[] = [];
					let corpo: Record<string, unknown> = { ...(a.corpo ?? {}) };
					let ultima: Record<string, unknown> = {};
					let lidas = 0;
					while (lidas < a.paginas && client.callsRemaining > 0) {
						ultima = await client.chamar<Record<string, unknown>>({ metodo: "POST", caminho, host: entrada.host, query, json: corpo, tipo: "leitura" });
						lidas++;
						const lista = Object.values(ultima).find(Array.isArray) as unknown[] | undefined;
						itens.push(...(lista ?? []));
						const token = ultima.nextPageToken;
						if (!token) break;
						corpo = { ...corpo, pageToken: token };
					}
					paginasLidas = lidas;
					resposta = { ...ultima, itens_lidos: itens.length, itens };
				} else {
					resposta = await client.chamar({
						metodo: entrada.metodo as "GET" | "POST",
						caminho,
						host: entrada.host,
						query,
						json: entrada.metodo === "POST" ? (a.corpo ?? {}) : undefined,
						// Só chega aqui o que o catálogo classifica como leitura (POST de busca/consulta incluído).
						tipo: "leitura",
					});
				}

				if (cacheavel) await ctx.kv!.put(chaveCache, JSON.stringify(resposta), { expirationTtl: CACHE_TTL_S });
				return { ...base, cache: cacheavel ? "miss" : "nao_se_aplica", paginas_lidas: paginasLidas, chamadas_cloudbeds: client.diagnostico.chamadas_cloudbeds, resposta };
			}),
	);

	registrarEscrever(server, ctx);
}
