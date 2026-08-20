// Teste de COSTURA do Worker: exercita os handlers reais (fetch) com um D1
// simulado em memória. Existe por causa do bug do botão 📦 (16/08... 15/08):
// o POST gravava numa chave própria e o GET /api/state servia o blob velho —
// cada metade estava "certa" e a costura mentia. Este teste falharia naquele
// código. Rode: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../cloud/src/index.mjs';

// ---------- D1 stub mínimo (apenas os statements usados nas rotas testadas) ----------
function makeDb() {
  const kv = new Map();
  const news = [];
  const exec = (sql, args) => {
    if (sql.startsWith('SELECT value FROM kv')) {
      const v = kv.get(args[0]);
      return { first: v != null ? { value: v } : null, all: [] };
    }
    if (sql.startsWith('INSERT INTO kv')) { kv.set(args[0], args[1]); return { first: null, all: [] }; }
    if (sql.startsWith('INSERT INTO news')) { news.push({ t: args[0], category: args[1], obj: args[2] }); return { first: null, all: [] }; }
    if (sql.startsWith('SELECT obj FROM news')) {
      const rows = [...news].sort((a, b) => b.t - a.t).slice(0, args[args.length - 1]).map((n) => ({ obj: n.obj }));
      return { first: rows[0] || null, all: rows };
    }
    if (sql.includes("json_extract(value,'$.updatedAt')")) {
      const raw = kv.get('state');
      let u = null; try { u = raw ? JSON.parse(raw).updatedAt : null; } catch {}
      return { first: { u }, all: [] };
    }
    throw new Error('D1 stub: statement não suportado no teste: ' + sql.slice(0, 60));
  };
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async first() { return exec(sql, args).first; },
            async all() { return { results: exec(sql, args).all }; },
            async run() { exec(sql, args); return {}; },
          };
        },
        // kvGet sem bind não existe no código; first direto usado pelo watchdog
        async first() { return exec(sql, []).first; },
      };
    },
    async batch(stmts) { for (const s of stmts) await s.run(); return []; },
    _kv: kv, _news: news,
  };
  return db;
}

const CONFIG_JSON = JSON.stringify({
  itemId: 985, itemName: 'Elunium', searchWord: 'Elunium',
  shopNameMatch: 'MINHA LOJA', servers: ['FREYA'], primarySide: 'VENDA', period: 'ALL',
  timeZone: 'America/Sao_Paulo',
});
const makeEnv = (db) => ({ DB: db, CONFIG_JSON }); // sem DASH_TOKEN: rotas abertas
const ctx = { waitUntil() {} };

// ---------- O BUG DO BOTÃO, como teste permanente ----------
test('toggle do modo repondo reflete IMEDIATAMENTE no /api/state (não espera ciclo)', async () => {
  const db = makeDb();
  // blob de estado do último ciclo, com o modo DESLIGADO lá dentro (stale)
  db._kv.set('state', JSON.stringify({ updatedAt: '2026-08-15T18:00:00Z', servers: {}, restockMode: { on: false } }));

  const post = await worker.fetch(new Request('https://x/api/restock-mode', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: true }),
  }), makeEnv(db), ctx);
  assert.equal(post.status, 200);
  const pj = await post.json();
  assert.equal(pj.restockMode.on, true);

  // SEM rodar ciclo nenhum: o estado servido já precisa dizer a verdade
  const get = await worker.fetch(new Request('https://x/api/state'), makeEnv(db), ctx);
  const state = await get.json();
  assert.equal(state.restockMode && state.restockMode.on, true,
    'REGRESSÃO DO BOTÃO MORTO: /api/state serviu o blob velho por cima do toggle');
  assert.equal(state.updatedAt, '2026-08-15T18:00:00Z', 'o resto do blob continua o do ciclo');
});

test('toggle idempotente não duplica notícia; liga/desliga geram feed', async () => {
  const db = makeDb();
  db._kv.set('state', JSON.stringify({ updatedAt: null, servers: {} }));
  const P = (on) => worker.fetch(new Request('https://x/api/restock-mode', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on }),
  }), makeEnv(db), ctx);
  await P(true); await P(true); await P(false);
  assert.equal(db._news.length, 2, '1 notícia por transição real (on, off) — idempotente não gera');
});

test('/api/state sem estado ainda devolve o shape default', async () => {
  const db = makeDb();
  const get = await worker.fetch(new Request('https://x/api/state'), makeEnv(db), ctx);
  const state = await get.json();
  assert.deepEqual(Object.keys(state).sort(), ['servers', 'updatedAt'].sort());
});

test('rota não-API sem auth configurada cai nos assets (login só com DASH_TOKEN)', async () => {
  const db = makeDb();
  let assetCalled = false;
  const env = { ...makeEnv(db), ASSETS: { fetch: async () => { assetCalled = true; return new Response('asset'); } } };
  const r = await worker.fetch(new Request('https://x/qualquer'), env, ctx);
  assert.equal(await r.text(), 'asset');
  assert.ok(assetCalled);
});
