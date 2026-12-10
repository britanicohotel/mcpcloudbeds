/**
 * Escrita genérica na Cloudbeds: `cloudbeds_escrever` (etapa E4, decisões de
 * 09/12/2026; CLAUDE.md, regra 1).
 *
 * Duas chamadas, sempre:
 *   1. PRÉVIA (sem `confirmacao`): valida contra o catálogo, lê o estado atual
 *      quando há leitura correspondente e guarda o pedido no KV com um token de
 *      uso único, válido por 10 minutos, preso ao login de quem pediu.
 *   2. EXECUÇÃO (com `confirmacao`): confere login e dados, apaga o token, só
 *      executa se houver onde auditar, relê e registra no D1.
 *
 * Nunca executa: endpoint fora do catálogo, faixa bloqueada (financeiro,
 * exclusões, cartões, usuários/credenciais, fechaduras, anonimização, webhooks),
 * troca de quarto com mudança de preço (adjustPrice/overrideRates).
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { montarChamada, resolverEndpoint, type EntradaCatalogo } from "../cloudbeds/catalogo";
import { ResultadoIncertoError, type CloudbedsClient } from "../cloudbeds/client";
import { isCardKey, removerCartoes } from "../privacy";
import type { ToolContext } from "./register";
import { ErroComDados, rodar } from "./resultado";

/** Um registro de escrita, sem dado pessoal de hóspede (decisão 2). */
export interface RegistroEscrita {
	quando: string;
	login: string;
	endpoint: string;
	metodo: string;
	caminho: string;
	parametros: string;
	antes: string | null;
	depois: string | null;
	status: string;
	request_id: string | null;
	detalhe: string | null;
}

export interface Auditoria {
	registrar(r: RegistroEscrita): Promise<void>;
}

export const TOKEN_TTL_S = 600;
const PREFIXO = "escrita:";
const LIMITE_AUDITORIA = 4000;

/** Campos que, verdadeiros, transformam a troca de quarto em ajuste de preço. */
const CAMPOS_FINANCEIROS = ["adjustPrice", "overrideRates"];

// ---------------------------------------------------------------- dados pessoais na auditoria

// Nome do campo contém o assunto (guestEmail, guestCellPhone, guestAddress1...) ou é
// nome de pessoa. roomName e sourceName não casam: não são dado de hóspede.
const PII =
	/^(.*email.*|.*phone.*|.*address.*|.*zip.*|.*birth.*|.*document.*|.*taxid.*|.*nationality.*|.*gender.*|guestlist|customfields|(guest|first|last|full|contact|holder)?name|guest(first|last)name)$/i;
const TEXTO_LIVRE = /note|comment|reason|message|description/i;
// sendEmailConfirmation, sendStatusChangeEmail...: casam com PII pelo "email", mas
// com valor liga/desliga são opção do pedido, não dado de hóspede.
const OPCAO_DE_ENVIO = /^send\w*email\w*$/i;
const ligaDesliga = (x: unknown) => typeof x === "boolean" || (typeof x === "string" && /^(true|false|0|1)$/i.test(x));

async function resumoCripto(texto: string): Promise<string> {
	const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(texto));
	return [...new Uint8Array(h)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Cópia para a auditoria: tira dado pessoal de hóspede e troca texto livre
 * (notas, comentários) por tamanho + resumo criptográfico.
 */
export async function semDadosPessoais(v: unknown, chave = ""): Promise<unknown> {
	if (Array.isArray(v)) return Promise.all(v.map((x) => semDadosPessoais(x)));
	if (v && typeof v === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
			if (PII.test(k) && !(OPCAO_DE_ENVIO.test(k) && ligaDesliga(x))) continue;
			out[k] = await semDadosPessoais(x, k);
		}
		return out;
	}
	if (typeof v === "string" && TEXTO_LIVRE.test(chave)) return { tamanho: v.length, sha256: await resumoCripto(v) };
	return v;
}

async function paraAuditoria(v: unknown): Promise<string | null> {
	if (v === undefined || v === null) return null;
	return JSON.stringify(await semDadosPessoais(removerCartoes(v))).slice(0, LIMITE_AUDITORIA);
}

// ---------------------------------------------------------------- leitura do estado (antes e depois)

type Leitura = { endpoint: string; parametros: Record<string, unknown> } | null;

/**
 * Que leitura mostra o que esta escrita vai mudar. Mapeado para os endpoints
 * operacionais principais; os demais caem no genérico por reservationID/guestID.
 */
export function leituraCorrespondente(e: EntradaCatalogo, p: Record<string, unknown>): Leitura {
	const val = (k: string) => (p[k] === undefined || p[k] === null || p[k] === "" ? undefined : p[k]);
	switch (e.id) {
		case "postReservationNote":
		case "putReservationNote":
			return val("reservationID") ? { endpoint: "getReservationNotes", parametros: { reservationID: val("reservationID") } } : null;
		case "postGuestNote":
		case "putGuestNote":
			return val("guestID") ? { endpoint: "getGuestNotes", parametros: { guestID: val("guestID") } } : null;
		case "postHousekeepingStatus":
			return val("roomID") ? { endpoint: "getHousekeepingStatus", parametros: { roomIDs: val("roomID") } } : null;
		case "patchRate":
		case "putRate": {
			const rates = Array.isArray(p.rates) ? (p.rates as Record<string, unknown>[]) : [];
			const ids = rates.map((r) => r.rateID).filter(Boolean);
			const intervalos = rates.flatMap((r) => (Array.isArray(r.interval) ? r.interval : r.interval ? [r.interval] : [])) as Record<string, unknown>[];
			const datas = intervalos.flatMap((i) => [i.startDate, i.endDate]).filter((d): d is string => typeof d === "string").sort();
			if (!ids.length || !datas.length) return null;
			const fim = new Date(`${datas[datas.length - 1]}T00:00:00Z`);
			fim.setUTCDate(fim.getUTCDate() + 1); // endDate de getRatePlans é o check-out
			return {
				endpoint: "getRatePlans",
				parametros: { rateIDs: ids.join(","), startDate: datas[0], endDate: fim.toISOString().slice(0, 10), detailedRates: true },
			};
		}
		case "postRoomBlock":
		case "putRoomBlock":
			return val("roomBlockID")
				? { endpoint: "getRoomBlocks", parametros: { roomBlockID: val("roomBlockID") } }
				: val("startDate") && val("endDate")
					? { endpoint: "getRoomBlocks", parametros: { startDate: val("startDate"), endDate: val("endDate") } }
					: null;
	}
	if (val("reservationID")) return { endpoint: "getReservation", parametros: { reservationID: val("reservationID") } };
	if (val("guestID")) return { endpoint: "getGuest", parametros: { guestID: val("guestID") } };
	return null;
}

/**
 * Criações (ex.: postReservation) não trazem o ID no pedido: a releitura usa o
 * reservationID ou guestID que a Cloudbeds devolveu, no topo ou em `data`.
 */
export function leituraDoCriado(resposta: unknown): Leitura {
	if (!resposta || typeof resposta !== "object") return null;
	const r = resposta as Record<string, unknown>;
	const d = r.data && typeof r.data === "object" && !Array.isArray(r.data) ? { ...r, ...(r.data as Record<string, unknown>) } : r;
	const id = (k: string) => (typeof d[k] === "string" || typeof d[k] === "number") && d[k] !== "" ? String(d[k]) : undefined;
	if (id("reservationID")) return { endpoint: "getReservation", parametros: { reservationID: id("reservationID") } };
	if (id("guestID")) return { endpoint: "getGuest", parametros: { guestID: id("guestID") } };
	return null;
}

async function lerEstado(client: CloudbedsClient, leitura: Leitura): Promise<unknown> {
	if (!leitura) return { nota: "sem leitura correspondente no conector para este endpoint" };
	const r = resolverEndpoint(leitura.endpoint);
	if ("erro" in r || r.entrada.faixa !== "leitura") return { nota: `leitura ${leitura.endpoint} indisponível no catálogo` };
	try {
		const { caminho, query } = montarChamada(r.entrada, r.doCaminho, leitura.parametros);
		const resposta = await client.chamar({ metodo: "GET", caminho, host: r.entrada.host, query });
		return { endpoint: leitura.endpoint, parametros: leitura.parametros, resposta };
	} catch (err) {
		return { endpoint: leitura.endpoint, erro: (err as Error).message };
	}
}

// ---------------------------------------------------------------- pedido e token

interface Pedido {
	login: string;
	entradaId: string;
	metodo: EntradaCatalogo["metodo"];
	caminho: string;
	host?: string;
	query: Record<string, string>;
	corpo: Record<string, unknown>;
	formato: string | null;
	impressao: string;
	criado_em: string;
	/** Estado lido na prévia, já sem dado pessoal: vai para a auditoria. */
	antes_auditoria: string | null;
}

/** JSON com chaves ordenadas: o mesmo pedido gera sempre o mesmo texto. */
function canonico(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map(canonico).join(",")}]`;
	if (v && typeof v === "object") {
		return `{${Object.keys(v as Record<string, unknown>)
			.sort()
			.map((k) => `${JSON.stringify(k)}:${canonico((v as Record<string, unknown>)[k])}`)
			.join(",")}}`;
	}
	return JSON.stringify(v);
}

async function impressaoDoPedido(entradaId: string, caminho: string, query: Record<string, string>, corpo: Record<string, unknown>) {
	return resumoCripto(canonico({ entradaId, caminho, query, corpo }));
}

function novoToken(): string {
	const b = new Uint8Array(16);
	crypto.getRandomValues(b);
	return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Nomes de campo de cartão em qualquer nível do corpo. */
function camposDeCartao(v: unknown, achados: string[] = []): string[] {
	if (Array.isArray(v)) v.forEach((x) => camposDeCartao(x, achados));
	else if (v && typeof v === "object") {
		for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
			if (isCardKey(k)) achados.push(k);
			camposDeCartao(x, achados);
		}
	}
	return achados;
}

/** Valida o pedido contra a documentação e as guardas financeiras. Lança erro explicativo. */
export function validarPedido(e: EntradaCatalogo, parametros: Record<string, unknown>, corpo: Record<string, unknown>): void {
	const doCaminho = new Set([...e.caminho.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!));
	const naQuery = new Set(e.parametros.filter((p) => p.em !== "path").map((p) => p.nome));
	const estranhosQ = Object.keys(parametros).filter((k) => !doCaminho.has(k) && !naQuery.has(k) && k !== "propertyID");
	if (estranhosQ.length) throw new Error(`parâmetros fora da documentação de ${e.id}: ${estranhosQ.join(", ")}. Aceitos: ${[...doCaminho, ...naQuery].join(", ") || "(nenhum)"}`);

	const campos = e.corpo?.campos ?? [];
	const aceitaLista = campos.some((c) => c.nome === "(lista)");
	if (!e.corpo && Object.keys(corpo).length) throw new Error(`${e.id} não tem corpo na documentação`);
	if (!aceitaLista) {
		const nomes = new Set(campos.map((c) => c.nome));
		const estranhos = Object.keys(corpo).filter((k) => !nomes.has(k));
		if (estranhos.length) throw new Error(`campos fora da documentação de ${e.id}: ${estranhos.join(", ")}. Aceitos: ${[...nomes].join(", ")}`);
		const faltando = campos.filter((c) => c.obrigatorio && c.nome !== "propertyID" && (corpo[c.nome] === undefined || corpo[c.nome] === ""));
		if (faltando.length) throw new Error(`faltam campos obrigatórios em ${e.id}: ${faltando.map((c) => c.nome).join(", ")}`);
	}
	// Cartão nunca entra pelo conector, nem em escrita liberada (ex.: cardToken em postReservation).
	const deCartao = camposDeCartao(corpo);
	if (deCartao.length) throw new Error(`campos de cartão não são aceitos (${deCartao.join(", ")}): cartões ficam BLOQUEADOS (decisão 1).`);
	for (const f of CAMPOS_FINANCEIROS) {
		const v = corpo[f];
		if (v === true || v === "true" || v === 1 || v === "1") {
			throw new Error(`${f}=true muda o preço junto: é ajuste financeiro, BLOQUEADO (decisão de 09/12/2026). Envie sem ${f} ou com false.`);
		}
	}
}

function avisos(e: EntradaCatalogo, corpo: Record<string, unknown>): string[] {
	const a: string[] = [];
	if (e.id === "patchRate" || e.id === "putRate") a.push("A Cloudbeds aplica tarifas por fila: a resposta traz um jobReferenceID, e a mudança pode levar alguns instantes para aparecer.");
	if (corpo.status === "canceled") a.push("Isto CANCELA a reserva.");
	if (corpo.sendStatusChangeEmail === true || corpo.sendStatusChangeEmail === "true") a.push("Vai mandar e-mail ao hóspede (sendStatusChangeEmail).");
	return a;
}

// ---------------------------------------------------------------- ferramenta

export function registrarEscrever(server: McpServer, ctx: ToolContext): void {
	server.registerTool(
		"cloudbeds_escrever",
		{
			title: "Alterar dados na Cloudbeds (com prévia e confirmação)",
			description:
				"Executa uma escrita da faixa 'escrita' do catálogo (ex.: postReservationNote, putReservationNote, postHousekeepingStatus, patchRate, postRoomAssign, putReservation, postRoomCheckIn). " +
				"SEMPRE em duas chamadas: a primeira (sem `confirmacao`) NÃO altera nada; valida, mostra o estado atual e devolve um código de confirmação válido por 10 minutos. " +
				"Mostre a prévia ao usuário e só faça a segunda chamada (mesmo endpoint + `confirmacao`) depois que ele confirmar. " +
				"Bloqueado sempre: financeiro, exclusões, cartões, usuários/credenciais, fechaduras, anonimização e webhooks.",
			inputSchema: z.object({
				endpoint: z.string().min(1).describe("id do catálogo (ex.: postReservationNote) ou 'MÉTODO caminho'"),
				metodo: z.enum(["POST", "PUT", "PATCH"]).optional().describe("só quando o caminho tiver mais de um método"),
				parametros: z.record(z.string(), z.unknown()).default({}).describe("parâmetros de caminho e de query"),
				corpo: z.record(z.string(), z.unknown()).default({}).describe("campos do corpo, com os nomes da documentação (cloudbeds_catalogo, detalhe)"),
				confirmacao: z.string().optional().describe("código devolvido pela prévia; só com ele a escrita acontece"),
			}),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
		},
		(a) =>
			rodar(ctx, async (ctx) => {
				// A chave vem antes de tudo: sem ela, nada a fazer.
				const client = ctx.makeClient();
				const login = ctx.quemChama?.();
				if (!login) throw new Error("não foi possível identificar o login de quem pediu: escrita recusada.");
				if (!ctx.kv) throw new Error("armazenamento de confirmações indisponível: escrita recusada.");

				const r = resolverEndpoint(a.endpoint, a.metodo);
				if ("erro" in r) throw new Error(r.erro);
				const e = r.entrada;
				if (e.faixa === "bloqueada") throw new Error(`${e.metodo} ${e.caminho} está BLOQUEADO (${e.motivo}). Liberar exige decisão explícita do dono (CLAUDE.md, regra 1).`);
				if (e.faixa === "leitura") throw new Error(`${e.metodo} ${e.caminho} só lê: use cloudbeds_ler.`);

				// ------------------------------------------------ execução
				if (a.confirmacao) {
					const chave = `${PREFIXO}${a.confirmacao}`;
					const guardado = await ctx.kv.get(chave);
					if (!guardado) throw new Error("confirmação inválida, já usada ou vencida (10 minutos). Refaça a prévia.");
					const pedido = JSON.parse(guardado) as Pedido;
					if (pedido.login !== login) throw new Error("esta confirmação foi emitida para outro login: escrita recusada.");
					if (pedido.entradaId !== e.id) throw new Error(`a confirmação é de ${pedido.entradaId}, não de ${e.id}. Refaça a prévia.`);
					const mandouDados = Object.keys(a.parametros).length > 0 || Object.keys(a.corpo).length > 0;
					if (mandouDados) {
						const { caminho, query } = montarChamada(e, r.doCaminho, a.parametros);
						if ((await impressaoDoPedido(e.id, caminho, query, a.corpo)) !== pedido.impressao) {
							throw new Error("os dados mudaram depois da prévia: escrita recusada. Refaça a prévia com os dados novos.");
						}
					}
					if (!ctx.auditoria) throw new Error("auditoria indisponível: escrita recusada.");
					// Uso único: apaga antes de executar.
					await ctx.kv.delete(chave);

					const leitura = leituraCorrespondente(e, { ...pedido.query, ...pedido.corpo });
					const base = { quando: new Date().toISOString(), login, endpoint: e.id, metodo: e.metodo, caminho: pedido.caminho };
					const parametrosAudit = (await paraAuditoria({ query: pedido.query, corpo: pedido.corpo })) ?? "{}";
					let resposta: unknown;
					try {
						resposta = await client.chamar({
							metodo: e.metodo,
							caminho: pedido.caminho,
							host: pedido.host,
							query: pedido.query,
							...(pedido.formato === "form" ? { form: pedido.corpo } : pedido.formato ? { json: pedido.corpo } : {}),
						});
					} catch (err) {
						const incerto = err instanceof ResultadoIncertoError;
						// Escrita incerta (rede, tempo esgotado ou 5xx): o portão NÃO repete. Relê o
						// estado, como a prévia, para quem pediu conferir antes de tentar de novo.
						const estadoAgora = incerto && client.callsRemaining > 0 ? await lerEstado(client, leitura) : null;
						await ctx.auditoria.registrar({
							...base,
							parametros: parametrosAudit,
							antes: pedido.antes_auditoria,
							depois: estadoAgora ? await paraAuditoria(estadoAgora) : null,
							status: incerto ? "incerto" : "erro",
							request_id: client.lastRequestId,
							detalhe: (err as Error).message.slice(0, 500),
						});
						if (incerto) {
							throw new ErroComDados((err as Error).message, {
								status: "RESULTADO INCERTO — não repetido",
								endpoint: e.id,
								estado_atual: estadoAgora ?? { nota: "sem leitura correspondente; confira na Cloudbeds" },
								orientacao:
									"Compare o estado atual com o pedido. Se a mudança não aparece, faça uma prévia nova antes de tentar de novo: a confirmação anterior já foi usada.",
							});
						}
						throw err;
					}
					const requestId = client.lastRequestId;
					const releitura = leitura ?? leituraDoCriado(resposta);
					const depois = client.callsRemaining > 0 ? await lerEstado(client, releitura) : { nota: "sem chamadas restantes para reler" };
					await ctx.auditoria.registrar({
						...base,
						parametros: parametrosAudit,
						antes: pedido.antes_auditoria,
						depois: await paraAuditoria(depois),
						status: "executado",
						request_id: requestId,
						detalhe: await paraAuditoria(resposta),
					});
					return {
						status: "EXECUTADO",
						endpoint: e.id,
						metodo: e.metodo,
						caminho: pedido.caminho,
						resposta,
						estado_depois: depois,
						request_id: requestId,
						avisos: avisos(e, pedido.corpo),
						auditoria: "registrada no D1 (tabela escritas), sem dado pessoal de hóspede",
					};
				}

				// ------------------------------------------------ prévia
				validarPedido(e, a.parametros, a.corpo);
				const { caminho, query } = montarChamada(e, r.doCaminho, a.parametros);
				const leitura = leituraCorrespondente(e, { ...a.parametros, ...a.corpo });
				const antes = await lerEstado(client, leitura);
				const token = novoToken();
				const pedido: Pedido = {
					login,
					entradaId: e.id,
					metodo: e.metodo,
					caminho,
					host: e.host,
					query,
					corpo: a.corpo,
					formato: e.corpo?.formato ?? null,
					impressao: await impressaoDoPedido(e.id, caminho, query, a.corpo),
					criado_em: new Date().toISOString(),
					antes_auditoria: await paraAuditoria(antes),
				};
				await ctx.kv.put(`${PREFIXO}${token}`, JSON.stringify(pedido), { expirationTtl: TOKEN_TTL_S });
				return {
					status: "PRÉVIA — nada foi alterado",
					endpoint: e.id,
					metodo: e.metodo,
					caminho,
					escopos: e.escopos,
					documentacao: e.doc,
					vai_enviar: { query, corpo: a.corpo },
					estado_atual: antes,
					avisos: avisos(e, a.corpo),
					confirmacao: token,
					valida_ate: new Date(Date.now() + TOKEN_TTL_S * 1000).toISOString(),
					para_executar: `Mostre esta prévia ao usuário. Se ele confirmar, chame cloudbeds_escrever com endpoint "${e.id}" e confirmacao "${token}". Uso único, 10 minutos, só para ${login}.`,
				};
			}),
	);
}
