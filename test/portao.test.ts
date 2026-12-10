/**
 * Portão da Cloudbeds (src/cloudbeds/portao.ts) contra uma Cloudbeds simulada,
 * com relógio falso. Nada aqui chama a API real.
 *
 * Os testes numerados são os sete obrigatórios da tarefa de proteção (10/12/2026).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudbedsClient, LimiteCloudbedsError, ResultadoIncertoError, transporteLocal } from "../src/cloudbeds/client";
import { paginate } from "../src/cloudbeds/endpoints";
import { clienteDoAmbiente, NOME_DO_PORTAO } from "../src/cloudbeds/fabrica";
import {
	CONFIG_PADRAO,
	configDoAmbiente,
	enviarComFetch,
	Portao,
	retryAfterMs,
	type PedidoHttp,
	type ResultadoPortao,
} from "../src/cloudbeds/portao";

type Resposta = { status?: number; corpo?: string; cabecalhos?: Record<string, string>; latenciaMs?: number } | "pendurar" | "erro-rede";

/** Cloudbeds simulada: registra a hora de chegada e quantas requisições estão abertas. */
function servidor(responder: (n: number, url: URL, init?: RequestInit) => Resposta = () => ({})) {
	const chegadas: { t: number; url: URL; metodo: string; chave: string | null }[] = [];
	let abertas = 0;
	let maxAbertas = 0;
	const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const n = chegadas.length;
		const headers = (init?.headers ?? {}) as Record<string, string>;
		chegadas.push({ t: Date.now(), url, metodo: init?.method ?? "GET", chave: headers["x-api-key"] ?? null });
		abertas++;
		maxAbertas = Math.max(maxAbertas, abertas);
		try {
			const r = responder(n, url, init);
			if (r === "erro-rede") throw new TypeError("fetch failed");
			await new Promise<void>((resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")));
				if (r !== "pendurar") setTimeout(resolve, r.latenciaMs ?? 100);
			});
			const x = r as Exclude<Resposta, "pendurar" | "erro-rede">;
			return new Response(x.corpo ?? JSON.stringify({ success: true, data: [{ n }] }), {
				status: x.status ?? 200,
				headers: { "x-request-id": `req-${n}`, ...(x.cabecalhos ?? {}) },
			});
		} finally {
			abertas--;
		}
	}) as typeof fetch;
	return {
		fetchImpl,
		chegadas,
		get maxAbertas() {
			return maxAbertas;
		},
	};
}

const leitura = (i: number | string = 1, extra: Partial<PedidoHttp> = {}): PedidoHttp => ({
	metodo: "GET",
	url: `https://api.cloudbeds.com/api/v1.3/getHotels?i=${i}`,
	cabecalhos: { accept: "application/json" },
	tipo: "leitura",
	bearer: false,
	...extra,
});

const escrita = (extra: Partial<PedidoHttp> = {}): PedidoHttp => ({
	metodo: "POST",
	url: "https://api.cloudbeds.com/api/v1.3/postReservationNote",
	cabecalhos: { "content-type": "application/x-www-form-urlencoded" },
	corpo: "reservationID=1&reservationNote=x",
	tipo: "escrita",
	bearer: false,
	...extra,
});

/** Maior número de chegadas em qualquer janela de 1 s. */
function picoPorSegundo(tempos: number[]): number {
	const t = [...tempos].sort((a, b) => a - b);
	let pico = 0;
	for (let i = 0; i < t.length; i++) pico = Math.max(pico, t.filter((x) => x >= t[i]! && x < t[i]! + 1000).length);
	return pico;
}

/** Roda as promessas até o fim com o relógio falso. */
async function ate<T>(p: Promise<T>): Promise<T> {
	await vi.runAllTimersAsync();
	return p;
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
	vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
});
afterEach(() => {
	vi.useRealTimers();
});

describe("portão da Cloudbeds — configuração", () => {
	it("padrão 3 req/s, rajada 3, 2 simultâneas, fila de 20 s, tempo limite de 15 s", () => {
		const c = configDoAmbiente({});
		expect([c.rps, c.rajada, c.maxConcorrencia, c.esperaMaxMs, c.timeoutMs, c.novasTentativas]).toEqual([3, 3, 2, 20_000, 15_000, 3]);
		expect([c.disjuntorFalhas, c.disjuntorMs]).toEqual([3, 60_000]);
	});

	it("nunca passa de 5 req/s, por variável de ambiente ou montando à mão", () => {
		expect(configDoAmbiente({ CLOUDBEDS_RPS: "10", CLOUDBEDS_BURST: "10", CLOUDBEDS_MAX_CONCORRENCIA: "9" })).toMatchObject({
			rps: 5,
			rajada: 5,
			maxConcorrencia: 5,
		});
		expect(configDoAmbiente({ CLOUDBEDS_RPS: "4", CLOUDBEDS_BURST: "7" }).rajada).toBe(4);
		expect(configDoAmbiente({ CLOUDBEDS_RPS: "abc", CLOUDBEDS_BURST: "", CLOUDBEDS_MAX_CONCORRENCIA: "0" })).toMatchObject({
			rps: 3,
			rajada: 3,
			maxConcorrencia: 2,
		});
		const p = new Portao({ config: { ...CONFIG_PADRAO, rps: 50, rajada: 50, maxConcorrencia: 50 }, enviar: async () => ({ status: 200, corpo: "", cabecalhos: {} }) });
		expect([p.config.rps, p.config.rajada, p.config.maxConcorrencia]).toEqual([5, 5, 5]);
	});

	it("lê Retry-After em segundos ou data HTTP", () => {
		const agora = Date.parse("2026-12-10T12:00:00Z");
		expect(retryAfterMs("2", agora)).toBe(2000);
		expect(retryAfterMs("Thu, 10 Dec 2026 12:00:05 GMT", agora)).toBe(5000);
		expect(retryAfterMs("lixo", agora)).toBeNull();
		expect(retryAfterMs(undefined, agora)).toBeNull();
	});

	it("só manda a chave para a Cloudbeds por HTTPS", async () => {
		const s = servidor();
		const p = new Portao({ enviar: enviarComFetch(s.fetchImpl, "cbat_SEGREDO") });
		for (const url of ["https://example.com/x", "http://api.cloudbeds.com/x", "https://cloudbeds.com.evil.io/x"]) {
			const r = await ate(p.executar(leitura(1, { url })));
			expect(r).toMatchObject({ tipo: "falha", motivo: "recusado" });
		}
		expect(s.chegadas).toHaveLength(0);
	});
});

describe("portão da Cloudbeds — testes obrigatórios", () => {
	it("1. 20 chamadas paralelas de ferramentas diferentes: nunca mais que 3 por segundo nem 2 abertas", async () => {
		const s = servidor(() => ({ latenciaMs: 200 }));
		const transporte = transporteLocal(s.fetchImpl, "cbat_TESTE");
		// Um cliente por chamada, como 20 ferramentas em paralelo: o limite é do portão, não do cliente.
		const clientes = Array.from({ length: 20 }, () => new CloudbedsClient({ apiKey: "cbat_TESTE", propertyId: "7830", transporte }));
		const todas = Promise.all(clientes.map((c, i) => c.classic("getHotels", { i })));
		const r = await ate(todas);
		expect(r).toHaveLength(20);
		expect(s.chegadas).toHaveLength(20);
		expect(picoPorSegundo(s.chegadas.map((c) => c.t))).toBeLessThanOrEqual(3);
		expect(s.maxAbertas).toBeLessThanOrEqual(2);
		// E não fica mais lento que o necessário: 20 a 3/s cabem em ~6,4 s.
		expect(Math.max(...s.chegadas.map((c) => c.t)) - s.chegadas[0]!.t).toBeLessThan(7000);
	});

	it("1b. com a Cloudbeds lenta (1,5 s), a concorrência segura em 2 e ninguém passa da fila de 20 s", async () => {
		const s = servidor(() => ({ latenciaMs: 1500 }));
		const p = new Portao({ enviar: enviarComFetch(s.fetchImpl, "k") });
		const r = await ate(Promise.all(Array.from({ length: 20 }, (_, i) => p.executar(leitura(i)))));
		expect(r.every((x) => x.tipo === "resposta")).toBe(true);
		expect(s.maxAbertas).toBe(2);
		expect(picoPorSegundo(s.chegadas.map((c) => c.t))).toBeLessThanOrEqual(3);
	});

	it("2. 429 com Retry-After: quem recebeu espera o indicado e todas as outras pausam junto", async () => {
		const s = servidor((n) => (n === 0 ? { status: 429, corpo: "API rate limit exceeded", cabecalhos: { "retry-after": "2" }, latenciaMs: 0 } : { latenciaMs: 50 }));
		const log = vi.fn();
		const p = new Portao({ enviar: enviarComFetch(s.fetchImpl, "k"), log });
		const t0 = Date.now();
		const r = await ate(Promise.all(Array.from({ length: 6 }, (_, i) => p.executar(leitura(i)))));
		expect(r.every((x) => x.tipo === "resposta" && x.status === 200)).toBe(true);
		const t429 = s.chegadas[0]!.t;
		// Na hora do 429 só podiam estar abertas as 2 permitidas; depois dele, ninguém chega antes de 2 s.
		const depois = s.chegadas.slice(1).filter((c) => c.t > t429);
		expect(depois.length).toBeGreaterThanOrEqual(5);
		expect(depois.every((c) => c.t >= t429 + 2000)).toBe(true);
		expect(r[0]!.diag).toMatchObject({ respostas429: 1, requisicoes: 2 });
		expect(r[0]!.diag.esperaMs).toBeGreaterThanOrEqual(2000);
		expect(Date.now() - t0).toBeGreaterThanOrEqual(2000);
		// O 429 fica no log do Worker com os cabeçalhos e o corpo, sem a chave.
		expect(log).toHaveBeenCalledWith("cloudbeds_429", expect.objectContaining({ retry_after: "2", corpo: "API rate limit exceeded", caminho: "/api/v1.3/getHotels" }));
		expect(JSON.stringify(log.mock.calls)).not.toContain('"k"');
	});

	it("2b. Retry-After maior que a fila: erro claro na hora, sem segurar a ferramenta", async () => {
		const s = servidor((n) => (n === 0 ? { status: 429, cabecalhos: { "retry-after": "30" }, latenciaMs: 0 } : {}));
		const p = new Portao({ enviar: enviarComFetch(s.fetchImpl, "k") });
		const t0 = Date.now();
		const r = await ate(p.executar(leitura(1)));
		expect(r).toMatchObject({ tipo: "falha", motivo: "limite", aposS: 30 });
		expect((r as { mensagem: string }).mensagem).toMatch(/^Cloudbeds em limite de taxa; tente novamente em 30 s/);
		expect(Date.now() - t0).toBeLessThan(1000);
		// A pausa vale para as outras: uma chamada nova também é recusada, sem chegar à Cloudbeds.
		const outra = await ate(p.executar(leitura(2)));
		expect(outra).toMatchObject({ tipo: "falha", motivo: "limite" });
		expect(s.chegadas).toHaveLength(1);
	});

	it("3. 429 sem Retry-After: espera 1, 2 e 4 s com variação, no máximo 3 novas tentativas, depois erro claro", async () => {
		const s = servidor(() => ({ status: 429, latenciaMs: 0 }));
		const p = new Portao({
			// Disjuntor alto só aqui, para ver as 3 novas tentativas inteiras.
			config: { ...CONFIG_PADRAO, disjuntorFalhas: 10 },
			enviar: enviarComFetch(s.fetchImpl, "k"),
			aleatorio: () => 0.5,
		});
		const r = await ate(p.executar(leitura(1)));
		expect(s.chegadas).toHaveLength(4);
		const t = s.chegadas.map((c) => c.t - s.chegadas[0]!.t);
		expect(t).toEqual([0, 1000, 3000, 7000]);
		expect(r).toMatchObject({ tipo: "falha", motivo: "limite" });
		expect((r as { mensagem: string }).mensagem).toMatch(/^Cloudbeds em limite de taxa; tente novamente em \d+ s/);
		expect(r.diag.respostas429).toBe(4);

		// A variação muda os intervalos (±25%).
		const s2 = servidor(() => ({ status: 429, latenciaMs: 0 }));
		const p2 = new Portao({ config: { ...CONFIG_PADRAO, disjuntorFalhas: 10 }, enviar: enviarComFetch(s2.fetchImpl, "k"), aleatorio: () => 0 });
		await ate(p2.executar(leitura(1)));
		expect(s2.chegadas.map((c) => c.t - s2.chegadas[0]!.t)).toEqual([0, 750, 2250, 5250]);
	});

	it("3b. com o disjuntor padrão, a mesma chamada para na 3ª resposta 429 seguida", async () => {
		const s = servidor(() => ({ status: 429, latenciaMs: 0 }));
		const p = new Portao({ enviar: enviarComFetch(s.fetchImpl, "k"), aleatorio: () => 0.5 });
		const r = await ate(p.executar(leitura(1)));
		expect(s.chegadas).toHaveLength(3);
		expect((r as { mensagem: string }).mensagem).toMatch(/tente novamente em 60 s \(proteção aberta depois de 3 respostas 429 ou 5xx seguidas\)/);
	});

	it("4. disjuntor abre depois de 3 falhas seguidas (5xx), recusa sem chamar e fecha depois de 60 s", async () => {
		let quebrada = true;
		const s = servidor(() => (quebrada ? { status: 503, corpo: "Service Unavailable", latenciaMs: 0 } : { latenciaMs: 0 }));
		const log = vi.fn();
		const p = new Portao({ enviar: enviarComFetch(s.fetchImpl, "k"), log, aleatorio: () => 0.5 });
		const r1 = await ate(p.executar(leitura(1)));
		expect(s.chegadas).toHaveLength(3);
		expect(r1).toMatchObject({ tipo: "falha", motivo: "limite" });
		expect(log.mock.calls.filter(([e]) => e === "cloudbeds_disjuntor_aberto")).toHaveLength(1);
		const abertoEm = s.chegadas[2]!.t;

		// Aberto: recusa na hora, sem chegar à Cloudbeds.
		quebrada = false;
		const r2 = await ate(p.executar(leitura(2)));
		expect(r2).toMatchObject({ tipo: "falha", motivo: "limite" });
		expect((r2 as { mensagem: string }).mensagem).toMatch(/tente novamente em \d+ s/);
		expect(s.chegadas).toHaveLength(3);

		// Depois de 60 s, fecha.
		vi.setSystemTime(abertoEm + 60_001);
		const r3 = await ate(p.executar(leitura(3)));
		expect(r3).toMatchObject({ tipo: "resposta", status: 200 });
		expect(s.chegadas).toHaveLength(4);
		expect(p.situacao.falhasSeguidas).toBe(0);
	});

	it("5. escrita com tempo esgotado NÃO é repetida e volta como resultado incerto", async () => {
		const s = servidor(() => "pendurar");
		const p = new Portao({ enviar: enviarComFetch(s.fetchImpl, "k") });
		const r = await ate(p.executar(escrita()));
		expect(s.chegadas).toHaveLength(1);
		expect(r).toMatchObject({ tipo: "falha", motivo: "incerto" });
		expect((r as { mensagem: string }).mensagem).toMatch(/RESULTADO INCERTO: sem resposta em 15 s/);
		expect((r as { mensagem: string }).mensagem).toMatch(/Confira o estado atual/);
	});

	it("5b. escrita com 5xx ou falha de rede também não é repetida", async () => {
		for (const resposta of [{ status: 500, latenciaMs: 0 }, "erro-rede"] as Resposta[]) {
			const s = servidor(() => resposta);
			const p = new Portao({ enviar: enviarComFetch(s.fetchImpl, "k") });
			const r = await ate(p.executar(escrita()));
			expect(s.chegadas).toHaveLength(1);
			expect(r).toMatchObject({ tipo: "falha", motivo: "incerto" });
		}
		// Pelo cliente vira ResultadoIncertoError; um PUT sem tipo declarado conta como escrita.
		const s = servidor(() => "erro-rede");
		const c = new CloudbedsClient({ apiKey: "k", propertyId: "7830", fetchImpl: s.fetchImpl });
		const erro = await ate(c.chamar({ metodo: "PUT", caminho: "/api/v1.3/putReservation", form: { reservationID: "1" } }).catch((e) => e));
		expect(erro).toBeInstanceOf(ResultadoIncertoError);
		expect(s.chegadas).toHaveLength(1);
	});

	it("5c. leitura com tempo esgotado é repetida (até 3 vezes)", async () => {
		const s = servidor((n) => (n < 2 ? "pendurar" : { latenciaMs: 0 }));
		const p = new Portao({ config: { ...CONFIG_PADRAO, timeoutMs: 2000 }, enviar: enviarComFetch(s.fetchImpl, "k"), aleatorio: () => 0.5 });
		const r = await ate(p.executar(leitura(1)));
		expect(r).toMatchObject({ tipo: "resposta", status: 200 });
		expect(s.chegadas).toHaveLength(3);
	});

	it("6. escrita com 429 é repetida (a Cloudbeds não processou)", async () => {
		const s = servidor((n) => (n === 0 ? { status: 429, cabecalhos: { "retry-after": "1" }, latenciaMs: 0 } : { latenciaMs: 0 }));
		const p = new Portao({ enviar: enviarComFetch(s.fetchImpl, "k") });
		const r = await ate(p.executar(escrita()));
		expect(r).toMatchObject({ tipo: "resposta", status: 200 });
		expect(s.chegadas).toHaveLength(2);
		expect(s.chegadas.every((c) => c.metodo === "POST")).toBe(true);
		expect(s.chegadas[1]!.t - s.chegadas[0]!.t).toBeGreaterThanOrEqual(1000);
	});

	it("7. cinco leituras idênticas ao mesmo tempo viram uma requisição", async () => {
		const s = servidor(() => ({ latenciaMs: 300 }));
		const transporte = transporteLocal(s.fetchImpl, "cbat_TESTE");
		const clientes = Array.from({ length: 5 }, () => new CloudbedsClient({ apiKey: "cbat_TESTE", propertyId: "7830", transporte }));
		const r = await ate(Promise.all(clientes.map((c) => c.classic("getHotels"))));
		expect(s.chegadas).toHaveLength(1);
		expect(new Set(r.map((x) => JSON.stringify(x))).size).toBe(1);
		expect(clientes.map((c) => c.diagnostico.deduplicadas).reduce((a, b) => a + b)).toBe(4);
		expect(clientes.map((c) => c.diagnostico.chamadas_cloudbeds).reduce((a, b) => a + b)).toBe(1);
	});

	it("7b. escritas idênticas nunca são juntadas", async () => {
		const s = servidor(() => ({ latenciaMs: 300 }));
		const p = new Portao({ enviar: enviarComFetch(s.fetchImpl, "k") });
		await ate(Promise.all([p.executar(escrita()), p.executar(escrita())]));
		expect(s.chegadas).toHaveLength(2);
	});
});

describe("portão da Cloudbeds — fila, cache e fiação", () => {
	it("fila de 20 s: quem não começa a tempo recebe erro claro, sem esperar mais", async () => {
		const s = servidor(() => ({ latenciaMs: 14_000 }));
		const p = new Portao({ enviar: enviarComFetch(s.fetchImpl, "k") });
		const r = await ate(Promise.all(Array.from({ length: 6 }, (_, i) => p.executar(leitura(i)))));
		expect(r.filter((x) => x.tipo === "resposta")).toHaveLength(4);
		const recusadas = r.filter((x): x is Extract<ResultadoPortao, { tipo: "falha" }> => x.tipo === "falha");
		expect(recusadas).toHaveLength(2);
		for (const x of recusadas) {
			expect(x.motivo).toBe("limite");
			expect(x.mensagem).toMatch(/^Cloudbeds em limite de taxa; tente novamente em \d+ s/);
			expect(x.diag.esperaMs).toBeLessThanOrEqual(20_000);
			expect(x.diag.requisicoes).toBe(0);
		}
		expect(s.chegadas).toHaveLength(4);
	});

	it("cache: leitura repetida dentro do prazo não chama; vencido ou ignorar_cache chama; escrita nunca", async () => {
		const s = servidor(() => ({ latenciaMs: 0 }));
		const transporte = transporteLocal(s.fetchImpl, "k");
		const c = () => new CloudbedsClient({ apiKey: "k", propertyId: "7830", transporte });
		const a = c();
		await ate(a.classic("getRooms", {}, { cacheTtlS: 180 }));
		await ate(a.classic("getRooms", {}, { cacheTtlS: 180 }));
		expect(s.chegadas).toHaveLength(1);
		expect(a.diagnostico).toMatchObject({ chamadas_cloudbeds: 1, do_cache: 1 });
		await ate(c().classic("getRooms", {}, { cacheTtlS: 180, ignorarCache: true }));
		expect(s.chegadas).toHaveLength(2);
		vi.setSystemTime(Date.now() + 181_000);
		await ate(c().classic("getRooms", {}, { cacheTtlS: 180 }));
		expect(s.chegadas).toHaveLength(3);
		// Sem prazo pedido, não há cache.
		await ate(c().classic("getRooms"));
		await ate(c().classic("getRooms"));
		expect(s.chegadas).toHaveLength(5);
		const p = new Portao({ enviar: enviarComFetch(s.fetchImpl, "k") });
		await ate(p.executar(escrita({ cacheTtlS: 180 })));
		await ate(p.executar(escrita({ cacheTtlS: 180 })));
		expect(s.chegadas).toHaveLength(7);
	});

	it("paginação: se a 1ª página foi lida agora, as outras também (não mistura com página velha do cache)", async () => {
		const s = servidor((n, url) => {
			const pagina = Number(url.searchParams.get("pageNumber"));
			const data = Array.from({ length: pagina === 1 ? 100 : 50 }, (_, i) => ({ id: `${pagina}-${i}`, leitura: n }));
			// Na primeira leitura a 2ª página demora 5 s: fica no cache 5 s a mais que a 1ª.
			return { latenciaMs: n === 1 ? 5000 : 100, corpo: JSON.stringify({ success: true, data, total: 150 }) };
		});
		const transporte = transporteLocal(s.fetchImpl, "k");
		const ler = () => paginate(new CloudbedsClient({ apiKey: "k", propertyId: "7830", transporte }), "getReservationsWithRateDetails", {}, 30, { cacheTtlS: 180 });
		const t0 = Date.now();
		await ate(ler());
		expect(s.chegadas).toHaveLength(2);
		// Dentro do prazo, tudo do cache.
		await ate(ler());
		expect(s.chegadas).toHaveLength(2);
		// A 1ª página venceu e a 2ª ainda não (vence em t0 + 185,1 s): as duas são lidas de novo.
		vi.setSystemTime(t0 + 180_150);
		const r = await ate(ler());
		expect(s.chegadas).toHaveLength(4);
		expect(new Set(r.items.map((x) => (x as { leitura: number }).leitura))).toEqual(new Set([2, 3]));
	});

	it("o cliente transforma recusa por limite em LimiteCloudbedsError", async () => {
		const s = servidor(() => ({ status: 429, cabecalhos: { "retry-after": "40" }, latenciaMs: 0 }));
		const c = new CloudbedsClient({ apiKey: "k", propertyId: "7830", fetchImpl: s.fetchImpl });
		const erro = (await ate(c.classic("getHotels").catch((e) => e))) as Error;
		expect(erro).toBeInstanceOf(LimiteCloudbedsError);
		expect(erro.message).toMatch(/^Cloudbeds em limite de taxa; tente novamente em 40 s/);
		expect(c.diagnostico.respostas_429).toBe(1);
	});

	it("o Worker cria o cliente atrás do portão único (mesmo objeto para todos)", async () => {
		const s = servidor(() => ({ latenciaMs: 0 }));
		const portao = new Portao({ enviar: enviarComFetch(s.fetchImpl, "cbat_X") });
		const nomes: string[] = [];
		const env = {
			CLOUDBEDS_API_KEY: "cbat_X",
			CLOUDBEDS_PROPERTY_ID: "7830",
			PORTAO_CLOUDBEDS: {
				getByName(nome: string) {
					nomes.push(nome);
					return { executar: (p: PedidoHttp) => portao.executar(p) };
				},
			},
		};
		await ate(Promise.all([clienteDoAmbiente(env).classic("getHotels"), clienteDoAmbiente(env).classic("getRooms")]));
		expect(new Set(nomes)).toEqual(new Set([NOME_DO_PORTAO]));
		expect(s.chegadas.map((c) => c.url.pathname)).toEqual(["/api/v1.3/getHotels", "/api/v1.3/getRooms"]);
		// A chave é posta pelo portão: o pedido que atravessa o RPC não a leva.
		expect(s.chegadas.every((c) => c.chave === "cbat_X")).toBe(true);
	});
});

declare global {
	interface ImportMeta {
		glob(padrao: string, opcoes: { query: string; import: string; eager: true }): Record<string, string>;
	}
}

describe("portão da Cloudbeds — ninguém fura o portão", () => {
	const fontes = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true });

	it("só a fábrica cria CloudbedsClient no Worker", () => {
		const criam = Object.entries(fontes)
			.filter(([, codigo]) => /new CloudbedsClient\(/.test(codigo))
			.map(([arquivo]) => arquivo);
		expect(criam).toEqual(["../src/cloudbeds/fabrica.ts"]);
	});

	it("só o portão (e o login do GitHub) chamam fetch", () => {
		// O fetch global, chamado ou repassado. Não contam o método fetch() de um
		// handler nem oauth.fetch(...), que não saem para a rede.
		const chamaFetch = /(?<![.\w])fetch\((?![^)]*\)\s*\{)|(?<![.\w])fetch\.bind\(/;
		const chamam = Object.entries(fontes)
			.filter(([, codigo]) => chamaFetch.test(codigo))
			.map(([arquivo]) => arquivo)
			.sort();
		expect(chamam).toEqual([
			"../src/auth/github-handler.ts",
			"../src/auth/utils.ts",
			"../src/cloudbeds/client.ts",
			"../src/cloudbeds/portao-do.ts",
		]);
		// client.ts só usa fetch como padrão do portão local (testes e scripts).
		expect(fontes["../src/cloudbeds/client.ts"]).toMatch(/transporteLocal\(cfg\.fetchImpl \?\? fetch\.bind\(globalThis\)/);
	});
});
