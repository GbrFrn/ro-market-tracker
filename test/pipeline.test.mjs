// Testes do PIPELINE de nuvem separado em workers (pós-apagões de CPU
// 15-16/08/2026): coletor (collect.mjs) → snap → brain (analyze.mjs), mais o
// watchdog independente. Cada teste é uma garantia de resiliência:
//   - coletor com TODAS as fontes fora ⇒ ainda completa, carrega o snap
//     anterior e atualiza o heartbeat (a coleta "viva" nunca vira alerta falso);
//   - coletor com só o espelho no ar ⇒ history + snap completos (pipeline
//     positivo sem depender do site oficial);
//   - brain consome snap e detecta venda SUA (o contrato coletor→brain);
//   - brain sem snap novo ⇒ não reprocessa, mas toca o heartbeat próprio
//     (coletor morto não pode virar alerta falso de análise morta);
//   - brain degradado ⇒ nem lê o intel (o parse do blob foi o apagão de 16/08);
//   - teto estrutural do intel (7d / 150 vendedores);
//   - watchdog distingue coleta parada × análise parada × D1 fora.
// Rode: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import E from '../lib/engine.js';
import { collectSnapshot } from '../cloud/src/collect.mjs';
import { analyzeCycle } from '../cloud/src/analyze.mjs';
import watchdogWorker from '../cloud/src/watchdog-worker.mjs';
import { volHoursAdd, volHoursView, VOL_HOURS_DAYS } from '../cloud/src/common.mjs';

// ---------- D1 stub com kv + tabelas append-only ----------
function makeDb() {
  const kv = new Map();
  const tables = { history: [], events: [], news: [], sales: [] };
  const exec = (sql, args) => {
    if (sql.startsWith('INSERT INTO kv')) { for (let i = 0; i + 1 < args.length; i += 2) kv.set(args[i], args[i + 1]); return []; }
    if (sql.startsWith('SELECT key, value FROM kv')) {
      return args.filter((k) => kv.has(k)).map((k) => ({ key: k, value: kv.get(k) }));
    }
    if (sql.startsWith("SELECT key, json_extract(value,'$.lastSeen')")) {
      const pref = String(args[0]).replace('%', '');
      return [...kv.entries()].filter(([k]) => k.startsWith(pref))
        .map(([k, v]) => { let ls = 0; try { ls = JSON.parse(v).lastSeen || 0; } catch {} return { key: k, lastSeen: ls }; });
    }
    if (sql.startsWith('DELETE FROM kv WHERE key IN')) { for (const k of args) kv.delete(k); return []; }
    if (sql.startsWith('SELECT MAX(t) AS t FROM history')) {
      return [{ t: tables.history.length ? Math.max(...tables.history.map((h) => h.t)) : null }];
    }
    if (sql.startsWith('SELECT value FROM kv')) {
      const m = sql.match(/key = '([^']+)'/);
      const key = m ? m[1] : args[0];
      const v = kv.get(key);
      return v != null ? [{ value: v }] : [];
    }
    if (sql.includes("json_extract(value,'$.updatedAt')")) {
      const raw = kv.get('state');
      let u = null; try { u = raw ? JSON.parse(raw).updatedAt : null; } catch {}
      return [{ u }];
    }
    if (sql.startsWith('INSERT INTO history')) { tables.history.push({ t: args[0], server: args[1], side: args[2], obj: args[3] }); return []; }
    if (sql.startsWith('INSERT INTO events')) { for (let i = 0; i + 2 < args.length; i += 3) tables.events.push({ t: args[i], type: args[i + 1], obj: args[i + 2] }); return []; }
    if (sql.startsWith('INSERT INTO news')) { for (let i = 0; i + 2 < args.length; i += 3) tables.news.push({ t: args[i], category: args[i + 1], obj: args[i + 2] }); return []; }
    if (sql.startsWith('INSERT INTO sales')) { tables.sales.push({ t: args[0], obj: args[1] }); return []; }
    if (sql.startsWith('SELECT obj FROM news WHERE t >')) {
      return tables.news.filter((n) => n.t > args[0]).sort((a, b) => a.t - b.t).slice(0, 50).map((n) => ({ obj: n.obj }));
    }
    if (sql.includes('FROM history WHERE server')) {
      return tables.history.filter((h) => h.server === args[0] && h.side === args[1] && h.t >= args[2])
        .sort((a, b) => a.t - b.t)
        .map((h) => { const o = JSON.parse(h.obj); return { t: o.t, mVol: o.mVol ?? null, yourPrice: o.yourPrice ?? null, yourUnitsAhead: o.yourUnitsAhead ?? null, restocking: o.restocking ?? null }; });
    }
    if (sql.startsWith('SELECT obj FROM sales')) {
      return [...tables.sales].sort((a, b) => b.t - a.t).slice(0, args[0] || 10000).map((s) => ({ obj: s.obj }));
    }
    if (sql.startsWith('DELETE FROM')) return [];
    throw new Error('D1 stub: statement não suportado: ' + sql.slice(0, 70));
  };
  const mkStmt = (sql, args = []) => ({
    sql, args,
    bind(...a) { return mkStmt(sql, a); },
    async first() { return exec(sql, args)[0] || null; },
    async all() { return { results: exec(sql, args) }; },
    async run() { exec(sql, args); return {}; },
  });
  return {
    prepare: (sql) => mkStmt(sql),
    async batch(stmts) { return stmts.map((s) => ({ results: exec(s.sql, s.args) })); },
    _kv: kv, _t: tables,
    kvGetJson(key) { const v = kv.get(key); return v != null ? JSON.parse(v) : null; },
    kvSetJson(key, obj) { kv.set(key, JSON.stringify(obj)); },
  };
}

const CFG = {
  itemId: 985, itemName: 'Elunium', searchWord: 'Elunium',
  shopNameMatch: 'MINHA LOJA', servers: ['FREYA'], primarySide: 'VENDA', period: 'ALL',
  deepBook: true, requestGapMs: 0, paramercadoRefreshMin: 5, fetchTimeoutMs: 1000,
  timeZone: 'America/Sao_Paulo', ratesRefreshMin: 30, dailySeriesRefreshMin: 30,
  alertMinUnitsDelta: 20, slowDaysThreshold: 7, userAgent: 'test', historyMaxDays: 30,
};
const makeEnv = (db, extra) => ({ DB: db, CONFIG_JSON: JSON.stringify(CFG), ...(extra || {}) });

const SERIES = [
  { date: '2026-08-16', min: 22000, max: 26000, avg: 24000, vol: 900 },   // dia corrente (parcial)
  { date: '2026-08-15', min: 22000, max: 26000, avg: 24000, vol: 2200 },
  { date: '2026-08-14', min: 21000, max: 25000, avg: 23500, vol: 2100 },
];
// cooldown em TODAS as fontes: politeFetch falha na hora, sem sleeps de retry
const ALL_SOURCES_DOWN = [
  { key: 'ro.gnjoylatam.com:geral', until: Date.now() + 3600e3, streak: 1 },
  { key: 'ro.gnjoylatam.com:trading', until: Date.now() + 3600e3, streak: 1 },
  { key: 'www.paramercado.com.br:geral', until: Date.now() + 3600e3, streak: 1 },
];
const GNJOY_DOWN = ALL_SOURCES_DOWN.slice(0, 2);

function seedPrevSnap(db, { withBook } = {}) {
  const list = [
    { ssi: 'C1', store: 'LOJA RIVAL', price: 22900, qty: 300, seller: 'RIVAL', map: 1, mine: false },
    { ssi: 'M1', store: 'MINHA LOJA', price: 23000, qty: 100, seller: 'EU', map: 1, mine: true },
  ];
  const pos = E.computePositioning(list, true, null, { perDay: 2000, basis: 'modal' }, { shopNameMatch: 'MINHA LOJA' }, null);
  db.kvSetJson('snap', {
    t: Date.now() - 120e3,
    servers: {
      FREYA: {
        svrId: 3, series: SERIES, seriesUpdatedAt: Date.now() - 60e3,
        market: { min: 21000, max: 26000, avg: 24000, vol: null, synthetic: true },
        dailyRate: 2150, rateBasis: 'modal',
        books: withBook ? {
          VENDA: { totalCount: 2, truncated: false, source: 'paramercado', dataTs: Date.now() - 600e3, fetchedAt: Date.now() - 120e3, storeType: 'BUY', youMovedAt: null, pos },
        } : {},
      },
    },
    para: [], paramercado: null, cooldowns: [], active: [],
  });
}

// ---------- coletor ----------
test('coletor com TODAS as fontes fora: completa, carrega snap anterior e atualiza beat', async () => {
  const db = makeDb();
  seedPrevSnap(db, { withBook: true });
  db.kvSetJson('cooldowns', ALL_SOURCES_DOWN);
  globalThis.fetch = async () => { throw new Error('offline'); };
  const r = await collectSnapshot(makeEnv(db));
  assert.equal(r, 'ok');
  const snap = db.kvGetJson('snap');
  assert.ok(snap.t > Date.now() - 5000, 'snap.t avançou');
  assert.equal(db.kvGetJson('beat'), snap.t, 'heartbeat = snap novo');
  assert.ok(snap.servers.FREYA.books.VENDA, 'livro anterior carregado adiante');
  assert.equal(db._t.history.length, 0, 'sem linha de history (nada novo — dataTs monotônico)');
  assert.equal(db.kvGetJson('lock'), 0, 'lock liberado no finally');
});

test('coletor com oficial fora e espelho no ar: history + snap completos', async () => {
  const db = makeDb();
  seedPrevSnap(db, { withBook: false });
  db.kvSetJson('cooldowns', GNJOY_DOWN);
  const paraResponse = {
    total: 2, last_scan: new Date(Date.now() - 60e3).toISOString(),
    items: [
      { itemId: 985, ssi: 'C1', storeName: 'LOJA RIVAL', itemPrice: 22900, itemCnt: 280, itemSellerCharName: 'RIVAL', mapId: 1 },
      { itemId: 985, ssi: 'M1', storeName: 'MINHA LOJA', itemPrice: 23000, itemCnt: 100, itemSellerCharName: 'EU', mapId: 1 },
    ],
  };
  globalThis.fetch = async (url) => {
    if (String(url).includes('paramercado')) return new Response(JSON.stringify(paraResponse), { status: 200, headers: { 'Content-Type': 'application/json' } });
    throw new Error('oficial offline');
  };
  const r = await collectSnapshot(makeEnv(db));
  assert.equal(r, 'ok');
  const snap = db.kvGetJson('snap');
  const venda = snap.servers.FREYA.books.VENDA;
  assert.ok(venda && venda.pos, 'livro VENDA no snap com posicionamento');
  assert.equal(venda.source, 'paramercado');
  assert.equal(venda.pos.you.price, 23000, 'sua loja identificada');
  const histVenda = db._t.history.filter((h) => h.side === 'VENDA');
  assert.equal(histVenda.length, 1, 'linha de history do lado com livro novo');
  const row = JSON.parse(histVenda[0].obj);
  assert.equal(row.yourPrice, 23000);
  assert.equal(row.mAvg, 24000, 'mercado sintético da série no history');
});

// ---------- coletor em FATIAS (10ms de CPU free por invocação) ----------
// Fixtures RSC: payload flight do Next com o marcador que o extractProps caça.
const rsc = (props) => '0:["$L2a",null,' + JSON.stringify(props) + ']';
const tradeRow = (ssi, store, price, qty, seller) => ({ itemId: 985, ssi, storeName: store, itemPrice: price, itemCnt: qty, itemSellerCharName: seller || 'X', mapId: 1 });
const MARKET_PROPS = { list: [{ itemId: 985, minItemPrice: 21000, maxItemPrice: 26000, avgItemPrice: 24000, totalItemCnt: 65000, svrId: 3 }] };

// mock do site oficial: responde market/série/trading e registra cada chamada
function gnjoyMock(calls, tradingBySort) {
  return async (url, init) => {
    const u = String(url);
    const method = (init && init.method) || 'GET';
    const sort = u.includes('/trading') ? new URL(u).searchParams.get('sortType') : null;
    calls.push({ u, method, sort, storeType: u.includes('/trading') ? new URL(u).searchParams.get('storeType') : null });
    if (u.includes('/market-price') && method === 'POST') return new Response('{"priceDetailDayList":' + JSON.stringify(SERIES.map((d) => ({ nowDate: d.date, minItemPrice: d.min, maxItemPrice: d.max, avgItemPrice: d.avg, itemCnt: d.vol }))) + '}', { status: 200 });
    if (u.includes('/market-price')) return new Response(rsc(MARKET_PROPS), { status: 200 });
    if (u.includes('/trading')) {
      const props = tradingBySort && tradingBySort[sort];
      if (!props) throw new Error('sort sem fixture: ' + sort);
      return new Response(rsc(props), { status: 200 });
    }
    throw new Error('URL inesperada no mock: ' + u);
  };
}

test('fatia VENDA: só a frente do livro; mercado e série intocados; beat avança', async () => {
  const db = makeDb();
  seedPrevSnap(db, { withBook: true });
  const snap0 = db.kvGetJson('snap');
  snap0.servers.FREYA.seriesUpdatedAt = Date.now() - 3600e3; // série VENCIDA — e mesmo assim a fatia não deve buscá-la
  db.kvSetJson('snap', snap0);
  const calls = [];
  globalThis.fetch = gnjoyMock(calls, {
    LOW_PRICE: { list: [tradeRow('C1', 'LOJA RIVAL', 22900, 280), tradeRow('M1', 'MINHA LOJA', 23000, 100, 'EU')], totalCount: 2 },
  });
  const r = await collectSnapshot(makeEnv(db), { slice: 'VENDA' });
  assert.equal(r, 'ok');
  assert.deepEqual(calls.map((c) => `${c.method}:${c.storeType || 'market'}:${c.sort || '-'}`), ['GET:BUY:LOW_PRICE'], 'UM fetch: a crítica do VENDA — sem mercado nem série');
  const snap = db.kvGetJson('snap');
  assert.equal(snap.servers.FREYA.books.VENDA.pos.you.price, 23000, 'posicionamento da frente fresca');
  assert.equal(snap.servers.FREYA.market.avg, 24000, 'mercado do snap anterior preservado');
  assert.equal(db.kvGetJson('beat'), snap.t, 'beat = fatia VENDA');
  assert.equal(db.kvGetJson('beatB'), null, 'beatB não é da fatia VENDA');
  const hist = db._t.history.map((h) => ({ side: h.side, mAvg: JSON.parse(h.obj).mAvg }));
  assert.deepEqual(hist, [{ side: 'VENDA', mAvg: 24000 }], 'linha VENDA com o último mercado conhecido');
});

test('fatia MARKET: só o agregado; livros/série intocados; beatB avança e beat não', async () => {
  const db = makeDb();
  seedPrevSnap(db, { withBook: true });
  db.kvSetJson('beat', 12345);
  const calls = [];
  globalThis.fetch = gnjoyMock(calls, {});
  const r = await collectSnapshot(makeEnv(db), { slice: 'MARKET' });
  assert.equal(r, 'ok');
  assert.deepEqual(calls.map((c) => `${c.method}:${c.storeType || 'market'}`), ['GET:market'], 'UM fetch: só o market-price');
  const snap = db.kvGetJson('snap');
  assert.equal(snap.servers.FREYA.market.vol, 65000, 'agregado atualizado (mVol fresco p/ Δ de vendas)');
  assert.equal(snap.servers.FREYA.books.VENDA.pos.you.price, 23000, 'livro VENDA carregado adiante');
  assert.equal(db.kvGetJson('beat'), 12345, 'beat intocado (é da fatia VENDA)');
  assert.equal(db.kvGetJson('beatB'), snap.t, 'beatB = fatia secundária');
  assert.equal(db._t.history.length, 0, 'sem linha de history (livro não coletado)');
});

test('fatia AUX com série vencida: SÓ a série roda (uma ação por invocação)', async () => {
  const db = makeDb();
  seedPrevSnap(db, { withBook: true });
  const snap0 = db.kvGetJson('snap');
  snap0.servers.FREYA.seriesUpdatedAt = Date.now() - 3600e3; // vencida ⇒ prioridade da fatia
  db.kvSetJson('snap', snap0);
  const calls = [];
  globalThis.fetch = gnjoyMock(calls, {});
  const r = await collectSnapshot(makeEnv(db), { slice: 'AUX' });
  assert.equal(r, 'ok');
  assert.deepEqual(calls.map((c) => c.method), ['POST'], 'UM fetch: só a série');
  const snap = db.kvGetJson('snap');
  assert.ok(snap.servers.FREYA.seriesUpdatedAt > Date.now() - 5000, 'série renovada');
  assert.equal(snap.servers.FREYA.books.VENDA.pos.you.price, 23000, 'livro VENDA carregado adiante');
  assert.equal(db.kvGetJson('beatB'), snap.t, 'beatB = fatia secundária');
});

// v1.14.0: sem lado COMPRA, a fatia AUX sem série nem cauda pendente não tem
// o que fazer — e ficar quieta É a economia (um fetch gnjoy a menos a cada
// 4 min, metade das linhas de history, meio loop nos dois runtimes).
test('fatia AUX sem pendência: NENHUM fetch (o livro COMPRA não existe mais)', async () => {
  const db = makeDb();
  seedPrevSnap(db, { withBook: true });
  const calls = [];
  globalThis.fetch = gnjoyMock(calls, {});
  const r = await collectSnapshot(makeEnv(db), { slice: 'AUX' });
  assert.equal(r, 'ok');
  assert.deepEqual(calls, [], 'nada a buscar: série fresca e cauda em dia');
  assert.deepEqual(db._t.history.map((h) => h.side), [], 'e nenhuma linha de history de COMPRA');
  assert.equal(db.kvGetJson('beatB'), db.kvGetJson('snap').t, 'mas o heartbeat secundário avança');
});

test('ordenações adaptativas: página incompleta ⇒ livro inteiro visto, 2ª ordenação pulada', async () => {
  const db = makeDb();
  seedPrevSnap(db, { withBook: false });
  const calls = [];
  globalThis.fetch = gnjoyMock(calls, {
    LOW_PRICE: { list: [tradeRow('C1', 'LOJA RIVAL', 22900, 280)], totalCount: 1 },
    HIGH_PRICE: { list: [tradeRow('C1', 'LOJA RIVAL', 22900, 280)], totalCount: 1 },
  });
  const r = await collectSnapshot(makeEnv(db)); // ciclo COMPLETO (deepBook: true)
  assert.equal(r, 'ok');
  const sorts = calls.filter((c) => c.sort).map((c) => `${c.storeType}:${c.sort}`);
  assert.deepEqual(sorts, ['BUY:LOW_PRICE'], 'crítica primeiro e NENHUMA 2ª ordenação (página <20 cobre o livro)');
  assert.equal(db.kvGetJson('snap').servers.FREYA.books.VENDA.covered, true);
});

test('fatia AUX com cauda pendente: renova tailRows da VENDA sem tocar o livro', async () => {
  const db = makeDb();
  seedPrevSnap(db, { withBook: true });
  const snap0 = db.kvGetJson('snap');
  snap0.servers.FREYA.books.VENDA.covered = false; // livro >1 página ⇒ cauda existe
  snap0.servers.FREYA.books.VENDA.source = 'oficial';
  const vendaDataTs0 = snap0.servers.FREYA.books.VENDA.dataTs;
  db.kvSetJson('snap', snap0);
  const calls = [];
  globalThis.fetch = gnjoyMock(calls, {
    HIGH_PRICE: { list: [tradeRow('T1', 'CARO', 90000, 50), tradeRow('T2', 'MINHA LOJA', 95000, 10, 'EU')], totalCount: 30 },
  });
  const r = await collectSnapshot(makeEnv(db), { slice: 'AUX' });
  assert.equal(r, 'ok');
  assert.deepEqual(calls.map((c) => `${c.method}:${c.storeType}:${c.sort}`), ['GET:BUY:HIGH_PRICE'], 'UM fetch: a cauda da VENDA');
  const venda = db.kvGetJson('snap').servers.FREYA.books.VENDA;
  assert.equal(venda.dataTs, vendaDataTs0, 'livro VENDA em si intocado');
  assert.deepEqual(venda.tailRows.rows.map((x) => x.ssi), ['T1'], 'cauda gravada sem linhas mine');
});

test('fatia VENDA com página cheia: cauda do tick anterior fundida (sem linhas mine)', async () => {
  const db = makeDb();
  seedPrevSnap(db, { withBook: true });
  const snap0 = db.kvGetJson('snap');
  // cauda conhecida: 2 ofertas caras (uma MINHA, que não pode ser carregada)
  snap0.servers.FREYA.books.VENDA.tailRows = {
    at: Date.now() - 60e3,
    rows: [
      { ssi: 'T1', store: 'CARO', price: 90000, qty: 50, seller: 'T', map: 1, mine: false },
      { ssi: 'T2', store: 'MINHA LOJA', price: 95000, qty: 10, seller: 'EU', map: 1, mine: true },
    ],
  };
  db.kvSetJson('snap', snap0);
  // página cheia: 20 linhas ⇒ covered=false ⇒ cauda entra
  const page = Array.from({ length: 20 }, (_, i) => tradeRow('S' + i, i === 1 ? 'MINHA LOJA' : 'LOJA ' + i, 23000 + i * 10, 10, i === 1 ? 'EU' : 'X'));
  globalThis.fetch = gnjoyMock([], { LOW_PRICE: { list: page, totalCount: 35 } });
  const r = await collectSnapshot(makeEnv(db), { slice: 'VENDA' });
  assert.equal(r, 'ok');
  const venda = db.kvGetJson('snap').servers.FREYA.books.VENDA;
  assert.equal(venda.covered, false);
  const ssis = venda.pos.sorted.map((x) => x.ssi);
  assert.ok(ssis.includes('T1'), 'cauda de concorrente fundida');
  assert.ok(!ssis.includes('T2'), 'cauda MINHA não é carregada (fantasma enganaria o advice)');
  assert.equal(venda.pos.sorted.length, 21, '20 da frente + 1 da cauda');
  assert.ok(venda.tailRows, 'cauda conhecida segue adiante para os próximos ticks');
});

// ---------- brain ----------
test('brain consome snap novo: state atualizado e venda SUA detectada (queda 100→60)', async () => {
  const db = makeDb();
  // estado anterior: minha vitrine com 100 un.
  const prevList = [
    { ssi: 'C1', store: 'LOJA RIVAL', price: 22900, qty: 300, seller: 'RIVAL', map: 1, mine: false },
    { ssi: 'M1', store: 'MINHA LOJA', price: 23000, qty: 100, seller: 'EU', map: 1, mine: true },
  ];
  const prevPos = E.computePositioning(prevList, true, null, { perDay: 2000, basis: 'modal' }, { shopNameMatch: 'MINHA LOJA' }, null);
  db.kvSetJson('state', {
    updatedAt: new Date(Date.now() - 180e3).toISOString(), snapT: Date.now() - 240e3,
    servers: { FREYA: { VENDA: { dataTs: Date.now() - 600e3, source: 'paramercado', rows: prevPos.sorted, mine: prevPos.mine, you: prevPos.you, best: prevPos.best, bestComp: prevPos.bestComp, restocking: undefined } } },
    newsFeed: [], salesLog: [],
  });
  db.kvSetJson('lastCycleOk', Date.now() - 60e3); // saudável: modo normal
  db.kvSetJson('rates:FREYA', { VENDA: { at: Date.now(), measured: null, volHours: null }, COMPRA: { at: Date.now(), measured: null, volHours: null } });
  // snap novo: minha vitrine caiu para 60 un.
  const curList = [
    { ssi: 'C1', store: 'LOJA RIVAL', price: 22900, qty: 300, seller: 'RIVAL', map: 1, mine: false },
    { ssi: 'M1', store: 'MINHA LOJA', price: 23000, qty: 60, seller: 'EU', map: 1, mine: true },
  ];
  const curPos = E.computePositioning(curList, true, null, { perDay: 2000, basis: 'modal' }, { shopNameMatch: 'MINHA LOJA' }, null);
  db.kvSetJson('snap', {
    t: Date.now() - 30e3,
    servers: { FREYA: { svrId: 3, series: SERIES, seriesUpdatedAt: Date.now(), market: null, dailyRate: 2150, rateBasis: 'modal', books: {
      VENDA: { totalCount: 2, truncated: false, source: 'paramercado', dataTs: Date.now() - 60e3, fetchedAt: Date.now() - 30e3, storeType: 'BUY', youMovedAt: null, pos: curPos },
    } } },
    para: [], paramercado: null, cooldowns: [], active: [{ key: 'ro.gnjoylatam.com:trading', until: new Date(Date.now() + 60e3).toISOString() }],
  });
  const discordCalls = [];
  globalThis.fetch = async (url, init) => { discordCalls.push(String(url)); return new Response('ok', { status: 200 }); };
  const r = await analyzeCycle(makeEnv(db, { DISCORD_WEBHOOK: 'https://discord.test/hook' }));
  assert.equal(r, 'ok');
  const state = db.kvGetJson('state');
  assert.ok(Date.parse(state.updatedAt) > Date.now() - 5000, 'análise atualizada');
  assert.equal(state.salesLog.length, 1, 'venda detectada');
  assert.equal(state.salesLog[0].units, 40);
  assert.equal(state.salesLog[0].pending, undefined, 'queda parcial não é pendência');
  assert.equal(db._t.sales.length, 1, 'venda persistida na tabela');
  assert.ok(state.newsFeed.some((n) => n.category === 'venda'), 'notícia de venda no feed');
  assert.ok(discordCalls.some((u) => u.includes('discord.test')), 'notificação Discord disparada');
  assert.equal(state.collector.cooldowns.length, 1, 'cooldowns do coletor espelhados no state');
  assert.ok(db.kvGetJson('brainBeat') > Date.now() - 5000, 'heartbeat do brain');
});

test('brain sem snap novo: não reprocessa, mas toca o heartbeat próprio', async () => {
  const db = makeDb();
  const t0 = Date.now() - 300e3;
  db.kvSetJson('snap', { t: t0, servers: { FREYA: { books: {} } } });
  db.kvSetJson('state', { updatedAt: new Date(t0).toISOString(), snapT: t0, servers: {}, newsFeed: [], salesLog: [] });
  const r = await analyzeCycle(makeEnv(db));
  assert.equal(r, 'no-new-snap');
  assert.ok(db.kvGetJson('brainBeat') > Date.now() - 5000, 'brainBeat atualizado mesmo sem snap novo');
  assert.equal(db.kvGetJson('state').snapT, t0, 'state intocado');
});

test('brain degradado NÃO lê o intel e ainda completa', async () => {
  const db = makeDb();
  seedPrevSnap(db, { withBook: true });
  const snap = db.kvGetJson('snap'); snap.t = Date.now(); db.kvSetJson('snap', snap);
  db.kvSetJson('state', { updatedAt: null, snapT: 0, servers: { FREYA: { competitors: [{ store: 'CONGELADO' }] } }, newsFeed: [], salesLog: [] });
  db.kvSetJson('lastCycleOk', Date.now() - 20 * 60000); // >8 min sem análise ⇒ degradado
  db.kvSetJson('lastRotate', Date.now()); // rotação/poda fora do caminho deste teste
  let intelRead = false;
  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const st = origPrepare(sql); const ob = st.bind.bind(st);
    // `intel:pending` (1,7KB) viaja na leitura única do tick e não é problema;
    // o que matou a rede de segurança em 16/08 foi o ELENCO (246KB)
    st.bind = (...a) => { if (a.some((x) => typeof x === 'string' && x.startsWith('intel:s:'))) intelRead = true; return ob(...a); };
    return st;
  };
  db.kvSetJson('intel:s:RIVAL', { key: 'RIVAL', lastSeen: Date.now(), stores: {}, chars: {}, soldEvents: [], priceObs: [] });
  const r = await analyzeCycle(makeEnv(db));
  assert.equal(r, 'ok');
  assert.equal(intelRead, false, 'REGRESSÃO DO APAGÃO 16/08: degradado tocou o elenco do intel');
  const state = db.kvGetJson('state');
  assert.deepEqual(state.servers.FREYA.competitors, [{ store: 'CONGELADO' }], 'painel de concorrentes congelado, não apagado');
});

// REGRESSÃO DO APAGÃO Nº 4 (18/08/2026): o blob único de intel (246KB) era
// lido+reescrito a cada 2 min e sozinho passava do teto de 10ms — 44% dos
// ticks do brain morreram no dia. O custo do tick tem que ser função do LIVRO.
test('intel parcial: tick lê/escreve só o elenco do livro, não o elenco inteiro', async () => {
  const db = makeDb();
  seedPrevSnap(db, { withBook: true });
  const snap = db.kvGetJson('snap'); snap.t = Date.now();
  for (const b of Object.values(snap.servers.FREYA.books)) if (b) b.dataTs = Date.now();
  db.kvSetJson('snap', snap);
  db.kvSetJson('state', { updatedAt: null, snapT: 0, servers: {}, newsFeed: [], salesLog: [] });
  db.kvSetJson('lastCycleOk', Date.now() - 60e3);
  const mk = (k, extra) => ({ key: k, lastSeen: Date.now(), lastServer: 'FREYA', lastSide: 'VENDA', stores: { L: 1 }, chars: {}, soldEvents: [], priceObs: [], cyclesSeen: 1, estSold: 0, restocks: 0, disappearances: 0, reappearances: 0, undercuts: 0, ledCycles: 0, ...(extra || {}) });
  db.kvSetJson('intel:s:RIVAL', mk('RIVAL'));                       // está no livro
  db.kvSetJson('intel:s:AUSENTE', mk('AUSENTE', { estSold: 777 })); // fora do livro
  const touched = [];
  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const st = origPrepare(sql); const ob = st.bind.bind(st);
    st.bind = (...a) => { for (const x of a) if (typeof x === 'string' && x.startsWith('intel:s:')) touched.push(x); return ob(...a); };
    return st;
  };
  const r = await analyzeCycle(makeEnv(db));
  assert.equal(r, 'ok');
  assert.ok(touched.includes('intel:s:RIVAL'), 'vendedor do livro atualizado');
  assert.ok(!touched.includes('intel:s:AUSENTE'), 'vendedor fora do livro nem é lido nem reescrito');
  assert.equal(db.kvGetJson('intel:s:AUSENTE').estSold, 777, 'ausente intocado no banco');
  assert.ok(db.kvGetJson('intel:s:RIVAL').cyclesSeen >= 2, 'presença do ciclo contabilizada');
  assert.ok(Array.isArray(db.kvGetJson('intel:pending')), 'pendências em chave própria');
});

// Statement no D1 não é de graça (~0,3-1 ms de CPU do isolate cada): trocar o
// blob por um statement POR VENDEDOR devolveu em roundtrips o que economizou
// em bytes — o tick media 15-16 ms na nuvem. Um lote, um statement.
test('escrita do intel vai em lote: N vendedores sujos, 1 statement', async () => {
  const db = makeDb();
  const list = [];
  for (let i = 0; i < 30; i++) list.push({ ssi: 'C' + i, store: 'LOJA ' + i, price: 22900 + i, qty: 10, seller: 'V' + i, map: 1, mine: false });
  const pos = E.computePositioning(list, true, null, { perDay: 2000, basis: 'modal' }, { shopNameMatch: 'MINHA LOJA' }, null);
  db.kvSetJson('snap', {
    t: Date.now(),
    servers: { FREYA: { svrId: 3, series: SERIES, seriesUpdatedAt: Date.now(), market: null, dailyRate: 2150, rateBasis: 'modal', books: {
      VENDA: { totalCount: 30, truncated: false, source: 'oficial', dataTs: Date.now(), fetchedAt: Date.now(), storeType: 'BUY', youMovedAt: null, pos },
    } } },
    para: [], paramercado: null, cooldowns: [], active: [],
  });
  db.kvSetJson('state', { updatedAt: null, snapT: 0, servers: {}, newsFeed: [], salesLog: [] });
  db.kvSetJson('lastCycleOk', Date.now() - 60e3);
  db.kvSetJson('lastRotate', Date.now());
  let intelStmts = 0;
  const origBatch = db.batch.bind(db);
  db.batch = async (ss) => { intelStmts += ss.filter((x) => x.sql.startsWith('INSERT INTO kv') && String(x.args[0]).startsWith('intel:s:')).length; return origBatch(ss); };
  const r = await analyzeCycle(makeEnv(db));
  assert.equal(r, 'ok');
  const gravados = [...db._kv.keys()].filter((k) => k.startsWith('intel:s:'));
  assert.equal(gravados.length, 30, 'os 30 vendedores do livro foram persistidos');
  assert.equal(intelStmts, 1, `30 vendedores em 1 statement (foram ${intelStmts})`);
});

test('cards incrementais: tocado atualiza, ausente é preservado com sua cor', async () => {
  const db = makeDb();
  seedPrevSnap(db, { withBook: true });
  const snap = db.kvGetJson('snap'); snap.t = Date.now();
  for (const b of Object.values(snap.servers.FREYA.books)) if (b) b.dataTs = Date.now();
  db.kvSetJson('snap', snap);
  const antigo = { key: 'AUSENTE', store: 'LOJA VELHA', seller: 'AUSENTE', badges: [], sold7: 500, gross7: 0, led7: 0, cuts7: 0, estSold: 500, restocks: 0, relists: 0, undercuts: 0, ledCycles: 0, cyclesSeen: 5, lastQty: 10, colorSlot: 2, active: true, lastSeen: Date.now() - 3600e3, firstSeen: Date.now() - 6 * 864e5, cardT: Date.now() };
  db.kvSetJson('state', { updatedAt: null, snapT: 0, servers: { FREYA: { competitors: [antigo, { ...antigo, key: 'PODADO', store: 'JÁ PODADO', colorSlot: 3 }] } }, newsFeed: [], salesLog: [] });
  db.kvSetJson('lastCycleOk', Date.now() - 60e3);
  db.kvSetJson('lastRotate', Date.now());
  db.kvSetJson('intel:s:AUSENTE', { key: 'AUSENTE', lastSeen: Date.now() - 3600e3, lastServer: 'FREYA', lastSide: 'VENDA', stores: { 'LOJA VELHA': 3 }, chars: {}, soldEvents: [], priceObs: [], cyclesSeen: 5, estSold: 500, restocks: 0, undercuts: 0, ledCycles: 0, lastQty: 10 });
  const r = await analyzeCycle(makeEnv(db));
  assert.equal(r, 'ok');
  const cards = db.kvGetJson('state').servers.FREYA.competitors;
  const ausente = cards.find((c) => c.key === 'AUSENTE');
  assert.ok(ausente, 'card de quem não apareceu no tick continua na tabela');
  assert.equal(ausente.colorSlot, 2, 'cor do ausente preservada');
  assert.ok(!cards.some((c) => c.key === 'PODADO'), 'card sem vendedor no banco (podado) sai da tabela');
  assert.ok(cards.some((c) => c.key === 'RIVAL'), 'vendedor do livro ganhou card');
});

test('cards pré-v1.12.0 (sem key) sobrevivem ao deploy e são substituídos ao reaparecer', async () => {
  const db = makeDb();
  seedPrevSnap(db, { withBook: true });
  const snap = db.kvGetJson('snap'); snap.t = Date.now();
  for (const b of Object.values(snap.servers.FREYA.books)) if (b) b.dataTs = Date.now();
  db.kvSetJson('snap', snap);
  const velho = (store, seller) => ({ store, seller, badges: [], sold7: 10, gross7: 0, led7: 0, cuts7: 0, estSold: 10, restocks: 0, relists: 0, undercuts: 0, ledCycles: 0, cyclesSeen: 3, lastQty: 5, colorSlot: 1, active: true, lastSeen: Date.now() - 600e3, firstSeen: Date.now() - 864e5 });
  db.kvSetJson('state', { updatedAt: null, snapT: 0, servers: { FREYA: { competitors: [velho('LOJA RIVAL', 'RIVAL'), velho('OUTRA LOJA', 'ZÉ')] } }, newsFeed: [], salesLog: [] });
  db.kvSetJson('lastCycleOk', Date.now() - 60e3);
  db.kvSetJson('lastRotate', Date.now());
  const r = await analyzeCycle(makeEnv(db));
  assert.equal(r, 'ok');
  const cards = db.kvGetJson('state').servers.FREYA.competitors;
  assert.ok(cards.some((c) => c.store === 'OUTRA LOJA' && !c.key), 'card legado de quem não apareceu continua na tabela');
  const rival = cards.filter((c) => c.seller === 'RIVAL');
  assert.equal(rival.length, 1, 'vendedor que reapareceu não vira card duplicado');
  assert.equal(rival[0].key, 'RIVAL', 'card legado foi substituído pelo card com key');
});

test('poda do elenco roda na rotação diária: >7d fora, máx. 150 por recência', async () => {
  const db = makeDb();
  seedPrevSnap(db, { withBook: true });
  const snap = db.kvGetJson('snap'); snap.t = Date.now(); db.kvSetJson('snap', snap);
  db.kvSetJson('state', { updatedAt: null, snapT: 0, servers: {}, newsFeed: [], salesLog: [] });
  db.kvSetJson('lastCycleOk', Date.now() - 60e3);
  db.kvSetJson('lastRotate', Date.now() - 2 * 864e5); // rotação vencida ⇒ poda neste tick
  for (let i = 0; i < 200; i++) db.kvSetJson('intel:s:S' + i, { key: 'S' + i, lastSeen: Date.now() - i * 3600e3 });
  db.kvSetJson('intel:s:OLD', { key: 'OLD', lastSeen: Date.now() - 9 * 864e5 });
  const r = await analyzeCycle(makeEnv(db));
  assert.equal(r, 'ok');
  const keys = [...db._kv.keys()].filter((k) => k.startsWith('intel:s:'));
  assert.ok(!keys.includes('intel:s:OLD'), 'vendedor >7d podado');
  assert.ok(keys.length <= 150, `máx. 150 vendedores (ficaram ${keys.length})`);
  assert.ok(keys.includes('intel:s:S0') && !keys.includes('intel:s:S199'), 'corte por recência');
});

// ---------- volume por hora, incremental ----------
// Antes cada recálculo varria 7 DIAS de history só para somar ΔmVol por hora —
// dezenas de ms de CPU no isolate (parte do apagão nº 4, 18/08/2026).
test('volHours: baldes acumulam por dia/hora, só Δ positivo entra e >7d cai fora', () => {
  let st = volHoursAdd({}, '2026-08-18', 14, 30);
  st = volHoursAdd(st, '2026-08-18', 14, 12);
  st = volHoursAdd(st, '2026-08-18', 9, 5);
  st = volHoursAdd(st, '2026-08-18', 9, -100); // Δ negativo (mVol reiniciou) é ignorado
  assert.equal(st.days['2026-08-18'][14], 42);
  assert.equal(st.days['2026-08-18'][9], 5);
  const view = volHoursView(st);
  assert.equal(view.total, 47);
  assert.equal(view.byHour[14], 42);
  for (let d = 1; d <= 10; d++) st = volHoursAdd(st, '2026-09-0' + (d % 10), 3, 1);
  assert.ok(Object.keys(st.days).length <= VOL_HOURS_DAYS, 'janela de 7 dias');
});

test('brain acumula o volume da hora sem reler o histórico', async () => {
  const db = makeDb();
  seedPrevSnap(db, { withBook: true });
  const snap = db.kvGetJson('snap');
  snap.t = Date.now();
  snap.servers.FREYA.market = { min: 21000, max: 26000, avg: 24000, vol: 1000 };
  for (const b of Object.values(snap.servers.FREYA.books)) if (b) b.dataTs = Date.now();
  db.kvSetJson('snap', snap);
  db.kvSetJson('state', { updatedAt: null, snapT: 0, servers: { FREYA: { market: { min: 1, max: 2, avg: 1, vol: 940 } } }, newsFeed: [], salesLog: [] });
  db.kvSetJson('lastCycleOk', Date.now() - 60e3);
  db.kvSetJson('lastRotate', Date.now());
  const r = await analyzeCycle(makeEnv(db));
  assert.equal(r, 'ok');
  const store = db.kvGetJson('volHours:FREYA');
  assert.equal(volHoursView(store).total, 60, 'ΔmVol do tick (1000-940) foi para o balde da hora');
});

// ---------- fluxo do livro + vida medida dos dumps ----------
test('trackFlow: ssi novo = chegada, ssi que some = morte; cauda velha e 1ª vista não contam', () => {
  const row = (ssi, price, qty, mine) => ({ ssi, store: 'S' + ssi, price, qty, mine: !!mine });
  const t0 = 1_000_000_000;
  let f = {};
  // 1ª vista: o livro inteiro parece novo — semeia sem registrar chegada
  f = E.trackFlow(f, [row('A', 21000, 100), row('B', 25000, 50), row('ME', 21000, 80, true)], { now: t0 });
  assert.deepEqual(Object.keys(f.open).sort(), ['A', 'B'], 'suas vitrines ficam fora do fluxo');
  assert.equal(f.done.length, 0);
  // +10 min: A some (semeada ⇒ sem vida medida), C chega
  f = E.trackFlow(f, [row('B', 25000, 50), row('C', 22000, 30)], { now: t0 + 10 * 60e3 });
  assert.equal(f.done.length, 0, 'listagem semeada não vira vida medida (não sabemos quando nasceu)');
  assert.ok(f.open.C, 'chegada nova registrada');
  // +25 min: C some ⇒ vida de 15 min medida
  f = E.trackFlow(f, [row('B', 25000, 50)], { now: t0 + 25 * 60e3 });
  assert.deepEqual(f.done.map((d) => d.l), [15]);
  // tick SEM novidade não pode sujar a chave (reescrever ~8KB por tick só para
  // mexer no carimbo foi o que derrubou o brain em 18/08)
  const seq = f.seq;
  f = E.trackFlow(f, [row('B', 25000, 50)], { now: t0 + 27 * 60e3 });
  assert.equal(f.seq, seq, 'nada nasceu nem morreu ⇒ nada a persistir');
  // livro vazio (coleta falhou) não mata ninguém; livro não avançado é no-op
  const before = JSON.stringify(f);
  f = E.trackFlow(f, [], { now: t0 + 40 * 60e3 });
  f = E.trackFlow(f, [row('B', 25000, 50)], { now: t0 + 20 * 60e3 });
  assert.equal(JSON.stringify(f), before, 'livro vazio ou velho não altera o fluxo');
  // cauda ALÉM do freshEdge não tem veredito: B (25.000) some de um tick que só
  // buscou até 23.000 e não pode ser declarada morta
  f = E.trackFlow(f, [row('D', 22500, 10)], { now: t0 + 50 * 60e3, freshEdge: 23000, betterIsLower: true });
  assert.ok(f.open.B, 'listagem fora da região fresca sobrevive (a cauda é lembrança do merge)');
  assert.equal(f.done.length, 1, 'e não vira vida medida');
});

test('dump lifetimes saem do MESMO fluxo; janela p25-p75 evolui com os dados', () => {
  // gatilhos resolvidos como o runtime faz: média praticada e ritmo do mercado
  const rules = E.adviceCfg({ advice: { dumpBuyMax: 22000, dumpBuyMaxQty: 130 } }, { avg: 25000, dailyRate: 2000 });
  const row = (ssi, price, qty) => ({ ssi, store: 'S' + ssi, price, qty });
  const t0 = 1_000_000_000;
  let f = { open: { seed: { t: t0, p: 30000, q: 1, s: 1 } }, done: [], upd: t0 };
  let clock = t0;
  const live = (ssi, price, qty, dur) => {
    clock += 60e3;
    f = E.trackFlow(f, [row(ssi, price, qty), row('seed', 30000, 1)], { now: clock });
    clock += dur * 60e3;
    f = E.trackFlow(f, [row('seed', 30000, 1)], { now: clock });
  };
  live('D1', 21000, 100, 10);          // dump drenado em 10 min
  live('CARO', 30000, 60, 90);         // acima do critério: não é dump
  live('GRANDE', 21000, 400, 45);      // stack grande demais: não é dump
  assert.equal(E.dumpWindow(f, rules), null, 'janela só com ≥4 medições de dump');
  for (const [ssi, dur] of [['A', 6], ['B', 14], ['C', 22]]) live(ssi, 21000, 60, dur);
  const win = E.dumpWindow(f, rules);
  assert.equal(win.n, 4, 'só as 4 vidas dentro do critério de dump');
  assert.ok(win.lo >= 6 && win.hi <= 22 && win.lo < win.hi, `p25-p75 dentro do range medido (veio ${win.lo}-${win.hi})`);
  // o texto do alerta usa a janela medida, não o número fixo da auditoria
  const prev = { rows: [row('X', 30000, 10)] };
  const pos = { sorted: [row('N1', 21000, 40), row('X', 30000, 10)], you: { price: 24000 }, bestComp: null };
  const evs = E.detectDumpOpportunity(prev, pos, rules, win);
  assert.equal(evs.length, 1);
  assert.ok(evs[0].text.includes(`~${win.lo}–${win.hi} min`), 'janela medida no texto');
  assert.ok(!evs[0].text.includes('8–20'), 'sem número fixo quando há medição');
  // sem medição suficiente ⇒ baseline da auditoria, rotulado
  const evs2 = E.detectDumpOpportunity(prev, pos, rules, null);
  assert.ok(evs2[0].text.includes('auditoria de 14/08'), 'fallback rotulado como auditoria');
});
// ---------- watchdog ----------
const wdCtx = { waitUntil() {} };
test('watchdog: coleta parada alerta COLETA; análise viva não é acusada', async () => {
  const db = makeDb();
  db.kvSetJson('beat', Date.now() - 30 * 60000);      // coletor parado
  db.kvSetJson('brainBeat', Date.now() - 60e3);       // brain vivo
  const posts = [];
  globalThis.fetch = async (url, init) => { posts.push(JSON.parse(init.body).content); return new Response('ok'); };
  await watchdogWorker.scheduled({ cron: '5,15,25,35,45,55 * * * *' }, makeEnv(db, { DISCORD_WEBHOOK: 'https://discord.test/hook' }), wdCtx);
  assert.equal(posts.length, 1, 'um único alerta');
  assert.ok(posts[0].includes('COLETA parada'), 'alerta correto: coleta');
  assert.ok(!posts.some((p) => p.includes('ANÁLISE parada')), 'análise não acusada');
  // repetição em <1h: throttled
  posts.length = 0;
  await watchdogWorker.scheduled({ cron: '' }, makeEnv(db, { DISCORD_WEBHOOK: 'https://discord.test/hook' }), wdCtx);
  assert.equal(posts.length, 0, 'throttle de 1h');
});

// REGRESSÃO DO BURACO DE 5h (18/08/2026): site fora + espelho congelado, o
// coletor rodou os 150 ticks batendo o coração e NADA foi gravado — o vigia de
// batimento ficou mudo a manhã inteira. Vigiar batimento não é vigiar dado.
test('watchdog: coletor VIVO sem gravar dado alerta COLETA CEGA (e normaliza)', async () => {
  const db = makeDb();
  db.kvSetJson('beat', Date.now() - 60e3);       // coletor batendo em dia
  db.kvSetJson('brainBeat', Date.now() - 60e3);  // brain vivo
  db._t.history.push({ t: Date.now() - 5 * 3600e3, server: 'FREYA', side: 'VENDA', obj: '{}' });
  const posts = [];
  globalThis.fetch = async (url, init) => { posts.push(JSON.parse(init.body).content); return new Response('ok'); };
  await watchdogWorker.scheduled({ cron: '' }, makeEnv(db, { DISCORD_WEBHOOK: 'https://discord.test/hook' }), wdCtx);
  assert.equal(posts.length, 1, 'um único alerta');
  assert.ok(posts[0].includes('COLETA CEGA'), 'alerta específico de coleta cega');
  assert.ok(!posts[0].includes('COLETA parada'), 'não confunde com coletor morto');
  assert.ok(db._t.news.some((n) => n.obj.includes('COLETA CEGA')), 'entra também no feed do dashboard');
  // fonte volta: linha nova de history ⇒ normalização 1×
  db._t.history.push({ t: Date.now() - 60e3, server: 'FREYA', side: 'VENDA', obj: '{}' });
  posts.length = 0;
  await watchdogWorker.scheduled({ cron: '' }, makeEnv(db, { DISCORD_WEBHOOK: 'https://discord.test/hook' }), wdCtx);
  assert.equal(posts.length, 1, 'aviso de normalização');
  assert.ok(posts[0].includes('normalizada'));
});

test('watchdog: coletor morto não gera alerta DUPLO (cego + parado)', async () => {
  const db = makeDb();
  db.kvSetJson('beat', Date.now() - 30 * 60000);
  db.kvSetJson('brainBeat', Date.now() - 60e3);
  db._t.history.push({ t: Date.now() - 30 * 60000, server: 'FREYA', side: 'VENDA', obj: '{}' });
  const posts = [];
  globalThis.fetch = async (url, init) => { posts.push(JSON.parse(init.body).content); return new Response('ok'); };
  await watchdogWorker.scheduled({ cron: '' }, makeEnv(db, { DISCORD_WEBHOOK: 'https://discord.test/hook' }), wdCtx);
  assert.equal(posts.length, 1, 'só o alerta de coleta parada');
  assert.ok(posts[0].includes('COLETA parada'));
});

test('watchdog: análise parada (coleta ok) alerta ANÁLISE; normalização avisa 1×', async () => {
  const db = makeDb();
  db.kvSetJson('beat', Date.now() - 60e3);
  db.kvSetJson('brainBeat', Date.now() - 40 * 60000);
  const posts = [];
  globalThis.fetch = async (url, init) => { posts.push(JSON.parse(init.body).content); return new Response('ok'); };
  await watchdogWorker.scheduled({ cron: '' }, makeEnv(db, { DISCORD_WEBHOOK: 'https://discord.test/hook' }), wdCtx);
  assert.equal(posts.length, 1);
  assert.ok(posts[0].includes('ANÁLISE parada'));
  // recuperação: brainBeat volta ⇒ aviso de normalização e limpa o estado
  db.kvSetJson('brainBeat', Date.now() - 30e3);
  posts.length = 0;
  await watchdogWorker.scheduled({ cron: '' }, makeEnv(db, { DISCORD_WEBHOOK: 'https://discord.test/hook' }), wdCtx);
  assert.equal(posts.length, 1, 'aviso de normalização');
  assert.ok(posts[0].includes('normalizada'));
  posts.length = 0;
  await watchdogWorker.scheduled({ cron: '' }, makeEnv(db, { DISCORD_WEBHOOK: 'https://discord.test/hook' }), wdCtx);
  assert.equal(posts.length, 0, 'normalização não repete');
});

test('watchdog: D1 fora ⇒ alerta direto no Discord (sem depender do banco)', async () => {
  const db = { prepare: () => { throw new Error('D1 unreachable'); }, batch: async () => { throw new Error('D1 unreachable'); } };
  const posts = [];
  globalThis.fetch = async (url, init) => { posts.push(JSON.parse(init.body).content); return new Response('ok'); };
  await watchdogWorker.scheduled({ cron: '' }, makeEnv(db, { DISCORD_WEBHOOK: 'https://discord.test/hook' }), wdCtx);
  assert.equal(posts.length, 1);
  assert.ok(posts[0].includes('sem acesso ao D1'));
});

// ---------- costura brain → coletor do fluxo do livro (v1.13.0) ----------
// "Um fato, um dono": o fluxo é rastreado no BRAIN (chave `flow:<srv>`) e
// consumido pelo COLETOR via `rates:<srv>` — se a costura quebra, o
// posicionamento volta a projetar preço no teto do mercado em silêncio.
test('brain rastreia o fluxo do livro e entrega a curva ao coletor pelo rates:', async () => {
  const db = makeDb();
  seedPrevSnap(db, { withBook: true });
  // fluxo já com histórico (como após o backfill): 8 vidas medidas
  const t0 = Date.now() - 6 * 3600e3;
  db.kvSetJson('flow:FREYA', {
    VENDA: {
      open: { C1: { t: t0, p: 22900, q: 300 } },
      done: Array.from({ length: 8 }, (_, i) => ({ t: t0 + i * 600e3, p: 22000 + i * 200, q: 40 + i, l: 10 + i })),
      upd: Date.now() - 300e3,
    },
  });
  const snap = db.kvGetJson('snap');
  snap.t = Date.now();
  for (const b of Object.values(snap.servers.FREYA.books)) if (b) { b.dataTs = Date.now(); b.covered = true; b.freshEdge = null; }
  db.kvSetJson('snap', snap);
  db.kvSetJson('state', { updatedAt: null, snapT: 0, servers: {}, newsFeed: [], salesLog: [], dumpStats: { open: {}, lifeMin: [1, 2] } });
  db.kvSetJson('lastCycleOk', Date.now() - 60e3);
  db.kvSetJson('lastRotate', Date.now());
  const r = await analyzeCycle(makeEnv(db));
  assert.equal(r, 'ok');
  const flow = db.kvGetJson('flow:FREYA');
  assert.ok(flow.VENDA.open.C1, 'listagem que segue no livro continua viva');
  assert.equal(flow.VENDA.done.length, 8, 'nada morreu neste tick');
  assert.ok(!flow.VENDA.open.M1, 'suas vitrines não entram no fluxo');
  const rates = db.kvGetJson('rates:FREYA');
  const curve = rates.VENDA.measured.flow;
  assert.ok(curve && curve.n >= 8, 'curva do fluxo viaja no rates: para o coletor');
  assert.ok(curve.q.length === 11 && curve.bn.length === 10, 'curva em decis de preço');
  // e a curva é utilizável pelo posicionamento (o que o coletor faz no tick seguinte)
  const pos = E.computePositioning(
    [{ ssi: 'C1', store: 'R', price: 22900, qty: 300, seller: 'R' }, { ssi: 'M1', store: 'MINHA LOJA', price: 23000, qty: 100, mine: true }],
    true, { avg: 23000 }, { perDay: 2000, basis: 'modal' }, { shopNameMatch: 'MINHA LOJA' },
    { ...rates.VENDA.measured });
  assert.ok(pos.ladder.every((l) => l.duty != null), 'ladder projeta liderança por preço com a curva');
  assert.equal(db.kvGetJson('state').dumpStats, undefined, 'rastreio antigo de dumps some do blob de estado');
});
