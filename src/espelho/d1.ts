/**
 * Acesso ao espelho no D1. Regras do plano Free que moldam este arquivo:
 *   - 100 parâmetros por consulta: as linhas vão num parâmetro JSON só, lido
 *     com json_each (uma consulta grava uma página inteira);
 *   - 50 consultas por execução: um db.batch() conta como uma;
 *   - 100 mil linhas gravadas por dia: reserva com a mesma impressão não é
 *     regravada.
 */
import type { ReservationWithRates, RoomRecord } from "../cloudbeds/endpoints";
import { mapearReserva, type LinhaDiaria, type LinhaQuarto, type LinhaReserva } from "./mapear";

const COLS_RESERVA: (keyof LinhaReserva)[] = [
	"reservation_id",
	"status",
	"origem",
	"origem_id",
	"criada_em",
	"criada_em_utc",
	"cancelada_em",
	"cancelada_em_utc",
	"modificada_em",
	"modificada_em_utc",
	"check_in",
	"check_out",
	"total",
	"saldo",
	"moeda",
	"excluida",
	"impressao",
];
const COLS_QUARTO: (keyof LinhaQuarto)[] = [
	"reservation_id",
	"seq",
	"sub_reservation_id",
	"tipo_id",
	"tipo",
	"quarto_id",
	"quarto",
	"tarifa_id",
	"tarifa",
	"check_in",
	"check_out",
	"status",
	"adultos",
	"criancas",
];
const COLS_DIARIA: (keyof LinhaDiaria)[] = ["reservation_id", "seq", "data", "valor"];

const extrair = (cols: string[]) => cols.map((c) => `json_extract(value, '$.${c}')`).join(", ");
const SQL_IMPRESSOES = "SELECT reservation_id, impressao FROM reservas WHERE reservation_id IN (SELECT value FROM json_each(?1))";
const SQL_APAGA_DIARIAS = "DELETE FROM diarias WHERE reservation_id IN (SELECT value FROM json_each(?1))";
const SQL_APAGA_QUARTOS = "DELETE FROM quartos_reserva WHERE reservation_id IN (SELECT value FROM json_each(?1))";
const SQL_RESERVAS = `INSERT OR REPLACE INTO reservas (${COLS_RESERVA.join(", ")}, sincronizada_em) SELECT ${extrair(COLS_RESERVA)}, ?2 FROM json_each(?1)`;
const SQL_QUARTOS = `INSERT INTO quartos_reserva (${COLS_QUARTO.join(", ")}) SELECT ${extrair(COLS_QUARTO)} FROM json_each(?1)`;
const SQL_DIARIAS = `INSERT INTO diarias (${COLS_DIARIA.join(", ")}) SELECT ${extrair(COLS_DIARIA)} FROM json_each(?1)`;

export interface ResultadoGravacao {
	lidas: number;
	gravadas: number;
	linhas_escritas: number;
}

function linhasEscritas(rs: D1Result[]): number {
	return rs.reduce((s, r) => s + (Number(r.meta?.rows_written) || Number(r.meta?.changes) || 0), 0);
}

/** Grava (upsert) as reservas que mudaram. Uma consulta de leitura + um batch. */
export async function gravarReservas(db: D1Database, lista: ReservationWithRates[], agoraIso: string): Promise<ResultadoGravacao> {
	const porId = new Map<string, ReturnType<typeof mapearReserva>>();
	for (const r of lista) if (r?.reservationID) porId.set(String(r.reservationID), mapearReserva(r));
	if (porId.size === 0) return { lidas: lista.length, gravadas: 0, linhas_escritas: 0 };

	const { results } = await db.prepare(SQL_IMPRESSOES).bind(JSON.stringify([...porId.keys()])).all<{ reservation_id: string; impressao: string }>();
	const atuais = new Map(results.map((x) => [x.reservation_id, x.impressao]));
	const mudadas = [...porId.values()].filter((m) => atuais.get(m.reserva.reservation_id) !== m.reserva.impressao);
	if (mudadas.length === 0) return { lidas: lista.length, gravadas: 0, linhas_escritas: 0 };

	const ids = JSON.stringify(mudadas.map((m) => m.reserva.reservation_id));
	const rs = await db.batch([
		db.prepare(SQL_APAGA_DIARIAS).bind(ids),
		db.prepare(SQL_APAGA_QUARTOS).bind(ids),
		db.prepare(SQL_RESERVAS).bind(JSON.stringify(mudadas.map((m) => m.reserva)), agoraIso),
		db.prepare(SQL_QUARTOS).bind(JSON.stringify(mudadas.flatMap((m) => m.quartos))),
		db.prepare(SQL_DIARIAS).bind(JSON.stringify(mudadas.flatMap((m) => m.diarias))),
	]);
	return { lidas: lista.length, gravadas: mudadas.length, linhas_escritas: linhasEscritas(rs) };
}

/** Reserva que a Cloudbeds diz ter sido excluída e que não volta mais na leitura. */
export async function marcarExcluida(db: D1Database, reservationID: string, agoraIso: string): Promise<number> {
	const r = await db.prepare("UPDATE reservas SET excluida = 1, sincronizada_em = ?2 WHERE reservation_id = ?1").bind(reservationID, agoraIso).run();
	return linhasEscritas([r]);
}

// ---------------------------------------------------------------- estado da sincronização

export type EstadoSync = Record<string, string>;

export async function lerEstadoSync(db: D1Database): Promise<EstadoSync> {
	const { results } = await db.prepare("SELECT chave, valor FROM sync_estado").all<{ chave: string; valor: string }>();
	return Object.fromEntries(results.map((x) => [x.chave, x.valor]));
}

export async function salvarEstadoSync(db: D1Database, mudancas: EstadoSync, agoraIso: string): Promise<number> {
	if (Object.keys(mudancas).length === 0) return 0;
	const r = await db
		.prepare("INSERT OR REPLACE INTO sync_estado (chave, valor, atualizado_em) SELECT key, value, ?2 FROM json_each(?1)")
		.bind(JSON.stringify(mudancas), agoraIso)
		.run();
	return linhasEscritas([r]);
}

// ---------------------------------------------------------------- cadastros

export async function gravarCadastros(
	db: D1Database,
	quartos: RoomRecord[],
	origens: Record<string, unknown>[],
	agoraIso: string,
): Promise<number> {
	const q = quartos.map((x) => ({
		quarto_id: String(x.roomID),
		nome: x.roomName ?? null,
		tipo_id: x.roomTypeID ?? null,
		tipo: x.roomTypeName ?? null,
		virtual: x.isVirtual ? 1 : 0,
		arquivado_em: x.archivedAt ?? null,
	}));
	const o = origens
		.filter((x) => x.sourceID)
		.map((x) => ({
			origem_id: String(x.sourceID),
			nome: x.sourceName ?? null,
			terceiro: x.isThirdParty ? 1 : 0,
			ativa: x.status === false ? 0 : 1,
			comissao: Number(x.commission) || 0,
			cobranca: x.paymentCollect ?? null,
		}));
	const stmts: D1PreparedStatement[] = [];
	if (q.length) {
		stmts.push(db.prepare("DELETE FROM quartos"));
		stmts.push(
			db
				.prepare(
					`INSERT INTO quartos (quarto_id, nome, tipo_id, tipo, virtual, arquivado_em, atualizado_em) SELECT ${extrair(["quarto_id", "nome", "tipo_id", "tipo", "virtual", "arquivado_em"])}, ?2 FROM json_each(?1)`,
				)
				.bind(JSON.stringify(q), agoraIso),
		);
	}
	if (o.length) {
		stmts.push(db.prepare("DELETE FROM origens"));
		stmts.push(
			db
				.prepare(
					`INSERT INTO origens (origem_id, nome, terceiro, ativa, comissao, cobranca, atualizado_em) SELECT ${extrair(["origem_id", "nome", "terceiro", "ativa", "comissao", "cobranca"])}, ?2 FROM json_each(?1)`,
				)
				.bind(JSON.stringify(o), agoraIso),
		);
	}
	return stmts.length ? linhasEscritas(await db.batch(stmts)) : 0;
}

// ---------------------------------------------------------------- leitura para as análises

interface LinhaConsulta {
	reservation_id: string;
	status: string;
	origem: string | null;
	criada_em: string | null;
	criada_em_utc: string | null;
	cancelada_em: string | null;
	excluida: number;
	seq: number;
	tipo: string | null;
	quarto_status: string | null;
	q_check_in: string | null;
	q_check_out: string | null;
	data: string;
	valor: number | null;
}

/**
 * Reservas com noites em [inicio, fim], remontadas no formato da API para que
 * extractNights, kpis e groupBy sejam os mesmos do caminho ao vivo.
 */
export async function estadiasDoEspelho(db: D1Database, inicio: string, fim: string, incluirCanceladas: boolean): Promise<ReservationWithRates[]> {
	const { results } = await db
		.prepare(
			`SELECT r.reservation_id, r.status, r.origem, r.criada_em, r.criada_em_utc, r.cancelada_em, r.excluida,
			        q.seq, q.tipo, q.status AS quarto_status, q.check_in AS q_check_in, q.check_out AS q_check_out,
			        d.data, d.valor
			   FROM diarias d
			   JOIN quartos_reserva q ON q.reservation_id = d.reservation_id AND q.seq = d.seq
			   JOIN reservas r ON r.reservation_id = d.reservation_id
			  WHERE d.data BETWEEN ?1 AND ?2 ${incluirCanceladas ? "" : "AND r.status <> 'canceled'"}
			  ORDER BY d.reservation_id, q.seq, d.data`,
		)
		.bind(inicio, fim)
		.all<LinhaConsulta>();

	const reservas = new Map<string, ReservationWithRates>();
	const quartos = new Map<string, NonNullable<ReservationWithRates["rooms"]>[number]>();
	for (const l of results) {
		let r = reservas.get(l.reservation_id);
		if (!r) {
			r = {
				reservationID: l.reservation_id,
				status: l.status,
				sourceName: l.origem ?? undefined,
				dateCreated: l.criada_em ?? undefined,
				dateCreatedUTC: l.criada_em_utc ?? undefined,
				dateCancelled: l.cancelada_em,
				isDeleted: l.excluida === 1,
				rooms: [],
			};
			reservas.set(l.reservation_id, r);
		}
		const chave = `${l.reservation_id}#${l.seq}`;
		let q = quartos.get(chave);
		if (!q) {
			q = { roomTypeName: l.tipo ?? undefined, roomStatus: l.quarto_status ?? undefined, roomCheckIn: l.q_check_in ?? undefined, roomCheckOut: l.q_check_out ?? undefined };
			quartos.set(chave, q);
			r.rooms!.push(q);
		}
		// Diária NULL = quarto sem tarifa detalhada: fica sem detailedRoomRates e
		// extractNights conta as noites pelo check-in/check-out, com receita 0.
		if (l.valor !== null) (q.detailedRoomRates ??= {})[l.data] = l.valor;
	}
	return [...reservas.values()];
}

/** Quartos físicos (não virtuais, não arquivados) do último cadastro sincronizado. */
export async function quartosFisicosDoEspelho(db: D1Database): Promise<number> {
	const r = await db.prepare("SELECT COUNT(*) AS n FROM quartos WHERE virtual = 0 AND arquivado_em IS NULL").first<{ n: number }>();
	return Number(r?.n) || 0;
}
