#!/usr/bin/env node
/**
 * Gera src/cloudbeds/catalogo.json a partir da documentação oficial da Cloudbeds.
 *
 *   node scripts/gerar-catalogo.mjs            usa o cache local quando existe
 *   node scripts/gerar-catalogo.mjs --baixar   baixa tudo de novo
 *
 * Fonte: https://developers.cloudbeds.com/llms.txt e, para cada link de
 * referência, a página `.md`, que traz a definição OpenAPI em JSON. Cada entrada
 * do catálogo cita a URL da página de onde saiu.
 *
 * A FAIXA de cada endpoint (leitura / escrita / bloqueada) é decidida aqui, por
 * regras explícitas (ver `classificar`). A regra de negócio está no CLAUDE.md,
 * regra 1: financeiro, exclusões, cartões, usuários/credenciais, fechaduras,
 * anonimização e webhooks ficam bloqueados. Endpoint fora do catálogo não é
 * executado por nenhuma ferramenta.
 *
 * Não usa a chave da Cloudbeds: só lê documentação pública.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";

const RAIZ = new URL("../", import.meta.url);
const CACHE = new URL(".cache/cloudbeds-docs/", RAIZ);
const SAIDA = new URL("src/cloudbeds/catalogo.json", RAIZ);
const INDICE = "https://developers.cloudbeds.com/llms.txt";
const BAIXAR = process.argv.includes("--baixar");

/** Seções do llms.txt que entram, com o rótulo curto da API. */
const APIS = {
	"API Reference: Cloudbeds API": "classica",
	"API Reference: Cloudbeds API v2": "v2",
	"API Reference: Accounting API": "contabilidade",
	"API Reference: Insights API": "insights",
	"API Reference: Group Profile API": "perfil_grupo",
	"API Reference: Guest Profile API": "perfil_hospede",
	"API Reference: Attribute Tagging Service API": "etiquetas",
	"API Reference: Fiscal document service API": "fiscal",
	"API Reference: Cloudbeds POS API": "pos",
};
// Fora, de propósito: OTA Build-To-Us (parceiro de canal), Pay by Link, Payment SDK
// e Payments Tokenization (pagamento e cartão), Overview (sem endpoints).

mkdirSync(CACHE, { recursive: true });

const espera = (ms) => new Promise((r) => setTimeout(r, ms));
async function baixar(url, arquivo) {
	const destino = new URL(arquivo, CACHE);
	if (!BAIXAR && existsSync(destino)) return readFileSync(destino, "utf8");
	for (let tentativa = 1; tentativa <= 4; tentativa++) {
		try {
			const r = await fetch(url, { headers: { "user-agent": "cloudbeds-mcp-catalogo" }, signal: AbortSignal.timeout(60_000) });
			if (!r.ok) throw new Error(`HTTP ${r.status}`);
			const texto = await r.text();
			writeFileSync(destino, texto);
			await espera(150);
			return texto;
		} catch (e) {
			if (tentativa === 4) throw new Error(`${url}: ${e.message}`);
			await espera(1000 * tentativa);
		}
	}
}

// ---------------------------------------------------------------- OpenAPI
function resolver(spec, s, vistos = new Set()) {
	if (!s || !s.$ref) return s;
	if (vistos.has(s.$ref)) return {};
	let t = spec;
	for (const p of s.$ref.replace(/^#\//, "").split("/")) t = t?.[p];
	return resolver(spec, t, new Set([...vistos, s.$ref]));
}

function tipoDe(spec, s) {
	s = resolver(spec, s);
	if (!s) return "?";
	if (s.type === "array") return `${tipoDe(spec, s.items)}[]`;
	if (s.oneOf || s.anyOf) return (s.oneOf ?? s.anyOf).map((x) => tipoDe(spec, x)).join("|");
	if (s.allOf) return "object";
	let t = s.type ?? (s.properties ? "object" : "?");
	if (s.format) t += `(${s.format})`;
	if (s.enum) t += `{${s.enum.slice(0, 12).join(",")}}`;
	return t;
}

function camposDoCorpo(spec, schema) {
	let s = resolver(spec, schema);
	if (s?.allOf) {
		const props = {};
		const req = [];
		for (const x of s.allOf) {
			const r = resolver(spec, x);
			Object.assign(props, r?.properties ?? {});
			req.push(...(r?.required ?? []));
		}
		s = { properties: props, required: req };
	}
	if (s?.type === "array") return [{ nome: "(lista)", obrigatorio: true, tipo: tipoDe(spec, s) }];
	const obrig = new Set(s?.required ?? []);
	return Object.entries(s?.properties ?? {}).map(([nome, v]) => ({ nome, obrigatorio: obrig.has(nome), tipo: tipoDe(spec, v) }));
}

const limpar = (t) =>
	String(t ?? "")
		.replace(/<[^>]+>/g, " ")
		.replace(/[#*`|]/g, " ")
		.replace(/\s+/g, " ")
		.trim();

// ---------------------------------------------------------------- faixa
/** "postVoidItem /api/v1.3/postVoidItem" → "post void item api v1 3 post void item". */
function palavras(s) {
	return String(s)
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/[/_\-.:{}]+/g, " ")
		.toLowerCase();
}

// Padrões sobre o nome em palavras (id + caminho). Revisados à mão contra a lista
// gerada em 09/12/2026: ver ESTADO.md.
const R = {
	cartao: /credit ?cards?|cards? ?on ?file|tokeniz|payment ?cards?/,
	financeiro:
		/\bpayments?\b|\brefunds?\b|\bvoid\b|\badjustments?\b|\bdeposits?\b|\bcharges?\b|\binvoices?\b|\bfolios?\b|\btransactions?\b|\bledgers?\b|accounts ?receivable|\bcommissions?\b|\bgratuit|\btips?\b|\bchecks?\b(?! ?(in|out)\b)|\bitems?\b|\bfees?\b|\btax(es)?\b|transaction ?codes?|\baccounting\b|\bcashier\b|\bfiscal\b|credit ?notes?|\breceipts?\b|\bsettlements?\b|\bpayouts?\b|house ?accounts?|\binventory\b/,
	usuarios_credenciais: /\busers?\b|access ?token|\boauth\b|api ?keys?|credentials?|passwords?|\btokens?\b|\bapp\b|integrations?|webhooks?|\bsubscriptions?\b/,
	fechaduras: /door ?locks?|key ?cards?|room ?keys?|lock ?keys?/,
	anonimizacao: /anonymi|\bgdpr\b|\berase\b|\bforget\b|\bpurge\b/,
	exclusao: /\bdelete\b|\bdestroy\b|\bremove\b|\barchives?\b|\bbatch ?delete\b/,
};

/**
 * Decide a faixa. A ordem importa: o bloqueio vence; depois, POST que só lê
 * (busca, consulta, contagem) é leitura; o resto que não é GET é escrita.
 */
function classificar({ api, metodo, caminho, id, resumo, corpo }) {
	// Parâmetros de caminho ({sectionKey}, {lockId}...) são nomes de variável, não o assunto.
	const nome = palavras(`${id} ${caminho.replace(/\{[^}]*\}/g, "")}`);
	const res = String(resumo).toLowerCase();
	const leituraPorPost =
		metodo === "POST" &&
		api !== "fiscal" &&
		(/\/(search|query)(\/|$)|\/counts$|\/lookup$/.test(caminho) || /^(search|list|query)[A-Z]/.test(id) || /^(search|returns?|query) /.test(res));
	const ehLeitura = metodo === "GET" || leituraPorPost;

	// Bloqueado até para ler: cartões e fechaduras (códigos de acesso).
	if (R.cartao.test(nome)) return { faixa: "bloqueada", motivo: "cartões" };
	if (R.fechaduras.test(nome)) return { faixa: "bloqueada", motivo: "fechaduras" };
	if (ehLeitura) return { faixa: "leitura", motivo: leituraPorPost ? "POST de busca/consulta, só lê" : "GET" };

	// Daqui para baixo, só escritas.
	if (metodo === "DELETE" || R.exclusao.test(nome) || /^(deletes?|archives?|removes?) /.test(res))
		return { faixa: "bloqueada", motivo: "exclusões (decisão de 09/12/2026)" };
	if (R.anonimizacao.test(`${nome} ${res}`)) return { faixa: "bloqueada", motivo: "anonimização/exclusão de hóspede" };
	if (R.usuarios_credenciais.test(nome)) return { faixa: "bloqueada", motivo: "usuários, credenciais, integrações e webhooks" };
	if (api === "contabilidade" || api === "fiscal" || api === "pos") return { faixa: "bloqueada", motivo: `financeiro (API ${api})` };
	if (R.financeiro.test(nome)) return { faixa: "bloqueada", motivo: "financeiro (decisão de 09/12/2026)" };
	// A documentação declara alguns uploads como form-urlencoded, com um campo binário.
	if (corpo?.formato === "multipart" || corpo?.campos?.some((c) => /binary/.test(c.tipo)))
		return { faixa: "bloqueada", motivo: "upload de arquivo: não suportado pelo conector" };
	return { faixa: "escrita", motivo: "escrita operacional" };
}

// ---------------------------------------------------------------- execução
const indice = await baixar(INDICE, "llms.txt");
const links = [];
let secao = null;
for (const linha of indice.split(/\r?\n/)) {
	const h = linha.match(/^##\s+(.*)$/);
	if (h) {
		secao = APIS[h[1].trim()] ?? null;
		continue;
	}
	if (!secao) continue;
	const m = linha.match(/\((https:\/\/developers\.cloudbeds\.com\/reference\/[^)\s]+\.md)\)/);
	if (m) links.push({ api: secao, url: m[1] });
}
const unicos = [...new Map(links.map((l) => [l.url, l])).values()];
console.log(`páginas de referência nas APIs escolhidas: ${unicos.length}`);

const entradas = [];
const falhas = [];
let n = 0;
for (const { api, url } of unicos) {
	n++;
	if (n % 50 === 0) console.log(`  ${n}/${unicos.length}`);
	const arquivo = createHash("sha1").update(url).digest("hex").slice(0, 16) + ".md";
	let md;
	try {
		md = await baixar(url, arquivo);
	} catch (e) {
		falhas.push(`${url}: ${e.message}`);
		continue;
	}
	const bloco = md.match(/```json\n([\s\S]*?)\n```/);
	if (!bloco) continue; // página sem OpenAPI (guia)
	let spec;
	try {
		spec = JSON.parse(bloco[1]);
	} catch {
		falhas.push(`${url}: OpenAPI ilegível`);
		continue;
	}
	const servidor = spec.servers?.[0]?.url ?? "https://api.cloudbeds.com";
	const base = new URL(servidor.replace(/\/+$/, "/"), "https://api.cloudbeds.com/");
	for (const [rota, ops] of Object.entries(spec.paths ?? {})) {
		for (const [verbo, op] of Object.entries(ops)) {
			if (!op || typeof op !== "object" || !op.responses) continue;
			const metodo = verbo.toUpperCase();
			const caminho = (base.pathname.replace(/\/+$/, "") + "/" + rota.replace(/^\/+/, "")).replace(/\/{2,}/g, "/");
			const host = base.host === "api.cloudbeds.com" ? undefined : base.host;
			const id = op.operationId && !/^(get|post|put|patch|delete)_/.test(op.operationId) ? op.operationId : rota.replace(/^\/+/, "").replace(/[{}]/g, "") || caminho;
			const resumo = limpar(op.summary || op.description).slice(0, 200);
			const escopos = [...new Set((op.security ?? spec.security ?? []).flatMap((s) => Object.values(s).flat()))];
			const parametros = [...(ops.parameters ?? []), ...(op.parameters ?? [])]
				.map((p) => resolver(spec, p))
				.filter((p) => p && p.name && !(p.in === "header" && /x-property-id|authorization/i.test(p.name)))
				.map((p) => ({ nome: p.name, em: p.in, obrigatorio: !!p.required, tipo: tipoDe(spec, p.schema) }));
			const conteudo = op.requestBody?.content ?? {};
			const ct = Object.keys(conteudo)[0];
			const corpo = ct
				? {
						formato: /json/.test(ct) ? "json" : /form-urlencoded/.test(ct) ? "form" : /multipart/.test(ct) ? "multipart" : ct,
						campos: camposDoCorpo(spec, conteudo[ct].schema),
					}
				: undefined;
			const doc = url.replace(/\.md$/, "");
			const { faixa, motivo } = classificar({ api, metodo, caminho, id, resumo, corpo });
			entradas.push({ id, api, metodo, caminho, ...(host ? { host } : {}), faixa, motivo, escopos, resumo, parametros, ...(corpo ? { corpo } : {}), doc });
		}
	}
}

// Nomes de id repetidos entre APIs: qualifica com a API.
const contagem = new Map();
for (const e of entradas) contagem.set(e.id, (contagem.get(e.id) ?? 0) + 1);
for (const e of entradas) if (contagem.get(e.id) > 1) e.id = `${e.api}:${e.metodo} ${e.caminho}`;

entradas.sort((a, b) => a.api.localeCompare(b.api) || a.caminho.localeCompare(b.caminho) || a.metodo.localeCompare(b.metodo));
const resumoPor = (k) => entradas.reduce((m, e) => ((m[e[k]] = (m[e[k]] ?? 0) + 1), m), {});
const catalogo = {
	fonte: INDICE,
	gerado_em: new Date().toISOString().slice(0, 10),
	total: entradas.length,
	por_api: resumoPor("api"),
	por_faixa: resumoPor("faixa"),
	entradas,
};
writeFileSync(SAIDA, JSON.stringify(catalogo, null, 1) + "\n");
console.log(`catálogo: ${entradas.length} endpoints → src/cloudbeds/catalogo.json`);
console.log("por API:", JSON.stringify(catalogo.por_api));
console.log("por faixa:", JSON.stringify(catalogo.por_faixa));
if (falhas.length) console.log(`falhas (${falhas.length}):\n  ${falhas.slice(0, 20).join("\n  ")}`);
