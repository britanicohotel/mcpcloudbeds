-- Espelho da Cloudbeds no D1 (E5, antiga Fase 3).
-- Reservas, quartos e diárias para as análises sem chamar a Cloudbeds.
-- SEM dado pessoal de hóspede (decisão 2): nada de nome, e-mail, telefone,
-- documento, endereço ou país. O mapeamento é por lista de permitidos
-- (src/espelho/mapear.ts).
--
-- Plano Free: cada linha gravada conta no teto de 100 mil por dia, e cada
-- índice soma mais uma. Por isso as tabelas são WITHOUT ROWID (a chave primária
-- é o próprio índice) e só diarias tem índice extra, por data.

CREATE TABLE IF NOT EXISTS reservas (
	reservation_id TEXT PRIMARY KEY,
	status TEXT NOT NULL,
	origem TEXT,
	origem_id TEXT,
	criada_em TEXT,          -- dateCreated, horário do hotel
	criada_em_utc TEXT,
	cancelada_em TEXT,       -- dateCancelled, horário do hotel
	cancelada_em_utc TEXT,
	modificada_em TEXT,
	modificada_em_utc TEXT,
	check_in TEXT,
	check_out TEXT,
	total REAL,
	saldo REAL,
	moeda TEXT,
	excluida INTEGER NOT NULL DEFAULT 0,
	impressao TEXT NOT NULL, -- resumo do conteúdo: igual = não regrava
	sincronizada_em TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS quartos_reserva (
	reservation_id TEXT NOT NULL,
	seq INTEGER NOT NULL,    -- posição em rooms[]
	sub_reservation_id TEXT,
	tipo_id TEXT,
	tipo TEXT,
	quarto_id TEXT,
	quarto TEXT,
	tarifa_id TEXT,
	tarifa TEXT,
	check_in TEXT,
	check_out TEXT,
	status TEXT,
	adultos INTEGER,
	criancas INTEGER,
	PRIMARY KEY (reservation_id, seq)
) WITHOUT ROWID;

-- Uma linha por noite e quarto. valor NULL: quarto sem diária detalhada
-- (a noite conta, a receita é desconhecida — igual a extractNights).
CREATE TABLE IF NOT EXISTS diarias (
	reservation_id TEXT NOT NULL,
	seq INTEGER NOT NULL,
	data TEXT NOT NULL,
	valor REAL,
	PRIMARY KEY (reservation_id, seq, data)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS diarias_data ON diarias (data);

CREATE TABLE IF NOT EXISTS quartos (
	quarto_id TEXT PRIMARY KEY,
	nome TEXT,
	tipo_id TEXT,
	tipo TEXT,
	virtual INTEGER NOT NULL DEFAULT 0,
	arquivado_em TEXT,
	atualizado_em TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS origens (
	origem_id TEXT PRIMARY KEY,
	nome TEXT,
	terceiro INTEGER,
	ativa INTEGER,
	comissao REAL,
	cobranca TEXT,
	atualizado_em TEXT NOT NULL
) WITHOUT ROWID;

-- Cursores e marcos da sincronização (chave → valor).
CREATE TABLE IF NOT EXISTS sync_estado (
	chave TEXT PRIMARY KEY,
	valor TEXT NOT NULL,
	atualizado_em TEXT NOT NULL
) WITHOUT ROWID;

-- Webhooks recebidos (antiga Fase 4). A carga guarda só os campos de uma lista
-- de permitidos (src/espelho/webhook.ts): nunca notas nem dado de hóspede.
CREATE TABLE IF NOT EXISTS eventos_webhook (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	recebido_em TEXT NOT NULL,
	evento TEXT,
	reservation_id TEXT,
	carga TEXT NOT NULL,
	processado_em TEXT,
	resultado TEXT
);
