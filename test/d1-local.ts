/**
 * D1 local para os testes: o SQLite do próprio Node (node:sqlite) atrás do
 * pedaço da API do D1 que o conector usa (prepare/bind/all/first/run/batch).
 * As migrações são as de verdade (migrations/*.sql).
 */
import { DatabaseSync } from "node:sqlite";
import m0001 from "../migrations/0001_escritas.sql?raw";
import m0002 from "../migrations/0002_espelho.sql?raw";

export const MIGRACOES = [m0001, m0002];

const simples = (linha: Record<string, unknown> | undefined) => (linha ? { ...linha } : linha);

export function d1Local(migracoes = MIGRACOES) {
	const sqlite = new DatabaseSync(":memory:");
	for (const m of migracoes) sqlite.exec(m);
	const contagem = { consultas: 0, linhasEscritas: 0 };

	const executar = (sql: string, params: unknown[]) => {
		contagem.consultas++;
		const r = sqlite.prepare(sql).run(...params);
		const changes = Number(r.changes);
		contagem.linhasEscritas += changes;
		return { results: [], success: true, meta: { changes, rows_written: changes, last_row_id: Number(r.lastInsertRowid) } };
	};

	class Consulta {
		constructor(
			readonly sql: string,
			readonly params: unknown[] = [],
		) {}
		bind(...params: unknown[]) {
			return new Consulta(this.sql, params);
		}
		async all<T>() {
			contagem.consultas++;
			const results = sqlite.prepare(this.sql).all(...this.params).map(simples) as T[];
			return { results, success: true, meta: { changes: 0 } };
		}
		async first<T>(coluna?: string) {
			contagem.consultas++;
			const linha = simples(sqlite.prepare(this.sql).get(...this.params));
			if (!linha) return null;
			return (coluna ? linha[coluna] : linha) as T;
		}
		async run() {
			return executar(this.sql, this.params);
		}
	}

	const db = {
		prepare: (sql: string) => new Consulta(sql),
		// Como no D1: o lote é uma transação só.
		async batch(lista: Consulta[]) {
			sqlite.exec("BEGIN");
			try {
				const rs = lista.map((c) => executar(c.sql, c.params));
				sqlite.exec("COMMIT");
				return rs;
			} catch (e) {
				sqlite.exec("ROLLBACK");
				throw e;
			}
		},
	};

	/** Todas as linhas de todas as tabelas, para procurar dado pessoal. */
	const despejo = () => {
		const tabelas = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
		return Object.fromEntries(tabelas.map(({ name }) => [name, sqlite.prepare(`SELECT * FROM "${name}"`).all().map(simples)]));
	};
	const linhas = <T = Record<string, unknown>>(sql: string, ...params: unknown[]) => sqlite.prepare(sql).all(...params).map(simples) as T[];

	return { db: db as unknown as D1Database, contagem, despejo, linhas };
}
