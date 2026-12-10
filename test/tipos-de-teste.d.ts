/**
 * Tipos só dos testes. O tsconfig não carrega os tipos do Node (o código roda
 * no Workers), então o pedaço de node:sqlite que o D1 local usa fica aqui.
 */
declare module "node:sqlite" {
	export interface StatementSync {
		all(...params: unknown[]): Record<string, unknown>[];
		get(...params: unknown[]): Record<string, unknown> | undefined;
		run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
	}
	export class DatabaseSync {
		constructor(caminho: string);
		exec(sql: string): void;
		prepare(sql: string): StatementSync;
		close(): void;
	}
}

/** Migrações lidas como texto pelo Vite. */
declare module "*.sql?raw" {
	const conteudo: string;
	export default conteudo;
}
