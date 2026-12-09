/**
 * Catálogo de endpoints da Cloudbeds, gerado da documentação oficial por
 * `scripts/gerar-catalogo.mjs` (não editar o JSON à mão; regenerar).
 *
 * Nenhuma ferramenta executa endpoint fora do catálogo. A faixa decide quem pode:
 *   leitura   → cloudbeds_ler (e as ferramentas dedicadas)
 *   escrita   → só cloudbeds_escrever, com prévia, token e auditoria
 *   bloqueada → ninguém (CLAUDE.md, regra 1)
 */
import dados from "./catalogo.json";

export type Faixa = "leitura" | "escrita" | "bloqueada";

export interface Parametro {
	nome: string;
	em: string;
	obrigatorio: boolean;
	tipo: string;
}

export interface EntradaCatalogo {
	id: string;
	api: string;
	metodo: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
	caminho: string;
	host?: string;
	faixa: Faixa;
	motivo: string;
	escopos: string[];
	resumo: string;
	parametros: Parametro[];
	corpo?: { formato: string; campos: { nome: string; obrigatorio: boolean; tipo: string }[] };
	doc: string;
}

export interface Catalogo {
	fonte: string;
	gerado_em: string;
	total: number;
	por_api: Record<string, number>;
	por_faixa: Record<string, number>;
	entradas: EntradaCatalogo[];
}

export const CATALOGO = dados as unknown as Catalogo;
export const APIS = Object.keys(CATALOGO.por_api);

const CLASSICA = "/api/v1.3/";
const METODOS = /^(GET|POST|PUT|PATCH|DELETE)\s+(\S+)$/i;

function padraoDoCaminho(caminho: string): RegExp {
	const partes = caminho.split(/\{[^}]+\}/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	return new RegExp(`^${partes.join("[^/]+")}/?$`);
}

function nomesDoCaminho(caminho: string): string[] {
	return [...caminho.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!);
}

export type Resolucao =
	| { entrada: EntradaCatalogo; doCaminho: Record<string, string> }
	| { erro: string };

/**
 * Acha a entrada pelo id (ex.: "getReservations", sem diferenciar maiúsculas),
 * pelo caminho (com ou sem parâmetros preenchidos; nome solto da API clássica
 * vira /api/v1.3/<nome>) ou por "MÉTODO caminho".
 */
export function resolverEndpoint(ref: string, metodo?: string): Resolucao {
	let alvo = ref.trim();
	let met = metodo?.toUpperCase();
	const m = alvo.match(METODOS);
	if (m) {
		met = m[1]!.toUpperCase();
		alvo = m[2]!;
	}
	const porId = CATALOGO.entradas.filter((e) => e.id.toLowerCase() === alvo.toLowerCase());
	if (porId.length === 1 && (!met || porId[0]!.metodo === met)) return { entrada: porId[0]!, doCaminho: {} };

	const caminho = alvo.startsWith("/") ? alvo.split("?")[0]! : `${CLASSICA}${alvo}`;
	const candidatos = CATALOGO.entradas.filter((e) => padraoDoCaminho(e.caminho).test(caminho) && (!met || e.metodo === met));
	if (candidatos.length === 0) {
		return { erro: `"${ref}" não está no catálogo${met ? ` com o método ${met}` : ""}. Use cloudbeds_catalogo para procurar.` };
	}
	// Caminho literal vence o que só casa por parâmetro (ex.: /tags/bulk vs /tags/{id}).
	const literal = candidatos.filter((e) => e.caminho === caminho || e.caminho === `${caminho}/`);
	const escolhidos = literal.length ? literal : candidatos;
	if (escolhidos.length > 1) {
		return {
			erro: `"${ref}" corresponde a ${escolhidos.length} endpoints (${escolhidos.map((e) => `${e.metodo} ${e.caminho}`).join("; ")}). Informe o método.`,
		};
	}
	const entrada = escolhidos[0]!;
	const doCaminho: Record<string, string> = {};
	const nomes = nomesDoCaminho(entrada.caminho);
	if (nomes.length) {
		const valores = caminho.match(new RegExp(padraoDoCaminho(entrada.caminho).source.replace(/\[\^\/\]\+/g, "([^/]+)")));
		nomes.forEach((n, i) => {
			const v = valores?.[i + 1];
			if (v && !/^\{.*\}$/.test(decodeURIComponent(v))) doCaminho[n] = decodeURIComponent(v);
		});
	}
	return { entrada, doCaminho };
}

/**
 * Monta o caminho concreto. Parâmetros de caminho saem de `doCaminho` ou de
 * `parametros` (e são retirados dele); o resto de `parametros` vira query.
 */
export function montarChamada(
	entrada: EntradaCatalogo,
	doCaminho: Record<string, string>,
	parametros: Record<string, unknown>,
): { caminho: string; query: Record<string, string> } {
	const resto: Record<string, unknown> = { ...parametros };
	const caminho = entrada.caminho.replace(/\{([^}]+)\}/g, (_, nome: string) => {
		const v = doCaminho[nome] ?? resto[nome];
		delete resto[nome];
		if (v === undefined || v === null || v === "") throw new Error(`falta o parâmetro de caminho "${nome}" para ${entrada.metodo} ${entrada.caminho}`);
		return encodeURIComponent(String(v));
	});
	const query: Record<string, string> = {};
	for (const [k, v] of Object.entries(resto)) {
		if (v === undefined || v === null || v === "") continue;
		query[k] = Array.isArray(v) ? v.join(",") : typeof v === "object" ? JSON.stringify(v) : String(v);
	}
	return { caminho, query };
}

/** Procura por palavras (todas precisam aparecer) em id, caminho, resumo e API. */
export function buscarNoCatalogo(f: { busca?: string; api?: string; faixa?: Faixa; metodo?: string }): EntradaCatalogo[] {
	const termos = (f.busca ?? "").toLowerCase().split(/\s+/).filter(Boolean);
	return CATALOGO.entradas.filter((e) => {
		if (f.api && e.api !== f.api) return false;
		if (f.faixa && e.faixa !== f.faixa) return false;
		if (f.metodo && e.metodo !== f.metodo.toUpperCase()) return false;
		const texto = `${e.id} ${e.caminho} ${e.resumo} ${e.api}`.toLowerCase();
		return termos.every((t) => texto.includes(t));
	});
}

/** Cadastros que mudam pouco: a leitura genérica guarda no KV por algumas horas. */
export const ESTATICOS = new Set([
	"getRooms",
	"getRoomTypes",
	"getSources",
	"getHotels",
	"getHotelDetails",
	"getItems",
	"getItemCategories",
	"getPaymentMethods",
	"getHousekeepers",
]);
