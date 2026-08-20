// Gera SQL de migração dos dados LOCAIS (data/) para o D1 da nuvem.
// Uso:  node scripts/migrate-local-to-d1.mjs > scripts/.migrate.sql
//       npx wrangler d1 execute <seu-banco> --remote --file scripts/.migrate.sql
// Idempotente-ish: kv usa upsert; tabelas de série são INSERT puro — rode a
// migração UMA vez, num banco recém-criado.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data');
const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const lines = [];

function jsonl(file) {
  const p = path.join(DATA, file);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((ln) => {
    try { return JSON.parse(ln); } catch { return null; }
  }).filter(Boolean);
}

for (const r of jsonl('history.jsonl')) {
  lines.push(`INSERT INTO history (t, server, side, obj) VALUES (${r.t}, ${q(r.server)}, ${q(r.side)}, ${q(JSON.stringify(r))});`);
}
for (const r of jsonl('market-events.jsonl')) {
  lines.push(`INSERT INTO events (t, type, obj) VALUES (${r.t}, ${q(r.type || '')}, ${q(JSON.stringify(r))});`);
}
for (const r of jsonl('news.jsonl')) {
  lines.push(`INSERT INTO news (t, category, obj) VALUES (${r.t}, ${q(r.category || '')}, ${q(JSON.stringify(r))});`);
}
for (const r of jsonl('sales.jsonl')) {
  lines.push(`INSERT INTO sales (t, obj) VALUES (${r.t}, ${q(JSON.stringify(r))});`);
}
const upsert = (key, obj) => lines.push(
  `INSERT INTO kv (key, value) VALUES (${q(key)}, ${q(JSON.stringify(obj))}) ON CONFLICT(key) DO UPDATE SET value = excluded.value;`);

try { upsert('state', JSON.parse(fs.readFileSync(path.join(DATA, 'latest.json'), 'utf8'))); } catch {}
try { upsert('intel', JSON.parse(fs.readFileSync(path.join(DATA, 'competitors.json'), 'utf8'))); } catch {}

process.stdout.write(lines.join('\n') + '\n');
console.error(`migração: ${lines.length} statements gerados`);
