/**
 * Formato de resposta das ferramentas MCP. Toda saída passa por
 * `removerCartoes` (decisão 1: dado de cartão nunca sai), e toda mensagem de
 * erro por `redactCardNumbers`, porque carrega trecho da resposta da Cloudbeds.
 *
 * Toda resposta, de sucesso ou de erro, leva um segundo bloco de texto com o
 * diagnóstico das chamadas à Cloudbeds daquela ferramenta (`rodar`).
 */
import {
	BudgetExceededError,
	CloudbedsError,
	LimiteCloudbedsError,
	MissingApiKeyError,
	type CloudbedsClient,
	type DiagnosticoChamadas,
} from "../cloudbeds/client";
import { redactCardNumbers, removerCartoes } from "../privacy";

export const MAX_OUTPUT_CHARS = 90_000;

export type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

export function ok(payload: unknown): ToolResult {
	// Camada global da decisão 1: nenhum dado de cartão sai, por nenhuma ferramenta.
	let text = JSON.stringify(removerCartoes(payload), null, 1);
	if (text.length > MAX_OUTPUT_CHARS) {
		text = `${text.slice(0, MAX_OUTPUT_CHARS)}\n… [resposta truncada em ${MAX_OUTPUT_CHARS} caracteres — refine o filtro ou use paginação]`;
	}
	return { content: [{ type: "text", text }] };
}

/** Erro que leva dados junto (ex.: estado relido depois de uma escrita incerta). */
export class ErroComDados extends Error {
	constructor(
		message: string,
		public readonly dados: Record<string, unknown>,
	) {
		super(message);
		this.name = "ErroComDados";
	}
}

export function fail(err: unknown): ToolResult {
	let text: string;
	if (err instanceof ErroComDados) {
		// O texto inteiro passa pelo filtro de cartões, como toda saída.
		text = JSON.stringify(removerCartoes({ erro: err.message, ...err.dados }), null, 1);
		if (text.length > MAX_OUTPUT_CHARS) text = `${text.slice(0, MAX_OUTPUT_CHARS)}
… [truncado]`;
	} else if (err instanceof LimiteCloudbedsError) {
		text = `${err.message}. Nada foi alterado por esta chamada; a proteção do conector segura as chamadas para a chave do hotel não ser suspensa.`;
	} else if (err instanceof CloudbedsError) {
		text = `${err.message}${err.requestId ? ` (X-Request-ID ${err.requestId})` : ""}`;
		if (/does not have permission to VIEW report/i.test(err.message)) {
			// Verificado em 24/11/2026: não é escopo da chave (recriada com todos os de
			// leitura, o 403 continuou); é permissão do usuário no Insights.
			text +=
				" — no Insights, isso é permissão do USUÁRIO dono da chave para ver relatórios, não escopo da chave. " +
				"Peça para liberar a visualização de relatórios do Insights a esse usuário. Os relatórios-padrão (stock reports) funcionam sem ela.";
		} else if (err.status === 401) {
			text +=
				" — a Cloudbeds NÃO reconheceu a chave (inválida, revogada, de outra conta ou colada com espaço/aspas). " +
				"Não é falta de escopo: isso daria 403. Confira o segredo CLOUDBEDS_API_KEY no Worker.";
		} else if (err.status === 403) {
			text += " — a chave foi aceita, mas não tem o escopo deste endpoint.";
		}
	} else if (err instanceof BudgetExceededError || err instanceof MissingApiKeyError) {
		text = err.message;
	} else {
		text = `Erro: ${(err as Error).message ?? String(err)}`;
	}
	// A mensagem de erro carrega trecho da resposta da Cloudbeds: também passa pelo filtro.
	return { content: [{ type: "text", text: redactCardNumbers(text) }], isError: true };
}

export async function run(fn: () => Promise<unknown>): Promise<ToolResult> {
	try {
		return ok(await fn());
	} catch (err) {
		return fail(err);
	}
}

/** Soma o diagnóstico dos clientes criados durante uma chamada de ferramenta. */
export function somarDiagnosticos(clientes: CloudbedsClient[]): DiagnosticoChamadas {
	const total: DiagnosticoChamadas = { chamadas_cloudbeds: 0, do_cache: 0, deduplicadas: 0, espera_fila_ms: 0, respostas_429: 0 };
	for (const c of clientes) {
		const d = c.diagnostico;
		for (const k of Object.keys(total) as (keyof DiagnosticoChamadas)[]) total[k] += d[k];
	}
	return total;
}

/**
 * Executa uma ferramenta com um contexto próprio desta chamada: cada cliente
 * criado por `makeClient` entra na conta, e a resposta sai com o bloco
 * `diagnostico_cloudbeds` (chamadas, cache, espera na fila, 429).
 */
export async function rodar<C extends { makeClient: () => CloudbedsClient }>(
	ctx: C,
	fn: (ctx: C) => Promise<unknown>,
): Promise<ToolResult> {
	const clientes: CloudbedsClient[] = [];
	const local: C = {
		...ctx,
		makeClient: () => {
			const c = ctx.makeClient();
			clientes.push(c);
			return c;
		},
	};
	const r = await run(() => fn(local));
	const diag = somarDiagnosticos(clientes);
	r.content.push({ type: "text", text: `diagnostico_cloudbeds ${JSON.stringify(diag)}` });
	return r;
}
