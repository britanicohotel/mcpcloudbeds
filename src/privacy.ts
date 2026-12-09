/**
 * Dados pessoais e de cartão antes de qualquer resposta sair do Worker.
 *
 * Decisão do dono (24/11/2026, mantida em 09/12/2026): acesso total a dados
 * pessoais de hóspede (nome, contato, documento, nascimento, endereço,
 * nacionalidade, campos personalizados). **Dados de cartão nunca saem do Worker**,
 * por nenhuma ferramenta, inclusive a leitura genérica.
 *
 * Duas camadas:
 *   1. `removerCartoes` — lista de BLOQUEIO, aplicada a toda saída de toda
 *      ferramenta (src/tools/register.ts, `ok`). Vence qualquer lista de
 *      permitidos: apaga campos de cartão e troca número de cartão achado em
 *      texto livre (nota, campo personalizado) por "[cartão removido]".
 *   2. `sanitizeReservation` — lista de PERMITIDOS das ferramentas de reserva,
 *      para a saída ficar enxuta. Campo novo que a Cloudbeds inventar não aparece
 *      ali por padrão; pela leitura genérica aparece, menos o que for de cartão.
 */

// ---------------------------------------------------------------- cartões

/**
 * Nomes de campo de cartão. "card" cobre cardsOnFile, channelProvidedCreditCard,
 * cardNumber, cardType, cardHolder etc. Os de validade só casam quando o nome é
 * inteiro de cartão (expMonth, expirationYear...), para não apagar
 * guestDocumentExpirationDate.
 */
const CARD_KEY = /card|cvv|cvc|securitycode|^pan$|^cc(num|number|v)?$|last4|lastfour|^exp(iry|iration)?(month|year)$/i;

export function isCardKey(key: string): boolean {
	return CARD_KEY.test(key);
}

/** Prefixos de bandeira (IIN) e comprimentos de número de cartão. */
function looksLikeCardBrand(digits: string): boolean {
	const n = digits.length;
	if (/^4/.test(digits)) return n === 13 || n === 16 || n === 19; // Visa
	if (/^(5[1-5]|2(2[2-9]|[3-6]\d|7[01]|720))/.test(digits)) return n === 16; // Mastercard
	if (/^3[47]/.test(digits)) return n === 15; // Amex
	if (/^(6011|65|64[4-9])/.test(digits)) return n >= 16 && n <= 19; // Discover
	if (/^35(2[89]|[3-8]\d)/.test(digits)) return n >= 16 && n <= 19; // JCB
	if (/^3(0[0-5]|[68])/.test(digits)) return n >= 14 && n <= 19; // Diners
	if (/^(606282|3841|637|50|6[37])/.test(digits)) return n >= 13 && n <= 19; // Hipercard, Elo, Maestro
	return false;
}

function luhnOk(digits: string): boolean {
	let sum = 0;
	let dbl = false;
	for (let i = digits.length - 1; i >= 0; i--) {
		let d = digits.charCodeAt(i) - 48;
		if (dbl) {
			d *= 2;
			if (d > 9) d -= 9;
		}
		sum += d;
		dbl = !dbl;
	}
	return sum % 10 === 0;
}

const CARD_IN_TEXT = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g;

/** Troca números de cartão achados em texto por um marcador. */
export function redactCardNumbers(text: string): string {
	return text.replace(CARD_IN_TEXT, (m) => {
		const digits = m.replace(/[ -]/g, "");
		return looksLikeCardBrand(digits) && luhnOk(digits) ? "[cartão removido]" : m;
	});
}

/** Chaves de identificador: o valor é ID da Cloudbeds, não texto livre. */
const ID_KEY = /(id|ids|identifier)$/i;

/**
 * Cópia profunda sem dados de cartão: remove campos de cartão em qualquer nível
 * e mascara números de cartão em texto. Não altera o objeto recebido.
 */
export function removerCartoes(value: unknown, key = ""): unknown {
	if (Array.isArray(value)) return value.map((v) => removerCartoes(v));
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			if (isCardKey(k)) continue;
			out[k] = removerCartoes(v, k);
		}
		return out;
	}
	if (typeof value === "string" && !ID_KEY.test(key)) return redactCardNumbers(value);
	return value;
}

// ---------------------------------------------------------------- reservas

function pick<T extends Record<string, unknown>>(obj: T | undefined | null, keys: string[]) {
	const out: Record<string, unknown> = {};
	if (!obj) return out;
	for (const k of keys) if (obj[k] !== undefined && obj[k] !== null && obj[k] !== "") out[k] = obj[k];
	return out;
}

const ROOM_KEYS = [
	"roomTypeName",
	"roomTypeID",
	"roomName",
	"roomID",
	"roomCheckIn",
	"roomCheckOut",
	"roomStatus",
	"rateID",
	"rateName",
	"adults",
	"children",
	"startDate",
	"endDate",
	"roomTotal",
	"subReservationID",
	"reservationRoomID",
	"guestID",
	"guestName",
];

const RESERVATION_KEYS = [
	"reservationID",
	"status",
	"guestID",
	"profileID",
	"guestName",
	"guestEmail",
	"startDate",
	"endDate",
	"reservationCheckIn",
	"reservationCheckOut",
	"adults",
	"children",
	"sourceName",
	"sourceID",
	"sourceReservationID",
	"origin",
	"thirdPartyIdentifier",
	"dateCreated",
	"dateModified",
	"dateCancelled",
	"estimatedArrivalTime",
	"total",
	"balance",
	"propertyCurrency",
	"guestCountry",
	"mealPlans",
	"allotmentBlockCode",
	"groupCode",
	"customFields",
];

/** Dados completos do hóspede (decisão 1). Nenhum campo de cartão aqui. */
const GUEST_KEYS = [
	"guestID",
	"guestName",
	"guestFirstName",
	"guestLastName",
	"guestGender",
	"guestEmail",
	"guestPhone",
	"guestCellPhone",
	"guestAddress",
	"guestAddress2",
	"guestCity",
	"guestState",
	"guestCountry",
	"guestZip",
	"guestBirthdate",
	"guestDocumentType",
	"guestDocumentNumber",
	"guestDocumentIssueDate",
	"guestDocumentIssuingCountry",
	"guestDocumentExpirationDate",
	"taxID",
	"companyTaxID",
	"companyName",
	"guestNationality",
	"isMainGuest",
	"isAnonymized",
	"roomID",
	"roomName",
	"roomTypeName",
	"customFields",
];

function sanitizeRooms(rooms: unknown): unknown[] | undefined {
	if (!Array.isArray(rooms)) return undefined;
	return rooms.map((r) => pick(r as Record<string, unknown>, ROOM_KEYS));
}

function sanitizeGuests(guestList: unknown): unknown[] | undefined {
	if (!guestList || typeof guestList !== "object") return undefined;
	const values = Array.isArray(guestList) ? guestList : Object.values(guestList);
	return values.map((g) => pick(g as Record<string, unknown>, GUEST_KEYS));
}

export function sanitizeReservation(raw: Record<string, unknown>): Record<string, unknown> {
	const out = pick(raw, RESERVATION_KEYS);
	const source = raw.source as Record<string, unknown> | undefined;
	if (!out.sourceName && source?.name) out.sourceName = source.name;
	const bd = raw.balanceDetailed as Record<string, unknown> | undefined;
	if (bd) out.balanceDetailed = pick(bd, ["subTotal", "additionalItems", "taxesFees", "grandTotal", "paid"]);
	const rooms = sanitizeRooms(raw.rooms);
	if (rooms) out.rooms = rooms;
	// getReservation separa quartos atribuídos e não atribuídos.
	const assigned = sanitizeRooms(raw.assigned);
	if (assigned) out.assigned = assigned;
	const unassigned = sanitizeRooms(raw.unassigned);
	if (unassigned) out.unassigned = unassigned;
	const guests = sanitizeGuests(raw.guestList);
	if (guests) out.hospedes = guests;
	// A lista de bloqueio vence: campo personalizado com número de cartão sai mascarado.
	return removerCartoes(out) as Record<string, unknown>;
}
