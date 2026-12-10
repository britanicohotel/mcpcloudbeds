/**
 * Recebe os webhooks da Cloudbeds (POST /webhooks/cloudbeds).
 *
 * Pela documentação (guia "Webhooks", baixado em .cache/cloudbeds-docs):
 *   - a Cloudbeds não assina a carga; a autenticação suportada é um cabeçalho
 *     escolhido por nós na assinatura (authHeaderName/authHeaderValue), mandado
 *     em toda entrega. Sem ele, ou com valor errado: 401 antes de qualquer
 *     trabalho, comparando em tempo constante;
 *   - a resposta 2xx tem de sair em menos de 2 s, senão ela conta como falha e
 *     repete (até 5 tentativas, 1 min entre elas). Por isso o evento é gravado,
 *     a resposta sai, e a leitura da reserva roda depois (waitUntil);
 *   - a grafia dos campos varia entre eventos (reservationID e reservationId,
 *     propertyID e propertyId).
 *
 * A carga gravada no D1 passa por uma lista de PERMITIDOS: nada de notas, dado
 * de hóspede, campos personalizados ou qualquer campo que a Cloudbeds invente.
 */
import type { Evento } from "./sincronizar";

export const ROTA_WEBHOOK = "/webhooks/cloudbeds";
/** Nome do cabeçalho combinado com a Cloudbeds na assinatura (scripts/assinar-webhooks.mjs). */
export const CABECALHO_WEBHOOK = "X-Britanico-Webhook";
/** Cargas documentadas têm poucas centenas de bytes. */
const MAX_CORPO = 64 * 1024;

export interface DependenciasWebhook {
	db: D1Database;
	/** Segredo do cabeçalho; ausente = webhook desligado (503). */
	segredo: string | undefined;
	propertyId: string;
	processar: (id: number, ev: Evento) => Promise<string>;
	waitUntil: (p: Promise<unknown>) => void;
	agora?: () => Date;
}

const texto = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : null);

/** Campos que podem ir para o D1, já com a grafia normalizada. */
export function cargaPermitida(c: Record<string, unknown>) {
	return {
		versao: texto(c.version),
		evento: texto(c.event),
		timestamp: typeof c.timestamp === "number" ? c.timestamp : texto(c.timestamp),
		propriedade: texto(c.propertyID ?? c.propertyId ?? c.propertyID_str ?? c.propertyId_str),
		reserva: texto(c.reservationID ?? c.reservationId),
		sub_reserva: texto(c.subReservationID ?? c.subReservationId),
		inicio: texto(c.startDate),
		fim: texto(c.endDate),
		status: texto(c.status),
		concluida_em: texto(c.completedAt),
	};
}

/** Igualdade em tempo constante: compara os SHA-256, que têm sempre o mesmo tamanho. */
export async function mesmoSegredo(recebido: string, esperado: string): Promise<boolean> {
	const enc = new TextEncoder();
	const [a, b] = await Promise.all([
		crypto.subtle.digest("SHA-256", enc.encode(recebido)),
		crypto.subtle.digest("SHA-256", enc.encode(esperado)),
	]);
	const x = new Uint8Array(a);
	const y = new Uint8Array(b);
	let diferenca = 0;
	for (let i = 0; i < x.length; i++) diferenca |= x[i]! ^ y[i]!;
	return diferenca === 0;
}

const resposta = (status: number, corpo: Record<string, unknown>) =>
	new Response(JSON.stringify(corpo), { status, headers: { "content-type": "application/json" } });

export async function receberWebhook(request: Request, d: DependenciasWebhook): Promise<Response> {
	if (request.method !== "POST") return resposta(405, { erro: "use POST" });
	const segredo = d.segredo?.trim();
	if (!segredo) return resposta(503, { erro: "webhook desligado: segredo não configurado no Worker" });
	const recebido = request.headers.get(CABECALHO_WEBHOOK);
	if (!recebido || !(await mesmoSegredo(recebido.trim(), segredo))) return resposta(401, { erro: "não autorizado" });

	const bruto = await request.text();
	if (bruto.length > MAX_CORPO) return resposta(413, { erro: "carga grande demais" });
	let corpo: unknown;
	try {
		corpo = JSON.parse(bruto);
	} catch {
		return resposta(400, { erro: "carga não é JSON" });
	}
	if (!corpo || typeof corpo !== "object" || Array.isArray(corpo)) return resposta(400, { erro: "carga não é um objeto" });

	const carga = cargaPermitida(corpo as Record<string, unknown>);
	// Evento de outra propriedade: 200 para a Cloudbeds não repetir, e nada gravado.
	if (carga.propriedade && carga.propriedade !== d.propertyId) return resposta(200, { ok: true, ignorado: "outra propriedade" });

	const recebidoEm = (d.agora?.() ?? new Date()).toISOString();
	const linha = await d.db
		.prepare("INSERT INTO eventos_webhook (recebido_em, evento, reservation_id, carga) VALUES (?1, ?2, ?3, ?4) RETURNING id")
		.bind(recebidoEm, carga.evento, carga.reserva, JSON.stringify(carga))
		.first<{ id: number }>();
	const id = Number(linha?.id);
	d.waitUntil(d.processar(id, { evento: carga.evento, reservation_id: carga.reserva }));
	return resposta(200, { ok: true });
}
