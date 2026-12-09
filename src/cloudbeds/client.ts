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
 * Duas proteções que não vêm da Cloudbeds, vêm do plano gratuito do Workers:
 *   - orçamento de subrequisições por invocação (o teto do plano é 50)
 *   - espaçamento mínimo entre chamadas, para não estourar 10 req/s
 *
 * O cliente fala com qualquer endpoint, mas quem decide O QUE pode ser chamado
 * é o catálogo (src/cloudbeds/catalogo.ts): as ferramentas só chamam `chamar`
 * com entradas do catálogo, e escrita só passa por cloudbeds_escrever (prévia,
 * token e auditoria). Ver CLAUDE.md, regra 1.
 */

export const API_BASE = "https://api.cloudbeds.com";
const CLASSIC_PREFIX = "/api/v1.3/";

/** Folga abaixo do teto de 50 subrequisições do plano Free. */
export const DEFAULT_SUBREQUEST_BUDGET = 40;
/** 10 req/s documentado; 120 ms dá margem para o relógio do Worker. */
const MIN_INTERVAL_MS = 120;
const TIMEOUT_MS = 20_000;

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

export interface CloudbedsConfig {
	/** undefined quando o segredo CLOUDBEDS_API_KEY não existe no Worker (ver src/env.d.ts). */
	apiKey: string | undefined;
	propertyId: string;
	fetchImpl?: typeof fetch;
	budget?: number;
	/** Injetável nos testes para não esperar de verdade. */
	sleep?: (ms: number) => Promise<void>;
}

export class CloudbedsClient {
	private readonly fetchImpl: typeof fetch;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly budget: number;
	private readonly apiKey: string;
	private used = 0;
	private lastCallAt = 0;

	constructor(private readonly cfg: CloudbedsConfig) {
		// Segredo ausente chega como undefined no Worker; vazio ou só espaços também conta como ausente.
		if (!cfg.apiKey?.trim()) throw new MissingApiKeyError();
		// Chave colada no painel pode trazer espaço, quebra de linha ou aspas nas pontas.
		this.apiKey = cfg.apiKey.trim().replace(/^(["'])(.*)\1$/, "$2");
		this.fetchImpl = cfg.fetchImpl ?? fetch.bind(globalThis);
		this.sleep = cfg.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
		this.budget = cfg.budget ?? DEFAULT_SUBREQUEST_BUDGET;
	}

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
	async classic<T = unknown>(method: string, query: Query = {}): Promise<T> {
		const body = await this.request("GET", `${CLASSIC_PREFIX}${method}`, {
			propertyID: this.cfg.propertyId,
			...query,
		});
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
	): Promise<T> {
		return (await this.request(method, path, query, json === undefined ? undefined : { json })) as T;
	}

	/** X-Request-ID da última resposta (para auditoria e suporte). */
	lastRequestId: string | null = null;

	/**
	 * Chamada genérica a um endpoint do catálogo. Na API clássica, acrescenta
	 * propertyID (query no GET, corpo no POST/PUT) e transforma `success: false`
	 * em erro. Corpo em form-urlencoded (clássica) ou JSON (demais APIs).
	 */
	async chamar<T = unknown>(op: {
		metodo: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
		caminho: string;
		host?: string;
		query?: Query;
		json?: unknown;
		form?: Record<string, unknown>;
	}): Promise<T> {
		const classica = /^\/api\/v1\.\d+\//.test(op.caminho);
		const query: Query = { ...(op.query ?? {}) };
		let form = op.form;
		if (classica && op.metodo === "GET" && query.propertyID === undefined && query.propertyIDs === undefined) query.propertyID = this.cfg.propertyId;
		if (classica && form && form.propertyID === undefined) form = { propertyID: this.cfg.propertyId, ...form };
		const corpo = form !== undefined ? { form } : op.json !== undefined ? { json: op.json } : undefined;
		const body = await this.request(op.metodo, op.caminho, query, corpo, op.host);
		if (classica && body && typeof body === "object" && (body as { success?: unknown }).success === false) {
			const msg = (body as { message?: string }).message ?? "erro sem mensagem";
			throw new CloudbedsError(`Cloudbeds recusou ${op.caminho}: ${msg}`, 200, this.lastRequestId, op.caminho);
		}
		return body as T;
	}

	private async request(
		method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
		path: string,
		query: Query,
		corpo?: { json?: unknown; form?: Record<string, unknown> },
		host?: string,
	): Promise<unknown> {
		if (this.used >= this.budget) throw new BudgetExceededError(this.budget);
		this.used += 1;

		const wait = this.lastCallAt + MIN_INTERVAL_MS - Date.now();
		if (this.lastCallAt && wait > 0) await this.sleep(wait);
		this.lastCallAt = Date.now();

		// Só hosts da Cloudbeds (o catálogo é gerado da documentação oficial).
		const base = host && /(^|\.)cloudbeds\.com$/.test(host) ? `https://${host}` : API_BASE;
		const url = new URL(path, base);
		for (const [k, v] of Object.entries(query)) {
			if (v === undefined || v === null || v === "") continue;
			url.searchParams.set(k, String(v));
		}

		const headers: Record<string, string> = {
			"x-api-key": this.apiKey,
			"X-PROPERTY-ID": this.cfg.propertyId,
			accept: "application/json",
		};
		// As APIs novas (contabilidade, v2, perfis...) documentam autenticação Bearer;
		// a clássica e a Insights funcionam com x-api-key (verificado em 24/11/2026).
		if (!/^\/(api\/v1\.|datainsights\/)/.test(path)) headers.authorization = `Bearer ${this.apiKey}`;
		let payload: string | undefined;
		if (corpo?.form !== undefined) {
			headers["content-type"] = "application/x-www-form-urlencoded";
			payload = encodeForm(corpo.form);
		} else if (corpo?.json !== undefined) {
			headers["content-type"] = "application/json";
			payload = JSON.stringify(corpo.json);
		}

		let res: Response;
		try {
			res = await this.fetchImpl(url.toString(), {
				method,
				headers,
				body: payload,
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
		} catch (err) {
			// Nunca inclui a URL completa: a query pode carregar nome de hóspede.
			throw new CloudbedsError(
				`Falha de rede ao chamar ${path}: ${(err as Error).message}`,
				0,
				null,
				path,
			);
		}

		const requestId = res.headers.get("x-request-id");
		this.lastRequestId = requestId;
		const text = await res.text();
		if (!res.ok) {
			throw new CloudbedsError(
				`Cloudbeds respondeu HTTP ${res.status} em ${path}: ${text.slice(0, 300)}`,
				res.status,
				requestId,
				path,
			);
		}
		try {
			return text ? JSON.parse(text) : null;
		} catch {
			throw new CloudbedsError(
				`Resposta não-JSON em ${path}: ${text.slice(0, 200)}`,
				res.status,
				requestId,
				path,
			);
		}
	}
}
