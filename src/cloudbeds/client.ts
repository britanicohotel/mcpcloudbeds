/**
 * Cliente HTTP da Cloudbeds.
 *
 * Fatos da documentação oficial em que este arquivo se apoia
 * (https://developers.cloudbeds.com/reference/tech-specs):
 *   - base https://api.cloudbeds.com; a API clássica fica em /api/v1.3/<método>
 *   - chave no cabeçalho `x-api-key` (ou Bearer)
 *   - `X-PROPERTY-ID` recomendado em toda chamada (obrigatório na Insights)
 *   - GET/DELETE com query string; POST/PUT clássicos em x-www-form-urlencoded
 *   - limite de 10 requisições/s; toda resposta traz `X-Request-ID`
 *
 * Ritmo, novas tentativas, disjuntor, deduplicação e cache ficam no portão
 * (src/cloudbeds/portao.ts). Em produção ele roda num Durable Object único, e
 * este cliente só fala com ele (`transporte`). Aqui fica o orçamento de
 * chamadas por requisição, que protege o teto de subrequisições do Workers.
 *
 * O cliente fala com qualquer endpoint, mas quem decide O QUE pode ser chamado
 * é o catálogo (src/cloudbeds/catalogo.ts): as ferramentas só chamam `chamar`
 * com entradas do catálogo, e escrita só passa por cloudbeds_escrever (prévia,
 * token e auditoria). Ver CLAUDE.md, regra 1.
 */

import { cacheEmMemoria, enviarComFetch, Portao, type MetodoHttp, type OpcoesPortao, type PedidoHttp, type ResultadoPortao } from "./portao";

export const API_BASE = "https://api.cloudbeds.com";
const CLASSIC_PREFIX = "/api/v1.3/";

/** Folga abaixo do teto de 50 subrequisições do plano Free. */
export const DEFAULT_SUBREQUEST_BUDGET = 40;

export class CloudbedsError extends Error {
	constructor(
		message: string,
		public readonly status: number,
		public readonly requestId: string | null,
		public readonly endpoint: string,
	) {
		super(message);
		this.name = "CloudbedsError";
	}
}

/** Texto fixo que o Claude recebe enquanto o segredo CLOUDBEDS_API_KEY não existe. */
export const MISSING_KEY_MESSAGE = "chave da Cloudbeds ainda não configurada";

/**
 * O Worker sobe e responde sem a chave: só as ferramentas que falam com a
 * Cloudbeds recusam, com esta mensagem, antes de qualquer chamada de rede.
 */
export class MissingApiKeyError extends Error {
	constructor() {
		super(
			`${MISSING_KEY_MESSAGE} (o segredo CLOUDBEDS_API_KEY não foi definido neste Worker). ` +
				"Nenhuma chamada à Cloudbeds foi feita.",
		);
		this.name = "MissingApiKeyError";
	}
}

/** Taxa, fila ou disjuntor: nada foi enviado (ou o que foi recebeu 429). */
export class LimiteCloudbedsError extends CloudbedsError {
	constructor(
		message: string,
		endpoint: string,
		public readonly aposS: number | undefined,
	) {
		super(message, 429, null, endpoint);
		this.name = "LimiteCloudbedsError";
	}
}

/** Escrita sem resposta clara (rede, tempo esgotado ou 5xx): pode ter sido aplicada. Nunca repetida. */
export class ResultadoIncertoError extends CloudbedsError {
	constructor(message: string, endpoint: string) {
		super(message, 0, null, endpoint);
		this.name = "ResultadoIncertoError";
	}
}

export class BudgetExceededError extends Error {
	constructor(public readonly budget: number) {
		super(
			`Esta consulta precisaria de mais de ${budget} chamadas à Cloudbeds numa única requisição. ` +
				"Divida o período em partes menores.",
		);
		this.name = "BudgetExceededError";
	}
}

export type Query = Record<string, string | number | boolean | undefined | null>;

/**
 * x-www-form-urlencoded no estilo da API clássica (PHP): objetos e listas
 * aninhados viram colchetes, ex.: rates[0][interval][startDate]=2026-12-08.
 */
export function encodeForm(obj: Record<string, unknown>): string {
	const pares: string[] = [];
	const add = (chave: string, v: unknown) => {
		if (v === undefined || v === null) return;
		if (Array.isArray(v)) v.forEach((x, i) => add(`${chave}[${i}]`, x));
		else if (typeof v === "object") for (const [k, x] of Object.entries(v as Record<string, unknown>)) add(`${chave}[${k}]`, x);
		else pares.push(`${encodeURIComponent(chave)}=${encodeURIComponent(String(v))}`);
	};
	for (const [k, v] of Object.entries(obj)) add(k, v);
	return pares.join("&");
}

/** Caminho até a Cloudbeds: o Durable Object em produção, um portão local nos testes. */
export interface Transporte {
	enviar(pedido: PedidoHttp): Promise<ResultadoPortao>;
}

/** Portão próprio com fetch direto: testes e uso fora do Worker. */
export function transporteLocal(fetchImpl: typeof fetch, chave: string, opcoes: Omit<OpcoesPortao, "enviar"> = {}): Transporte {
	const portao = new Portao({ cache: cacheEmMemoria(), ...opcoes, enviar: enviarComFetch(fetchImpl, normalizarChave(chave)) });
	return { enviar: (p) => portao.executar(p) };
}

/** Chave colada no painel pode trazer espaço, quebra de linha ou aspas nas pontas. */
export function normalizarChave(chave: string): string {
	return chave.trim().replace(/^(["'])(.*)\1$/, "$2");
}

export interface OpcoesChamada {
	/** Padrão: GET é leitura; o resto é escrita (na dúvida, não repete). */
	tipo?: "leitura" | "escrita";
	/** Leitura: guarda a resposta no portão por este prazo. */
	cacheTtlS?: number;
	ignorarCache?: boolean;
}

/** Resumo das chamadas de uma ferramenta, devolvido junto com a resposta. */
export interface DiagnosticoChamadas {
	chamadas_cloudbeds: number;
	do_cache: number;
	deduplicadas: number;
	espera_fila_ms: number;
	respostas_429: number;
}

export interface CloudbedsConfig {
	/** undefined quando o segredo CLOUDBEDS_API_KEY não existe no Worker (ver src/env.d.ts). */
	apiKey: string | undefined;
	propertyId: string;
	/** Produção: o portão no Durable Object (src/cloudbeds/fabrica.ts). */
	transporte?: Transporte;
	/** Sem transporte: fetch direto atrás de um portão só deste cliente. */
	fetchImpl?: typeof fetch;
	budget?: number;
}

export class CloudbedsClient {
	private readonly transporte: Transporte;
	private readonly budget: number;
	private used = 0;
	private readonly diag: DiagnosticoChamadas = {
		chamadas_cloudbeds: 0,
		do_cache: 0,
		deduplicadas: 0,
		espera_fila_ms: 0,
		respostas_429: 0,
	};

	constructor(private readonly cfg: CloudbedsConfig) {
		// Segredo ausente chega como undefined no Worker; vazio ou só espaços também conta como ausente.
		if (!cfg.apiKey?.trim()) throw new MissingApiKeyError();
		this.transporte = cfg.transporte ?? transporteLocal(cfg.fetchImpl ?? fetch.bind(globalThis), cfg.apiKey);
		this.budget = cfg.budget ?? DEFAULT_SUBREQUEST_BUDGET;
	}

	/** Chamadas que de fato saíram para a Cloudbeds, cache, fila e 429 deste cliente. */
	get diagnostico(): DiagnosticoChamadas {
		return { ...this.diag };
	}

	/** Se a última resposta veio do cache do portão. */
	ultimaDoCache = false;

	get propertyId(): string {
		return this.cfg.propertyId;
	}

	get callsUsed(): number {
		return this.used;
	}

	get callsRemaining(): number {
		return this.budget - this.used;
	}

	/** GET na API clássica v1.3, ex.: classic("getReservations", {...}). */
	async classic<T = unknown>(method: string, query: Query = {}, opcoes: OpcoesChamada = {}): Promise<T> {
		const body = await this.request(
			"GET",
			`${CLASSIC_PREFIX}${method}`,
			{ propertyID: this.cfg.propertyId, ...query },
			undefined,
			undefined,
			opcoes,
		);
		// A API clássica responde 200 com { success: false, message } em vários erros.
		if (body && typeof body === "object" && (body as { success?: unknown }).success === false) {
			const msg = (body as { message?: string }).message ?? "erro sem mensagem";
			throw new CloudbedsError(`Cloudbeds recusou ${method}: ${msg}`, 200, null, method);
		}
		return body as T;
	}

	/** Chamada às APIs REST novas (Insights etc.), corpo JSON. */
	async rest<T = unknown>(
		method: "GET" | "POST",
		path: string,
		query: Query = {},
		json?: unknown,
		opcoes: OpcoesChamada = {},
	): Promise<T> {
		return (await this.request(method, path, query, json === undefined ? undefined : { json }, undefined, opcoes)) as T;
	}

	/** X-Request-ID da última resposta (para auditoria e suporte). */
	lastRequestId: string | null = null;

	/**
	 * Chamada genérica a um endpoint do catálogo. Na API clássica, acrescenta
	 * propertyID (query no GET, corpo no POST/PUT) e transforma `success: false`
	 * em erro. Corpo em form-urlencoded (clássica) ou JSON (demais APIs).
	 */
	async chamar<T = unknown>(op: {
		metodo: MetodoHttp;
		caminho: string;
		host?: string;
		query?: Query;
		json?: unknown;
		form?: Record<string, unknown>;
		/** POST de busca/consulta (ex.: Insights, transações da contabilidade) é leitura. */
		tipo?: "leitura" | "escrita";
	}): Promise<T> {
		const classica = /^\/api\/v1\.\d+\//.test(op.caminho);
		const query: Query = { ...(op.query ?? {}) };
		let form = op.form;
		if (classica && op.metodo === "GET" && query.propertyID === undefined && query.propertyIDs === undefined) query.propertyID = this.cfg.propertyId;
		if (classica && form && form.propertyID === undefined) form = { propertyID: this.cfg.propertyId, ...form };
		const corpo = form !== undefined ? { form } : op.json !== undefined ? { json: op.json } : undefined;
		const body = await this.request(op.metodo, op.caminho, query, corpo, op.host, { tipo: op.tipo });
		if (classica && body && typeof body === "object" && (body as { success?: unknown }).success === false) {
			const msg = (body as { message?: string }).message ?? "erro sem mensagem";
			throw new CloudbedsError(`Cloudbeds recusou ${op.caminho}: ${msg}`, 200, this.lastRequestId, op.caminho);
		}
		return body as T;
	}

	private async request(
		method: MetodoHttp,
		path: string,
		query: Query,
		corpo?: { json?: unknown; form?: Record<string, unknown> },
		host?: string,
		opcoes: OpcoesChamada = {},
	): Promise<unknown> {
		if (this.used >= this.budget) throw new BudgetExceededError(this.budget);
		this.used += 1;

		// Só hosts da Cloudbeds (o catálogo é gerado da documentação oficial); o portão confere de novo.
		const base = host && /(^|\.)cloudbeds\.com$/.test(host) ? `https://${host}` : API_BASE;
		const url = new URL(path, base);
		for (const [k, v] of Object.entries(query)) {
			if (v === undefined || v === null || v === "") continue;
			url.searchParams.set(k, String(v));
		}

		const cabecalhos: Record<string, string> = {
			"X-PROPERTY-ID": this.cfg.propertyId,
			accept: "application/json",
		};
		let payload: string | undefined;
		if (corpo?.form !== undefined) {
			cabecalhos["content-type"] = "application/x-www-form-urlencoded";
			payload = encodeForm(corpo.form);
		} else if (corpo?.json !== undefined) {
			cabecalhos["content-type"] = "application/json";
			payload = JSON.stringify(corpo.json);
		}
		const tipo = opcoes.tipo ?? (method === "GET" ? "leitura" : "escrita");
		const pedido: PedidoHttp = {
			metodo: method,
			url: url.toString(),
			cabecalhos,
			corpo: payload,
			tipo,
			// As APIs novas (contabilidade, v2, perfis...) documentam autenticação Bearer;
			// a clássica e a Insights funcionam com x-api-key (verificado em 24/11/2026).
			bearer: !/^\/(api\/v1\.|datainsights\/)/.test(path),
			cacheTtlS: tipo === "leitura" ? opcoes.cacheTtlS : undefined,
			ignorarCache: opcoes.ignorarCache,
		};

		let r: ResultadoPortao;
		try {
			r = await this.transporte.enviar(pedido);
		} catch (err) {
			// O portão falhou por dentro: para escrita, não se sabe se ela saiu.
			const msg = (err as Error)?.message ?? String(err);
			if (tipo === "escrita") {
				throw new ResultadoIncertoError(
					`RESULTADO INCERTO: falha no portão da Cloudbeds (${msg}) em ${method} ${path}. Confira o estado atual antes de tentar de novo.`,
					path,
				);
			}
			// Nunca inclui a URL completa: a query pode carregar nome de hóspede.
			throw new CloudbedsError(`Falha ao chamar ${path}: ${msg}`, 0, null, path);
		}
		this.diag.chamadas_cloudbeds += r.diag.requisicoes;
		this.diag.do_cache += r.diag.daCache ? 1 : 0;
		this.diag.deduplicadas += r.diag.deduplicada ? 1 : 0;
		this.diag.espera_fila_ms += Math.round(r.diag.esperaMs);
		this.diag.respostas_429 += r.diag.respostas429;

		if (r.tipo === "falha") {
			this.ultimaDoCache = false;
			if (r.motivo === "limite") throw new LimiteCloudbedsError(r.mensagem, path, r.aposS);
			if (r.motivo === "incerto") throw new ResultadoIncertoError(r.mensagem, path);
			throw new CloudbedsError(`Falha ao chamar ${path}: ${r.mensagem}`, 0, null, path);
		}
		this.ultimaDoCache = r.diag.daCache;
		const requestId = r.requestId;
		this.lastRequestId = requestId;
		const text = r.corpo;
		if (r.status < 200 || r.status >= 300) {
			throw new CloudbedsError(
				`Cloudbeds respondeu HTTP ${r.status} em ${path}: ${text.slice(0, 300)}`,
				r.status,
				requestId,
				path,
			);
		}
		try {
			return text ? JSON.parse(text) : null;
		} catch {
			throw new CloudbedsError(
				`Resposta não-JSON em ${path}: ${text.slice(0, 200)}`,
				r.status,
				requestId,
				path,
			);
		}
	}
}
