/**
 * Sincronização do espelho (Cron Trigger a cada 15 minutos).
 *
 * Cada execução, nesta ordem e dentro do orçamento do plano Free (40 chamadas
 * à Cloudbeds, 50 consultas ao D1, 10 ms de CPU):
 *   1. incremental: reservas modificadas desde o cursor (menos uma margem);
 *   2. cadastros (quartos e origens), uma vez por dia;
 *   3. backfill: meses de check-out do horizonte (mês atual + 24) para trás
 *      até jan/2023, poucas páginas por execução;
 *   4. revisão diária, depois do backfill: o mês passado e os 3 próximos de
 *      novo, porque nem toda mudança atualiza dateModified (documentação).
 *
 * O espelho responde por um período quando todos os check-outs a partir do
 * dia seguinte ao início já passaram pelo backfill (cobertura_desde) e o
 * incremental rodou há pouco. Reservas com check-out além do horizonte foram
 * criadas depois do início do espelho e chegam pelo incremental.
 */
import { addDays, addMinutesLocal, addMonths, lastDayOfMonth, localDateTime, todayIn } from "../analytics/dates";
import type { CloudbedsClient } from "../cloudbeds/client";
import { flattenSources, getRooms, getSources, PAGE_SIZE_MAX, type ClassicList, type ReservationWithRates } from "../cloudbeds/endpoints";
import { redactCardNumbers } from "../privacy";
import { gravarCadastros, gravarReservas, lerEstadoSync, marcarExcluida, salvarEstadoSync, type EstadoSync } from "./d1";

export const BACKFILL_INICIO = "2023-01";
export const HORIZONTE_MESES = 24;
/** Margem do incremental: a Cloudbeds pode gravar dateModified com atraso. */
export const MARGEM_MINUTOS = 10;
export const PAGINAS_INCREMENTAL = 5;
/**
 * Páginas de 100 reservas por execução no backfill e na revisão. Cada página é
 * lida, resumida e gravada dentro dos 10 ms de CPU do plano Free; com 2, o
 * backfill de 2023 até +24 meses leva cerca de um dia.
 */
export const PAGINAS_BACKFILL = 2;
/** Acima disto (linhas gravadas no dia UTC), backfill e revisão esperam o dia seguinte. */
export const TETO_LINHAS_DIA = 80_000;
/**
 * Sem incremental bem-sucedido há mais que isto, as ferramentas voltam à API.
 * O cron roda a cada 15 min: 1 h são quatro execuções perdidas seguidas.
 */
export const ESPELHO_VELHO_MS = 3_600_000;
export const HORA_REVISAO = 4;
export const RETENCAO_EVENTOS_DIAS = 30;

export interface Dependencias {
	db: D1Database;
	makeClient: () => CloudbedsClient;
	temChave: boolean;
	tz: string;
	agora?: Date;
}

export interface Relatorio {
	status: "ok" | "sem chave" | "erro";
	incremental?: { desde: string; lidas: number; gravadas: number; completo: boolean };
	cadastros?: { quartos: number; origens: number };
	backfill?: { meses: string[]; paginas: number; gravadas: number; proximo: string | null };
	revisao?: { mes: string; gravadas: number };
	linhas_escritas: number;
	chamadas_cloudbeds: number;
	erros: string[];
}

type Leitor = (q: Record<string, string | number | boolean | undefined>) => Promise<ClassicList<ReservationWithRates>>;

function leitor(client: CloudbedsClient): Leitor {
	return (q) => client.classic<ClassicList<ReservationWithRates>>("getReservationsWithRateDetails", { pageSize: PAGE_SIZE_MAX, ...q });
}

const mensagem = (e: unknown) => redactCardNumbers(e instanceof Error ? e.message : String(e)).slice(0, 300);

/** Lê e grava as reservas modificadas desde `desde` (horário do hotel). Não mexe em cursor. */
export async function sincronizarJanela(db: D1Database, client: CloudbedsClient, desde: string, agoraIso: string, maxPaginas = PAGINAS_INCREMENTAL) {
	const ler = leitor(client);
	let lidas = 0;
	let gravadas = 0;
	let linhas = 0;
	let completo = false;
	for (let pagina = 1; pagina <= maxPaginas && client.callsRemaining > 0; pagina++) {
		const res = await ler({ modifiedFrom: desde, includeDeleted: true, pageNumber: pagina });
		const data = Array.isArray(res.data) ? res.data : [];
		const g = await gravarReservas(db, data, agoraIso);
		lidas += data.length;
		gravadas += g.gravadas;
		linhas += g.linhas_escritas;
		if (data.length < PAGE_SIZE_MAX || (typeof res.total === "number" && pagina * PAGE_SIZE_MAX >= res.total)) {
			completo = true;
			break;
		}
	}
	return { lidas, gravadas, linhas, completo };
}

/**
 * Processa páginas de um mês de check-out a partir de `pagina`. Devolve a
 * próxima página (null: mês terminado).
 */
async function paginasDoMes(db: D1Database, client: CloudbedsClient, mes: string, pagina: number, maxPaginas: number, agoraIso: string) {
	const ler = leitor(client);
	let usadas = 0;
	let gravadas = 0;
	let linhas = 0;
	let proxima: number | null = pagina;
	while (proxima !== null && usadas < maxPaginas && client.callsRemaining > 0) {
		const res = await ler({ reservationCheckOutFrom: `${mes}-01`, reservationCheckOutTo: lastDayOfMonth(mes), pageNumber: proxima });
		const data = Array.isArray(res.data) ? res.data : [];
		const g = await gravarReservas(db, data, agoraIso);
		usadas++;
		gravadas += g.gravadas;
		linhas += g.linhas_escritas;
		const acabou: boolean = data.length < PAGE_SIZE_MAX || (typeof res.total === "number" && proxima * PAGE_SIZE_MAX >= res.total);
		proxima = acabou ? null : proxima + 1;
	}
	return { usadas, gravadas, linhas, proxima };
}

function linhasDoDia(estado: EstadoSync, diaUtc: string): number {
	try {
		const x = JSON.parse(estado.escritas_dia ?? "{}") as { dia?: string; linhas?: number };
		return x.dia === diaUtc ? Number(x.linhas) || 0 : 0;
	} catch {
		return 0;
	}
}

export async function executarCron(d: Dependencias): Promise<Relatorio> {
	const agora = d.agora ?? new Date();
	const agoraIso = agora.toISOString();
	const diaUtc = agoraIso.slice(0, 10);
	const rel: Relatorio = { status: "ok", linhas_escritas: 0, chamadas_cloudbeds: 0, erros: [] };
	if (!d.temChave) return { ...rel, status: "sem chave" };

	const client = d.makeClient();
	const estado = await lerEstadoSync(d.db);
	const novo: EstadoSync = {};
	const localAgora = localDateTime(d.tz, agora);
	const hoje = todayIn(d.tz, agora);
	const mesAtual = hoje.slice(0, 7);

	// 1. Incremental. O cursor da próxima execução é o início desta (horário do hotel).
	try {
		const desde = addMinutesLocal(estado.incremental_cursor ?? addMinutesLocal(localAgora, -60), -MARGEM_MINUTOS);
		const r = await sincronizarJanela(d.db, client, desde, agoraIso);
		rel.incremental = { desde, lidas: r.lidas, gravadas: r.gravadas, completo: r.completo };
		rel.linhas_escritas += r.linhas;
		if (!estado.incremental_desde) novo.incremental_desde = desde;
		// Incompleto (muita mudança de uma vez): o cursor não anda; a próxima execução relê.
		if (r.completo) {
			novo.incremental_cursor = localAgora;
			novo.incremental_ultima = agoraIso;
		}
	} catch (e) {
		rel.erros.push(`incremental: ${mensagem(e)}`);
	}

	// 2. Cadastros, uma vez por dia; aproveita para limpar eventos antigos.
	if (!estado.cadastros_ultima || agora.getTime() - Date.parse(estado.cadastros_ultima) > 86_400_000) {
		try {
			const quartos = await getRooms(client);
			const origens = flattenSources((await getSources(client)).data);
			rel.linhas_escritas += await gravarCadastros(d.db, quartos, origens, agoraIso);
			const limite = new Date(agora.getTime() - RETENCAO_EVENTOS_DIAS * 86_400_000).toISOString();
			await d.db.prepare("DELETE FROM eventos_webhook WHERE recebido_em < ?1").bind(limite).run();
			novo.cadastros_ultima = agoraIso;
			rel.cadastros = { quartos: quartos.length, origens: origens.length };
		} catch (e) {
			rel.erros.push(`cadastros: ${mensagem(e)}`);
		}
	}

	const linhasHoje = () => linhasDoDia(estado, diaUtc) + rel.linhas_escritas;

	// 3. Backfill, do horizonte para trás.
	const fimBackfill = estado.backfill_completo === "1";
	if (!fimBackfill && linhasHoje() < TETO_LINHAS_DIA) {
		try {
			let mes = estado.backfill_mes ?? addMonths(mesAtual, HORIZONTE_MESES);
			let pagina = Number(estado.backfill_pagina) || 1;
			const meses: string[] = [];
			let paginas = 0;
			let gravadas = 0;
			while (mes >= BACKFILL_INICIO && paginas < PAGINAS_BACKFILL && client.callsRemaining > 0 && linhasHoje() < TETO_LINHAS_DIA) {
				const r = await paginasDoMes(d.db, client, mes, pagina, PAGINAS_BACKFILL - paginas, agoraIso);
				paginas += r.usadas;
				gravadas += r.gravadas;
				rel.linhas_escritas += r.linhas;
				meses.push(mes);
				if (r.proxima === null) {
					novo.cobertura_desde = `${mes}-01`;
					mes = addMonths(mes, -1);
					pagina = 1;
				} else {
					pagina = r.proxima;
				}
			}
			novo.backfill_mes = mes;
			novo.backfill_pagina = String(pagina);
			if (mes < BACKFILL_INICIO) novo.backfill_completo = "1";
			if (!estado.backfill_iniciado) novo.backfill_iniciado = agoraIso;
			rel.backfill = { meses, paginas, gravadas, proximo: mes < BACKFILL_INICIO ? null : mes };
		} catch (e) {
			rel.erros.push(`backfill: ${mensagem(e)}`);
		}
	}

	// 4. Revisão diária: mês passado e os 3 próximos, um mês por execução, a partir das 4h.
	const hora = Number(localAgora.slice(11, 13));
	if (fimBackfill && hora >= HORA_REVISAO && estado.revisao_dia !== hoje && linhasHoje() < TETO_LINHAS_DIA) {
		try {
			const primeiro = addMonths(mesAtual, -1);
			const ultimo = addMonths(mesAtual, 3);
			const mes = estado.revisao_mes && estado.revisao_mes >= primeiro && estado.revisao_mes <= ultimo ? estado.revisao_mes : primeiro;
			const r = await paginasDoMes(d.db, client, mes, 1, PAGINAS_BACKFILL, agoraIso);
			rel.linhas_escritas += r.linhas;
			rel.revisao = { mes, gravadas: r.gravadas };
			const seguinte = addMonths(mes, 1);
			if (seguinte > ultimo) {
				novo.revisao_dia = hoje;
				novo.revisao_mes = primeiro;
			} else novo.revisao_mes = seguinte;
		} catch (e) {
			rel.erros.push(`revisão: ${mensagem(e)}`);
		}
	}

	rel.chamadas_cloudbeds = client.callsUsed;
	novo.escritas_dia = JSON.stringify({ dia: diaUtc, linhas: linhasHoje() });
	novo.ultima_execucao = JSON.stringify({ quando: agoraIso, erros: rel.erros.length, chamadas: rel.chamadas_cloudbeds, linhas: rel.linhas_escritas });
	if (rel.erros.length) novo.ultimo_erro = JSON.stringify({ quando: agoraIso, erros: rel.erros });
	await salvarEstadoSync(d.db, novo, agoraIso);
	if (rel.erros.length) rel.status = "erro";
	return rel;
}

// ---------------------------------------------------------------- eventos de webhook

export interface Evento {
	evento: string | null;
	reservation_id: string | null;
}

/** Processa um evento já gravado: relê a reserva citada e atualiza o espelho. */
export async function processarEvento(
	d: Omit<Dependencias, "agora"> & { agora?: Date },
	id: number,
	ev: Evento,
): Promise<string> {
	const agora = d.agora ?? new Date();
	const agoraIso = agora.toISOString();
	let resultado: string;
	try {
		if (!d.temChave) resultado = "sem chave";
		else if (ev.evento === "night_audit/completed") {
			// A auditoria noturna mexe em muitas reservas: relê as últimas 2 horas, sem mexer no cursor do cron.
			const r = await sincronizarJanela(d.db, d.makeClient(), addMinutesLocal(localDateTime(d.tz, agora), -120), agoraIso);
			resultado = `auditoria noturna: ${r.lidas} lidas, ${r.gravadas} gravadas`;
		} else if (ev.reservation_id) {
			const client = d.makeClient();
			const res = await leitor(client)({ reservationID: ev.reservation_id, includeDeleted: true });
			const data = Array.isArray(res.data) ? res.data : [];
			if (data.length) {
				const g = await gravarReservas(d.db, data, agoraIso);
				resultado = g.gravadas ? "reserva atualizada" : "reserva sem mudança";
			} else if (ev.evento === "reservation/deleted") {
				await marcarExcluida(d.db, ev.reservation_id, agoraIso);
				resultado = "reserva marcada como excluída";
			} else resultado = "reserva não encontrada na Cloudbeds";
		} else resultado = "ignorado: sem reserva";
	} catch (e) {
		resultado = `erro: ${mensagem(e)}`;
	}
	await d.db.prepare("UPDATE eventos_webhook SET processado_em = ?2, resultado = ?3 WHERE id = ?1").bind(id, agoraIso, resultado).run();
	return resultado;
}

/** Cobertura do espelho para um conjunto de períodos (noites). */
export function espelhoCobre(estado: EstadoSync, periodos: [string, string][], agora: number, maxLos: number): { ok: true } | { ok: false; motivo: string } {
	if (!estado.incremental_ultima) return { ok: false, motivo: "espelho ainda não sincronizou" };
	if (agora - Date.parse(estado.incremental_ultima) > ESPELHO_VELHO_MS) {
		return { ok: false, motivo: `última sincronização em ${estado.incremental_ultima}, há mais de 1 h` };
	}
	const desde = estado.backfill_completo === "1" ? `${BACKFILL_INICIO}-01` : estado.cobertura_desde;
	if (!desde) return { ok: false, motivo: "backfill ainda não completou nenhum mês" };
	for (const [inicio] of periodos) {
		if (addDays(inicio, 1) < desde) return { ok: false, motivo: `espelho cobre check-outs a partir de ${desde} (backfill em andamento)` };
	}
	void maxLos;
	return { ok: true };
}
