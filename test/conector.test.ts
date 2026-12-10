import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { addDays, diffDays, eachNight, parseCloudbedsDateTime, shiftLastYear, todayIn } from "../src/analytics/dates";
import { extractNights, kpis, onBooksAt } from "../src/analytics/metrics";
import { BudgetExceededError, CloudbedsClient, CloudbedsError, MISSING_KEY_MESSAGE, transporteLocal, type Transporte } from "../src/cloudbeds/client";
import { CONFIG_PADRAO } from "../src/cloudbeds/portao";
import { CACHE_CURTO_S, CACHE_LONGO_S, prazoDoCache } from "../src/tools/analytics";
import { withAllowlist } from "../src/auth/gate";
import { isAllowed } from "../src/auth/utils";
import { removerCartoes } from "../src/privacy";
import { CATALOGO, resolverEndpoint } from "../src/cloudbeds/catalogo";
import { semDadosPessoais, type RegistroEscrita } from "../src/tools/escrita";
import { registerTools, type ToolContext } from "../src/tools/register";
import { fakeCloudbeds, PLANTED_CARD, PLANTED_PII, res } from "./fake-cloudbeds";

/** Ferramentas expostas. Ferramenta nova precisa entrar aqui e em VALID_ARGS. */
const FERRAMENTAS = [
	"cloudbeds_catalogo",
	"cloudbeds_desempenho_periodo",
	"cloudbeds_detalhe_reserva",
	"cloudbeds_disponibilidade_venda",
	"cloudbeds_escrever",
	"cloudbeds_insights_consulta",
	"cloudbeds_insights_status",
	"cloudbeds_ler",
	"cloudbeds_listar_reservas",
	"cloudbeds_movimento_do_dia",
	"cloudbeds_origens",
	"cloudbeds_pace",
	"cloudbeds_tarifas_disponibilidade",
	"cloudbeds_visao_geral_hotel",
];

const ENV = {
	HOTEL_TIMEZONE: "America/Sao_Paulo",
	MAX_PERIOD_DAYS: "62",
	CLOUDBEDS_PROPERTY_ID: "7830",
} as unknown as Env;

const JULY_2026 = [
	res("A", "2026-07-10", 2, 500),
	res("B", "2026-06-30", 3, 400, { sourceName: "WhatsApp", roomType: "Standard" }),
	res("C", "2026-07-30", 4, 600),
	res("D", "2026-07-15", 2, 500, { status: "canceled", dateCancelled: "2026-07-01 10:00:00" }),
	res("E", "2026-07-20", 1, 300, { status: "no_show" }),
	// Ano anterior (dia da semana: −364 → 2025-07-02 a 2025-08-01)
	res("F", "2025-07-05", 3, 450),
];

// SUPOSIÇÃO: ver ESTADO.md — dateCancelled preenchido em toda reserva cancelada.
const PACE = [
	res("P1", "2027-01-12", 2, 700, { status: "confirmed", dateCreated: "2026-10-01 10:00:00" }),
	res("P2", "2027-01-14", 2, 700, { status: "canceled", dateCreated: "2026-10-01 10:00:00", dateCancelled: "2026-11-01 10:00:00" }),
	res("L1", "2026-01-12", 2, 650, { dateCreated: "2025-10-01 10:00:00" }),
	res("L2", "2026-01-15", 1, 600, { dateCreated: "2025-12-15 10:00:00" }),
	res("L3", "2026-01-18", 2, 500, { status: "canceled", dateCreated: "2025-09-01 10:00:00", dateCancelled: "2025-12-01 10:00:00" }),
	res("L4", "2026-01-20", 1, 300, { status: "no_show", dateCreated: "2025-10-10 10:00:00" }),
];

/** KV em memória (cache e tokens de escrita), com o mesmo contrato usado do KVNamespace. */
export function kvFalso() {
	const dados = new Map<string, { valor: string; expira: number | null }>();
	let agora = Date.now();
	const kv = {
		async get(k: string) {
			const e = dados.get(k);
			if (!e) return null;
			if (e.expira !== null && agora >= e.expira) {
				dados.delete(k);
				return null;
			}
			return e.valor;
		},
		async put(k: string, valor: string, op?: { expirationTtl?: number }) {
			dados.set(k, { valor, expira: op?.expirationTtl ? agora + op.expirationTtl * 1000 : null });
		},
		async delete(k: string) {
			dados.delete(k);
		},
	};
	return { kv: kv as unknown as KVNamespace, dados, avancar: (ms: number) => (agora += ms) };
}

async function connect(
	reservations = JULY_2026,
	makeClient?: (fake: ReturnType<typeof fakeCloudbeds>) => CloudbedsClient,
	extra: Partial<ToolContext> = {},
) {
	const fake = fakeCloudbeds(reservations);
	const server = new McpServer({ name: "teste", version: "0" });
	const memoria = kvFalso();
	registerTools(server, {
		env: ENV,
		makeClient: makeClient ? () => makeClient(fake) : fake.makeClient,
		kv: memoria.kv,
		...extra,
	});
	const [a, b] = InMemoryTransport.createLinkedPair();
	await server.connect(a);
	const client = new Client({ name: "teste", version: "0" });
	await client.connect(b);
	const call = async (name: string, args: Record<string, unknown> = {}) => {
		const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
		const text = r.content[0]!.text;
		return { text, isError: !!r.isError, json: () => JSON.parse(text) };
	};
	return { client, call, fake, memoria };
}

describe("datas", () => {
	it("compara pelo dia da semana recuando 364 dias", () => {
		expect(shiftLastYear("2026-07-01", "dia_da_semana")).toBe("2025-07-02");
		const wd = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay();
		expect(wd("2026-07-01")).toBe(wd("2025-07-02"));
	});
	it("compara pela data do calendário, com 29/02 virando 28/02", () => {
		expect(shiftLastYear("2028-02-29", "data")).toBe("2027-02-28");
		expect(shiftLastYear("2026-07-01", "data")).toBe("2025-07-01");
	});
	it("conta noites e dias", () => {
		expect(eachNight("2026-07-30", "2026-08-02")).toEqual(["2026-07-30", "2026-07-31", "2026-08-01", "2026-08-02"]);
		expect(diffDays("2026-01-01", "2026-12-31")).toBe(364);
		expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
	});
	it("lê data local da Cloudbeds como UTC−3", () => {
		expect(parseCloudbedsDateTime("2026-11-24 21:00:00", false)).toBe(Date.parse("2026-11-25T00:00:00Z"));
		expect(parseCloudbedsDateTime("2026-11-24 21:00:00", true)).toBe(Date.parse("2026-11-24T21:00:00Z"));
	});
	it("hoje no fuso do hotel vira o dia às 03:00 UTC", () => {
		expect(todayIn("America/Sao_Paulo", new Date("2026-11-25T02:59:00Z"))).toBe("2026-11-24");
		expect(todayIn("America/Sao_Paulo", new Date("2026-11-25T03:00:00Z"))).toBe("2026-11-25");
	});
});

describe("métricas", () => {
	it("recorta as noites no período e exclui cancelada e no-show", () => {
		const { nights, diagnostics } = extractNights(JULY_2026, { start: "2026-07-01", end: "2026-07-31" });
		expect(nights.map((n) => `${n.reservationID}:${n.date}`).sort()).toEqual([
			"A:2026-07-10", "A:2026-07-11", "B:2026-07-01", "B:2026-07-02", "C:2026-07-30", "C:2026-07-31",
		]);
		expect(diagnostics.reservas_excluidas_por_status).toBe(2);
		expect(kpis(nights, 21, 31)).toEqual({
			room_nights: 6, receita: 3000, ocupacao_pct: 0.9, adr: 500, revpar: 4.61, reservas: 3,
		});
	});
	it("reconstrói a carteira numa data base", () => {
		const asOf = Date.parse("2025-11-25T12:00:00Z");
		const on = PACE.filter((r) => onBooksAt(r, asOf)).map((r) => r.reservationID);
		// L2 criada depois; L3 cancelada depois (estava na carteira); P* criadas depois.
		expect(on.sort()).toEqual(["L1", "L3", "L4"]);
	});
});

describe("cliente Cloudbeds", () => {
	it("manda a chave e a propriedade em toda chamada", async () => {
		const fake = fakeCloudbeds([]);
		await fake.makeClient().classic("getRooms");
		const c = fake.calls[0]!;
		expect(c.headers["x-api-key"]).toBe("cbat_TESTE");
		expect(c.headers["X-PROPERTY-ID"]).toBe("7830");
		expect(c.url.searchParams.get("propertyID")).toBe("7830");
		expect(c.url.origin + c.url.pathname).toBe("https://api.cloudbeds.com/api/v1.3/getRooms");
	});
	it("transforma success:false em erro, sem a chave na mensagem", async () => {
		const fake = fakeCloudbeds([]);
		const err = (await fake.makeClient().classic("getReservation", { reservationID: "X" }).catch((e: unknown) => e)) as CloudbedsError;
		expect(err).toBeInstanceOf(CloudbedsError);
		expect(String(err.message)).toContain("Reservation not found");
		expect(String(err.message)).not.toContain("cbat_");
	});
	it("para no orçamento de chamadas antes do teto do plano gratuito", async () => {
		const fake = fakeCloudbeds([]);
		const client = new CloudbedsClient({ apiKey: "k", propertyId: "1", fetchImpl: fake.fetchImpl, budget: 2 });
		await client.classic("getRooms");
		await client.classic("getRooms");
		await expect(client.classic("getRooms")).rejects.toBeInstanceOf(BudgetExceededError);
		expect(fake.calls).toHaveLength(2);
	});
});

describe("acesso", () => {
	it("só aceita logins da allowlist, sem diferenciar maiúsculas", () => {
		expect(isAllowed("NinoBritanico", "ninobritanico, outra")).toBe(true);
		expect(isAllowed("intruso", "ninobritanico")).toBe(false);
		expect(isAllowed("qualquer", "")).toBe(false);
		expect(isAllowed(undefined, "ninobritanico")).toBe(false);
	});

	describe("barreira por chamada em /mcp (props do token em ctx.props)", () => {
		const env = { ALLOWED_GITHUB_LOGINS: "britanicohotel" } as unknown as Env;
		const req = new Request("https://exemplo.test/mcp", { method: "POST" });
		// O workers-oauth-provider grava as props decifradas em ctx.props antes do apiHandler.
		const ctxCom = (props: unknown) => ({ props }) as unknown as ExecutionContext;
		const gate = () => {
			let chamadas = 0;
			const handler = withAllowlist(() => {
				chamadas += 1;
				return new Response("ok");
			});
			return { handler, chamadas: () => chamadas };
		};

		it("login da allowlist chega ao servidor MCP", async () => {
			const g = gate();
			const r = await g.handler(req, env, ctxCom({ login: "BritanicoHotel", name: null }));
			expect(r.status).toBe(200);
			expect(g.chamadas()).toBe(1);
		});
		it("login fora da allowlist recebe 403 sem chegar ao servidor MCP", async () => {
			const g = gate();
			const r = await g.handler(req, env, ctxCom({ login: "intruso", name: null }));
			expect(r.status).toBe(403);
			expect(g.chamadas()).toBe(0);
		});
		it("token sem props recebe 403", async () => {
			const g = gate();
			expect((await g.handler(req, env, ctxCom(undefined))).status).toBe(403);
			expect((await g.handler(req, env, ctxCom({}))).status).toBe(403);
			expect(g.chamadas()).toBe(0);
		});
	});
});

describe("privacidade (decisão 1: dados de hóspede completos, cartão nunca)", () => {
	it("dados pessoais plantados saem completos pela ferramenta de reservas", async () => {
		const { call, fake } = await connect();
		const out = await call("cloudbeds_listar_reservas", { checkin_de: "2026-07-01" });
		expect(out.isError, out.text).toBe(false);
		for (const [campo, valor] of Object.entries(PLANTED_PII)) {
			expect(out.text, `faltou ${campo}`).toContain(valor);
		}
		const r = out.json().reservas[0];
		expect(r.hospedes[0]).toMatchObject({ guestFirstName: "Joana", guestEmail: PLANTED_PII.email, guestCellPhone: PLANTED_PII.phone });
		// A chamada real só traz hóspedes e campos personalizados se pedir.
		expect(fake.calls[0]!.url.searchParams.get("includeGuestsDetails")).toBe("true");
		expect(fake.calls[0]!.url.searchParams.get("includeCustomFields")).toBe("true");
		// Lista de permitidos das ferramentas de reserva: campo inventado não aparece.
		expect(out.text).not.toContain("campoNovoQueACloudbedsInventou");
	});

	it("nenhum dado de cartão sai, nem dentro de texto livre", async () => {
		const { call } = await connect();
		const out = await call("cloudbeds_listar_reservas", { checkin_de: "2026-07-01" });
		for (const [campo, valor] of Object.entries(PLANTED_CARD)) {
			expect(out.text, `vazou cartão: ${campo}`).not.toContain(valor);
		}
		expect(out.text).not.toMatch(/cardsOnFile|channelProvidedCreditCard/);
		expect(out.text).toContain("[cartão removido]");
	});

	it("removerCartoes: campos de cartão em qualquer nível saem; IDs e validade de documento ficam", () => {
		const entrada = {
			reservationID: "4111111111111111",
			pagamentos: [{ cardType: "Visa", cardLast4: "1111", amount: 10, nota: "pago com 5500 0055 5555 5559" }],
			hospede: { guestDocumentExpirationDate: "2031-05-20", telefone: "54999876543", nota: "4111111111111112 não é cartão (Luhn)" },
			paging: { nextPageToken: "abc" },
		};
		const saida = removerCartoes(entrada) as typeof entrada;
		expect(saida.reservationID).toBe("4111111111111111");
		expect(saida.pagamentos[0]).toEqual({ amount: 10, nota: "pago com [cartão removido]" });
		expect(saida.hospede).toEqual(entrada.hospede);
		expect(saida.paging).toEqual({ nextPageToken: "abc" });
		expect(entrada.pagamentos[0]!.cardType).toBe("Visa"); // não altera o original
	});
});

describe("servidor MCP", () => {
	it("expõe as ferramentas; só a de escrita não é somente leitura", async () => {
		const { client } = await connect();
		const { tools } = await client.listTools();
		expect(tools.map((t) => t.name).sort()).toEqual(FERRAMENTAS);
		for (const t of tools) {
			if (t.name === "cloudbeds_escrever") {
				expect(t.annotations?.readOnlyHint, t.name).toBe(false);
				expect(t.annotations?.destructiveHint, t.name).toBe(true);
			} else expect(t.annotations?.readOnlyHint, t.name).toBe(true);
		}
	});

	it("desempenho de julho com o ano anterior", async () => {
		const { call, fake } = await connect();
		const out = await call("cloudbeds_desempenho_periodo", {
			inicio: "2026-07-01", fim: "2026-07-31", agrupar_por: ["source", "roomType"],
		});
		expect(out.isError, out.text).toBe(false);
		const j = out.json();
		expect(j.quartos_fisicos).toBe(21);
		expect(j.atual.indicadores).toMatchObject({ room_nights: 6, receita: 3000, adr: 500 });
		expect(j.atual.quebras.source["WhatsApp"]).toMatchObject({ room_nights: 2, receita: 800 });
		expect(j.ano_anterior.periodo).toMatchObject({ inicio: "2025-07-02", fim: "2025-08-01" });
		expect(j.ano_anterior.indicadores).toMatchObject({ room_nights: 3, receita: 1350, adr: 450 });
		expect(j.variacao.receita).toBe(122.2);
		expect(j.variacao.ocupacao_pct).toBe(0.4); // pontos percentuais: 0.9 − 0.4 (arredondados)
		// getRooms + 1 página atual + 1 página do ano anterior
		expect(fake.calls).toHaveLength(3);
		const wr = fake.calls[1]!.url.searchParams;
		expect(wr.get("reservationCheckOutFrom")).toBe("2026-07-02");
		expect(wr.get("reservationCheckOutTo")).toBe("2026-08-15");
		expect(wr.get("excludeStatuses")).toBe("canceled");
	});

	it("pace contra a mesma antecedência do ano anterior", async () => {
		const { call } = await connect(PACE);
		const out = await call("cloudbeds_pace", { inicio: "2027-01-10", fim: "2027-01-20" });
		expect(out.isError, out.text).toBe(false);
		const j = out.json();
		// A data base é "agora"; P1 já existe e P2 já foi cancelada.
		expect(j.carteira_atual.indicadores).toMatchObject({ room_nights: 2, receita: 1400 });
		expect(j.ano_anterior_resultado_final).toMatchObject({ room_nights: 3, receita: 1900 });
	});

	it("recusa período maior que o teto, com instrução de como dividir", async () => {
		const { call, fake } = await connect();
		const out = await call("cloudbeds_desempenho_periodo", { inicio: "2026-01-01", fim: "2026-12-31" });
		expect(out.isError).toBe(true);
		expect(out.text).toContain("teto de 62");
		expect(fake.calls).toHaveLength(0);
	});

	it("insights indisponível vira status, não erro", async () => {
		const { call } = await connect();
		const out = await call("cloudbeds_insights_status");
		expect(out.isError).toBe(false);
		expect(out.json().health.disponivel).toBe(false);
	});

	it("erro da Cloudbeds chega ao Claude como erro de ferramenta legível", async () => {
		const { call } = await connect();
		const out = await call("cloudbeds_detalhe_reserva", { reservation_id: "X" });
		expect(out.isError).toBe(true);
		expect(out.text).toContain("Reservation not found");
	});
});

describe("correções da verificação contra a Cloudbeds real (24/11/2026)", () => {
	it("quarto com roomStatus 'canceled' (grafia real) dentro de reserva ativa não conta", () => {
		const r = res("M1", "2026-07-10", 2, 500);
		r.rooms!.push({ roomTypeName: "Standard", roomCheckIn: "2026-07-10", roomCheckOut: "2026-07-12", roomStatus: "canceled", detailedRoomRates: { "2026-07-10": 300, "2026-07-11": 300 } });
		const { nights, diagnostics } = extractNights([r], { start: "2026-07-01", end: "2026-07-31" });
		expect(nights.map((n) => n.revenue)).toEqual([500, 500]);
		expect(diagnostics.quartos_cancelados_ignorados).toBe(1);
	});

	it("visão geral traz fuso e moeda de getHotels, ainda com 2 chamadas", async () => {
		const { call, fake } = await connect();
		const out = await call("cloudbeds_visao_geral_hotel");
		expect(out.isError, out.text).toBe(false);
		expect(out.json().propriedade).toMatchObject({ propertyID: "7830", moeda: "BRL", fuso: "America/Sao_Paulo" });
		expect(out.json().quartos_fisicos).toBe(21);
		expect(fake.calls.map((c) => c.url.pathname)).toEqual(["/api/v1.3/getHotels", "/api/v1.3/getRooms"]);
	});

	it("origens saem como lista plana, apesar de data[][] na resposta", async () => {
		const { call } = await connect();
		const out = await call("cloudbeds_origens");
		expect(out.isError, out.text).toBe(false);
		expect(out.json().map((s: { sourceName: string }) => s.sourceName)).toEqual(["Direto", "Booking.com"]);
	});

	it("tarifas leem 'rate' e resolvem o plano-pai pelo parentRateID", async () => {
		const { call, fake } = await connect();
		const out = await call("cloudbeds_tarifas_disponibilidade", { inicio: "2026-12-08", fim: "2026-12-10" });
		expect(out.isError, out.text).toBe(false);
		const [base, derivado] = out.json().planos;
		expect(base.dias.map((d: { tarifa: number }) => d.tarifa)).toEqual([500, 500, 500]);
		expect(derivado.derivado).toMatchObject({ de: "Tarifa Base", tipo: "percentage", valor: -10 });
		expect(fake.calls[0]!.url.searchParams.get("endDate")).toBe("2026-12-11");
	});

	it("403 de relatório do Insights explica que é permissão do usuário, não escopo", async () => {
		const { call } = await connect();
		const out = await call("cloudbeds_insights_consulta", { consulta: { dataset_id: 7, columns: [] } });
		expect(out.isError).toBe(true);
		expect(out.text).toContain("User does not have permission to VIEW report");
		expect(out.text).toContain("permissão do USUÁRIO");
		expect(out.text).not.toContain("escopo deste endpoint");
	});
});

// Argumentos válidos para cada ferramenta: o erro tem de vir da chave, não da validação.
// Ferramenta nova sem entrada aqui faz o teste falhar.
const VALID_ARGS: Record<string, Record<string, unknown>> = {
	cloudbeds_desempenho_periodo: { inicio: "2026-07-01", fim: "2026-07-31" },
	cloudbeds_detalhe_reserva: { reservation_id: "X" },
	cloudbeds_disponibilidade_venda: { checkin: "2026-12-01", checkout: "2026-12-03" },
	cloudbeds_insights_consulta: { consulta: { dataset_id: 1, columns: [] } },
	cloudbeds_insights_status: {},
	cloudbeds_listar_reservas: {},
	cloudbeds_movimento_do_dia: {},
	cloudbeds_origens: {},
	cloudbeds_pace: { inicio: "2027-01-10", fim: "2027-01-20" },
	cloudbeds_tarifas_disponibilidade: { inicio: "2026-12-01", fim: "2026-12-03" },
	cloudbeds_visao_geral_hotel: {},
	cloudbeds_ler: { endpoint: "getHotels" },
	cloudbeds_catalogo: { busca: "reservation" },
	cloudbeds_escrever: { endpoint: "postReservationNote", corpo: { reservationID: "R1", reservationNote: "x" } },
};
describe("sem a chave da Cloudbeds", () => {
	// Ferramentas que não falam com a Cloudbeds: funcionam sem chave.
	const SEM_CLOUDBEDS = new Set(["cloudbeds_catalogo"]);

	// undefined é como o segredo ausente chega no Worker; vazio e espaços também contam.
	for (const [rotulo, chave] of [["ausente", undefined], ["vazia", ""], ["só espaços", "   "]] as const) {
		it(`chave ${rotulo}: toda ferramenta responde '${MISSING_KEY_MESSAGE}' sem chamar a Cloudbeds`, async () => {
			const { client, call, fake } = await connect(JULY_2026, (f) =>
				new CloudbedsClient({ apiKey: chave, propertyId: "7830", fetchImpl: f.fetchImpl }),
			);
			const { tools } = await client.listTools();
			expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(VALID_ARGS).sort());
			for (const t of tools) {
				const out = await call(t.name, VALID_ARGS[t.name]);
				if (SEM_CLOUDBEDS.has(t.name)) {
					expect(out.isError, t.name).toBe(false);
					continue;
				}
				expect(out.isError, t.name).toBe(true);
				expect(out.text, t.name).toContain(MISSING_KEY_MESSAGE);
			}
			expect(fake.calls).toHaveLength(0);
		});
	}
});

describe("catálogo e leitura genérica (E3)", () => {
	it("catálogo: toda entrada cita a documentação e as faixas batem com a regra 1", () => {
		expect(CATALOGO.total).toBe(CATALOGO.entradas.length);
		for (const e of CATALOGO.entradas) expect(e.doc, e.id).toMatch(/^https:\/\/developers\.cloudbeds\.com\/reference\//);
		const faixa = (ref: string, metodo?: string) => {
			const r = resolverEndpoint(ref, metodo);
			if ("erro" in r) throw new Error(r.erro);
			return r.entrada.faixa;
		};
		for (const id of ["postReservationNote", "putReservationNote", "postHousekeepingStatus", "patchRate", "postRoomAssign", "putReservation"]) expect(faixa(id), id).toBe("escrita");
		for (const id of ["getReservations", "getReservation", "getHotels", "getRoomBlocks"]) expect(faixa(id), id).toBe("leitura");
		expect(faixa("/accounting/v1.0/transactions", "POST")).toBe("leitura"); // busca, só lê
		// Bloqueados: financeiro, exclusões, cartões, credenciais/webhooks, fechaduras, anonimização, upload.
		for (const id of ["postPayment", "postVoidItem", "postAdjustment", "postCharge", "putItemToInventory", "postNewHouseAccount", "deleteReservationNote", "deleteRoomBlock", "postCreditCard", "postWebhook", "access_token", "DoorLockKeyController::index", "postFile"])
			expect(faixa(id), id).toBe("bloqueada");
		expect(faixa("/guest-profiles/v1/profiles/123/anonymize")).toBe("bloqueada");
	});

	it("cloudbeds_catalogo procura por palavras e detalha uma entrada", async () => {
		const { call, fake } = await connect();
		const busca = await call("cloudbeds_catalogo", { busca: "reservation note" });
		expect(busca.isError, busca.text).toBe(false);
		expect(busca.json().entradas.map((e: { id: string }) => e.id)).toContain("postReservationNote");
		const det = await call("cloudbeds_catalogo", { detalhe: "postReservationNote" });
		expect(det.json()).toMatchObject({ id: "postReservationNote", faixa: "escrita", escopos: ["write:reservation"] });
		expect(fake.calls).toHaveLength(0);
	});

	it("cloudbeds_ler executa uma leitura do catálogo, com propertyID", async () => {
		const { call, fake } = await connect();
		const out = await call("cloudbeds_ler", { endpoint: "getHotels" });
		expect(out.isError, out.text).toBe(false);
		expect(out.json().resposta.data[0].propertyTimezone).toBe("America/Sao_Paulo");
		expect(fake.calls[0]!.url.pathname).toBe("/api/v1.3/getHotels");
		expect(fake.calls[0]!.url.searchParams.get("propertyID")).toBe("7830");
	});

	it("cloudbeds_ler recusa fora do catálogo, escrita e bloqueado, sem chamar a Cloudbeds", async () => {
		const { call, fake } = await connect();
		const fora = await call("cloudbeds_ler", { endpoint: "/api/v1.3/getSegredos" });
		expect(fora.isError).toBe(true);
		expect(fora.text).toContain("não está no catálogo");
		const escrita = await call("cloudbeds_ler", { endpoint: "postReservationNote" });
		expect(escrita.isError).toBe(true);
		expect(escrita.text).toContain("cloudbeds_escrever");
		const bloqueado = await call("cloudbeds_ler", { endpoint: "DoorLockKeyController::index" });
		expect(bloqueado.isError).toBe(true);
		expect(bloqueado.text).toContain("BLOQUEADO");
		expect(fake.calls).toHaveLength(0);
	});

	it("cloudbeds_ler guarda cadastros no cache (segunda chamada não vai à Cloudbeds)", async () => {
		const { call, fake } = await connect();
		const a = await call("cloudbeds_ler", { endpoint: "getRooms" });
		const b = await call("cloudbeds_ler", { endpoint: "getRooms" });
		expect(a.json().cache).toBe("miss");
		expect(b.json().cache).toBe("hit");
		expect(b.json().resposta).toEqual(a.json().resposta);
		expect(fake.calls).toHaveLength(1);
		const c = await call("cloudbeds_ler", { endpoint: "getRooms", ignorar_cache: true });
		expect(c.json().cache).toBe("miss");
		expect(fake.calls).toHaveLength(2);
	});

	it("cloudbeds_ler pagina a API clássica até o pedido", async () => {
		const { call, fake } = await connect();
		const out = await call("cloudbeds_ler", { endpoint: "getHousekeepers", paginas: 3, ignorar_cache: true });
		expect(out.isError, out.text).toBe(false);
		expect(out.json().resposta.data).toHaveLength(150);
		expect(out.json().paginas_lidas).toBe(2);
		expect(fake.calls).toHaveLength(2);
	});

	it("resposta genérica com dado de cartão: a camada global tira tudo", async () => {
		const { call } = await connect();
		const out = await call("cloudbeds_ler", { endpoint: "getGuest", parametros: { guestID: "555" } });
		expect(out.isError, out.text).toBe(false);
		for (const [campo, valor] of Object.entries(PLANTED_CARD)) expect(out.text, `vazou cartão: ${campo}`).not.toContain(valor);
		expect(out.text).not.toContain("creditCards");
		expect(out.text).toContain(PLANTED_PII.email); // dado pessoal continua saindo
	});
});

describe("escrita com prévia, confirmação e auditoria (E4)", () => {
	const NOTA = "Hóspede pediu travesseiro extra";
	const pedidoNota = { endpoint: "postReservationNote", corpo: { reservationID: "R1", reservationNote: NOTA } };

	async function preparar(login = "britanicohotel") {
		const registros: RegistroEscrita[] = [];
		let quem = login;
		const ctx = await connect(JULY_2026, undefined, {
			quemChama: () => quem,
			auditoria: { registrar: async (r) => void registros.push(r) },
		});
		const escritas = () => ctx.fake.calls.filter((c) => c.method !== "GET");
		return { ...ctx, registros, escritas, trocarLogin: (l: string) => (quem = l) };
	}

	it("escrita sem resposta: não repete, relê o estado e audita como incerta", async () => {
		const registros: RegistroEscrita[] = [];
		let posts = 0;
		let transporte: Transporte | undefined;
		const ctx = await connect(
			JULY_2026,
			(fake) => {
				// A Cloudbeds recebe o POST e nunca responde; leituras seguem normais.
				const pendura = ((input: RequestInfo | URL, init?: RequestInit) => {
					if (init?.method !== "POST") return fake.fetchImpl(input, init);
					posts++;
					return new Promise<Response>((_, rej) => init.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))));
				}) as typeof fetch;
				transporte ??= transporteLocal(pendura, "cbat_TESTE", { config: { ...CONFIG_PADRAO, timeoutMs: 50 } });
				return new CloudbedsClient({ apiKey: "cbat_TESTE", propertyId: "7830", transporte });
			},
			{ quemChama: () => "britanicohotel", auditoria: { registrar: async (r) => void registros.push(r) } },
		);
		const { confirmacao } = (await ctx.call("cloudbeds_escrever", pedidoNota)).json();
		const out = await ctx.call("cloudbeds_escrever", { endpoint: "postReservationNote", confirmacao });
		expect(out.isError).toBe(true);
		const j = out.json();
		expect(j.erro).toMatch(/^RESULTADO INCERTO: sem resposta em 0.05 s/);
		expect(j.status).toMatch(/não repetido/);
		expect(j.estado_atual.endpoint).toBe("getReservationNotes");
		expect(posts).toBe(1);
		expect(registros.at(-1)).toMatchObject({ status: "incerto", endpoint: "postReservationNote" });
		expect(registros.at(-1)!.depois).toContain("getReservationNotes");
	});

	it("a prévia não altera nada: lê o estado atual e devolve a confirmação", async () => {
		const { call, escritas } = await preparar();
		const out = await call("cloudbeds_escrever", pedidoNota);
		expect(out.isError, out.text).toBe(false);
		const p = out.json();
		expect(p.status).toMatch(/^PRÉVIA/);
		expect(p.confirmacao).toMatch(/^[0-9a-f]{32}$/);
		expect(p.estado_atual.endpoint).toBe("getReservationNotes");
		expect(JSON.stringify(p.estado_atual)).toContain("nota antiga");
		expect(escritas()).toHaveLength(0);
	});

	it("com a confirmação executa uma vez, relê e audita sem dado pessoal", async () => {
		const { call, escritas, registros } = await preparar();
		const { confirmacao } = (await call("cloudbeds_escrever", pedidoNota)).json();
		const out = await call("cloudbeds_escrever", { endpoint: "postReservationNote", confirmacao });
		expect(out.isError, out.text).toBe(false);
		expect(out.json().status).toBe("EXECUTADO");
		expect(JSON.stringify(out.json().estado_depois)).toContain(NOTA);
		// Corpo em form-urlencoded, com propertyID.
		expect(escritas()).toHaveLength(1);
		const corpo = new URLSearchParams(escritas()[0]!.body);
		expect(corpo.get("reservationNote")).toBe(NOTA);
		expect(corpo.get("propertyID")).toBe("7830");
		expect(escritas()[0]!.headers["content-type"]).toBe("application/x-www-form-urlencoded");
		// Auditoria: quem, o quê, antes e depois; o texto da nota não entra.
		expect(registros).toHaveLength(1);
		expect(registros[0]).toMatchObject({ login: "britanicohotel", endpoint: "postReservationNote", status: "executado" });
		expect(JSON.stringify(registros[0])).not.toContain(NOTA);
		expect(registros[0]!.parametros).toContain("sha256");
		expect(registros[0]!.antes).not.toBeNull();
		// Uso único.
		const de_novo = await call("cloudbeds_escrever", { endpoint: "postReservationNote", confirmacao });
		expect(de_novo.isError).toBe(true);
		expect(de_novo.text).toContain("inválida, já usada ou vencida");
		expect(escritas()).toHaveLength(1);
	});

	it("confirmação vencida (mais de 10 minutos) é recusada", async () => {
		const { call, escritas, memoria } = await preparar();
		const { confirmacao } = (await call("cloudbeds_escrever", pedidoNota)).json();
		memoria.avancar(10 * 60 * 1000 + 1);
		const out = await call("cloudbeds_escrever", { endpoint: "postReservationNote", confirmacao });
		expect(out.isError).toBe(true);
		expect(escritas()).toHaveLength(0);
	});

	it("confirmação de outro login é recusada", async () => {
		const { call, escritas, trocarLogin } = await preparar();
		const { confirmacao } = (await call("cloudbeds_escrever", pedidoNota)).json();
		trocarLogin("outra-conta");
		const out = await call("cloudbeds_escrever", { endpoint: "postReservationNote", confirmacao });
		expect(out.isError).toBe(true);
		expect(out.text).toContain("outro login");
		expect(escritas()).toHaveLength(0);
	});

	it("dados mudados entre a prévia e a execução são recusados", async () => {
		const { call, escritas } = await preparar();
		const { confirmacao } = (await call("cloudbeds_escrever", pedidoNota)).json();
		const out = await call("cloudbeds_escrever", { ...pedidoNota, corpo: { reservationID: "R1", reservationNote: "outra coisa" }, confirmacao });
		expect(out.isError).toBe(true);
		expect(out.text).toContain("os dados mudaram");
		expect(escritas()).toHaveLength(0);
	});

	it("bloqueados, leituras e fora do catálogo são recusados já na prévia", async () => {
		const { call, fake } = await preparar();
		const casos: [Record<string, unknown>, string][] = [
			[{ endpoint: "postPayment", corpo: {} }, "BLOQUEADO"],
			[{ endpoint: "postVoidItem", corpo: {} }, "BLOQUEADO"],
			[{ endpoint: "deleteReservationNote", corpo: {} }, "BLOQUEADO"],
			[{ endpoint: "postWebhook", corpo: {} }, "BLOQUEADO"],
			[{ endpoint: "postCreditCard", corpo: {} }, "BLOQUEADO"],
			[{ endpoint: "getReservations", corpo: {} }, "cloudbeds_ler"],
			[{ endpoint: "/api/v1.3/postInventado", corpo: {} }, "não está no catálogo"],
		];
		for (const [args, msg] of casos) {
			const out = await call("cloudbeds_escrever", args);
			expect(out.isError, String(args.endpoint)).toBe(true);
			expect(out.text, String(args.endpoint)).toContain(msg);
		}
		expect(fake.calls).toHaveLength(0);
	});

	it("troca de quarto com adjustPrice/overrideRates verdadeiro é recusada (ajuste financeiro)", async () => {
		const { call, fake } = await preparar();
		for (const campo of ["adjustPrice", "overrideRates"]) {
			const out = await call("cloudbeds_escrever", { endpoint: "postRoomAssign", corpo: { reservationID: "R1", newRoomID: "8", [campo]: true } });
			expect(out.isError, campo).toBe(true);
			expect(out.text, campo).toContain("ajuste financeiro");
		}
		expect(fake.calls).toHaveLength(0);
	});

	it("campo de cartão no corpo é recusado, mesmo em endpoint liberado", async () => {
		const { call, fake } = await preparar();
		const out = await call("cloudbeds_escrever", { endpoint: "postReservation", corpo: { startDate: "2027-03-16", endDate: "2027-03-17", cardToken: "tok_x" } });
		expect(out.isError).toBe(true);
		expect(out.text).toContain("campos de cartão");
		expect(fake.calls).toHaveLength(0);
	});

	it("criação relê pelo ID devolvido e a auditoria guarda as opções de envio, sem dado do hóspede", async () => {
		const { call, escritas, registros } = await preparar();
		const pedido = {
			endpoint: "postReservation",
			corpo: {
				startDate: "2027-03-23",
				endDate: "2027-03-24",
				guestFirstName: "TESTE",
				guestLastName: "CONECTOR",
				guestEmail: "teste.conector@example.com",
				rooms: [{ roomTypeID: "179192", quantity: 1 }],
				adults: [{ roomTypeID: "179192", quantity: 1 }],
				sendEmailConfirmation: false,
			},
		};
		const { confirmacao } = (await call("cloudbeds_escrever", pedido)).json();
		const out = await call("cloudbeds_escrever", { endpoint: "postReservation", confirmacao });
		expect(out.isError, out.text).toBe(false);
		// Releitura da reserva criada, pelo reservationID da resposta.
		const depois = out.json().estado_depois;
		expect(depois.endpoint).toBe("getReservation");
		expect(depois.parametros).toEqual({ reservationID: "8064609822414" });
		expect(depois.resposta.data.status).toBe("not_confirmed");
		// Arrays aninhados no estilo PHP.
		expect(new URLSearchParams(escritas()[0]!.body).get("rooms[0][roomTypeID]")).toBe("179192");
		// Auditoria: a opção de envio fica; nome e e-mail do hóspede, não.
		const reg = JSON.stringify(registros[0]);
		expect(registros[0]!.parametros).toContain('"sendEmailConfirmation":false');
		expect(registros[0]!.depois).toContain("not_confirmed");
		for (const pii of ["TESTE", "CONECTOR", "example.com"]) expect(reg).not.toContain(pii);
	});

	it("campo fora da documentação é recusado", async () => {
		const { call, fake } = await preparar();
		const out = await call("cloudbeds_escrever", { endpoint: "postReservationNote", corpo: { reservationID: "R1", textoLivre: "x" } });
		expect(out.isError).toBe(true);
		expect(out.text).toContain("fora da documentação");
		expect(fake.calls).toHaveLength(0);
	});

	it("sem auditoria disponível não executa", async () => {
		const ctx = await connect(JULY_2026, undefined, { quemChama: () => "britanicohotel" });
		const { confirmacao } = (await ctx.call("cloudbeds_escrever", pedidoNota)).json();
		const out = await ctx.call("cloudbeds_escrever", { endpoint: "postReservationNote", confirmacao });
		expect(out.isError).toBe(true);
		expect(out.text).toContain("auditoria indisponível");
		expect(ctx.fake.calls.filter((c) => c.method !== "GET")).toHaveLength(0);
	});

	it("sem login identificado não faz nem a prévia", async () => {
		const ctx = await connect();
		const out = await ctx.call("cloudbeds_escrever", pedidoNota);
		expect(out.isError).toBe(true);
		expect(out.text).toContain("login");
		expect(ctx.fake.calls).toHaveLength(0);
	});

	it("semDadosPessoais tira dado de hóspede e resume texto livre", async () => {
		const s = (await semDadosPessoais({
			reservationID: "R1",
			guestName: "Joana",
			guestList: { 1: { guestEmail: "x@y" } },
			reservationNote: "texto",
			rooms: [{ roomName: "08 - KINGSTON", guestEmail: "x@y" }],
			sendStatusChangeEmail: false,
			sendEmailTo: "x@y",
		})) as Record<string, unknown>;
		expect(s).toEqual({
			reservationID: "R1",
			reservationNote: { tamanho: 5, sha256: expect.stringMatching(/^[0-9a-f]{16}$/) },
			rooms: [{ roomName: "08 - KINGSTON" }],
			sendStatusChangeEmail: false,
		});
	});
});

describe("chave colada com sobra", () => {
	it("espaço, quebra de linha e aspas nas pontas da chave são removidos antes de enviar", async () => {
		const fake = fakeCloudbeds([]);
		for (const colada of ["  cbat_TESTE\n", '"cbat_TESTE"', "'cbat_TESTE' "]) {
			const c = new CloudbedsClient({ apiKey: colada, propertyId: "7830", fetchImpl: fake.fetchImpl });
			await c.classic("getRooms");
		}
		expect(fake.calls.map((x) => x.headers["x-api-key"])).toEqual(["cbat_TESTE", "cbat_TESTE", "cbat_TESTE"]);
	});
});

describe("portão nas ferramentas", () => {
	it("toda resposta, de sucesso ou de erro, traz o diagnóstico das chamadas à Cloudbeds", async () => {
		for (const nome of FERRAMENTAS) {
			// Uma Cloudbeds (e um portão) por ferramenta: juntas, passariam de 3 req/s e o teste esperaria a fila.
			const { client } = await connect();
			const r = (await client.callTool({ name: nome, arguments: VALID_ARGS[nome] })) as { content: { text: string }[] };
			expect(r.content[1]?.text, nome).toMatch(
				/^diagnostico_cloudbeds \{"chamadas_cloudbeds":\d+,"do_cache":\d+,"deduplicadas":\d+,"espera_fila_ms":\d+,"respostas_429":\d+\}$/,
			);
		}
	});

	it("desempenho repetido sai do cache do portão; ignorar_cache lê tudo de novo", async () => {
		const { client, call, fake } = await connect();
		const args = { inicio: "2026-07-01", fim: "2026-07-31" };
		const a = await call("cloudbeds_desempenho_periodo", args);
		expect(a.json().chamadas_cloudbeds).toBe(3); // getRooms + período + ano anterior
		const antes = fake.calls.length;
		const b = await call("cloudbeds_desempenho_periodo", args);
		expect(fake.calls.length).toBe(antes);
		expect(b.json().chamadas_cloudbeds).toBe(0);
		expect(b.json().atual).toEqual(a.json().atual);
		const r = (await client.callTool({ name: "cloudbeds_desempenho_periodo", arguments: args })) as { content: { text: string }[] };
		expect(JSON.parse(r.content[1]!.text.replace("diagnostico_cloudbeds ", ""))).toMatchObject({ chamadas_cloudbeds: 0, do_cache: 3 });
		await call("cloudbeds_desempenho_periodo", { ...args, ignorar_cache: true });
		expect(fake.calls.length).toBe(antes + 3);
	});

	it("prazo do cache: período aberto ou recente 3 min; fechado há mais de 30 dias, 24 h", () => {
		expect(prazoDoCache("2026-07-31", "2026-12-10")).toBe(CACHE_LONGO_S);
		expect(prazoDoCache("2026-11-10", "2026-12-10")).toBe(CACHE_CURTO_S);
		expect(prazoDoCache("2026-11-09", "2026-12-10")).toBe(CACHE_LONGO_S);
		expect(prazoDoCache("2027-01-20", "2026-12-10")).toBe(CACHE_CURTO_S);
	});

	it("leitura genérica de POST de consulta é leitura: repete em 5xx em vez de virar resultado incerto", async () => {
		let n = 0;
		const { call } = await connect(JULY_2026, (fake) => {
			const instavel = ((input: RequestInfo | URL, init?: RequestInit) =>
				String(input).includes("/datainsights/v1.1/reports/query/data") && n++ === 0
					? Promise.resolve(new Response("erro", { status: 502 }))
					: fake.fetchImpl(input, init)) as typeof fetch;
			return new CloudbedsClient({ apiKey: "cbat_TESTE", propertyId: "7830", fetchImpl: instavel });
		});
		const out = await call("cloudbeds_insights_consulta", { consulta: { dataset_id: 1, columns: [] } });
		// A segunda tentativa chega ao 403 simulado (permissão do usuário), não a "RESULTADO INCERTO".
		expect(out.text).not.toContain("INCERTO");
		expect(out.text).toContain("permission to VIEW report");
		expect(n).toBe(2);
	});
});
