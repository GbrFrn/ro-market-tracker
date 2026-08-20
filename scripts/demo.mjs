// Modo demo: sobe o dashboard com um mercado inventado, sem rede e sem tocar
// na sua configuração nem nos seus dados.
//
//   npm run demo
//
// Serve para ver o projeto funcionando antes de configurar qualquer coisa, e é
// a origem das imagens do README (nenhum dado real de ninguém aparece ali).
// Os números passam pelo MESMO motor do runtime de verdade, então o que a tela
// mostra é o que o cálculo produz, não um desenho.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import E from '../lib/engine.js';
import { bold, dim, ok } from './cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, 'data', 'demo');
const CONFIG_PATH = path.join(DIR, 'config.json');
const PORT = Number(process.env.PORT) || 5608;

const CFG = {
  appName: 'Bazar do Norte', ticker: 'CRIS',
  itemId: 30291, itemName: 'Cristal de Ébano', searchWord: 'Cristal de Ébano',
  shopNameMatch: 'BAZAR DO NORTE', servers: ['ASGARD'], primarySide: 'VENDA',
  period: 'ALL', deepBook: true, timeZone: 'America/Sao_Paulo',
  dailyVolume: 0, dailySeriesRefreshMin: 30, ratesRefreshMin: 30, historyMaxDays: 30,
  alertMinUnitsDelta: 20, competitorsMax: 50, notifySalesToast: false,
  slowDaysThreshold: 7, myQtyFallback: 0, farmPerHour: 35,
  collectEnabled: false, advice: {}, notify: {},
  port: PORT, host: '127.0.0.1', userAgent: 'demo',
};

// Elenco fictício. Nomes inventados, nada de loja ou personagem real.
const LOJAS = [
  ['Forja de Vanaheim', 'Sigrun'], ['Mercado do Sul', 'Halvard'], ['Cantinho do Ferreiro', 'Ingrid'],
  ['Tudo por 1z', 'Bosse'], ['Loja da Torre', 'Yrsa'], ['Estoque do Norte', 'Torvald'],
  ['Feira Livre', 'Alva'], ['Depósito 42', 'Knut'],
];
const rnd = (() => { let s = 20260820; return () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648; })();
const entre = (a, b) => Math.round(a + rnd() * (b - a));

function livro() {
  const rows = LOJAS.map(([store, seller], i) => ({
    ssi: 'D' + i, store, seller, map: 100 + i,
    price: entre(41000, 52000), qty: entre(8, 140), mine: false,
  }));
  rows.push({ ssi: 'M1', store: 'Bazar do Norte', seller: 'Você', map: 55, price: 46500, qty: 240, mine: true });
  return rows;
}

// Histórico de 3 dias em passos de 2 min. O mercado precisa se MEXER: preço
// médio com deriva, frente do livro em guerra de corte, seu preço em degraus e
// fila que às vezes zera (senão o duty cycle fica em 0% e o gráfico vira reta).
function historico(now) {
  const rows = [];
  let mVol = 118000, avg = 47200, frente = 45800;
  const inicio = now - 3 * 864e5;
  for (let t = inicio; t <= now; t += 2 * 60000) {
    const h = new Date(t).getUTCHours();
    const pico = h >= 19 && h <= 23 ? 2.2 : h < 8 ? 0.3 : 1;
    mVol += Math.round(rnd() * 6 * pico);
    // média praticada deriva devagar; a frente do livro briga por 1z e às vezes
    // leva um dump que puxa tudo para baixo
    avg += (rnd() - 0.5) * 90;
    frente += (rnd() - 0.5) * 260;
    if (rnd() < 0.004) frente -= entre(900, 2600);
    if (rnd() < 0.006) frente += entre(600, 1800);
    frente = Math.min(Math.max(frente, avg - 5200), avg + 900);
    // seu preço em degraus: três reprecificações ao longo dos 3 dias
    const dia = (t - inicio) / 864e5;
    const meu = dia < 1.1 ? 47900 : dia < 2.2 ? 46500 : 45900;
    // fila com regime: períodos com fila cheia e janelas em que você lidera
    const onda = Math.sin(t / 4.1e6) + 0.6 * Math.sin(t / 1.3e6);
    const fila = Math.max(0, Math.round(90 + onda * 95 + (rnd() - 0.5) * 45));
    rows.push({
      t, server: 'ASGARD', side: 'VENDA', src: 'oficial',
      mMin: 38990, mAvg: Math.round(avg), mMax: 61000, mVol,
      best: Math.round(Math.min(frente, meu)), bestComp: Math.round(frente),
      yourPrice: meu, yourRank: fila === 0 ? 1 : 2 + Math.round(fila / 60),
      yourUnitsAhead: fila, yourQty: 240,
    });
  }
  return rows;
}

// Vendas conduzidas pela POSIÇÃO: liderando sai rápido, atrás da fila sai
// devagar. É o efeito que o tracker existe para medir, então o demo precisa
// mostrá-lo em vez de espalhar vendas ao acaso.
function vendas(hist) {
  const porDia = (q) => (q === 0 ? 2600 : q <= 100 ? 620 : q <= 300 ? 210 : 90);
  const out = [];
  let acc = 0;
  for (let i = 1; i < hist.length; i++) {
    const r = hist[i - 1], dt = hist[i].t - r.t;
    acc += (porDia(r.yourUnitsAhead) * dt) / 864e5;
    if (acc < 12) continue;
    const units = Math.round(acc);
    acc = 0;
    out.push({
      t: hist[i].t + 60000, server: 'ASGARD', side: 'VENDA', units, price: r.yourPrice,
      store: 'Bazar do Norte', pending: false,
      text: `"Bazar do Norte" vendeu ${units} un. a ${r.yourPrice.toLocaleString('pt-BR')}z (${(units * r.yourPrice).toLocaleString('pt-BR')}z)`,
    });
  }
  return out.reverse();
}

function fluxo(now) {
  const done = [];
  for (let i = 0; i < 120; i++) {
    done.push({ t: now - entre(1, 34) * 3600e3, p: entre(39000, 55000), q: entre(5, 90), l: entre(4, 180) });
  }
  return { open: {}, done: done.sort((a, b) => a.t - b.t), upd: now, seq: 120 };
}

const now = Date.now();
fs.mkdirSync(DIR, { recursive: true });
fs.writeFileSync(CONFIG_PATH, JSON.stringify(CFG, null, 2));

const hist = historico(now);
const salesLog = vendas(hist);
const measured = E.measureRates(hist, salesLog, now);
measured.flow = E.flowCurve(fluxo(now), { now });
const rate = { perDay: 2450, basis: 'modal' };
const market = { min: 38990, max: 61000, avg: 46800, vol: hist[hist.length - 1].mVol };
const rules = E.adviceCfg({ advice: {} }, { avg: market.avg, dailyRate: rate.perDay });
const pos = E.computePositioning(livro(), true, market, rate, { shopNameMatch: CFG.shopNameMatch, slowDaysThreshold: 7 }, measured);
const advice = E.decideAction({ pos, sideKey: 'VENDA', rate, hourLocal: 20, sinceLastSaleMin: 18, comps: [], volHours: E.volumeByHour(hist, (t) => new Date(t).getHours()), rules });

const serie = [...Array(14)].map((_, i) => ({
  date: new Date(now - i * 864e5).toISOString().slice(0, 10),
  min: entre(38000, 41000), max: entre(56000, 62000), avg: entre(44000, 49000), vol: entre(1900, 3100),
}));

const state = {
  updatedAt: new Date(now).toISOString(), collectedAt: new Date(now - 60000).toISOString(),
  appName: CFG.appName, ticker: CFG.ticker, itemId: CFG.itemId, itemName: CFG.itemName,
  shopNameMatch: CFG.shopNameMatch, primarySide: 'VENDA', slowDaysThreshold: 7, farmPerHour: CFG.farmPerHour,
  servers: {
    ASGARD: {
      svrId: 7, series: serie, seriesUpdatedAt: now, market, dailyRate: rate.perDay, rateBasis: rate.basis,
      VENDA: {
        totalCount: 9, truncated: false, source: 'oficial', dataTs: now - 60000, fetchedAt: now - 60000,
        storeType: 'BUY', advice, headline: pos.insights.headline, insights: pos.insights.items,
        ladder: pos.ladder, best: pos.best, bestComp: pos.bestComp, median: pos.median,
        totalUnits: pos.totalUnits, offerCount: pos.sorted.length, dailyRate: rate.perDay,
        mine: pos.mine, you: pos.you, betterIsLower: true, rows: pos.sorted,
      },
      competitors: LOJAS.slice(0, 6).map(([store, seller], i) => ({
        key: seller.toUpperCase(), store, seller, lastPrice: entre(41000, 52000), lastQty: entre(10, 120),
        sold7: entre(80, 900), estSold: entre(120, 1400), cycles: entre(200, 2000),
        firstSeen: now - entre(2, 7) * 864e5, lastSeen: now - entre(1, 40) * 60000,
        avgPrice7: entre(43000, 50000), turnover: ['alto', 'médio', 'baixo'][i % 3], status: 'ativo',
        badges: i === 0 ? ['farmer recorrente'] : i === 1 ? ['corta seu preço'] : [],
        colorSlot: i < 4 ? i : null, cardT: now,
      })),
    },
  },
  salesLog,
  newsFeed: [
    { t: now - 4 * 60000, category: 'mercado', level: 'warn', text: 'ASGARD/VENDA: Loja nova à sua frente: "Feira Livre" · Alva a 45.900z (60 un.).' },
    { t: now - 26 * 60000, category: 'venda', level: 'good', text: 'ASGARD/VENDA: "Bazar do Norte" vendeu 32 un. a 46.500z (1.488.000z)' },
    { t: now - 51 * 60000, category: 'concorrente', level: 'warn', text: '"Mercado do Sul" · Halvard cortou abaixo do seu preço: 47.200z → 45.400z (3º corte)' },
    { t: now - 92 * 60000, category: 'acao', level: 'good', text: 'ASGARD/VENDA: Dump à venda AGORA: "Depósito 42" listou 40 un. a 39.100z' },
  ],
  collector: { cooldowns: [] }, paramercado: null, restockMode: { on: false },
};

fs.writeFileSync(path.join(DIR, 'latest.json'), JSON.stringify(state));
fs.writeFileSync(path.join(DIR, 'history.jsonl'), hist.map((r) => JSON.stringify(r)).join('\n') + '\n');
fs.writeFileSync(path.join(DIR, 'sales.jsonl'), salesLog.map((r) => JSON.stringify(r)).join('\n') + '\n');
fs.writeFileSync(path.join(DIR, 'news.jsonl'), state.newsFeed.map((r) => JSON.stringify(r)).join('\n') + '\n');
fs.writeFileSync(path.join(DIR, 'competitors.json'), JSON.stringify({ sellers: {}, pending: [] }));

console.log(`\n${bold('Modo demo')} ${dim('· mercado fictício, sem rede')}\n`);
console.log(`  item ${CFG.itemName} · ${state.servers.ASGARD.VENDA.rows.length} ofertas · você em ${pos.you.rank}º`);
console.log(`  escoar: ${E.fmtDur(pos.you.daysToClearMine)} · vazão ${pos.you.rateInfo.perDay} un./dia (${pos.you.rateInfo.basis})\n`);
console.log(ok(`  http://127.0.0.1:${PORT}\n`));

spawn(process.execPath, [path.join(ROOT, 'server.js')], {
  stdio: 'inherit',
  env: { ...process.env, MT_CONFIG: CONFIG_PATH, MT_DATA_DIR: DIR },
});
