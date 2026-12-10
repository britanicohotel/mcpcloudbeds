/**
 * Reserva da Cloudbeds → linhas do espelho (migrations/0002_espelho.sql).
 *
 * Lista de PERMITIDOS: só entram os campos abaixo. Nome, e-mail, telefone,
 * documento, país, guestList e qualquer campo novo que a Cloudbeds inventar
 * ficam de fora sem precisar de filtro (decisão 2: D1 sem dado pessoal).
 */
import { eachNight } from "../analytics/dates";
import { sourceLabel } from "../analytics/metrics";
import type { ReservationWithRates } from "../cloudbeds/endpoints";

export interface LinhaReserva {
	reservation_id: string;
	status: string;
	origem: string | null;
	origem_id: string | null;
	criada_em: string | null;
	criada_em_utc: string | null;
	cancelada_em: string | null;
	cancelada_em_utc: string | null;
	modificada_em: string | null;
	modificada_em_utc: string | null;
	check_in: string | null;
	check_out: string | null;
	total: number | null;
	saldo: number | null;
	moeda: string | null;
	excluida: 0 | 1;
	impressao: string;
}

export interface LinhaQuarto {
	reservation_id: string;
	seq: number;
	sub_reservation_id: string | null;
	tipo_id: string | null;
	tipo: string | null;
	quarto_id: string | null;
	quarto: string | null;
	tarifa_id: string | null;
	tarifa: string | null;
	check_in: string | null;
	check_out: string | null;
	status: string | null;
	adultos: number | null;
	criancas: number | null;
}

export interface LinhaDiaria {
	reservation_id: string;
	seq: number;
	data: string;
	valor: number | null;
}

export interface Mapeada {
	reserva: LinhaReserva;
	quartos: LinhaQuarto[];
	diarias: LinhaDiaria[];
}

/** Teto de noites por quarto sem diária detalhada: evita gerar linhas sem fim com datas ruins. */
const MAX_NOITES_SEM_TARIFA = 400;
const DATA = /^\d{4}-\d{2}-\d{2}$/;

const texto = (v: unknown): string | null => (v === undefined || v === null || v === "" ? null : String(v));
const numero = (v: unknown): number | null => {
	if (v === undefined || v === null || v === "") return null;
	const n = typeof v === "number" ? v : Number(v);
	return Number.isFinite(n) ? n : null;
};

/** Resumo rápido (cyrb53) do conteúdo; não é segurança, só "mudou ou não". */
export function impressaoDe(s: string): string {
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 2654435761);
		h2 = Math.imul(h2 ^ c, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

export function mapearReserva(r: ReservationWithRates): Mapeada {
	const id = String(r.reservationID);
	const quartos: LinhaQuarto[] = [];
	const diarias: LinhaDiaria[] = [];
	(r.rooms ?? []).forEach((q, seq) => {
		quartos.push({
			reservation_id: id,
			seq,
			sub_reservation_id: texto(q.subReservationID),
			tipo_id: texto(q.roomTypeID),
			tipo: texto(q.roomTypeName),
			quarto_id: texto(q.roomID),
			quarto: texto(q.roomName),
			tarifa_id: texto(q.rateID),
			tarifa: texto(q.rateName),
			check_in: texto(q.roomCheckIn),
			check_out: texto(q.roomCheckOut),
			status: texto(q.roomStatus),
			adultos: numero(q.adults),
			criancas: numero(q.children),
		});
		const tarifas = q.detailedRoomRates;
		if (tarifas && Object.keys(tarifas).length > 0) {
			for (const [data, valor] of Object.entries(tarifas)) {
				if (DATA.test(data)) diarias.push({ reservation_id: id, seq, data, valor: numero(valor) ?? 0 });
			}
		} else if (q.roomCheckIn && q.roomCheckOut && DATA.test(q.roomCheckIn) && DATA.test(q.roomCheckOut)) {
			// Sem diária detalhada: as noites contam com receita desconhecida (NULL), como em extractNights.
			for (const data of eachNight(q.roomCheckIn, q.roomCheckOut).slice(0, MAX_NOITES_SEM_TARIFA)) {
				if (data === q.roomCheckOut) break;
				diarias.push({ reservation_id: id, seq, data, valor: null });
			}
		}
	});

	const semImpressao = {
		reservation_id: id,
		status: String(r.status ?? ""),
		origem: r.sourceName || r.source?.name ? sourceLabel(r) : null,
		origem_id: texto(r.source?.sourceID),
		criada_em: texto(r.dateCreated),
		criada_em_utc: texto(r.dateCreatedUTC),
		cancelada_em: texto(r.dateCancelled),
		cancelada_em_utc: texto(r.dateCancelledUTC),
		modificada_em: texto(r.dateModified),
		modificada_em_utc: texto(r.dateModifiedUTC),
		check_in: texto(r.reservationCheckIn),
		check_out: texto(r.reservationCheckOut),
		total: numero(r.total),
		saldo: numero(r.balance),
		moeda: texto(r.propertyCurrency),
		excluida: (r.isDeleted ? 1 : 0) as 0 | 1,
	};
	// A data de modificação fica fora do resumo: mexer na reserva sem mudar o que
	// o espelho guarda não deve custar regravação.
	const { modificada_em: _m, modificada_em_utc: _mu, ...conteudo } = semImpressao;
	const impressao = impressaoDe(JSON.stringify([conteudo, quartos, diarias]));
	return { reserva: { ...semImpressao, impressao }, quartos, diarias };
}
