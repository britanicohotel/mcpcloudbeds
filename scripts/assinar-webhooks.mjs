#!/usr/bin/env node
/**
 * Assinatura dos webhooks da Cloudbeds que alimentam o espelho (E5).
 *
 *   node scripts/assinar-webhooks.mjs              simulação: lista as assinaturas
 *                                                  existentes (getWebhooks, leitura)
 *                                                  e mostra o que seria assinado
 *   node scripts/assinar-webhooks.mjs --executar   assina os eventos que faltam
 *                                                  (postWebhook). SÓ com o ok do dono:
 *                                                  é escrita na Cloudbeds
 *
 * Lê do .dev.vars (nunca imprime): CLOUDBEDS_API_KEY e CLOUDBEDS_WEBHOOK_SECRET.
 * O segredo vai no cabeçalho X-Britanico-Webhook (authHeaderName/authHeaderValue),
 * como manda o guia de webhooks da Cloudbeds: nada sensível na URL. A Cloudbeds
 * não devolve o valor do cabeçalho em getWebhooks.
 *
 * Eventos: os de reserva que mudam o que o espelho guarda, mais a auditoria
 * noturna. Ficam de fora os de hóspede (dado pessoal), notas e campos
 * personalizados (podem trazer documento) e os de bloqueio de quarto.
 *
 * Chamadas em série, 340 ms entre elas: a mesma chave do Worker, por fora do
 * portão (src/cloudbeds/portao.ts).
 */
import { readFileSync } from "node:fs";

const BASE = process.env.ASSINAR_BASE_URL || "https://api.cloudbeds.com";
const PROPERTY_ID = "7830";
const ENDERECO = process.env.ASSINAR_ENDERECO || "https://cloudbeds-mcp.reservas-1f7.workers.dev/webhooks/cloudbeds";
const CABECALHO = "X-Britanico-Webhook";
const INTERVALO_MS = 340;
const EXECUTAR = process.argv.includes("--executar");

export const EVENTOS = [
	["reservation", "created"],
	["reservation", "status_changed"],
	["reservation", "dates_changed"],
	["reservation", "accommodation_changed"],
	["reservation", "accommodation_type_changed"],
	["reservation", "accommodation_removed"],
	["reservation", "deleted"],
	["reservation", "changed"],
	["nightAudit", "completed"],
];

function lerDevVars(nome) {
	let texto;
	try {
		texto = readFileSync(process.env.ASSINAR_DEV_VARS || new URL("../.dev.vars", import.meta.url), "utf8");
	} catch {
		return null;
	}
	for (const linha of texto.split(/\r?\n/)) {
		const m = linha.match(new RegExp(`^\\s*${nome}\\s*=\\s*(.*)$`));
		if (m) return m[1].trim().replace(/^(["'])(.*)\1$/, "$2") || null;
	}
	return null;
}

const CHAVE = lerDevVars("CLOUDBEDS_API_KEY");
const SEGREDO = lerDevVars("CLOUDBEDS_WEBHOOK_SECRET");
if (!CHAVE) {
	console.error("CLOUDBEDS_API_KEY ausente no .dev.vars. Nada foi chamado.");
	process.exit(1);
}
if (!SEGREDO) {
	console.error("CLOUDBEDS_WEBHOOK_SECRET ausente no .dev.vars. Nada foi chamado.");
	process.exit(1);
}

let ultima = 0;
async function chamar(metodo, caminho, { query = {}, form } = {}) {
	const espera = ultima + INTERVALO_MS - Date.now();
	if (espera > 0) await new Promise((r) => setTimeout(r, espera));
	ultima = Date.now();
	const url = new URL(caminho, BASE);
	for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
	const headers = { "x-api-key": CHAVE, accept: "application/json" };
	let body;
	if (form) {
		headers["content-type"] = "application/x-www-form-urlencoded";
		body = new URLSearchParams(form).toString();
	}
	const r = await fetch(url, { method: metodo, headers, body });
	const texto = await r.text();
	let json = null;
	try {
		json = JSON.parse(texto);
	} catch {}
	return { status: r.status, requestId: r.headers.get("x-request-id"), json, inicio: texto.slice(0, 200) };
}

const chaveDe = (entidade, acao) => `${entidade}/${acao}`;

// ---------------------------------------------------------------- assinaturas atuais
const lista = await chamar("GET", "/api/v1.3/getWebhooks", { query: { propertyID: PROPERTY_ID } });
console.log(`getWebhooks: HTTP ${lista.status}, X-Request-ID ${lista.requestId ?? "-"}`);
if (lista.status !== 200 || !lista.json || lista.json.success === false || !Array.isArray(lista.json.data)) {
	console.error(`Resposta inesperada de getWebhooks; nada foi assinado. Início da resposta: ${lista.inicio}`);
	process.exit(1);
}
const existentes = lista.json.data;
const nossas = new Set();
console.log(`Assinaturas existentes na propriedade: ${existentes.length}`);
for (const a of existentes) {
	const ev = a?.event ?? {};
	const url = a?.subscriptionData?.url ?? "";
	let destino = "(sem url)";
	try {
		const u = new URL(url);
		destino = `${u.host}${u.pathname}`;
	} catch {}
	const deste = url.split("?")[0] === ENDERECO;
	if (deste) nossas.add(chaveDe(ev.entity, ev.action));
	console.log(`  ${a?.id ?? "?"}  ${ev.entity}/${ev.action}  →  ${destino}${deste ? "  (este conector)" : ""}`);
	// Forma inesperada: para e mostra só as chaves, sem valores.
	if (!ev.entity || !ev.action) {
		console.error(`Assinatura com forma diferente da documentada (chaves: ${Object.keys(a ?? {}).join(", ")}). Nada foi assinado.`);
		process.exit(1);
	}
}

const faltam = EVENTOS.filter(([e, a]) => !nossas.has(chaveDe(e, a)));
console.log(`\nEndereço do conector: ${ENDERECO}`);
console.log(`Cabeçalho: ${CABECALHO} (valor do .dev.vars, ${SEGREDO.length} caracteres, não impresso)`);
console.log(`Já assinados para este endereço: ${EVENTOS.length - faltam.length} de ${EVENTOS.length}`);
if (nossas.size > 0) {
	console.log(
		"Atenção: assinaturas já existentes para este endereço não mostram se têm o cabeçalho. Se alguma foi criada sem ele, " +
			"ela entrega sem autenticação e o conector responde 401: apague com deleteWebhook antes (o script não apaga nada).",
	);
}
if (faltam.length === 0) {
	console.log("Nada a assinar.");
	process.exit(0);
}
console.log(`${EXECUTAR ? "Assinando" : "Assinaria"}: ${faltam.map(([e, a]) => chaveDe(e, a)).join(", ")}`);
if (!EXECUTAR) {
	console.log("\nSimulação: nada foi alterado na Cloudbeds. Para assinar: --executar (só com o ok do dono).");
	process.exit(0);
}

// ---------------------------------------------------------------- assinatura
let falhas = 0;
for (const [entidade, acao] of faltam) {
	const r = await chamar("POST", "/api/v1.3/postWebhook", {
		form: { propertyID: PROPERTY_ID, object: entidade, action: acao, endpointUrl: ENDERECO, authHeaderName: CABECALHO, authHeaderValue: SEGREDO },
	});
	const ok = r.status === 200 && r.json?.success !== false;
	if (!ok) falhas++;
	const id = r.json?.data?.subscriptionID ?? r.json?.subscriptionID ?? r.json?.data?.id ?? "-";
	const msg = ok ? "" : `  ${String(r.json?.message ?? r.inicio).slice(0, 200)}`;
	console.log(`  ${chaveDe(entidade, acao)}: HTTP ${r.status} ${ok ? "ok" : "FALHOU"}, assinatura ${id}, X-Request-ID ${r.requestId ?? "-"}${msg}`);
}
process.exit(falhas ? 1 : 0);
