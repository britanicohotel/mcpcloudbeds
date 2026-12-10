/**
 * Único lugar onde o Worker cria o cliente da Cloudbeds: sempre atrás do
 * portão global (Durable Object PortaoCloudbeds). Um teste garante que nenhum
 * outro arquivo de src/ cria CloudbedsClient nem chama a Cloudbeds por fetch.
 */
import { CloudbedsClient, type Transporte } from "./client";
import type { PedidoHttp, ResultadoPortao } from "./portao";

/** Nome fixo: todas as invocações caem na mesma instância do objeto. */
export const NOME_DO_PORTAO = "cloudbeds";

/** O mínimo do binding que o cliente usa (o tipo real vem do wrangler types). */
export interface NamespaceDoPortao {
	getByName(nome: string): { executar(pedido: PedidoHttp): Promise<ResultadoPortao> };
}

export function transporteDoPortao(ns: NamespaceDoPortao): Transporte {
	return { enviar: (pedido) => ns.getByName(NOME_DO_PORTAO).executar(pedido) };
}

export function clienteDoAmbiente(env: {
	CLOUDBEDS_API_KEY?: string;
	CLOUDBEDS_PROPERTY_ID: string;
	PORTAO_CLOUDBEDS: unknown;
}): CloudbedsClient {
	return new CloudbedsClient({
		apiKey: env.CLOUDBEDS_API_KEY,
		propertyId: env.CLOUDBEDS_PROPERTY_ID,
		transporte: transporteDoPortao(env.PORTAO_CLOUDBEDS as NamespaceDoPortao),
	});
}
