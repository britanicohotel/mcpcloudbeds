-- Auditoria de toda escrita feita pelo conector (cloudbeds_escrever).
-- Sem dado pessoal de hóspede (decisão 2): parâmetros, antes e depois passam por
-- semDadosPessoais (src/tools/escrita.ts) — texto livre vira tamanho + resumo SHA-256.
CREATE TABLE IF NOT EXISTS escritas (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	quando TEXT NOT NULL,          -- ISO 8601, UTC
	login TEXT NOT NULL,           -- login do GitHub de quem confirmou
	endpoint TEXT NOT NULL,        -- id do catálogo
	metodo TEXT NOT NULL,
	caminho TEXT NOT NULL,
	parametros TEXT NOT NULL,      -- JSON: query e corpo enviados
	antes TEXT,                    -- JSON: estado lido na prévia
	depois TEXT,                   -- JSON: estado relido depois da escrita
	status TEXT NOT NULL,          -- executado | erro
	request_id TEXT,               -- X-Request-ID da Cloudbeds
	detalhe TEXT                   -- resposta da Cloudbeds ou mensagem de erro
);

CREATE INDEX IF NOT EXISTS escritas_quando ON escritas (quando);
