/**
 * Espelho das reservas no D1 (E5): cron, webhooks, cobertura e paridade com a
 * leitura direta da Cloudbeds. D1 local (node:sqlite) com as migrações de
 * verdade; Cloudbeds simulada. Nada aqui chama a API real.
 */
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { CloudbedsClient, type Transporte } from "../src/cloudbeds/client";
import type { ReservationWithRates } from "../src/cloudbeds/endpoints";
import { enviarComFetch } from "../src/cloudbeds/portao";
import { estadiasDoEspelho, gravarReservas, lerEstadoSync, salvarEstadoSync } from "../src/espelho/d1";
import { mapearReserva } from "../src/espelho/mapear";
import {
	BACKFILL_INICIO,
	espelhoCobre,
	executarCron,
	PAGINAS_BACKFILL,
	processarEvento,
	TETO_LINHAS_DIA,
	type Dependencias,
} from "../src/espelho/sincronizar";
import { CABECALHO_WEBHOOK, cargaPermitida, mesmoSegredo, receberWebhook } from "../src/espelho/webhook";
import { pace, performance } from "../src/tools/analytics";
import { registerTools } from "../src/tools/register";
import { d1Local } from "./d1-local";
import { fakeCloudbeds, PLANTED_CARD, PLANTED_PII, res } from "./fake-cloudbeds";

const TZ = "America/Sao_Paulo";
/** 10/12/2026, 12h no hotel. */
const AGORA = new Date("2026-12-10T15:00:00Z");
/** Antes da margem de 10 min do segundo incremental (cursor 12h → lê desde 11h50). */
const MOD = "2026-12-10 11:00:00";

const JULHO = [
	res("A", "2026-07-10", 2, 500),
	res("B", "2026-06-30", 3, 400, { sourceName: "WhatsApp", roomType: "Standard" }),
	res("C", "2026-07-30", 4, 600),
	res("D", "2026-07-15", 2, 500, { status: "canceled", dateCancelled: "2026-07-01 10:00:00" }),
	res("E", "2026-07-20", 1, 300, { status: "no_show" }),
	res("F", "2025-07-05", 3, 450),
	res("P1", "2027-01-12", 2, 700, { status: "confirmed", dateCreated: "2026-10-01 10:00:00" }),
	res("P2", "2027-01-14", 2, 700, { status: "canceled", dateCreated: "2026-10-01 10:00:00", dateCancelled: "2026-11-01 10:00:00" }),
	res("L1", "2026-01-12", 2, 650, { dateCreated: "2025-10-01 10:00:00" }),
	res("L2", "2026-01-15", 1, 600, { dateCreated: "2025-12-15 10:00:00" }),
	res("L3", "2026-01-18", 2, 500, { status: "canceled", dateCreated: "2025-09-01 10:00:00", dateCancelled: "2025-12-01 10:00:00" }),
	res("L4", "2026-01-20", 1, 300, { status: "no_show", dateCreated: "2025-10-10 10:00:00" }),
	// Cancelada DEPOIS da data-base do ano anterior (11/12/2025): estava na carteira
	// naquela antecedência e saiu do resultado final. Só a data de cancelamento separa.
	res("L5", "2026-01-16", 1, 550, { status: "canceled", dateCreated: "2025-11-01 10:00:00", dateCancelled: "2025-12-20 10:00:00" }),
];

/**
 * Sem o portão: o limite de 3 req/s tem os testes dele (portao.test.ts) e aqui
 * só deixaria o backfill lento. Em produção o cron e os webhooks usam
 * clienteDoAmbiente (index.ts), conferido no fim deste arquivo.
 */
function direto(fetchImpl: typeof fetch): Transporte {
	const enviar = enviarComFetch(fetchImpl, "cbat_TESTE");
	return {
		async enviar(p) {
			const r = await enviar(p, new AbortController().signal);
			return {
				tipo: "resposta",
				status: r.status,
				corpo: r.corpo,
				requestId: r.cabecalhos["x-request-id"] ?? null,
				diag: { requisicoes: 1, daCache: false, deduplicada: false, esperaMs: 0, respostas429: 0 },
			};
		},
	};
}

function montar(reservas: ReservationWithRates[] = JULHO.map((r) => ({ ...r, dateModified: MOD }))) {
	const fake = fakeCloudbeds(reservas);
	const local = d1Local();
	const transporte = direto(fake.fetchImpl);
	const makeClient = () => new CloudbedsClient({ apiKey: "cbat_TESTE", propertyId: "7830", transporte });
	const deps = (agora = AGORA): Dependencias => ({ db: local.db, makeClient, temChave: true, tz: TZ, agora });
	const leituras = () => fake.calls.filter((c) => c.url.pathname === "/api/v1.3/getReservationsWithRateDetails");
	return { fake, reservas, ...local, makeClient, deps, leituras };
}

/** Roda o cron até o backfill terminar (ou o limite de execuções). */
async function backfillCompleto(m: ReturnType<typeof montar>, agora = AGORA) {
	for (let i = 0; i < 200; i++) {
		await executarCron(m.deps(agora));
		if ((await lerEstadoSync(m.db)).backfill_completo === "1") return i + 1;
	}
	throw new Error("backfill não terminou");
}

describe("espelho — mapeamento sem dado pessoal (decisão 2)", () => {
	it("nenhum dado de hóspede nem de cartão chega ao D1, mesmo vindo na resposta", async () => {
		const m = montar();
		const comPii = {
			...res("X1", "2026-07-10", 2, 500),
			guestName: "Joana Silva",
			guestEmail: PLANTED_PII.email,
			guestPhone: PLANTED_PII.phone,
			guestDocumentNumber: PLANTED_PII.document,
			guestBirthdate: PLANTED_PII.birth,
			guestAddress: PLANTED_PII.address,
			guestCountry: PLANTED_PII.nationality,
			notes: `cartão ${PLANTED_CARD.inText}`,
			cardsOnFile: [{ cardNumber: PLANTED_CARD.cardNumber }],
			guestList: { "1": { guestFirstName: "Joana", guestEmail: PLANTED_PII.email } },
			campoNovoQueACloudbedsInventou: "não deveria aparecer",
		} as unknown as ReservationWithRates;
		comPii.rooms![0] = { ...comPii.rooms![0], guestName: "Joana Silva", guestID: "555" } as never;
		await gravarReservas(m.db, [comPii], AGORA.toISOString());
		const tudo = JSON.stringify(m.despejo());
		expect(tudo).toContain("X1");
		for (const v of [...Object.values(PLANTED_PII), ...Object.values(PLANTED_CARD), "Joana", "Silva", "não deveria aparecer", "555"]) {
			expect(tudo, `vazou: ${v}`).not.toContain(v);
		}
	});

	it("reserva igual não é regravada; mudança de diária é; só a data de modificação, não", async () => {
		const m = montar();
		const r = res("Y1", "2026-07-10", 2, 500, { dateModified: "2026-12-01 10:00:00" });
		expect((await gravarReservas(m.db, [r], AGORA.toISOString())).gravadas).toBe(1);
		expect(await gravarReservas(m.db, [r], AGORA.toISOString())).toMatchObject({ gravadas: 0, linhas_escritas: 0 });
		expect((await gravarReservas(m.db, [{ ...r, dateModified: "2026-12-02 10:00:00" }], AGORA.toISOString())).gravadas).toBe(0);
		const nova = res("Y1", "2026-07-10", 2, 550);
		expect((await gravarReservas(m.db, [nova], AGORA.toISOString())).gravadas).toBe(1);
		expect(m.linhas("SELECT valor FROM diarias WHERE reservation_id = 'Y1'")).toEqual([{ valor: 550 }, { valor: 550 }]);
	});

	it("quarto sem diária detalhada: as noites entram com valor desconhecido (NULL), como na leitura direta", async () => {
		const m = montar();
		const r = res("Z1", "2026-07-10", 3, 500);
		delete r.rooms![0]!.detailedRoomRates;
		await gravarReservas(m.db, [r], AGORA.toISOString());
		expect(m.linhas("SELECT data, valor FROM diarias WHERE reservation_id = 'Z1' ORDER BY data")).toEqual([
			{ data: "2026-07-10", valor: null },
			{ data: "2026-07-11", valor: null },
			{ data: "2026-07-12", valor: null },
		]);
		const [volta] = await estadiasDoEspelho(m.db, "2026-07-01", "2026-07-31", false);
		expect(volta!.rooms![0]!.detailedRoomRates).toBeUndefined();
		expect(mapearReserva(r).diarias).toHaveLength(3);
	});
});

describe("espelho — cron", () => {
	it("primeira execução: incremental, cadastros e o começo do backfill, dentro do orçamento", async () => {
		const m = montar();
		const rel = await executarCron(m.deps());
		expect(rel.status, JSON.stringify(rel.erros)).toBe("ok");
		expect(rel.incremental).toMatchObject({ completo: true, lidas: JULHO.length });
		expect(rel.cadastros).toEqual({ quartos: 22, origens: 2 });
		expect(rel.backfill?.paginas).toBe(PAGINAS_BACKFILL);
		// 1 incremental + getRooms + getSources + 2 do backfill.
		expect(rel.chamadas_cloudbeds).toBe(5);
		const estado = await lerEstadoSync(m.db);
		// O cursor fica no horário do hotel (12h), não em UTC.
		expect(estado.incremental_cursor).toBe("2026-12-10 12:00:00");
		expect(estado.incremental_ultima).toBe(AGORA.toISOString());
		expect(estado.backfill_mes).toBe("2028-10");
		expect(m.leituras()[0]!.url.searchParams.get("modifiedFrom")).toBe("2026-12-10 10:50:00");
		expect(m.leituras()[0]!.url.searchParams.get("includeDeleted")).toBe("true");
	});

	it("o backfill vai do horizonte até jan/2023 e então o espelho cobre qualquer período desde lá", async () => {
		const m = montar();
		const execucoes = await backfillCompleto(m);
		// 72 meses (dez/2028 a jan/2023), 2 por execução.
		expect(execucoes).toBe(36);
		const estado = await lerEstadoSync(m.db);
		expect(estado.cobertura_desde).toBe(`${BACKFILL_INICIO}-01`);
		expect(espelhoCobre(estado, [["2023-01-01", "2023-01-31"]], AGORA.getTime(), 14)).toEqual({ ok: true });
		expect(m.linhas<{ n: number }>("SELECT COUNT(*) AS n FROM reservas")[0]!.n).toBe(JULHO.length);
	});

	it("o incremental seguinte lê só o que mudou desde o cursor", async () => {
		const m = montar();
		await executarCron(m.deps());
		m.reservas.find((r) => r.reservationID === "A")!.dateModified = "2026-12-10 12:10:00";
		const depois = new Date(AGORA.getTime() + 15 * 60_000);
		const rel = await executarCron(m.deps(depois));
		expect(rel.incremental).toMatchObject({ desde: "2026-12-10 11:50:00", lidas: 1, completo: true });
	});

	it("incremental com mais de 5 páginas: o cursor NÃO anda e a próxima execução relê", async () => {
		const muitas = Array.from({ length: 520 }, (_, i) => res(`M${i}`, "2026-07-10", 1, 100, { dateModified: MOD }));
		const m = montar(muitas);
		await salvarEstadoSync(m.db, { incremental_cursor: "2026-12-10 11:00:00", backfill_completo: "1" }, AGORA.toISOString());
		const rel = await executarCron(m.deps());
		expect(rel.incremental).toMatchObject({ lidas: 500, completo: false });
		const estado = await lerEstadoSync(m.db);
		expect(estado.incremental_cursor).toBe("2026-12-10 11:00:00");
		expect(estado.incremental_ultima).toBeUndefined();
	});

	it("perto do teto de linhas do dia, backfill e revisão esperam o dia seguinte", async () => {
		const m = montar();
		await salvarEstadoSync(m.db, { escritas_dia: JSON.stringify({ dia: "2026-12-10", linhas: TETO_LINHAS_DIA }) }, AGORA.toISOString());
		const rel = await executarCron(m.deps());
		expect(rel.backfill).toBeUndefined();
		const noDiaSeguinte = await executarCron(m.deps(new Date("2026-12-11T15:00:00Z")));
		expect(noDiaSeguinte.backfill?.paginas).toBe(PAGINAS_BACKFILL);
	});

	it("erro numa etapa não derruba as outras e fica registrado", async () => {
		const m = montar();
		const original = m.fake.fetchImpl;
		const quebrada = ((input: RequestInfo | URL, init?: RequestInit) =>
			String(input).includes("getSources") ? Promise.resolve(new Response("falha", { status: 500 })) : original(input, init)) as typeof fetch;
		const transporte = direto(quebrada);
		const rel = await executarCron({ ...m.deps(), makeClient: () => new CloudbedsClient({ apiKey: "cbat_TESTE", propertyId: "7830", transporte }) });
		expect(rel.status).toBe("erro");
		expect(rel.erros.join()).toMatch(/^cadastros: /);
		expect(rel.incremental?.completo).toBe(true);
		expect(rel.backfill?.paginas).toBe(PAGINAS_BACKFILL);
		const estado = await lerEstadoSync(m.db);
		expect(estado.cadastros_ultima).toBeUndefined();
		expect(JSON.parse(estado.ultimo_erro!).erros[0]).toMatch(/^cadastros/);
	});

	it("sem a chave, não chama a Cloudbeds nem grava nada", async () => {
		const m = montar();
		const rel = await executarCron({ ...m.deps(), temChave: false });
		expect(rel.status).toBe("sem chave");
		expect(m.fake.calls).toHaveLength(0);
		expect(await lerEstadoSync(m.db)).toEqual({});
	});

	it("revisão diária, depois do backfill: relê do mês passado aos 3 próximos, um mês por execução", async () => {
		const m = montar();
		await backfillCompleto(m);
		const meses: string[] = [];
		for (let i = 0; i < 6; i++) {
			const rel = await executarCron(m.deps(new Date(AGORA.getTime() + (i + 1) * 15 * 60_000)));
			if (rel.revisao) meses.push(rel.revisao.mes);
		}
		expect(meses).toEqual(["2026-11", "2026-12", "2027-01", "2027-02", "2027-03"]);
		expect((await lerEstadoSync(m.db)).revisao_dia).toBe("2026-12-10");
	});
});

describe("espelho — cobertura", () => {
	const base = { incremental_ultima: AGORA.toISOString(), cobertura_desde: "2026-01-01" };
	it("cobre só com incremental recente e backfill até o início do período", () => {
		const t = AGORA.getTime();
		expect(espelhoCobre({}, [["2026-07-01", "2026-07-31"]], t, 14)).toMatchObject({ ok: false, motivo: "espelho ainda não sincronizou" });
		expect(espelhoCobre(base, [["2026-07-01", "2026-07-31"]], t, 14)).toEqual({ ok: true });
		// Check-out mais cedo possível de quem dorme em 31/12/2025 é 01/01/2026: coberto.
		expect(espelhoCobre(base, [["2025-12-31", "2026-01-05"]], t, 14)).toEqual({ ok: true });
		expect(espelhoCobre(base, [["2025-12-30", "2026-01-05"]], t, 14)).toMatchObject({ ok: false });
		// Qualquer período fora derruba o conjunto (ex.: o ano anterior).
		expect(espelhoCobre(base, [["2026-07-01", "2026-07-31"], ["2025-07-02", "2025-08-01"]], t, 14)).toMatchObject({ ok: false });
		expect(espelhoCobre({ incremental_ultima: AGORA.toISOString() }, [["2026-07-01", "2026-07-31"]], t, 14)).toMatchObject({ ok: false });
	});

	it("incremental parado há mais de 1 h: volta para a Cloudbeds", () => {
		const t = AGORA.getTime();
		expect(espelhoCobre(base, [["2026-07-01", "2026-07-31"]], t + 59 * 60_000, 14)).toEqual({ ok: true });
		expect(espelhoCobre(base, [["2026-07-01", "2026-07-31"]], t + 61 * 60_000, 14)).toMatchObject({ ok: false, motivo: expect.stringMatching(/há mais de 1 h/) });
	});
});

describe("espelho — paridade com a leitura direta da Cloudbeds", () => {
	const chaves = (x: Record<string, unknown>) => ({ ...x, diagnostico: undefined, observacoes: undefined, fonte: undefined, chamadas_cloudbeds: undefined });

	it("desempenho: mesmos indicadores, quebras e ano anterior", async () => {
		const m = montar();
		await backfillCompleto(m);
		const sincronizadoEm = AGORA.toISOString();
		const args = { start: "2026-07-01", end: "2026-07-31", compare: true, mode: "dia_da_semana" as const, groupBy: ["source", "roomType", "date"] as const, maxDays: 62 };
		const api = await performance(m.makeClient(), { ...args, groupBy: [...args.groupBy] });
		const espelho = await performance(m.makeClient(), { ...args, groupBy: [...args.groupBy], fonte: { tipo: "espelho", db: m.db, sincronizadoEm } });
		expect(espelho.fonte).toEqual({ tipo: "espelho_d1", sincronizado_em: sincronizadoEm });
		expect(api.fonte).toEqual({ tipo: "api_cloudbeds" });
		expect(espelho.atual.indicadores).toEqual(api.atual.indicadores);
		expect(espelho.atual.quebras).toEqual(api.atual.quebras);
		expect(chaves(espelho.ano_anterior as Record<string, unknown>)).toEqual(chaves(api.ano_anterior as Record<string, unknown>));
		expect(espelho.variacao).toEqual(api.variacao);
		expect(espelho.atual.indicadores.room_nights).toBe(6);
		// Nem os quartos foram pedidos à Cloudbeds: vieram do cadastro no espelho.
		expect(espelho.chamadas_cloudbeds).toBe(0);
	});

	it("pace: mesma carteira atual, do ano anterior na mesma antecedência e final", async () => {
		const m = montar();
		await backfillCompleto(m);
		const args = { start: "2027-01-10", end: "2027-01-20", asOf: Date.parse("2026-12-10T12:00:00Z"), mode: "dia_da_semana" as const, groupBy: ["month" as const, "source" as const], maxDays: 62 };
		const api = await pace(m.makeClient(), args);
		const espelho = await pace(m.makeClient(), { ...args, fonte: { tipo: "espelho", db: m.db, sincronizadoEm: AGORA.toISOString() } });
		for (const k of ["carteira_atual", "ano_anterior_na_mesma_antecedencia", "ano_anterior_resultado_final", "variacao_vs_mesma_antecedencia", "pickup_que_o_ano_anterior_ainda_teve"] as const) {
			expect(espelho[k], k).toEqual(api[k]);
		}
		expect(espelho.carteira_atual.indicadores.room_nights).toBe(2);
		// L1 (2) + L5 (1, cancelada depois) + L4 (no-show, 1) na mesma antecedência; no final, L1 + L2.
		expect(espelho.ano_anterior_na_mesma_antecedencia.indicadores.room_nights).toBe(4);
		expect(espelho.ano_anterior_resultado_final.room_nights).toBe(3);
	});
});

describe("espelho — webhook da Cloudbeds", () => {
	const SEGREDO = "segredo-de-teste-0123456789abcdef";
	function webhook(m: ReturnType<typeof montar>, segredo: string | null = SEGREDO) {
		const pendentes: Promise<unknown>[] = [];
		const receber = (corpo: unknown, cabecalhos: Record<string, string> = { [CABECALHO_WEBHOOK]: SEGREDO }, metodo = "POST") =>
			receberWebhook(
				new Request("https://cloudbeds-mcp.exemplo.dev/webhooks/cloudbeds", {
					method: metodo,
					headers: { "content-type": "application/json", ...cabecalhos },
					body: metodo === "POST" ? (typeof corpo === "string" ? corpo : JSON.stringify(corpo)) : undefined,
				}),
				{
					db: m.db,
					segredo: segredo ?? undefined,
					propertyId: "7830",
					processar: (id, ev) => processarEvento(m.deps(), id, ev),
					waitUntil: (p) => void pendentes.push(p),
					agora: () => AGORA,
				},
			);
		return { receber, terminar: () => Promise.all(pendentes), eventos: () => m.linhas<Record<string, string>>("SELECT * FROM eventos_webhook ORDER BY id") };
	}

	it("sem segredo no Worker: 503; sem cabeçalho ou com o errado: 401; nada gravado nem lido", async () => {
		const m = montar();
		const evento = { event: "reservation/created", reservationID: "A", propertyID: 7830 };
		expect((await webhook(m, null).receber(evento)).status).toBe(503);
		const w = webhook(m);
		expect((await w.receber(evento, {})).status).toBe(401);
		expect((await w.receber(evento, { [CABECALHO_WEBHOOK]: `${SEGREDO}x` })).status).toBe(401);
		expect((await w.receber(evento, { [CABECALHO_WEBHOOK]: "" })).status).toBe(401);
		expect((await w.receber(evento, undefined, "GET")).status).toBe(405);
		expect((await w.receber("{não é json")).status).toBe(400);
		expect(w.eventos()).toHaveLength(0);
		expect(m.fake.calls).toHaveLength(0);
	});

	it("evento autenticado: grava só os campos permitidos, responde 200 e atualiza a reserva depois", async () => {
		const m = montar();
		await executarCron(m.deps());
		m.reservas.find((r) => r.reservationID === "A")!.rooms![0]!.detailedRoomRates = { "2026-07-10": 999, "2026-07-11": 999 };
		const w = webhook(m);
		const r = await w.receber({
			version: "1.0",
			timestamp: 1765378800.123,
			event: "reservation/dates_changed",
			// Grafia da documentação para este evento: reservationId e propertyId.
			reservationId: "A",
			propertyId: 7830,
			startDate: "2026-07-10",
			endDate: "2026-07-12",
			notes: `nota com ${PLANTED_PII.email}`,
			guestName: "Joana Silva",
		});
		expect(r.status).toBe(200);
		await w.terminar();
		const [ev] = w.eventos();
		expect(ev).toMatchObject({ evento: "reservation/dates_changed", reservation_id: "A", resultado: "reserva atualizada" });
		expect(JSON.parse(ev!.carga!)).toEqual({
			versao: "1.0",
			evento: "reservation/dates_changed",
			timestamp: 1765378800.123,
			propriedade: "7830",
			reserva: "A",
			sub_reserva: null,
			inicio: "2026-07-10",
			fim: "2026-07-12",
			status: null,
			concluida_em: null,
		});
		expect(JSON.stringify(w.eventos())).not.toMatch(/Joana|example\.com|nota/);
		expect(m.linhas("SELECT DISTINCT valor FROM diarias WHERE reservation_id = 'A'")).toEqual([{ valor: 999 }]);
		const ultima = m.leituras().at(-1)!.url.searchParams;
		expect([ultima.get("reservationID"), ultima.get("includeDeleted")]).toEqual(["A", "true"]);
	});

	it("evento de outra propriedade: 200 sem gravar; reserva excluída na Cloudbeds fica marcada", async () => {
		const m = montar();
		await executarCron(m.deps());
		const w = webhook(m);
		expect((await w.receber({ event: "reservation/created", reservationID: "A", propertyID: 99999 })).status).toBe(200);
		expect(w.eventos()).toHaveLength(0);
		m.reservas.splice(m.reservas.findIndex((r) => r.reservationID === "B"), 1);
		await w.receber({ event: "reservation/deleted", reservationId: "B", propertyId: "7830" });
		await w.terminar();
		expect(w.eventos()[0]).toMatchObject({ resultado: "reserva marcada como excluída" });
		expect(m.linhas("SELECT excluida FROM reservas WHERE reservation_id = 'B'")).toEqual([{ excluida: 1 }]);
		const [julho] = [await estadiasDoEspelho(m.db, "2026-07-01", "2026-07-31", false)];
		const b = julho.find((r) => r.reservationID === "B");
		expect(b?.isDeleted).toBe(true);
	});

	it("auditoria noturna relê as últimas 2 horas, sem mexer no cursor do cron", async () => {
		const m = montar();
		await executarCron(m.deps());
		const antes = await lerEstadoSync(m.db);
		const w = webhook(m);
		await w.receber({ version: "1.0", event: "night_audit/completed", propertyID: "7830", completedAt: "2026-12-10 03:00:00" });
		await w.terminar();
		expect(w.eventos()[0]!.resultado).toMatch(/^auditoria noturna: \d+ lidas/);
		expect(m.leituras().at(-1)!.url.searchParams.get("modifiedFrom")).toBe("2026-12-10 10:00:00");
		expect((await lerEstadoSync(m.db)).incremental_cursor).toBe(antes.incremental_cursor);
	});

	it("carga normalizada e comparação do segredo", async () => {
		expect(cargaPermitida({ reservationID: 123, propertyID_str: "7830", event: "reservation/created" })).toMatchObject({ reserva: "123", propriedade: "7830" });
		expect(await mesmoSegredo("abc", "abc")).toBe(true);
		expect(await mesmoSegredo("abc", "abd")).toBe(false);
		expect(await mesmoSegredo("", "abc")).toBe(false);
	});
});

describe("espelho — nas ferramentas", () => {
	const ENV = { HOTEL_TIMEZONE: TZ, MAX_PERIOD_DAYS: "62", CLOUDBEDS_PROPERTY_ID: "7830" } as unknown as Env;

	async function conectar(m: ReturnType<typeof montar>, comDb = true) {
		const server = new McpServer({ name: "teste", version: "0" });
		registerTools(server, { env: ENV, makeClient: m.makeClient, db: comDb ? m.db : undefined });
		const [a, b] = InMemoryTransport.createLinkedPair();
		await server.connect(a);
		const client = new Client({ name: "teste", version: "0" });
		await client.connect(b);
		return async (name: string, args: Record<string, unknown>) => {
			const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
			expect(r.isError, r.content[0]!.text).toBeFalsy();
			return JSON.parse(r.content[0]!.text);
		};
	}

	it("desempenho usa o espelho quando ele cobre, sem pedir reservas à Cloudbeds, com o mesmo resultado", async () => {
		const m = montar();
		// Agora de verdade: a cobertura compara com o relógio do Worker.
		await backfillCompleto(m, new Date());
		const chamar = await conectar(m);
		const args = { inicio: "2026-07-01", fim: "2026-07-31", agrupar_por: ["source", "roomType"] };
		const antes = m.leituras().length;
		const doEspelho = await chamar("cloudbeds_desempenho_periodo", args);
		expect(m.leituras().length).toBe(antes);
		expect(doEspelho.fonte.tipo).toBe("espelho_d1");
		const daApi = await chamar("cloudbeds_desempenho_periodo", { ...args, ignorar_cache: true });
		expect(daApi.fonte).toEqual({ tipo: "api_cloudbeds", motivo_sem_espelho: "ignorar_cache pedido" });
		expect(m.leituras().length).toBeGreaterThan(antes);
		expect(doEspelho.atual).toMatchObject({ indicadores: daApi.atual.indicadores, quebras: daApi.atual.quebras });
		expect(doEspelho.ano_anterior.indicadores).toEqual(daApi.ano_anterior.indicadores);
	});

	it("espelho sem sincronizar ou ausente: lê da Cloudbeds e diz por quê", async () => {
		const m = montar();
		const chamar = await conectar(m);
		const r = await chamar("cloudbeds_pace", { inicio: "2027-01-10", fim: "2027-01-20" });
		expect(r.fonte).toEqual({ tipo: "api_cloudbeds", motivo_sem_espelho: "espelho ainda não sincronizou" });
		const semDb = await (await conectar(m, false))("cloudbeds_desempenho_periodo", { inicio: "2026-07-01", fim: "2026-07-31" });
		expect(semDb.fonte.motivo_sem_espelho).toBe("espelho não configurado");
	});

	it("espelho com backfill pela metade: período coberto vem dele, o ano anterior ainda não coberto força a Cloudbeds", async () => {
		const m = montar();
		const agora = new Date();
		const mesAgora = agora.toISOString().slice(0, 7);
		// Para no meio: cobre os meses recentes, ainda não o ano anterior.
		for (let i = 0; i < 40; i++) {
			await executarCron(m.deps(agora));
			const e = await lerEstadoSync(m.db);
			if (e.cobertura_desde && e.cobertura_desde <= `${mesAgora}-01` && e.cobertura_desde > "2025-12-01") break;
		}
		const chamar = await conectar(m);
		const semComparar = await chamar("cloudbeds_desempenho_periodo", { inicio: `${mesAgora}-01`, fim: `${mesAgora}-05`, comparar_ano_anterior: false });
		expect(semComparar.fonte.tipo).toBe("espelho_d1");
		const comparando = await chamar("cloudbeds_desempenho_periodo", { inicio: `${mesAgora}-01`, fim: `${mesAgora}-05` });
		expect(comparando.fonte.tipo).toBe("api_cloudbeds");
		expect(comparando.fonte.motivo_sem_espelho).toMatch(/backfill em andamento/);
	});
});

declare global {
	interface ImportMeta {
		glob(padrao: string, opcoes: { query: string; import: string; eager: true }): Record<string, string>;
	}
}

describe("espelho — em produção passa pelo portão", () => {
	const fontes = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true });
	it("o cron e os webhooks recebem o cliente da fábrica (portão único)", () => {
		const index = fontes["../src/index.ts"]!;
		expect(index).toMatch(/makeClient: \(\) => clienteDoAmbiente\(e\)/);
		expect(index).toMatch(/executarCron\(dependenciasDoEspelho\(e\)\)/);
		expect(index).toMatch(/processarEvento\(dependenciasDoEspelho\(e\), id, ev\)/);
		// E o espelho não importa nada que fale com a rede por conta própria.
		for (const arquivo of ["../src/espelho/sincronizar.ts", "../src/espelho/d1.ts", "../src/espelho/mapear.ts", "../src/espelho/webhook.ts"]) {
			expect(fontes[arquivo], arquivo).not.toMatch(/new CloudbedsClient|transporteLocal|fetch\(/);
		}
	});
});
