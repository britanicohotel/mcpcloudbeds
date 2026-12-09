/**
 * Escrita genérica na Cloudbeds (etapa E4). Aqui ficam a auditoria e, na E4,
 * o fluxo de prévia, token e execução.
 */

/** Um registro de escrita, sem dado pessoal de hóspede (decisão 2). */
export interface RegistroEscrita {
	quando: string;
	login: string;
	endpoint: string;
	metodo: string;
	caminho: string;
	parametros: string;
	antes: string | null;
	depois: string | null;
	status: string;
	request_id: string | null;
	detalhe: string | null;
}

export interface Auditoria {
	registrar(r: RegistroEscrita): Promise<void>;
}

/** E3: ainda não registra a ferramenta de escrita (entra na E4). */
export function registrarEscrever(_server: import("@modelcontextprotocol/server").McpServer, _ctx: import("./register").ToolContext): void {}
