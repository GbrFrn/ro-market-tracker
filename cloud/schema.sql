-- Market Tracker — schema D1.
-- Aplicar com: npx wrangler d1 execute <seu-banco> --remote --file cloud/schema.sql
-- (e uma vez com --local se for usar `wrangler dev`)

-- estado-blob (mesmas formas do runtime local): state, intel, cooldowns, parascan
CREATE TABLE IF NOT EXISTS kv (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 1 linha por ciclo/lado (espelho do history.jsonl)
CREATE TABLE IF NOT EXISTS history (
  t      INTEGER NOT NULL,
  server TEXT    NOT NULL,
  side   TEXT    NOT NULL,
  obj    TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_history ON history (server, side, t);

-- eventos brutos por listagem/vendedor (espelho do market-events.jsonl)
CREATE TABLE IF NOT EXISTS events (
  t    INTEGER NOT NULL,
  type TEXT,
  obj  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_t ON events (t);

-- feed de eventos legível (espelho do news.jsonl)
CREATE TABLE IF NOT EXISTS news (
  t        INTEGER NOT NULL,
  category TEXT,
  obj      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_news_t ON news (t);

-- vendas SUAS (espelho do sales.jsonl — nunca rotacionar)
CREATE TABLE IF NOT EXISTS sales (
  t   INTEGER NOT NULL,
  obj TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sales_t ON sales (t);
