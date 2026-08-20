// Backfill — semeia `flow:<servidor>` (chegadas e vida das listagens)
// com o que a tabela `events` já guarda.
//
// Porquê: o rastreio de fluxo é incremental (ssi novo = chegada, ssi que some =
// morte) e, sozinho, levaria ~um dia para juntar amostra. Mas o tracker já
// gravou `listed`/`delisted`/`listing_gone_seller_active` desde o primeiro ciclo —
// dá para nascer com a medição pronta em vez de com um "calibrando".
//
// Uso (a partir da raiz do repo):
//   node scripts/backfill-flow.mjs            # gera scripts/.backfill-flow.sql
//   npx wrangler d1 execute <seu-banco> --remote --file scripts/.backfill-flow.sql
//
// Idempotente: reescreve a chave inteira a partir dos eventos. Pode rodar
// antes ou depois do deploy — o brain só ADICIONA ao que encontrar, e a
// primeira leitura com `open` cheio não conta chegada fantasma.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { d1, sqlQuote } from './d1.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, '.backfill-flow.sql');
const WINDOW_MS = 36 * 3600e3;   // = FLOW_WINDOW_MS do engine
const MAX_DONE = 150;            // = FLOW_MAX_DONE
const MAX_LIFE_MIN = 360;        // = FLOW_MAX_LIFE_MS
const q = sqlQuote;


const since = Date.now() - 3 * WINDOW_MS; // folga: uma listagem pode nascer antes da janela e morrer dentro
const evs = d1(
  "SELECT json_extract(obj,'$.t') t, type, json_extract(obj,'$.server') server, json_extract(obj,'$.side') side, " +
  "json_extract(obj,'$.ssi') ssi, json_extract(obj,'$.price') price, json_extract(obj,'$.qty') qty " +
  `FROM events WHERE t >= ${since} AND type IN ('listed','delisted','listing_gone_seller_active') ORDER BY t ASC`);

// nascimento = 1º `listed` do ssi; morte = 1ª saída posterior. Sem morte, a
// listagem entra como VIVA (`open`) — é chegada contada, vida ainda não.
const born = new Map();
const died = new Map();
for (const e of evs) {
  if (!e.ssi) continue;
  const k = e.server + '|' + e.side + '|' + e.ssi;
  if (e.type === 'listed') { if (!born.has(k)) born.set(k, e); continue; }
  if (!died.has(k)) died.set(k, e.t);
}

const flows = {};   // servidor -> { LADO: {open, done, upd} }
const now = Date.now();
for (const [k, b] of born) {
  const [server, side, ssi] = k.split('|');
  const f = (flows[server] = flows[server] || {});
  const s = (f[side] = f[side] || { open: {}, done: [], upd: now });
  const end = died.get(k);
  if (end == null) { s.open[ssi] = { t: b.t, p: b.price, q: b.qty }; continue; }
  const life = Math.round((end - b.t) / 60000);
  if (life < 1 || life > MAX_LIFE_MIN) continue;   // lacuna de coleta não é vida
  s.done.push({ t: b.t, p: b.price, q: b.qty, l: life });
}
const lines = [];
for (const [server, sides] of Object.entries(flows)) {
  for (const s of Object.values(sides)) {
    s.done.sort((a, b) => a.t - b.t);
    s.done = s.done.filter((d) => d.t >= now - WINDOW_MS).slice(-MAX_DONE);
    // listagens "vivas" velhas demais são fantasmas de coleta antiga: fora
    for (const [ssi, r] of Object.entries(s.open)) if (now - r.t > MAX_LIFE_MIN * 60e3) delete s.open[ssi];
  }
  const val = JSON.stringify(sides);
  lines.push(`INSERT INTO kv (key, value) VALUES ('flow:${server}', ${q(val)}) ON CONFLICT(key) DO UPDATE SET value = excluded.value;`);
  for (const [side, s] of Object.entries(sides)) {
    const lifes = s.done.map((d) => d.l).sort((a, b) => a - b);
    console.log(`${server}/${side}: ${s.done.length} vidas medidas (mediana ${lifes.length ? lifes[Math.floor(lifes.length / 2)] : '—'} min), ${Object.keys(s.open).length} vivas, ${(val.length / 1024).toFixed(1)}KB`);
  }
}
if (!lines.length) { console.log('nenhum evento de listagem na janela — nada a semear'); process.exit(0); }
fs.writeFileSync(OUT, lines.join('\n') + '\n');
console.log(`\nSQL em ${OUT} — aplique com:\n  npx wrangler d1 execute <seu-banco> --remote --file scripts/.backfill-flow.sql`);
