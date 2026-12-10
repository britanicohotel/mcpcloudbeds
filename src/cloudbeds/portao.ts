/**
 * Portão da Cloudbeds: por aqui passa toda requisição HTTP do conector.
 *
 * Em produção há UMA instância, dentro de um Durable Object
 * (src/cloudbeds/portao-do.ts). Por isso o limite vale para todas as
 * invocações e isolates do Worker ao mesmo tempo; um limitador em memória por
 * isolate não serviria, porque cada isolate teria o seu.
 *
 * Fatos em que este arquivo se apoia (Etapa 0, 10/12/2026):
 *   - a FAQ da Cloudbeds limita propriedades a 5 req/s e avisa que estourar
 *     pode SUSPENDER a chave; as especificações técnicas dizem 10 req/s.
 *     Teto absoluto aqui: 5. Padrão: 3;
 *   - a Cloudbeds não manda Retry-After nem X-RateLimit-* numa resposta 200;
 *     num 429, o Retry-After é usado se vier;
 *   - getHotels levou 2,0 s: a concorrência (2) costuma limitar antes da taxa.
 *
 * Regras:
 *   - janela deslizante: no máximo `rps` inícios em qualquer intervalo de 1 s
 *     (um balde de fichas de 3/s com rajada 3 deixaria passar até 6);
 *   - no máximo `maxConcorrencia` requisições abertas ao mesmo tempo;
 *   - fila de até 20 s de espera somada por chamada; passou, erro claro;
 *   - 429: espera o Retry-After (ou 1, 2, 4 s com variação) e pausa TODAS as
 *     chamadas, não só a que recebeu;
 *   - disjuntor: 3 respostas 429 ou 5xx seguidas bloqueiam tudo por 60 s;
 *   - leitura repete em 429, 5xx e falha de rede (até 3 novas tentativas);
 *     escrita repete SÓ em 429. Em falha de rede, tempo esgotado ou 5xx, o
 *     resultado da escrita é incerto e nada é repetido;
 *   - leituras idênticas em andamento viram uma só requisição;
 *   - cache opcional por pedido (o chamador decide o prazo).
 *
 * Este arquivo não usa nada da Cloudflare: os testes rodam a mesma classe com
 * relógio falso e uma Cloudbeds simulada.
 */

/** Teto absoluto de requisições por segundo, qualquer que seja a configuração. */
export const TETO_RPS = 5;

export interface ConfigPortao {
	/** Inícios permitidos em qualquer janela de 1 s (inteiro, 1 a 5). */
	rps: number;
	/** Inícios seguidos sem espaçamento (1 a rps). */
	rajada: number;
	/** Requisições abertas ao mesmo tempo (1 a 5). */
	maxConcorrencia: number;
	/** Espera somada (fila, pausa e intervalo entre tentativas) por chamada. */
	esperaMaxMs: number;
	/** Tempo limite de cada requisição. */
	timeoutMs: number;
	/** Novas tentativas depois da primeira. */
	novasTentativas: number;
	/** Respostas 429 ou 5xx seguidas que abrem o disjuntor. */
	disjuntorFalhas: number;
	/** Quanto tempo o disjuntor fica aberto. */
	disjuntorMs: number;
	/** Base do intervalo entre tentativas sem Retry-After: 1, 2, 4 s. */
	intervaloBaseMs: number;
}

export const CONFIG_PADRAO: ConfigPortao = {
	rps: 3,
	rajada: 3,
	maxConcorrencia: 2,
	esperaMaxMs: 20_000,
	timeoutMs: 15_000,
	novasTentativas: 3,
	disjuntorFalhas: 3,
	disjuntorMs: 60_000,
	intervaloBaseMs: 1_000,
};

function inteiroEntre(valor: unknown, padrao: number, min: number, max: number): number {
	const n = Math.floor(Number(valor));
	if (valor === undefined || valor === null || valor === "" || !Number.isFinite(n) || n < min) return padrao;
	return Math.min(n, max);
}

/**
 * Configuração a partir das variáveis do Worker. Valor ausente ou inválido usa
 * o padrão; valor acima do teto é cortado para o teto (nunca passa de 5 req/s).
 */
export function configDoAmbiente(env: {
	CLOUDBEDS_RPS?: string;
	CLOUDBEDS_BURST?: string;
	CLOUDBEDS_MAX_CONCORRENCIA?: string;
}): ConfigPortao {
	const rps = inteiroEntre(env.CLOUDBEDS_RPS, CONFIG_PADRAO.rps, 1, TETO_RPS);
	const rajada = inteiroEntre(env.CLOUDBEDS_BURST, Math.min(CONFIG_PADRAO.rajada, rps), 1, rps);
	const maxConcorrencia = inteiroEntre(env.CLOUDBEDS_MAX_CONCORRENCIA, CONFIG_PADRAO.maxConcorrencia, 1, TETO_RPS);
	return { ...CONFIG_PADRAO, rps, rajada, maxConcorrencia };
}

/** A mesma regra de corte vale para quem monta a configuração à mão. */
function limitar(c: ConfigPortao): ConfigPortao {
	const rps = inteiroEntre(c.rps, CONFIG_PADRAO.rps, 1, TETO_RPS);
	return {
		...c,
		rps,
		rajada: inteiroEntre(c.rajada, rps, 1, rps),
		maxConcorrencia: inteiroEntre(c.maxConcorrencia, CONFIG_PADRAO.maxConcorrencia, 1, TETO_RPS),
	};
}

// ---------------------------------------------------------------- tipos

export type MetodoHttp = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Uma requisição à Cloudbeds, sem a chave: quem envia acrescenta. */
export interface PedidoHttp {
	metodo: MetodoHttp;
	url: string;
	cabecalhos: Record<string, string>;
	corpo?: string;
	/** Leitura pode ser repetida; escrita só em 429. */
	tipo: "leitura" | "escrita";
	/** As APIs novas (contabilidade, v2, perfis…) pedem também Authorization: Bearer. */
	bearer: boolean;
	/** Só leitura: guarda a resposta por este prazo. */
	cacheTtlS?: number;
	/** Só leitura: não lê do cache (mas grava a resposta nova). */
	ignorarCache?: boolean;
}

export interface Diagnostico {
	/** Requisições HTTP que chegaram a sair para a Cloudbeds (com as novas tentativas). */
	requisicoes: number;
	daCache: boolean;
	deduplicada: boolean;
	/** Fila, pausa global e intervalos entre tentativas. */
	esperaMs: number;
	respostas429: number;
}

export type ResultadoPortao =
	| { tipo: "resposta"; status: number; corpo: string; requestId: string | null; diag: Diagnostico }
	| {
			tipo: "falha";
			/** limite: taxa, fila ou disjuntor. incerto: escrita que pode ou não ter sido aplicada. */
			motivo: "limite" | "incerto" | "rede" | "recusado";
			mensagem: string;
			/** Quando tentar de novo, se se sabe. */
			aposS?: number;
			diag: Diagnostico;
	  };

export interface RespostaBruta {
	status: number;
	corpo: string;
	/** Nomes em minúsculas. */
	cabecalhos: Record<string, string>;
}

export type Enviar = (pedido: PedidoHttp, sinal: AbortSignal) => Promise<RespostaBruta>;

export interface ItemCache {
	status: number;
	corpo: string;
	requestId: string | null;
}

export interface ArmazemCache {
	ler(chave: string, agora: number): Promise<ItemCache | null> | ItemCache | null;
	gravar(chave: string, item: ItemCache, expiraEm: number, agora: number): Promise<void> | void;
}

/** O que precisa sobreviver a um reinício do objeto: pausa e disjuntor. */
export interface EstadoPortao {
	pausaAte: number;
	abertoAte: number;
	falhasSeguidas: number;
}

export type Registro = (evento: string, dados: Record<string, unknown>) => void;

export interface OpcoesPortao {
	config?: ConfigPortao;
	enviar: Enviar;
	cache?: ArmazemCache;
	estado?: EstadoPortao;
	aoMudarEstado?: (e: EstadoPortao) => void;
	log?: Registro;
	agora?: () => number;
	agendar?: (fn: () => void, ms: number) => unknown;
	cancelar?: (h: unknown) => void;
	aleatorio?: () => number;
}

/** Maior resposta guardada no cache (o SQLite do objeto aceita linhas maiores; folga). */
const MAX_CORPO_CACHE = 1_000_000;

/** Só hosts da Cloudbeds, só HTTPS: a chave nunca vai para outro lugar. */
export function destinoPermitido(url: string): boolean {
	try {
		const u = new URL(url);
		return u.protocol === "https:" && /(^|\.)cloudbeds\.com$/.test(u.hostname);
	} catch {
		return false;
	}
}

function caminhoDe(url: string): string {
	try {
		return new URL(url).pathname;
	} catch {
		return "(url inválida)";
	}
}

/** Retry-After em segundos ou data HTTP; nada aproveitável vira null. Teto de 1 h. */
export function retryAfterMs(valor: string | undefined, agora: number): number | null {
	if (!valor) return null;
	const s = Number(valor.trim());
	let ms: number | null = null;
	if (Number.isFinite(s) && s >= 0) ms = s * 1000;
	else {
		const quando = Date.parse(valor);
		if (Number.isFinite(quando)) ms = Math.max(0, quando - agora);
	}
	return ms === null ? null : Math.min(ms, 3_600_000);
}

/** Cache em memória: portão local (testes e scripts). O Durable Object usa o próprio SQLite. */
export function cacheEmMemoria(): ArmazemCache {
	const itens = new Map<string, { item: ItemCache; expiraEm: number }>();
	return {
		ler: (k, agora) => {
			const e = itens.get(k);
			if (!e || e.expiraEm <= agora) return null;
			return e.item;
		},
		gravar: (k, item, expiraEm) => {
			itens.set(k, { item, expiraEm });
		},
	};
}

/** Envio com fetch, acrescentando a chave. Usado pelo Durable Object e pelos testes. */
export function enviarComFetch(fetchImpl: typeof fetch, chave: string): Enviar {
	return async (p, sinal) => {
		const headers: Record<string, string> = { ...p.cabecalhos, "x-api-key": chave };
		if (p.bearer) headers.authorization = `Bearer ${chave}`;
		const res = await fetchImpl(p.url, { method: p.metodo, headers, body: p.corpo, signal: sinal });
		const corpo = await res.text();
		const cabecalhos: Record<string, string> = {};
		res.headers.forEach((v, k) => {
			cabecalhos[k.toLowerCase()] = v;
		});
		return { status: res.status, corpo, cabecalhos };
	};
}

class Recusa extends Error {
	constructor(
		public readonly motivo: "limite",
		mensagem: string,
		public readonly aposS: number,
	) {
		super(mensagem);
	}
}

interface NaFila {
	chegada: number;
	prazo: number;
	entrar: () => void;
	recusar: (r: Recusa) => void;
}

const novoDiag = (): Diagnostico => ({ requisicoes: 0, daCache: false, deduplicada: false, esperaMs: 0, respostas429: 0 });

export class Portao {
	readonly config: ConfigPortao;
	private readonly enviarHttp: Enviar;
	private readonly cache?: ArmazemCache;
	private readonly aoMudarEstado?: (e: EstadoPortao) => void;
	private readonly log: Registro;
	private readonly agora: () => number;
	private readonly agendar: (fn: () => void, ms: number) => unknown;
	private readonly cancelar: (h: unknown) => void;
	private readonly aleatorio: () => number;

	private estado: EstadoPortao;
	/** Inícios recentes, em ordem: base da janela deslizante. */
	private inicios: number[] = [];
	private abertas = 0;
	private fila: NaFila[] = [];
	private proximaBomba = Infinity;
	private emCurso = new Map<string, Promise<ResultadoPortao>>();

	constructor(o: OpcoesPortao) {
		this.config = limitar(o.config ?? CONFIG_PADRAO);
		this.enviarHttp = o.enviar;
		this.cache = o.cache;
		this.aoMudarEstado = o.aoMudarEstado;
		this.log = o.log ?? ((evento, dados) => console.warn(JSON.stringify({ evento, ...dados })));
		this.agora = o.agora ?? (() => Date.now());
		this.agendar = o.agendar ?? ((fn, ms) => setTimeout(fn, ms));
		this.cancelar = o.cancelar ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
		this.aleatorio = o.aleatorio ?? Math.random;
		this.estado = { pausaAte: 0, abertoAte: 0, falhasSeguidas: 0, ...(o.estado ?? {}) };
	}

	/** Para os testes e o diagnóstico do objeto. */
	get situacao() {
		return { ...this.estado, abertas: this.abertas, naFila: this.fila.length };
	}

	async executar(p: PedidoHttp): Promise<ResultadoPortao> {
		const diag = novoDiag();
		if (!destinoPermitido(p.url)) {
			return { tipo: "falha", motivo: "recusado", mensagem: "destino fora da Cloudbeds: recusado pelo portão", diag };
		}
		const leitura = p.tipo === "leitura" && p.metodo !== "DELETE";
		const chave = leitura ? `${p.metodo} ${p.url}\n${p.corpo ?? ""}` : null;

		if (chave && p.cacheTtlS && !p.ignorarCache && this.cache) {
			const guardado = await this.cache.ler(chave, this.agora());
			if (guardado) return { tipo: "resposta", ...guardado, diag: { ...diag, daCache: true } };
		}
		if (!chave) return this.tentar(p, diag, null);

		const mesmo = this.emCurso.get(chave);
		if (mesmo) {
			const r = await mesmo;
			return { ...r, diag: { ...novoDiag(), deduplicada: true } };
		}
		const promessa = this.tentar(p, diag, chave);
		this.emCurso.set(chave, promessa);
		try {
			return await promessa;
		} finally {
			this.emCurso.delete(chave);
		}
	}

	// ------------------------------------------------------------ tentativas

	private async tentar(p: PedidoHttp, diag: Diagnostico, chaveCache: string | null): Promise<ResultadoPortao> {
		const caminho = caminhoDe(p.url);
		const cfg = this.config;
		for (let tentativa = 0; ; tentativa++) {
			const t0 = this.agora();
			try {
				await this.adquirir(t0 + Math.max(0, cfg.esperaMaxMs - diag.esperaMs));
			} catch (e) {
				diag.esperaMs += this.agora() - t0;
				if (!(e instanceof Recusa)) throw e;
				return { tipo: "falha", motivo: e.motivo, mensagem: e.message, aposS: e.aposS, diag };
			}
			diag.esperaMs += this.agora() - t0;

			diag.requisicoes++;
			const controle = new AbortController();
			const relogio = this.agendar(() => controle.abort(), cfg.timeoutMs);
			let r: RespostaBruta;
			try {
				r = await this.enviarHttp(p, controle.signal);
			} catch (err) {
				this.cancelar(relogio);
				this.liberar();
				const msg = controle.signal.aborted
					? `sem resposta em ${cfg.timeoutMs / 1000} s`
					: `falha de rede (${(err as Error)?.message ?? String(err)})`;
				if (p.tipo === "escrita") {
					return {
						tipo: "falha",
						motivo: "incerto",
						mensagem:
							`RESULTADO INCERTO: ${msg} ao chamar ${p.metodo} ${caminho}. A escrita pode ter sido aplicada ou não, ` +
							"e o conector NÃO repetiu. Confira o estado atual na Cloudbeds antes de tentar de novo.",
						diag,
					};
				}
				if (tentativa < cfg.novasTentativas && (await this.esperarIntervalo(tentativa, diag))) continue;
				return { tipo: "falha", motivo: "rede", mensagem: `${msg} ao chamar ${caminho}`, diag };
			}
			this.cancelar(relogio);

			// Pausa e disjuntor ANTES de soltar a vaga: senão a fila põe outra chamada
			// na rua no mesmo instante em que a Cloudbeds acabou de dizer 429.
			const requestId = r.cabecalhos["x-request-id"] ?? null;
			let pausa = 0;
			if (r.status === 429) {
				diag.respostas429++;
				pausa = retryAfterMs(r.cabecalhos["retry-after"], this.agora()) ?? this.intervalo(tentativa);
				this.pausarTodos(pausa);
			}
			if (r.status === 429 || r.status >= 500) this.registrarFalha();
			else this.registrarSucesso();
			this.liberar();

			if (r.status === 429) {
				this.log("cloudbeds_429", {
					metodo: p.metodo,
					caminho,
					tentativa: tentativa + 1,
					pausa_ms: Math.round(pausa),
					retry_after: r.cabecalhos["retry-after"] ?? null,
					request_id: requestId,
					// Os cabeçalhos do 429 eram desconhecidos na Etapa 0: ficam no log, sem cookies.
					cabecalhos: Object.fromEntries(Object.entries(r.cabecalhos).filter(([k]) => k !== "set-cookie")),
					corpo: r.corpo.slice(0, 200),
				});
				if (tentativa < cfg.novasTentativas) continue;
				const aposS = Math.max(1, Math.ceil((this.estado.pausaAte - this.agora()) / 1000));
				return { tipo: "falha", motivo: "limite", mensagem: `Cloudbeds em limite de taxa; tente novamente em ${aposS} s`, aposS, diag };
			}
			if (r.status >= 500) {
				if (p.tipo === "escrita") {
					return {
						tipo: "falha",
						motivo: "incerto",
						mensagem:
							`RESULTADO INCERTO: a Cloudbeds respondeu HTTP ${r.status} em ${p.metodo} ${caminho}. A escrita pode ter sido aplicada ou não, ` +
							"e o conector NÃO repetiu. Confira o estado atual na Cloudbeds antes de tentar de novo." +
							(requestId ? ` (X-Request-ID ${requestId})` : ""),
						diag,
					};
				}
				if (tentativa < cfg.novasTentativas && (await this.esperarIntervalo(tentativa, diag))) continue;
				return { tipo: "resposta", status: r.status, corpo: r.corpo, requestId, diag };
			}

			const item = { status: r.status, corpo: r.corpo, requestId };
			if (
				chaveCache &&
				p.cacheTtlS &&
				this.cache &&
				r.status >= 200 &&
				r.status < 300 &&
				r.corpo.length <= MAX_CORPO_CACHE &&
				!/"success"\s*:\s*false/.test(r.corpo)
			) {
				const agora = this.agora();
				await this.cache.gravar(chaveCache, item, agora + p.cacheTtlS * 1000, agora);
			}
			return { tipo: "resposta", ...item, diag };
		}
	}

	/** 1, 2, 4 s… com variação de ±25%. */
	private intervalo(tentativa: number): number {
		return this.config.intervaloBaseMs * 2 ** tentativa * (0.75 + 0.5 * this.aleatorio());
	}

	/** Espera antes de repetir uma leitura (5xx ou rede). false: não cabe na espera máxima. */
	private async esperarIntervalo(tentativa: number, diag: Diagnostico): Promise<boolean> {
		const ms = this.intervalo(tentativa);
		if (diag.esperaMs + ms > this.config.esperaMaxMs) return false;
		await new Promise<void>((r) => this.agendar(r, ms));
		diag.esperaMs += ms;
		return true;
	}

	// ------------------------------------------------------------ pausa e disjuntor

	private mudou(): void {
		this.aoMudarEstado?.({ ...this.estado });
	}

	private pausarTodos(ms: number): void {
		const ate = this.agora() + ms;
		if (ate > this.estado.pausaAte) {
			this.estado.pausaAte = ate;
			this.mudou();
		}
	}

	private registrarFalha(): void {
		const agora = this.agora();
		this.estado.falhasSeguidas++;
		if (this.estado.falhasSeguidas >= this.config.disjuntorFalhas && this.estado.abertoAte <= agora) {
			// Também reabre de imediato se a primeira chamada depois dos 60 s falhar.
			this.estado.abertoAte = agora + this.config.disjuntorMs;
			this.log("cloudbeds_disjuntor_aberto", {
				falhas_seguidas: this.estado.falhasSeguidas,
				aberto_por_s: this.config.disjuntorMs / 1000,
				ate: new Date(this.estado.abertoAte).toISOString(),
			});
			this.mudou();
			this.bombear();
			return;
		}
		this.mudou();
	}

	private registrarSucesso(): void {
		if (this.estado.falhasSeguidas !== 0) {
			this.estado.falhasSeguidas = 0;
			this.mudou();
		}
	}

	private recusaDoDisjuntor(agora: number): Recusa {
		const s = Math.max(1, Math.ceil((this.estado.abertoAte - agora) / 1000));
		return new Recusa(
			"limite",
			`Cloudbeds em limite de taxa; tente novamente em ${s} s (proteção aberta depois de ${this.config.disjuntorFalhas} respostas 429 ou 5xx seguidas)`,
			s,
		);
	}

	// ------------------------------------------------------------ fila

	private adquirir(prazo: number): Promise<void> {
		return new Promise<void>((entrar, recusar) => {
			this.fila.push({ chegada: this.agora(), prazo, entrar, recusar });
			this.bombear();
		});
	}

	private liberar(): void {
		this.abertas = Math.max(0, this.abertas - 1);
		this.bombear();
	}

	/** Milissegundos até poder iniciar, sem contar a concorrência. */
	private esperaDaTaxa(agora: number): number {
		const cfg = this.config;
		this.inicios = this.inicios.filter((t) => agora - t < 1000);
		let espera = Math.max(0, this.estado.pausaAte - agora);
		if (this.inicios.length >= cfg.rps) {
			espera = Math.max(espera, this.inicios[this.inicios.length - cfg.rps]! + 1000 - agora);
		}
		if (cfg.rajada < cfg.rps) {
			const janela = (1000 * cfg.rajada) / cfg.rps;
			const recentes = this.inicios.filter((t) => agora - t < janela);
			if (recentes.length >= cfg.rajada) {
				espera = Math.max(espera, recentes[recentes.length - cfg.rajada]! + janela - agora);
			}
		}
		return espera;
	}

	private bombear(): void {
		const agora = this.agora();
		while (this.fila.length) {
			const c = this.fila[0]!;
			if (this.estado.abertoAte > agora) {
				const recusa = this.recusaDoDisjuntor(agora);
				for (const x of this.fila.splice(0)) x.recusar(recusa);
				return;
			}
			const espera = this.esperaDaTaxa(agora);
			const cheio = this.abertas >= this.config.maxConcorrencia;
			if (!cheio && espera <= 0) {
				this.fila.shift();
				this.inicios.push(agora);
				this.abertas++;
				c.entrar();
				continue;
			}
			const pronto = agora + espera;
			if (pronto > c.prazo || (cheio && agora >= c.prazo)) {
				// Já se sabe que não cabe na espera máxima: devolve agora, sem segurar.
				this.fila.shift();
				const s = Math.max(1, Math.ceil((Math.max(pronto, agora + 1) - agora) / 1000));
				const porque = this.estado.pausaAte > agora ? "pausa geral depois de um 429" : "fila do conector cheia";
				c.recusar(new Recusa("limite", `Cloudbeds em limite de taxa; tente novamente em ${s} s (${porque})`, s));
				continue;
			}
			this.agendarBomba(cheio ? Math.max(c.prazo, pronto) : pronto);
			return;
		}
	}

	private agendarBomba(quando: number): void {
		const agora = this.agora();
		if (quando >= this.proximaBomba && this.proximaBomba > agora) return;
		this.proximaBomba = quando;
		this.agendar(
			() => {
				if (this.proximaBomba === quando) this.proximaBomba = Infinity;
				this.bombear();
			},
			Math.max(0, quando - agora),
		);
	}
}
