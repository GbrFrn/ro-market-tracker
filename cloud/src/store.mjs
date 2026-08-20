// Camada de persistência D1 — equivalente de nuvem dos arquivos data/ locais.
// kv = blobs de estado (state/intel/cooldowns/parascan); tabelas = séries
// append-only. Escritas do ciclo vão num ÚNICO db.batch (transacional): ou o
// ciclo inteiro persiste, ou nada — melhor ainda que o append síncrono local.

export async function kvGet(db, key, fallback) {
  const r = await db.prepare('SELECT value FROM kv WHERE key = ?').bind(key).first();
  if (!r) return fallback;
  try { return JSON.parse(r.value); } catch { return fallback; }
}

// Blob cru (texto JSON como está no banco) — para rotas que só repassam o
// valor ao cliente: evita parse+stringify de ~70KB no endpoint mais quente
// (/api/state é chamado a cada poll de cada aba do dashboard).
export async function kvGetRawText(db, key) {
  const r = await db.prepare('SELECT value FROM kv WHERE key = ?').bind(key).first();
  return r ? r.value : null;
}

// Várias chaves kv numa ÚNICA ida ao D1: cada roundtrip da binding custa CPU
// do isolate (~0,3-1ms) — as 6 leituras soltas do coletor eram parte relevante
// do overhead fixo, que precisa caber nos 10ms do free. Chave ausente/JSON
// inválido simplesmente não aparece no resultado (caller aplica o fallback).
export async function kvGetMany(db, keys) {
  const res = await db.prepare('SELECT key, value FROM kv WHERE key IN (' + keys.map(() => '?').join(',') + ')')
    .bind(...keys).all();
  const out = {};
  for (const r of (res.results || [])) { try { out[r.key] = JSON.parse(r.value); } catch {} }
  return out;
}

export function kvSetStmt(db, key, obj) {
  return db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(key, JSON.stringify(obj));
}

// ---------- inteligência de concorrentes: UMA LINHA POR VENDEDOR ----------
// O blob único `intel` chegou a 246KB e era lido+reescrito a cada tick de 2
// min: parse+stringify+bind do blob inteiro sozinhos passavam do teto de 10ms
// do free (apagão nº 4, 18/08/2026 — 44% dos ticks do brain mortos). Com uma
// linha por vendedor o tick paga só pelos vendedores DO LIVRO ATUAL.
// Chave: `intel:s:<sellerKey>`. Pendências seguem num blob próprio (pequeno).
export const INTEL_PREFIX = 'intel:s:';
const CHUNK = 60; // teto conservador de binds por statement no D1

export async function intelLoadSellers(db, keys) {
  const uniq = [...new Set(keys)];
  const out = {};
  for (let i = 0; i < uniq.length; i += CHUNK) {
    const part = uniq.slice(i, i + CHUNK);
    const res = await db.prepare('SELECT key, value FROM kv WHERE key IN (' + part.map(() => '?').join(',') + ')')
      .bind(...part.map((k) => INTEL_PREFIX + k)).all();
    for (const r of (res.results || [])) {
      try { out[r.key.slice(INTEL_PREFIX.length)] = JSON.parse(r.value); } catch {}
    }
  }
  return out;
}

export function intelSetStmt(db, seller) {
  return db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(INTEL_PREFIX + seller.key, JSON.stringify(seller));
}

// Upsert MULTI-LINHA (um statement para N vendedores). Statement no D1 não é
// de graça: cada um custa CPU do isolate no bind/serialização — trocar o blob
// único por ~25 statements soltos comeu boa parte do ganho da v1.12.0 (tick
// medido em 15-16 ms na nuvem). Teto de binds do D1 = 100 ⇒ lotes de 40.
export function intelSetManyStmts(db, sellers) {
  const out = [];
  for (let i = 0; i < sellers.length; i += 40) {
    const part = sellers.slice(i, i + 40);
    const binds = [];
    for (const s of part) binds.push(INTEL_PREFIX + s.key, JSON.stringify(s));
    out.push(db.prepare('INSERT INTO kv (key, value) VALUES ' + part.map(() => '(?, ?)').join(', ') +
      ' ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(...binds));
  }
  return out;
}

export function intelDeleteStmt(db, keys) {
  return db.prepare('DELETE FROM kv WHERE key IN (' + keys.map(() => '?').join(',') + ')')
    .bind(...keys.map((k) => INTEL_PREFIX + k));
}

// Índice enxuto do elenco (key + lastSeen), para a poda diária: o
// json_extract roda no SQLite, o worker não parseia vendedor nenhum.
export async function intelIndex(db) {
  const res = await db.prepare(
    "SELECT key, json_extract(value,'$.lastSeen') AS lastSeen FROM kv WHERE key LIKE ?")
    .bind(INTEL_PREFIX + '%').all();
  return (res.results || []).map((r) => ({ key: String(r.key).slice(INTEL_PREFIX.length), lastSeen: r.lastSeen || 0 }));
}

export function insertHistoryStmt(db, rec) {
  return db.prepare('INSERT INTO history (t, server, side, obj) VALUES (?, ?, ?, ?)')
    .bind(rec.t, rec.server, rec.side, JSON.stringify(rec));
}
export function insertEventStmt(db, ev) {
  return db.prepare('INSERT INTO events (t, type, obj) VALUES (?, ?, ?)')
    .bind(ev.t, ev.type || null, JSON.stringify(ev));
}
export function insertNewsStmt(db, item) {
  return db.prepare('INSERT INTO news (t, category, obj) VALUES (?, ?, ?)')
    .bind(item.t, item.category || null, JSON.stringify(item));
}
// Mesma lógica do upsert em lote: eventos e notícias de um tick viravam um
// statement cada (5-15 por tick em livro movimentado). 3 colunas ⇒ 33 linhas
// por statement cabem no teto de 100 binds do D1.
export function insertEventsStmts(db, evs) {
  const out = [];
  for (let i = 0; i < evs.length; i += 33) {
    const part = evs.slice(i, i + 33);
    const binds = [];
    for (const ev of part) binds.push(ev.t, ev.type || null, JSON.stringify(ev));
    out.push(db.prepare('INSERT INTO events (t, type, obj) VALUES ' + part.map(() => '(?, ?, ?)').join(', ')).bind(...binds));
  }
  return out;
}

export function insertNewsStmts(db, items) {
  const out = [];
  for (let i = 0; i < items.length; i += 33) {
    const part = items.slice(i, i + 33);
    const binds = [];
    for (const it of part) binds.push(it.t, it.category || null, JSON.stringify(it));
    out.push(db.prepare('INSERT INTO news (t, category, obj) VALUES ' + part.map(() => '(?, ?, ?)').join(', ')).bind(...binds));
  }
  return out;
}

export function insertSaleStmt(db, rec) {
  return db.prepare('INSERT INTO sales (t, obj) VALUES (?, ?)').bind(rec.t, JSON.stringify(rec));
}

const parseRows = (res) => (res.results || []).map((r) => { try { return JSON.parse(r.obj); } catch { return null; } }).filter(Boolean);

// Leitura ENXUTA do histórico: o json_extract roda no SQLite (CPU do D1), não
// no isolate — o ciclo deixa de pagar JSON.parse de milhares de blobs a cada
// 2 min (foi o que estourou o limite de CPU do Worker em 15/08/2026 e matou a
// coleta em silêncio). Campos: measureRates (t, yourPrice, yourUnitsAhead).
// O FILTRO `yourPrice IS NOT NULL` é parte da defesa: measureRates descarta
// essas linhas de qualquer jeito (só mede quando VOCÊ está no livro), e
// trazê-las custava dezenas de ms de CPU no isolate nos ticks de recálculo —
// em modo repondo estoque, 100% das linhas eram lixo (apagão nº 4, 18/08).
export async function queryHistorySlim(db, server, side, sinceMs) {
  const res = await db.prepare(
    "SELECT json_extract(obj,'$.t') AS t, json_extract(obj,'$.mVol') AS mVol, " +
    "json_extract(obj,'$.yourPrice') AS yourPrice, json_extract(obj,'$.yourUnitsAhead') AS yourUnitsAhead, " +
    "json_extract(obj,'$.restocking') AS restocking " +
    'FROM history WHERE server = ? AND side = ? AND t >= ? ' +
    "AND json_extract(obj,'$.yourPrice') IS NOT NULL ORDER BY t ASC")
    .bind(server, side, sinceMs).all();
  return res.results || [];
}

// Histórico completo como TEXTO JSON pronto (rota /api/history): os obj já são
// JSON válidos — concatenar é O(n) sem parse/stringify no worker.
export async function queryHistoryRawJson(db, server, side, sinceMs) {
  const res = await db.prepare('SELECT obj FROM history WHERE server = ? AND side = ? AND t >= ? ORDER BY t ASC')
    .bind(server, side, sinceMs).all();
  return '[' + (res.results || []).map((r) => r.obj).join(',') + ']';
}

export async function queryNewsRawJson(db, category, limit) {
  const res = category
    ? await db.prepare('SELECT obj FROM news WHERE category = ? ORDER BY t DESC LIMIT ?').bind(category, limit).all()
    : await db.prepare('SELECT obj FROM news ORDER BY t DESC LIMIT ?').bind(limit).all();
  return '[' + (res.results || []).map((r) => r.obj).join(',') + ']';
}

export async function querySales(db, limit) {
  const res = await db.prepare('SELECT obj FROM sales ORDER BY t DESC LIMIT ?').bind(limit || 10000).all();
  return parseRows(res);
}

// Totais de vendas agregados NO D1 (sales nunca rotaciona — parsear a tabela
// inteira no worker cresceria para sempre; o SUM roda no SQLite). Espelha a
// semântica do briefing: pendente fora dos totais; confirmado = !pending.
export async function salesTotals(db) {
  const day = Date.now() - 864e5, week = Date.now() - 7 * 864e5;
  const r = await db.prepare(
    `SELECT COUNT(*) AS n,
       SUM(CASE WHEN (p IS NULL OR p = 0) AND t >= ?1 THEN u ELSE 0 END) AS u24,
       SUM(CASE WHEN (p IS NULL OR p = 0) AND t >= ?1 THEN u * pr ELSE 0 END) AS z24,
       SUM(CASE WHEN (p IS NULL OR p = 0) AND t >= ?2 THEN u ELSE 0 END) AS u7,
       SUM(CASE WHEN (p IS NULL OR p = 0) AND t >= ?2 THEN u * pr ELSE 0 END) AS z7,
       SUM(CASE WHEN (p IS NULL OR p = 0) THEN u ELSE 0 END) AS uAll,
       SUM(CASE WHEN (p IS NULL OR p = 0) THEN u * pr ELSE 0 END) AS zAll,
       SUM(CASE WHEN p = 1 THEN u ELSE 0 END) AS uPend
     FROM (SELECT t, json_extract(obj,'$.pending') AS p,
                  COALESCE(json_extract(obj,'$.units'), 0) AS u,
                  COALESCE(json_extract(obj,'$.price'), 0) AS pr FROM sales)`)
    .bind(day, week).first();
  return {
    n: r.n || 0,
    t24: { u: r.u24 || 0, z: r.z24 || 0 }, t7: { u: r.u7 || 0, z: r.z7 || 0 },
    tAll: { u: r.uAll || 0, z: r.zAll || 0 }, pend: { u: r.uPend || 0, z: 0 },
  };
}

// confirmação do dono para venda pendente (sumiço total): localizar pelo id
// embutido no obj e corrigir a linha — ÚNICA mutação permitida em sales.
export async function findSaleByJsonId(db, id) {
  const res = await db.prepare('SELECT rowid AS rid, obj FROM sales WHERE obj LIKE ? ORDER BY t DESC LIMIT 1')
    .bind(`%"id":"${id}"%`).all();
  const row = (res.results || [])[0];
  if (!row) return null;
  try { return { rid: row.rid, rec: JSON.parse(row.obj) }; } catch { return null; }
}
export function updateSaleStmt(db, rid, rec) {
  return db.prepare('UPDATE sales SET obj = ? WHERE rowid = ?').bind(JSON.stringify(rec), rid);
}

// rotação (sales fica de fora de propósito: registro de receita não expira)
export async function rotate(db, maxDays) {
  const cutoff = Date.now() - maxDays * 864e5;
  await db.batch([
    db.prepare('DELETE FROM history WHERE t < ?').bind(cutoff),
    db.prepare('DELETE FROM events WHERE t < ?').bind(cutoff),
    db.prepare('DELETE FROM news WHERE t < ?').bind(cutoff),
  ]);
}
