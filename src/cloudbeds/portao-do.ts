/**
 * O portão da Cloudbeds num Durable Object: UMA instância para o Worker
 * inteiro, então o limite de taxa, a concorrência, a pausa depois de um 429 e
 * o disjuntor valem para todas as invocações e isolates.
 *
 * O objeto acrescenta a chave (do próprio ambiente) e faz o fetch; quem chama
 * manda o pedido sem a chave. Só sai para *.cloudbeds.com por HTTPS.
 *
 * SQLite do objeto (plano Free: 100 mil linhas gravadas por dia):
 *   - `cache`: respostas de leitura com prazo, só quando o chamador pede;
 *   - `estado`: pausa e disjuntor, gravados só quando mudam (429, 5xx).
 */
import { DurableObject } from "cloudflare:workers";
import { normalizarChave } from "./client";
import {
	configDoAmbiente,
	enviarComFetch,
	Portao,
	type ArmazemCache,
	type EstadoPortao,
	type PedidoHttp,
	type ResultadoPortao,
} from "./portao";

export class PortaoCloudbeds extends DurableObject<Env> {
	private portao: Portao | null = null;
	private gravacoesDesdeLimpeza = 0;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.storage.sql.exec(
			"CREATE TABLE IF NOT EXISTS cache (chave TEXT PRIMARY KEY, expira INTEGER NOT NULL, status INTEGER NOT NULL, request_id TEXT, corpo TEXT NOT NULL)",
		);
		ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS estado (id INTEGER PRIMARY KEY CHECK (id = 1), valor TEXT NOT NULL)");
	}

	private montar(): Portao | null {
		if (this.portao) return this.portao;
		const chave = this.env.CLOUDBEDS_API_KEY;
		if (!chave?.trim()) return null;
		const sql = this.ctx.storage.sql;

		const linha = sql.exec<{ valor: string }>("SELECT valor FROM estado WHERE id = 1").toArray()[0];
		let estado: EstadoPortao | undefined;
		try {
			estado = linha ? (JSON.parse(linha.valor) as EstadoPortao) : undefined;
		} catch {
			estado = undefined;
		}

		const cache: ArmazemCache = {
			ler: (k, agora) => {
				const r = sql
					.exec<{ status: number; request_id: string | null; corpo: string }>(
						"SELECT status, request_id, corpo FROM cache WHERE chave = ? AND expira > ?",
						k,
						agora,
					)
					.toArray()[0];
				return r ? { status: r.status, corpo: r.corpo, requestId: r.request_id } : null;
			},
			gravar: (k, item, expiraEm, agora) => {
				sql.exec(
					"INSERT OR REPLACE INTO cache (chave, expira, status, request_id, corpo) VALUES (?, ?, ?, ?, ?)",
					k,
					expiraEm,
					item.status,
					item.requestId,
					item.corpo,
				);
				// Limpeza dos vencidos de tempos em tempos (apagar também conta como gravação).
				if (++this.gravacoesDesdeLimpeza >= 50) {
					this.gravacoesDesdeLimpeza = 0;
					sql.exec("DELETE FROM cache WHERE expira <= ?", agora);
				}
			},
		};

		this.portao = new Portao({
			config: configDoAmbiente(this.env),
			enviar: enviarComFetch(fetch.bind(globalThis), normalizarChave(chave)),
			cache,
			estado,
			aoMudarEstado: (e) => {
				sql.exec("INSERT OR REPLACE INTO estado (id, valor) VALUES (1, ?)", JSON.stringify(e));
			},
		});
		return this.portao;
	}

	/** Chamado por RPC pelo cliente (src/cloudbeds/fabrica.ts). */
	async executar(pedido: PedidoHttp): Promise<ResultadoPortao> {
		const portao = this.montar();
		if (!portao) {
			return {
				tipo: "falha",
				motivo: "recusado",
				mensagem: "chave da Cloudbeds ainda não configurada no Worker",
				diag: { requisicoes: 0, daCache: false, deduplicada: false, esperaMs: 0, respostas429: 0 },
			};
		}
		return portao.executar(pedido);
	}
}
