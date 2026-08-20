'use strict';
const { nf, z, pct, fmtDur, percentile, RATE_BASIS_TXT } = require('./util');
const { flowProject } = require('./flow');
const { projectClearance, waitToFront } = require('./rates');

// ---------- posicionamento ----------
// O site inverte os rótulos: VENDA (você vendendo) é `storeType=BUY`. Toda
// lógica de direção deriva de `betterIsLower`, nunca do storeType cru. Só o
// lado VENDA é coletado (ver README, Escopo).
const SIDES = [
  { key: 'VENDA', storeType: 'BUY', betterIsLower: true },
];

function simulate(competitors, price, betterIsLower) {
  let unitsAhead = 0, rank = 1;
  for (const r of competitors) {
    const ahead = betterIsLower ? r.price < price : r.price > price;
    if (ahead || r.price === price) { unitsAhead += r.qty; rank++; } // empate: pessimista
  }
  return { price, rank, unitsAhead };
}

// Empate de preço é pessimista e determinístico: a ordem real de venda num
// empate é desconhecida, então o concorrente empatado conta como vendendo
// ANTES de você (mine por último; ssi desempata para estabilidade entre ciclos).
function rankBook(list, betterIsLower) {
  const sorted = [...list].sort((a, b) =>
    (betterIsLower ? a.price - b.price : b.price - a.price) ||
    ((a.mine ? 1 : 0) - (b.mine ? 1 : 0)) ||
    String(a.ssi).localeCompare(String(b.ssi)));
  let cum = 0;
  sorted.forEach((r, i) => { r.rank = i + 1; r.unitsAhead = cum; cum += r.qty; });
  return sorted;
}

// Contexto de medição, montado uma vez por ciclo: a ladder e a sua posição
// precisam falar a mesma língua, senão o KPI e o degrau do seu preço brigam.
function rateContext(measured, dailyRate) {
  const M = measured || {};
  const tp = M.throughput || null;
  const qf = M.queue || null;
  const curve = M.flow || null;
  const bands = tp && tp.bands && tp.bands.length ? tp.bands : null;
  // vazão de CALENDÁRIO realizada: já mistura liderança, fila e madrugada
  const effRate = tp && tp.effPerDay > 0 ? tp.effPerDay : null;
  const fallback = effRate || dailyRate;
  const rateAtQ = (q) => {
    if (bands) for (const b of bands) if (q <= (b.hi == null ? Infinity : b.hi)) return b.perDay != null ? b.perDay : fallback;
    return fallback;
  };
  const days = (units) => (units === 0 ? 0 : dailyRate > 0 ? units / dailyRate : null);
  return { tp, qf, curve, bands, effRate, dailyRate, rateAtQ, days, measuredBase: !!(bands && effRate) };
}

// Âncoras de preço: FRENTE real do livro ↔ média PRATICADA. Nunca a mediana das
// listagens (inflada por ofertas caras paradas) nem o extremo histórico.
function priceAnchors(front, avg, median, betterIsLower) {
  if (betterIsLower) {
    return {
      fast: front != null ? front - 1 : median,
      balanced: front != null && avg != null ? Math.round((front + avg) / 2) : (median || front),
      margin: avg != null ? Math.round(avg) : median,
    };
  }
  const fast = front != null ? front + 1 : median;
  const margin = avg != null ? Math.round(avg) : median;
  return { fast, balanced: fast != null && margin != null ? Math.round((fast + margin) / 2) : median, margin };
}

// Um degrau da ladder: e se eu estivesse NESTE preço? O dreno medido vale só
// para a posição atual, então cada degrau é projetado pelo fluxo de chegadas
// melhores que ele — duty (Poisson) e a fila que se formaria ali (Little).
function ladderRung(tag, price, competitors, betterIsLower, myQty, ctx) {
  const s = simulate(competitors, price, betterIsLower);
  const pr = ctx.curve ? flowProject(ctx.curve, price, betterIsLower) : null;
  const duty = pr && pr.duty != null ? pr.duty : null;
  let rateRegime = ctx.effRate || ctx.dailyRate;
  let targetQueue = ctx.qf ? ctx.qf.meanQueue : null;
  let tauDays = null;
  if (duty != null) {
    targetQueue = pr.steadyQueue;
    tauDays = pr.lifeMin ? pr.lifeMin / 1440 : null;
    if (ctx.bands) rateRegime = Math.round(duty * ctx.rateAtQ(0) + (1 - duty) * ctx.rateAtQ(pr.steadyQueue || 0));
  }
  // sem faixas medidas a projeção ainda responde no ritmo do mercado: a ladder
  // existe para COMPARAR preços, e "—" em todas não compara nada
  const proj = (ctx.bands || rateRegime) ? projectClearance({ q0: s.unitsAhead, myQty, bands: ctx.bands, rateRegime, targetQueue, tauDays }) : null;
  const w = waitToFront({ q0: s.unitsAhead, meanQueue: targetQueue, flowAt: pr, dailyRate: ctx.dailyRate });
  return {
    tag, ...s,
    daysToStart: w ? w.days : ctx.days(s.unitsAhead),
    daysToClearMine: proj ? proj.days : null,
    clearNever: proj && proj.never ? true : undefined,
    duty: duty != null ? Math.round(duty * 1000) / 1000 : undefined,
    perDay: rateRegime != null ? Math.round(rateRegime) : undefined,
  };
}

// Sua posição: quando você chega à frente, em quanto tempo o estoque sai e em
// cima de que evidência — o `rateInfo` é o que o dashboard e o briefing citam.
function yourPosition(you0, mine, myQty, betterIsLower, ctx) {
  if (!you0) return null;
  const { tp, qf, curve, bands, effRate, dailyRate, days, measuredBase } = ctx;
  // a fila que precisa sair antes da SUA ÚLTIMA unidade é a de concorrentes à
  // frente da pior vitrine — unitsAhead(pior) inclui as suas melhores
  const worst = mine[mine.length - 1] || null;
  const compAhead = worst ? Math.max(0, worst.unitsAhead - (myQty - worst.qty)) : null;
  // A vazão por faixa é propriedade estável do mercado (mede em 7d), mas quanto
  // você lidera muda de um dia para o outro — e a vazão realizada carrega o duty
  // ANTIGO junto. Com o fluxo medido, o regime é recomposto com o duty de AGORA.
  const flowYou = curve ? flowProject(curve, you0.price, betterIsLower) : null;
  const dutyNow = flowYou && flowYou.duty != null ? flowYou.duty : null;
  const regimeRate = measuredBase && dutyNow != null
    ? Math.round(dutyNow * ctx.rateAtQ(0) + (1 - dutyNow) * ctx.rateAtQ(flowYou.steadyQueue || 0))
    : effRate;
  // saldo da fila só manda no movimento quando NÃO é ruído: dreno e chegadas
  // são da ordem de milhares/dia e a diferença costuma ser <1%
  const netSignificant = !!(qf && Math.abs(qf.netPerDay) >= 0.2 * Math.max(qf.drainPerDay, qf.influxPerDay, 1));
  const tauDays = curve && curve.lifeMean ? curve.lifeMean / 1440 : (tp && tp.meanBlockMin ? tp.meanBlockMin / 1440 : 1 / 24);
  const targetQueue = netSignificant && qf.netPerDay > 0 ? 0 : (qf ? qf.meanQueue : null);
  const clear = measuredBase
    ? projectClearance({ q0: compAhead, myQty, bands, rateRegime: regimeRate, targetQueue, tauDays, netPerDay: qf ? qf.netPerDay : null, netSignificant })
    : null;
  const wait = waitToFront({
    q0: you0.unitsAhead, meanQueue: qf ? qf.meanQueue : null,
    meanBlockMin: tp ? tp.meanBlockMin : null, blockRuns: tp ? tp.blockRuns : 0,
    flowAt: flowYou, dailyRate,
  });
  const marketFallback = compAhead == null ? null
    : (() => { const a = days(compAhead), b = days(myQty); return a == null || b == null ? null : a + b; })();
  const round3 = (x) => (x == null ? null : Math.round(x * 1000) / 1000);
  return {
    ...you0, qtyTotal: myQty, vitrines: mine.length,
    daysToStart: wait ? wait.days : days(you0.unitsAhead),
    daysToClearMine: clear ? clear.days : marketFallback,
    clearNever: clear && clear.never ? true : undefined,
    rateInfo: {
      basis: measuredBase ? 'medido' : 'mercado',
      perDay: measuredBase ? regimeRate : dailyRate,
      effPerDay: effRate,
      dutyNow: round3(dutyNow),
      dutyBasis: dutyNow != null ? 'fluxo' : (tp ? 'observado' : null),
      perDayNow: clear ? clear.ratePerDayNow : null,
      horizonDays: clear ? clear.horizonDays : null,
      startBasis: wait ? wait.basis : null,
      bands: bands || null,
      coverageH: tp ? tp.coverageH : null,
      units: tp ? tp.units : null,
      duty: tp ? tp.dutyShare : null,
      meanLeadMin: tp ? tp.meanLeadMin : null,
      meanBlockMin: tp ? tp.meanBlockMin : null,
      queue: qf ? {
        netPerDay: qf.netPerDay, drainPerDay: qf.drainPerDay, influxPerDay: qf.influxPerDay,
        arrivalsPerDay: qf.arrivalsPerDay, meanArrivalUnits: qf.meanArrivalUnits,
        meanQueue: qf.meanQueue, windowH: qf.windowH, coverageH: qf.coverageH, netSignificant,
      } : null,
      arrivals: curve ? {
        perHour: curve.perHour, meanUnits: curve.meanUnits, hours: curve.h, n: curve.n,
        lifeP50: curve.lifeP50, lifeP75: curve.lifeP75, lifeMean: curve.lifeMean,
        ahead: flowYou ? {
          perHour: Math.round(flowYou.perHour * 100) / 100, meanUnits: flowYou.meanUnits,
          lifeMin: flowYou.lifeMin != null ? Math.round(flowYou.lifeMin) : null,
          duty: round3(flowYou.duty), steadyQueue: flowYou.steadyQueue,
        } : null,
      } : null,
    },
  };
}

// cfg: { shopNameMatch, slowDaysThreshold, myQtyFallback }
// measured (opcional): measureRates + flowCurve. Com ele, "dias p/ escoar" sai
// da vazão MEDIDA por profundidade de fila; sem ele, do ritmo do mercado,
// sempre rotulado como tal.
function computePositioning(list, betterIsLower, market, rate, cfg, measured) {
  const dailyRate = rate ? rate.perDay : null;
  const sorted = rankBook(list, betterIsLower);
  const competitors = sorted.filter((r) => !r.mine);
  const mine = sorted.filter((r) => r.mine);
  const bestComp = competitors[0] || null;
  const median = percentile(competitors.map((r) => r.price).sort((a, b) => a - b), 0.5);
  const ctx = rateContext(measured, dailyRate);

  const avg = market ? market.avg : median;
  const { fast, balanced, margin } = priceAnchors(bestComp ? bestComp.price : avg, avg, median, betterIsLower);
  // estoque = soma de TODAS as suas vitrines, não só a melhor-ranqueada
  const myQty = mine.length ? mine.reduce((s, r) => s + r.qty, 0) : (cfg.myQtyFallback || 0);
  const rung = (tag, price) => ladderRung(tag, price, competitors, betterIsLower, myQty, ctx);
  const ladder = [
    fast != null ? rung(betterIsLower ? 'Vender rápido' : 'Comprar rápido', fast) : null,
    balanced != null ? rung('Equilíbrio', balanced) : null,
    margin != null ? rung(betterIsLower ? 'Mais margem' : 'Mais barato', margin) : null,
  ].filter(Boolean);

  const you = yourPosition(mine[0] || null, mine, myQty, betterIsLower, ctx);
  const insights = buildInsights({ mine, competitors, bestComp, market, betterIsLower, median, sorted, rate, you, cfg });
  return {
    betterIsLower, sorted, mine, best: sorted[0] || null, bestComp, median,
    totalUnits: sorted.reduce((s, r) => s + r.qty, 0), dailyRate, you, ladder, insights,
  };
}
function buildInsights({ mine, competitors, bestComp, market, betterIsLower, median, sorted, rate, you, cfg }) {
  const items = [];
  const push = (level, text) => items.push({ level, text });
  const act = betterIsLower ? 'vendem' : 'compram';
  const dailyRate = rate ? rate.perDay : null;

  if (market) {
    let t = `Faixa praticada (histórico): ${z(market.min)}–${z(market.max)} · média ${z(market.avg)}`;
    if (market.vol != null) t += ` · volume acumulado ${nf(market.vol)} un.`;
    if (market.avgAdjusted) t += ` (média ajustada — agregado do site em ${z(market.avgRaw)}, distorcido por venda-outlier)`;
    if (market.synthetic) t += ' (estimada da série diária — agregado indisponível)';
    push('info', t);
  }
  if (bestComp) {
    let t = `Frente do livro: ${z(bestComp.price)} (mais ${betterIsLower ? 'barato' : 'alto'}) · ${sorted.length} ofertas ativas.`;
    if (median != null && market && ((betterIsLower && median > market.avg * 1.15) || (!betterIsLower && median < market.avg * 0.85))) t += ` (mediana das listagens ${z(median)} distorcida por ofertas ${betterIsLower ? 'caras' : 'baixas'} paradas.)`;
    push('info', t);
    if (!betterIsLower && market && bestComp.price > market.avg * 1.15) {
      push('warn', `Maior lance (${z(bestComp.price)}) está ${pct(bestComp.price, market.avg)}% acima da média praticada — liderar a COMPRA está caro; avalie o Equilíbrio.`);
    }
  }

  if (!sorted.length) {
    push('warn', 'Livro deste lado veio vazio na última coleta (sem ofertas ativas ou coleta indisponível/limitada) — nada para posicionar.');
    return { items, headline: 'Livro vazio' };
  }
  if (!you) {
    push('bad', `Sua loja "${cfg.shopNameMatch}" não está no livro deste lado (offline ou fora da faixa).`);
    if (bestComp) push('warn', `Para liderar a fila: ${z(betterIsLower ? bestComp.price - 1 : bestComp.price + 1)} (${betterIsLower ? 'abaixo do mais barato' : 'acima do maior lance'}, ${z(bestComp.price)}).`);
    return { items, headline: 'Não listada' };
  }

  const aheadShops = competitors.filter((c) => (betterIsLower ? c.price <= you.price : c.price >= you.price)).length;
  const tiedShops = competitors.filter((c) => c.price === you.price).length;

  if (you.unitsAhead === 0) {
    push('good', `Você lidera a fila a ${z(you.price)} — 0 un. à frente, ${betterIsLower ? 'venda' : 'compra'} imediata.`);
    const next = competitors.find((c) => (betterIsLower ? c.price > you.price : c.price < you.price));
    if (next) {
      const room = Math.abs(next.price - you.price) - 1;
      if (room > 0) push('info', `Folga de ${z(room)}/un: o próximo está em ${z(next.price)}. Dá para ${betterIsLower ? 'subir' : 'baixar'} até ${z(betterIsLower ? next.price - 1 : next.price + 1)} sem perder a ponta.`);
    }
  } else {
    const ri0 = you.rateInfo || {};
    const dTxt = fmtDur(you.daysToStart);
    // fila que não abre é FATO, não ausência de dado: com saldo medido ≤0 a
    // frente nunca chega, e dizer "—" esconderia a única conclusão que importa
    const startTxt = dTxt ? `~${dTxt} até você chegar à frente${ri0.startBasis === 'medido' ? ', pela sua espera medida' : ri0.startBasis === 'fluxo' ? ', pelo fluxo de chegadas' : ''}` : null;
    let t = `Você está em ${you.rank}º a ${z(you.price)}: ${nf(you.unitsAhead)} un. de ${aheadShops} loja(s) ${act} antes das suas${startTxt ? ` (${startTxt})` : ''}.`;
    if (tiedShops > 0) t += ` Inclui ${tiedShops} loja(s) empatada(s) no seu preço — empate assume o pior caso.`;
    push('warn', t);
    if (bestComp) { const lead = betterIsLower ? bestComp.price - 1 : bestComp.price + 1; push('info', `Para zerar a fila e liderar: ${z(lead)} (${z(Math.abs(you.price - lead))}/un ${betterIsLower ? 'abaixo' : 'acima'} do seu preço).`); }
  }

  const ri = you.rateInfo || {};
  const mktTxt = dailyRate ? `~${nf(Math.round(dailyRate))} un./dia (${RATE_BASIS_TXT[rate.basis] || rate.basis})` : 'calibrando';
  const qtyT = you.qtyTotal != null ? you.qtyTotal : you.qty;
  if (ri.basis === 'medido') {
    // base = vazão de CALENDÁRIO realizada (mistura liderança, fila e vale da
    // madrugada); o "agora" é a faixa medida da fila em que você está.
    const nowRate = ri.perDayNow != null ? ri.perDayNow : ri.perDay;
    const pctTxt = (d) => (d >= 0.1 ? Math.round(d * 100) : (d * 100).toFixed(1)) + '%';
    // o duty de AGORA (fluxo das últimas horas) manda na projeção; o observado
    // na janela longa fica como contraste — é ele que denuncia mudança de regime
    const dutyTxt = ri.dutyNow != null
      ? `e o fluxo de agora te dá ${pctTxt(ri.dutyNow)} do tempo na frente${ri.duty != null ? ` (foram ${pctTxt(ri.duty)} nas ${ri.coverageH}h medidas)` : ''}`
      : (ri.duty != null ? `liderou ${pctTxt(ri.duty)} desse tempo` : null);
    const baseTxt = `Na SUA vazão MEDIDA (${ri.coverageH}h observadas, ${nf(ri.units)} un. vendidas): ~${nf(Math.round(nowRate))} un./dia com ${nf(you.unitsAhead)} un. à frente${dutyTxt ? `, ${dutyTxt}` : ''}`;
    if (you.clearNever) {
      push('bad', `${baseTxt} — neste preço suas ${nf(qtyT)} un. NÃO escoam em ${ri.horizonDays} dias: a fila à frente se mantém e a vazão não cobre o estoque. Para mudar isso, corte o preço (veja a ladder) ou espere o mercado esvaziar.`);
    } else {
      push(you.daysToClearMine > (cfg.slowDaysThreshold || 7) ? 'warn' : 'good',
        `${baseTxt} — suas ${nf(qtyT)} un.${you.vitrines > 1 ? ` (somadas as ${you.vitrines} vitrines)` : ''} escoam em ~${fmtDur(you.daysToClearMine)} ${you.vitrines > 1 ? 'nos preços atuais' : 'neste preço'}.`);
    }
  } else if (you.daysToClearMine != null) {
    push(you.daysToClearMine > (cfg.slowDaysThreshold || 7) ? 'warn' : 'good',
      `No ritmo do mercado (${mktTxt}; a medição da SUA vazão por profundidade de fila substitui o teto conforme a coleta acumula), suas ${nf(qtyT)} un.${you.vitrines > 1 ? ` (somadas as ${you.vitrines} vitrines)` : ''} escoam em ~${fmtDur(you.daysToClearMine)} ${you.vitrines > 1 ? 'nos preços atuais' : 'neste preço'}.`);
  } else {
    push('info', 'Velocidade de escoamento ainda calibrando (série diária chega no 1º ciclo). Defina "dailyVolume" no config para forçar um valor.');
  }
  // O que governa o escoamento: quem entra na sua frente e quanto dura.
  const arr = ri.arrivals && ri.arrivals.ahead ? ri.arrivals.ahead : null;
  if (arr && arr.perHour > 0) {
    const q = ri.queue;
    // saldo abaixo do ruído NÃO vira tendência: dizer "drena 35 un./dia" com
    // 4.588 entrando e 4.553 saindo seria precisão inventada
    const saldo = !q ? null : !q.netSignificant
      ? `entra praticamente o mesmo que sai (${nf(q.drainPerDay)} × ${nf(q.influxPerDay)} un./dia): a fila não abre nem fecha sozinha`
      : q.netPerDay > 0 ? `a fila drena ${nf(q.netPerDay)} un./dia líquidas` : `a fila CRESCE ${nf(-q.netPerDay)} un./dia`;
    push(q && !(q.netSignificant && q.netPerDay > 0) ? 'warn' : 'info',
      `Fluxo da sua frente: entram ~${arr.perHour.toFixed(arr.perHour < 1 ? 2 : 1)} lojas/h abaixo de ${z(you.price)} com ~${nf(arr.meanUnits)} un. cada${arr.lifeMin != null ? `, e cada uma some em ~${arr.lifeMin >= 60 ? `${(arr.lifeMin / 60).toFixed(1)}h` : `${Math.round(arr.lifeMin)} min`}` : ''}${saldo ? ` — ${saldo}` : ''}${q && q.meanQueue != null ? ` (fila típica ~${nf(q.meanQueue)} un.)` : ''}.`);
  }
  if (market) {
    if (you.price < market.avg) push('good', `Seu preço está ${pct(you.price, market.avg)}% abaixo da média histórica — competitivo para ${betterIsLower ? 'vender' : 'comprar barato'}.`);
    else if (you.price > market.avg) push('warn', `Seu preço está ${pct(you.price, market.avg)}% acima da média histórica (${z(Math.round(market.avg))}).`);
    else push('info', `Seu preço está na média histórica (${z(Math.round(market.avg))}).`);
  }

  if (mine.length > 1) push('info', `Você tem ${mine.length} vitrines aqui (${mine.map((m) => m.rank + 'º').join(', ')}) — evite competir consigo mesmo.`);

  return { items, headline: you.unitsAhead === 0 ? 'Liderando' : `${you.rank}º · ${nf(you.unitsAhead)} un. à frente${you.daysToStart != null ? ' · ~' + fmtDur(you.daysToStart) : ''}` };
}

// ---------- alertas por delta entre ciclos ----------
// cfg: { alertMinUnitsDelta }. mktDv (opcional): ΔV do volume cumulativo do
// servidor neste ciclo — dá o veredito PRELIMINAR venda × fechamento nos
// sumiços (o definitivo sai na conciliação do resolvePending, ~10 min).

module.exports = { SIDES, simulate, computePositioning, buildInsights };
