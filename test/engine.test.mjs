// Suíte de regressão do motor — cada teste aqui é um BUG DE PRODUÇÃO passado
// ou uma invariante que, quebrada, mente para o dono. Rode: node --test test/
// Regra do projeto: bug corrigido SEM teste correspondente é bug que volta.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import E from '../lib/engine.js';

const CFG = { shopNameMatch: 'MINHA LOJA', slowDaysThreshold: 7, myQtyFallback: 0, alertMinUnitsDelta: 20 };
const mk = (ssi, store, seller, price, qty, mine) => ({ ssi, store, seller, price, qty, mine: !!mine, unitsAhead: 0 });

// ---------- invariante: empate de preço é pessimista (bug do handoff) ----------
test('empate de preço conta contra o dono (rank e fila)', () => {
  const pos = E.computePositioning(
    [mk('c1', 'Cinzas', 'B', 24000, 42, false), mk('m1', 'MINHA LOJA', 'Voce', 24000, 241, true)],
    true, { avg: 25000, min: 2000, max: 59000, vol: 1 }, { perDay: 2000, basis: 'modal' }, CFG);
  assert.equal(pos.you.rank, 2, 'empatado deve ficar ATRÁS do concorrente');
  assert.equal(pos.you.unitsAhead, 42, 'unidades do empatado contam na fila');
});

// ---------- detectSales: semânticas que já erraram em produção ----------
test('queda parcial por ssi vira venda ao preço ANTERIOR (não ao reprecificado)', () => {
  const ev = E.detectSales(
    { mine: [mk('a', 'P', 'Y', 24000, 266, true)] },
    { mine: [{ ...mk('a', 'P', 'Y', 23500, 250, true) }] }, 'VENDA');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].units, 16);
  assert.equal(ev[0].price, 24000, 'valuation ao preço em que as unidades estavam listadas');
  assert.ok(!ev[0].pending);
});

test('relistagem com estoque menor NÃO é "vendeu tudo": só a diferença, e PENDENTE', () => {
  // bug real: fechar 266 e reabrir 230 (ssi novo) gerava venda fantasma de 266
  const ev = E.detectSales(
    { mine: [mk('a', 'P', 'Y', 24000, 266, true)] },
    { mine: [mk('b', 'P', 'Y', 24000, 230, true)] }, 'VENDA');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].units, 36, 'apenas o resíduo que não voltou');
  assert.equal(ev[0].pending, true, 'sumiço/relist é indistinguível de venda — pende confirmação');
});

test('recriação com o MESMO estoque não gera evento nenhum', () => {
  const ev = E.detectSales(
    { mine: [mk('a', 'P', 'Y', 24000, 266, true)] },
    { mine: [mk('b', 'P', 'Y', 24000, 266, true)] }, 'VENDA');
  assert.equal(ev.length, 0);
});

test('sumiço TOTAL vira UM evento pendente com o total', () => {
  const ev = E.detectSales(
    { mine: [mk('a', 'P', 'Y', 24000, 41, true)] },
    { mine: [] }, 'VENDA');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].units, 41);
  assert.equal(ev[0].pending, true);
});

// ---------- confirmação do dono ----------
test('resolveSaleOutcome: recriei zera as unidades; vendeu parcial respeita o teto', () => {
  const rec = { units: 41, price: 24000, store: 'P', pending: true };
  E.resolveSaleOutcome(rec, 'recriei');
  assert.equal(rec.units, 0);
  assert.equal(rec.pending, false);
  const rec2 = { units: 41, price: 24000, store: 'P', pending: true };
  E.resolveSaleOutcome(rec2, 'vendeu', 999);
  assert.equal(rec2.units, 41, 'não pode confirmar mais do que sumiu');
});

// ---------- intel: vendedor com 2 vitrines (bug real: falso "sumiu/vendeu") ----------
test('vitrine some mas o VENDEDOR segue ativo: sem pendência, sem clobber de lastQty', () => {
  const intel = { sellers: {}, pending: [] };
  const events = [];
  const ctx = { intel, emitEvent: (e) => events.push(e), pushNews: () => {} };
  const prev = { dataTs: 1000, rows: [mk('s1', 'Loja A', 'CharA', 22000, 20), mk('s2', 'Loja A', 'CharA', 23000, 80)], you: null };
  const pos = { sorted: [mk('s2', 'Loja A', 'CharA', 23000, 80)], you: null, bestComp: { ssi: 's2' }, mine: [] };
  E.updateCompetitorIntel(ctx, 'FREYA', 'VENDA', prev, pos, { dataTs: 2000 }, { perDay: 2000 }, null, null, null);
  assert.equal(intel.pending.length, 0, 'não pode virar pendência de sumiço');
  const s = intel.sellers[E.sellerKey({ seller: 'CharA' })];
  assert.equal(s.missingSince, null);
  assert.equal(s.lastQty, 80, 'lastQty não pode ser clobberado pela vitrine morta');
  assert.ok(events.some((e) => e.type === 'listing_gone_seller_active'));
});

// ---------- modo repondo estoque ----------
test('measureRates ignora pares com ciclos marcados restocking', () => {
  // passo de 10 min (dentro do MEASURE_MAX_GAP_MS de 30 min), 12h de janela:
  // dreno limpo e constante de 600 -> 528 un.
  const STEP = 10 * 60000, N = 72;
  const t0 = Date.now() - (N + 2) * STEP;
  const rows = [];
  for (let i = 0; i <= N; i++) rows.push({ t: t0 + i * STEP, yourPrice: 24000, yourUnitsAhead: 600 - i });
  const clean = E.measureRates(rows, [], Date.now());
  assert.ok(clean.queue, 'com 12h de cobertura limpa deve medir o fluxo da fila');
  // os mesmos dados com uma reposição no meio (marcada): cobertura tem de cair
  const dirty = rows.map((r, i) => (i >= 30 && i <= 42 ? { ...r, restocking: 1 } : r));
  const measured = E.measureRates(dirty, [], Date.now());
  const cov = measured.queue ? measured.queue.coverageH : 0;
  assert.ok(cov < clean.queue.coverageH, 'janela marcada não pode contar na cobertura');
});

// ---------- vazão MEDIDA por profundidade da fila (v1.13.0) ----------
// O bug que este teste tranca: o modelo antigo dividia o estoque pelo "ritmo do
// mercado" (ou pelo ritmo liderando) e prometia horas onde a realidade media
// dias — no mercado real de 20/08/2026 o dono vendia 3.337 un./dia liderando e
// ~200 un./dia com 100+ un. à frente, liderando 0,6% do tempo.
test('measureRates: vazão por faixa, atribuição da venda ao regime e curva isotônica', () => {
  const STEP = 2 * 60000;                       // ciclo de 2 min, como o coletor
  const N = 12 * 60 / 2;                        // 12h de cobertura
  const t0 = Date.now() - (N + 1) * STEP;
  const rows = [], sales = [];
  for (let i = 0; i <= N; i++) {
    // metade do tempo liderando (fila 0), metade com 200 un. à frente
    const ahead = i < N / 2 ? 0 : 200;
    rows.push({ t: t0 + i * STEP, yourPrice: 24000, yourUnitsAhead: ahead });
  }
  // 100 un. vendidas liderando (detectadas 1 min DEPOIS do ciclo, como na
  // nuvem) e 10 un. vendidas atrás da fila
  for (let i = 1; i < N / 2; i += 10) sales.push({ t: t0 + i * STEP + 60e3, units: 20, price: 24000 });
  for (let i = N / 2 + 1; i < N; i += 30) sales.push({ t: t0 + i * STEP + 60e3, units: 2, price: 24000 });
  const m = E.measureRates(rows, sales, Date.now());
  assert.ok(m.throughput, 'com 12h e vendas deve medir a vazão');
  const b0 = m.throughput.bands[0], b3 = m.throughput.bands[2];
  assert.ok(b0.perDay > b3.perDay * 5, `liderando tem de ser MUITO mais rápido (${b0.perDay} × ${b3.perDay})`);
  assert.ok(Math.abs(m.throughput.dutyShare - 0.5) < 0.05, 'duty cycle medido ~50%');
  // a venda detectada 1 min depois pertence ao regime que a produziu
  assert.equal(b3.units, 6 * 2, 'vendas atrás da fila não podem migrar para o regime de liderança');
  // isotônica: vazão nunca cresce com a fila
  const rates = m.throughput.bands.map((b) => b.perDay).filter((x) => x != null);
  for (let i = 1; i < rates.length; i++) assert.ok(rates[i] <= rates[i - 1], 'curva não pode subir com fila maior');
});

test('measureRates: fila que recebe tanto quanto drena tem saldo ~0 (e não vira tendência)', () => {
  const STEP = 2 * 60000, N = 8 * 60 / 2;      // 8h
  const t0 = Date.now() - (N + 1) * STEP;
  const rows = [];
  for (let i = 0; i <= N; i++) rows.push({ t: t0 + i * STEP, yourPrice: 24000, yourUnitsAhead: i % 2 ? 260 : 200 });
  const m = E.measureRates(rows, [{ t: t0 + 10 * STEP, units: 5, price: 24000 }], Date.now());
  assert.ok(m.queue, 'deve medir o fluxo');
  assert.ok(m.queue.drainPerDay > 1000 && m.queue.influxPerDay > 1000, 'dreno e chegadas são grandes');
  assert.ok(Math.abs(m.queue.netPerDay) < 0.2 * m.queue.drainPerDay, 'saldo tem de ficar no ruído');
  assert.ok(m.queue.meanQueue >= 200 && m.queue.meanQueue <= 260, 'fila típica medida');
  assert.ok(m.queue.arrivalsPerDay > 0 && m.queue.meanArrivalUnits > 0, 'chegadas contadas');
});

// ---------- projeção de escoamento ----------
test('projectClearance: transiente pela faixa + regime; sem vazão não inventa prazo', () => {
  const bands = [{ lo: 0, hi: 0, perDay: 3000 }, { lo: 1, hi: 100, perDay: 500 }, { lo: 101, hi: null, perDay: 200 }];
  // fila de agora (0) relaxa para a típica (200) em 1h: crédito só do que sai
  // nesse tempo, depois vazão de regime — liderar hoje não vale para sempre
  const lider = E.projectClearance({ q0: 0, myQty: 300, bands, rateRegime: 400, targetQueue: 200, tauDays: 1 / 24 });
  assert.ok(lider.days > 300 / 3000, 'não pode assumir que a liderança dura para sempre');
  assert.ok(lider.days < 300 / 200, 'nem ignorar que hoje você está na frente');
  // fila funda demais e vazão zero na faixa ⇒ não escoa no horizonte, e isso é
  // resposta, não "—"
  const nunca = E.projectClearance({ q0: 5000, myQty: 300, bands: [{ lo: 0, hi: null, perDay: 0 }], rateRegime: 0, targetQueue: 5000 });
  assert.ok(nunca.never && nunca.days === null, 'vazão medida ZERO na faixa = não escoa, e isso é resposta');
  assert.equal(E.projectClearance({ q0: 10, myQty: 300, bands: null, rateRegime: null }), null, 'sem base nenhuma devolve null para o chamador rotular');
  const parado = E.projectClearance({ q0: 500, myQty: 300, bands, rateRegime: 200, targetQueue: 500 });
  assert.ok(Math.abs(parado.days - 300 / 200) < 0.01, 'fila parada = estoque ÷ vazão de regime');
});

test('waitToFront: espera MEDIDA manda; sem ela, o fluxo; sem fluxo, o mercado — sempre rotulado', () => {
  assert.deepEqual(E.waitToFront({ q0: 0 }), { days: 0, basis: 'liderando' });
  const med = E.waitToFront({ q0: 100, meanQueue: 100, meanBlockMin: 120, blockRuns: 5 });
  assert.equal(med.basis, 'medido');
  assert.ok(Math.abs(med.days - 120 / 1440) < 1e-9);
  // fila 3× mais funda que a típica estica a espera medida
  const fundo = E.waitToFront({ q0: 300, meanQueue: 100, meanBlockMin: 120, blockRuns: 5 });
  assert.ok(Math.abs(fundo.days - 3 * med.days) < 1e-9, 'fila mais funda = espera maior');
  // sem corridas suficientes, o modelo do fluxo (M/G/∞)
  const fluxo = E.waitToFront({ q0: 100, meanQueue: 100, meanBlockMin: 120, blockRuns: 1, flowAt: { perHour: 4, lifeMin: 60 } });
  assert.equal(fluxo.basis, 'fluxo');
  assert.ok(fluxo.days > 0);
  const mercado = E.waitToFront({ q0: 100, dailyRate: 1000 });
  assert.deepEqual(mercado, { days: 0.1, basis: 'mercado' });
});

test('flowCurve/flowProject: preço pior = mais chegadas na frente e menos liderança', () => {
  const now = Date.now();
  const done = [];
  // 40 chegadas espalhadas entre 20k e 30k, todas com 30 min de vida
  for (let i = 0; i < 40; i++) done.push({ t: now - (40 - i) * 10 * 60e3, p: 20000 + i * 250, q: 50, l: 30 });
  const curve = E.flowCurve({ open: {}, done, upd: now }, { now });
  assert.ok(curve && curve.n === 40 && curve.lifeP50 === 30);
  const barato = E.flowProject(curve, 21000, true);
  const caro = E.flowProject(curve, 29000, true);
  assert.ok(caro.perHour > barato.perHour, 'preço pior tem mais gente entrando na frente');
  assert.ok(caro.duty < barato.duty, 'e menos tempo liderando');
  assert.ok(caro.steadyQueue > barato.steadyQueue, 'e fila típica maior');
  assert.ok(barato.duty <= 1 && caro.duty >= 0);
});

test('computePositioning usa a vazão medida e rotula quando não tem', () => {
  const rows = [
    { ssi: 'c1', store: 'A', price: 23000, qty: 200, seller: 'X' },
    { ssi: 'm1', store: 'MINHA LOJA', price: 24000, qty: 300, seller: 'EU', mine: true },
  ];
  const cfg = { shopNameMatch: 'MINHA' };
  const rate = { perDay: 2000, basis: 'modal' };
  const semMedida = E.computePositioning(rows, true, { avg: 24000 }, rate, cfg, null);
  assert.equal(semMedida.you.rateInfo.basis, 'mercado', 'sem medição o rótulo é mercado');
  const measured = {
    throughput: {
      bands: [{ lo: 0, hi: 0, hours: 6, units: 800, perDay: 3000 }, { lo: 1, hi: 100, hours: 6, units: 120, perDay: 480 }, { lo: 101, hi: 300, hours: 12, units: 100, perDay: 200 }, { lo: 301, hi: 800, hours: 1, units: 0, perDay: 200 }, { lo: 801, hi: null, hours: 0, units: 0, perDay: 200 }],
      coverageH: 25, units: 1020, effPerDay: 400, dutyShare: 0.2, meanLeadMin: 30, meanBlockMin: 120, leadRuns: 5, blockRuns: 6,
    },
    queue: { coverageH: 12, drainPerDay: 4000, influxPerDay: 3950, netPerDay: 50, arrivalsPerDay: 60, meanArrivalUnits: 55, meanQueue: 200, windowH: 48 },
  };
  const comMedida = E.computePositioning(rows, true, { avg: 24000 }, rate, cfg, measured);
  const you = comMedida.you;
  assert.equal(you.rateInfo.basis, 'medido');
  assert.equal(you.rateInfo.perDayNow, 200, 'a vazão de AGORA é a da faixa da fila atual (200 un. à frente)');
  assert.equal(you.rateInfo.queue.netSignificant, false, 'saldo de 50 contra dreno de 4.000 é ruído');
  assert.ok(you.daysToClearMine > 300 / 2000, 'medição não pode ser mais otimista que o teto do mercado aqui');
  assert.ok(Math.abs(you.daysToClearMine - 300 / 400) < 0.2, 'estoque ÷ vazão de regime medida, com o transiente');
  // ladder sem curva de fluxo ainda responde (cai na vazão de regime medida)
  assert.ok(comMedida.ladder.every((l) => l.daysToClearMine != null));
});
test('updateCompetitorIntel com pauseMy não conta cortes sobre seu preço', () => {
  const intel = { sellers: {}, pending: [] };
  const ctx = { intel, emitEvent: () => {}, pushNews: () => {} };
  const prev = { dataTs: 1000, rows: [mk('c1', 'X', 'CX', 25000, 10)], you: { price: 24000 } };
  const pos = { sorted: [mk('c1', 'X', 'CX', 23000, 10)], you: { price: 24000 }, bestComp: { ssi: 'c1' }, mine: [] };
  E.updateCompetitorIntel(ctx, 'FREYA', 'VENDA', prev, pos, { dataTs: 2000 }, { perDay: 2000 }, null, null, null, true);
  const s = intel.sellers[E.sellerKey({ seller: 'CX' })];
  assert.equal(s.undercuts || 0, 0, 'no modo repondo, corte abaixo do "seu preço" não conta');
});

// ---------- briefing/markdown ----------
test('mdTable sanitiza | e quebras de linha em nomes de loja', () => {
  const md = E.mdTable(['A'], [['Loja|Estranha\ncom quebra']]);
  const linhas = md.split('\n');
  assert.equal(linhas.length, 3, 'célula com \\n não pode quebrar a tabela');
  assert.ok(!linhas[2].includes('Loja|Estranha'), 'pipe cru quebraria a coluna');
});

// ---------- blindagem do agregado (spike de 16/08/2026 às 6h12) ----------
// Bug real: ~50 un. a 9.999.999z num único dia levaram o avgItemPrice do site
// (period=ALL ≈ média dos médios diários) de 25.708 a 37.514 e o dia corrente
// a médio 1,2M — gráfico espicado e âncoras (Equilíbrio/Mais margem) sugerindo
// preço ~46% acima do real. sanitizeMarketAvg troca pela mediana 7d completos.
const SERIES_SPIKE = [
  { date: '2026-08-16', min: 19900, max: 9999999, avg: 1207346, vol: 422 }, // dia corrente envenenado
  { date: '2026-08-15', min: 10000, max: 49000, avg: 24732, vol: 2892 },
  { date: '2026-08-14', min: 15000, max: 39999, avg: 23497, vol: 2360 },
  { date: '2026-08-13', min: 15000, max: 49999, avg: 23069, vol: 1880 },
  { date: '2026-08-12', min: 15000, max: 49999, avg: 22521, vol: 2315 },
  { date: '2026-08-11', min: 14999, max: 49999, avg: 25563, vol: 1836 },
  { date: '2026-08-10', min: 3999, max: 36000, avg: 26071, vol: 2110 },
  { date: '2026-08-09', min: 15000, max: 59000, avg: 28963, vol: 2357 },
];

test('agregado envenenado por venda-outlier vira mediana 7d, cru preservado', () => {
  const m = { min: 2499, max: 9999999, avg: 37514, vol: 62446 };
  E.sanitizeMarketAvg(m, SERIES_SPIKE);
  assert.equal(m.avg, 24732, 'mediana dos 7 dias completos');
  assert.equal(m.avgRaw, 37514, 'valor cru do site preservado');
  assert.equal(m.avgAdjusted, true);
});

test('agregado saudável passa intocado (sem avgRaw nem flag)', () => {
  const m = { min: 2499, max: 59999, avg: 25708, vol: 62422 };
  E.sanitizeMarketAvg(m, SERIES_SPIKE);
  assert.equal(m.avg, 25708);
  assert.ok(!('avgRaw' in m) && !m.avgAdjusted, 'nada de efeito colateral no caso normal');
});

test('sintético herdando dia envenenado (amanhã series[1] = 16/08) também é blindado', () => {
  const serieAmanha = [{ date: '2026-08-17', min: 20000, max: 30000, avg: 24000, vol: 100 }, ...SERIES_SPIKE];
  const m = { min: 2499, max: 9999999, avg: 1207346, vol: null, synthetic: true };
  E.sanitizeMarketAvg(m, serieAmanha);
  assert.equal(m.avg, 24732, 'mediana resiste ao dia ruim DENTRO da janela de 7 completos');
  assert.equal(m.avgRaw, 1207346);
});

test('série curta demais (<3 dias completos): sem base para julgar, passa como veio', () => {
  const m = { avg: 999999 };
  E.sanitizeMarketAvg(m, SERIES_SPIKE.slice(0, 3));
  assert.equal(m.avg, 999999);
  assert.ok(!m.avgAdjusted);
});

// ---------- política de notificação (spam de 🟢 Oportunidade, 20/08/2026) ----
// Bug real: 192 alertas em 6 dias (30/dia no pico), lucro MEDIANO de 16.478z,
// 41% deles com lucro ZERO, e a MESMA stack repetindo a cada 2 min. Cada
// asserção abaixo é uma das três travas.
const REF_REVENUE = 11_650_000; // vazão medida × preço: a receita/dia em jogo
const dumpEv = (o) => Object.assign({ ssi: 'D1', store: 'X', qty: 100, price: 20000, cost: 2000000, estProfit: 500000, margin: 0.25, refRevenue: REF_REVENUE }, o);
const T0 = 1_800_000_000_000;

test('gate: a MESMA listagem só notifica uma vez (sumir e voltar não é oportunidade nova)', () => {
  const store = {};
  assert.equal(E.gateNotify(store, 'dump', dumpEv(), {}, T0).send, true);
  const again = E.gateNotify(store, 'dump', dumpEv(), {}, T0 + 6 * 3600e3);
  assert.equal(again.send, false);
  assert.match(again.why, /já notificada/);
});

test('gate: materialidade do dump — lucro absoluto E margem, com os números reais', () => {
  // mediana histórica (16k de lucro): morre no lucro
  const a = E.gateNotify({}, 'dump', dumpEv({ ssi: 'A', estProfit: 16478, cost: 352000, margin: 16478 / 352000 }), {}, T0);
  assert.equal(a.send, false); assert.match(a.why, /lucro/);
  // stack grande com spread fino (413k de lucro, 17% de margem): morre na margem
  const b = E.gateNotify({}, 'dump', dumpEv({ ssi: 'B', estProfit: 412882, cost: 2359764, margin: 412882 / 2359764 }), {}, T0);
  assert.equal(b.send, false); assert.match(b.why, /margem/);
  // o alerta que o dono NÃO pode perder (561k, 57%): passa
  const c = E.gateNotify({}, 'dump', dumpEv({ ssi: 'C', estProfit: 560802, cost: 990000, margin: 560802 / 990000 }), {}, T0);
  assert.equal(c.send, true);
  // lucro zero (41% dos alertas de produção) nunca passa
  assert.equal(E.gateNotify({}, 'dump', dumpEv({ ssi: 'Z', estProfit: 0, margin: 0 }), {}, T0).send, false);
});

// O MESMO lucro é imperdível num item barato e irrelevante num caro: o piso
// é uma fração da receita/dia em jogo, não um número em zeny escolhido a dedo.
test('gate: o piso de lucro acompanha a escala do item (relativo, não mágico)', () => {
  const ev = { ssi: 'R', store: 'X', qty: 50, price: 10000, cost: 500000, estProfit: 300000, margin: 0.6 };
  const pequeno = E.gateNotify({}, 'dump', { ...ev, refRevenue: 2_000_000 }, {}, T0);
  assert.equal(pequeno.send, true, '300k num mercado de 2M/dia é 15% da receita: imperdível');
  const grande = E.gateNotify({}, 'dump', { ...ev, refRevenue: 200_000_000 }, {}, T0);
  assert.equal(grande.send, false, 'o mesmo 300k num mercado de 200M/dia é 0,15%: ruído');
  // piso absoluto no config vence o relativo (quem já calibrou manda)
  const fixo = E.gateNotify({}, 'dump', { ...ev, refRevenue: 200_000_000 }, { notify: { dumpMinProfit: 100000 } }, T0);
  assert.equal(fixo.send, true);
  // sem referência de receita não há como julgar materialidade: cala
  const cego = E.gateNotify({}, 'dump', ev, {}, T0);
  assert.equal(cego.send, false); assert.match(cego.why, /referência/);
});

test('gate: cadência — cooldown só cede para algo MUITO melhor, e há teto por hora', () => {
  const store = {};
  assert.equal(E.gateNotify(store, 'dump', dumpEv({ ssi: '1', estProfit: 400000, margin: 0.3 }), {}, T0).send, true);
  const logo = E.gateNotify(store, 'dump', dumpEv({ ssi: '2', estProfit: 500000, margin: 0.3 }), {}, T0 + 10 * 60000);
  assert.equal(logo.send, false, 'dentro do cooldown e não é 2× melhor');
  assert.equal(E.gateNotify(store, 'dump', dumpEv({ ssi: '3', estProfit: 900000, margin: 0.3 }), {}, T0 + 20 * 60000).send, true, '2× melhor fura o cooldown');
  assert.equal(E.gateNotify(store, 'dump', dumpEv({ ssi: '4', estProfit: 400000, margin: 0.3 }), {}, T0 + 3 * 3600e3).send, true, 'passado o cooldown, volta ao normal');
  // teto horário sobre TUDO
  const cap = { seen: {}, last: {}, h: { t: Math.floor(T0 / 3600e3) * 3600e3, n: 6 } };
  const capped = E.gateNotify(cap, 'undercut', { price: 100 }, {}, T0);
  assert.equal(capped.send, false); assert.match(capped.why, /teto/);
});

test('gate: ação repetida com alvo igual não re-notifica; ação diferente sim', () => {
  const store = {};
  const adv = { rule: 'R2-fila-tier', action: 'cortar', targetPrice: 23000 };
  assert.equal(E.gateNotify(store, 'acao', adv, {}, T0).send, true);
  assert.equal(E.gateNotify(store, 'acao', { ...adv, targetPrice: 22999 }, {}, T0 + 60000).send, false, '1z de diferença é ruído');
  assert.equal(E.gateNotify(store, 'acao', { ...adv, action: 'listar' }, {}, T0 + 120000).send, true, 'recomendação diferente passa');
  const store2 = {};
  assert.equal(E.gateNotify(store2, 'undercut', { price: 1 }, {}, T0).send, true);
  assert.equal(E.gateNotify(store2, 'undercut', { price: 2 }, {}, T0 + 5 * 60000).send, false, 'guerra de preço não vira metralhadora');
  assert.equal(E.gateNotify(store2, 'undercut', { price: 3 }, {}, T0 + 25 * 60000).send, true);
});

test('detectRegimeShift: primeira medição é linha de base; só dobrar (ou cair pela metade) avisa', () => {
  const you = (perDay) => ({ qtyTotal: 300, daysToClearMine: 300 / perDay, rateInfo: { basis: 'medido', perDay, arrivals: { ahead: { perHour: 4.2, meanUnits: 66, lifeMin: 41 } }, queue: { meanQueue: 190 } } });
  assert.equal(E.detectRegimeShift(you(500), null).first, true, 'sem histórico, só registra');
  assert.equal(E.detectRegimeShift({ rateInfo: { basis: 'mercado', perDay: 2000 } }, 500), null, 'sem base medida não existe patamar');
  const store = {};
  const pequeno = E.detectRegimeShift(you(700), 500);
  assert.equal(E.gateNotify(store, 'regime', pequeno, {}, T0).send, false, '1,4× é oscilação');
  const grande = E.detectRegimeShift(you(180), 500);
  assert.ok(grande.text.includes('CAIU'), 'texto diz a direção');
  assert.equal(E.gateNotify(store, 'regime', grande, {}, T0).send, true, '2,8× é mudança de patamar');
  assert.equal(E.gateNotify(store, 'regime', E.detectRegimeShift(you(60), 180), {}, T0 + 60 * 60000).send, false, 'cooldown de 6h segura o eco');
});

test('gate: escopos (servidores) não misturam histórico', () => {
  const store = {};
  const adv = (scope) => ({ rule: 'R2-fila-tier', action: 'cortar', targetPrice: 23000, scope });
  assert.equal(E.gateNotify(store, 'acao', adv('FREYA'), {}, T0).send, true);
  assert.equal(E.gateNotify(store, 'acao', adv('FREYA'), {}, T0 + 60000).send, false, 'mesmo servidor: cooldown vale');
  assert.equal(E.gateNotify(store, 'acao', adv('NIDHOGG'), {}, T0 + 60000).send, true, 'outro servidor tem história própria');
});

// ---------- agnosticismo: nada de número mágico por item ----------
test('adviceCfg resolve gatilhos RELATIVOS ao mercado; absoluto do config vence', () => {
  // item barato e líquido (preço 24k, 2.400 un./dia = 100 un./h)
  const barato = E.adviceCfg({}, { avg: 24000, dailyRate: 2400 });
  assert.equal(barato.tierBandZ, Math.round(24000 * E.DEFAULT_ADVICE.tierBandPct));
  assert.equal(barato.tierQueueMax, Math.round(100 * E.DEFAULT_ADVICE.tierQueueHours));
  assert.ok(barato.dumpBuyMax < 24000 && barato.dumpFollowFloor < 24000);
  // item caro e ilíquido (preço 200M, 12 un./dia): os MESMOS defaults servem
  const caro = E.adviceCfg({}, { avg: 200e6, dailyRate: 12 });
  assert.ok(caro.tierBandZ > 1e6, 'faixa de tier acompanha o preço');
  assert.ok(caro.dumpBuyMaxQty >= 1 && caro.dumpBuyMaxQty < 5, 'stack comprável acompanha a liquidez');
  // calibração manual vence
  const fixo = E.adviceCfg({ advice: { tierBandZ: 1000, dumpBuyMax: 22000 } }, { avg: 24000, dailyRate: 2400 });
  assert.equal(fixo.tierBandZ, 1000);
  assert.equal(fixo.dumpBuyMax, 22000);
  // sem mercado conhecido, gatilho relativo fica null e a regra NÃO dispara
  const cego = E.adviceCfg({}, null);
  assert.equal(cego.tierQueueMax, null);
  assert.equal(cego.dumpBuyMax, null);
  const pos = { betterIsLower: true, sorted: [], you: null, bestComp: null };
  assert.doesNotThrow(() => E.decideAction({ pos, sideKey: 'VENDA', rate: null, hourLocal: 12, rules: cego }));
});

test('appIdentity: marca e ticker saem do config, com default derivado do item', () => {
  const a = E.appIdentity({ appName: 'Meu Terminal', itemName: 'Manto de Ferro', itemId: 985 });
  assert.equal(a.name, 'Meu Terminal');
  assert.equal(a.ticker, 'MF', 'iniciais das palavras longas (conectivos fora) viram o símbolo');
  assert.equal(a.title, 'Meu Terminal · Manto de Ferro');
  assert.equal(E.appIdentity({ itemName: 'Elunium' }).ticker, 'ELUN', 'nome de uma palavra: primeiras letras');
  assert.equal(E.appIdentity({ itemName: 'Elunium', ticker: 'elu' }).ticker, 'ELU', 'config manda');
  assert.equal(E.appIdentity(null).name, 'Market Tracker', 'sem config, nome neutro (nunca o item de alguém)');
});

// Bug real, achado no modo demo: uma faixa com horas medidas e ZERO vendas
// (madrugada liderando sem comprador) zerava o teto e, pela isotônica,
// arrastava todas as faixas mais fundas para zero. O KPI dizia "não escoa"
// mesmo com vazão de calendário positiva.
test('faixa sem nenhuma venda não zera as outras (ausência de amostra ≠ vazão zero)', () => {
  const STEP = 2 * 60000, N = 12 * 60 / 2;
  const t0 = Date.now() - (N + 1) * STEP;
  const rows = [], sales = [];
  for (let i = 0; i <= N; i++) {
    // primeira metade liderando (e sem vender nada), segunda metade com fila
    rows.push({ t: t0 + i * STEP, yourPrice: 24000, yourUnitsAhead: i < N / 2 ? 0 : 150 });
  }
  for (let i = N / 2 + 1; i < N; i += 12) sales.push({ t: t0 + i * STEP + 60e3, units: 30, price: 24000 });
  const m = E.measureRates(rows, sales, Date.now());
  assert.ok(m.throughput.effPerDay > 0, 'a vazão de calendário existe');
  const rates = m.throughput.bands.map((b) => b.perDay);
  assert.ok(rates.every((r) => r > 0), `nenhuma faixa pode ficar em zero por falta de amostra (veio ${rates.join(', ')})`);
  // e a projeção continua respondendo em vez de dizer "não escoa"
  const proj = E.projectClearance({ q0: 150, myQty: 300, bands: m.throughput.bands, rateRegime: m.throughput.effPerDay });
  assert.ok(proj.days > 0 && !proj.never, 'com vazão medida positiva o estoque escoa');
});
