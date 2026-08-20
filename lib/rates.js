'use strict';
const { meanOf } = require('./util');

// ---------- medição da vazão do dono ----------
// O ritmo do mercado é um teto que não descreve posição nenhuma: a vazão cai
// uma ordem de grandeza conforme a fila à frente cresce, e boa parte das
// vendas acontece COM fila na frente. Daqui saem três medidas, todas de uma
// passada sobre o histórico que o tick já carrega:
//   queue       fluxo da fila à frente: dreno, chegadas, saldo, fila típica
//   throughput  vazão por FAIXA DE PROFUNDIDADE + duty cycle + corridas
//   frontRate   vazão liderando, base das projeções da ladder
// Sem cobertura mínima cada medida vem null e quem consome cai no ritmo do
// mercado. Sempre ROTULADO, nunca troque o rótulo sem trocar a base.
const MEASURE_MAX_GAP_MS = 30 * 60000;
// A venda é DETECTADA no fim do ciclo (na nuvem, no tick do brain ~1 min
// depois): ela pertence ao último intervalo fechado antes dela. Não ao
// intervalo em que apareceu. Sem esta folga toda venda cairia no regime
// seguinte, e uma liderança de 2 min levaria o crédito da fila inteira.
const SALE_LAG_MS = 5 * 60000;
// Faixas de profundidade da fila (un. de concorrentes à frente). Bordas
// grosseiras de propósito: o que muda a vazão é a ORDEM DE GRANDEZA da fila, e
// faixa estreita demais não junta amostra para medir nada.
const DEPTH_BANDS = [[0, 0], [1, 100], [101, 300], [301, 800], [801, Infinity]];
const bandIndex = (q) => {
  for (let i = 0; i < DEPTH_BANDS.length; i++) if (q <= DEPTH_BANDS[i][1]) return i;
  return DEPTH_BANDS.length - 1;
};

function measureRates(rows, sales, nowMs) {
  const sorted = [...rows].filter((r) => r.yourPrice != null).sort((a, b) => a.t - b.t);
  const H48 = nowMs - 48 * 3600e3, H7D = nowMs - 7 * 864e5;
  // 1) intervalos VÁLIDOS (você no livro, sem lacuna de coleta, fora do modo
  //    repondo estoque, loja fechando/reabrindo poluiria dreno e vazão).
  const iv = [];
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1], b = sorted[i], dt = b.t - a.t;
    if (dt <= 0 || dt > MEASURE_MAX_GAP_MS || b.t < H7D) continue;
    if (a.restocking || b.restocking) continue;
    if (a.yourUnitsAhead == null || b.yourUnitsAhead == null) continue;
    iv.push({ t0: a.t, t1: b.t, dt, q: a.yourUnitsAhead, dq: b.yourUnitsAhead - a.yourUnitsAhead, same: a.yourPrice === b.yourPrice, units: 0 });
  }
  // 2) vendas confirmadas atribuídas ao intervalo que as produziu (ponteiro
  //    único: as duas listas estão em ordem de tempo).
  const sl = (sales || []).filter((s) => s && !s.pending && (s.units || 0) > 0 && s.t >= H7D).sort((a, b) => a.t - b.t);
  let j = 0;
  for (const s of sl) {
    while (j + 1 < iv.length && iv[j + 1].t1 <= s.t) j++;
    const seg = iv[j];
    if (!seg || s.t <= seg.t0 || s.t - seg.t1 > SALE_LAG_MS) continue;
    seg.units += s.units;
  }
  // 3) vazão por faixa + duty cycle + corridas de cada regime.
  const bands = DEPTH_BANDS.map(([lo, hi]) => ({ lo, hi: hi === Infinity ? null : hi, ms: 0, units: 0 }));
  const leadRuns = [], blockRuns = [];
  let leadMs = 0, obsMs = 0, unitsAll = 0, qSum = 0;
  let runLead = null, runMs = 0, runEnd = 0;
  for (const s of iv) {
    const b = bands[bandIndex(s.q)];
    b.ms += s.dt; b.units += s.units;
    obsMs += s.dt; unitsAll += s.units; qSum += s.q * s.dt;
    const lead = s.q === 0;
    if (lead) leadMs += s.dt;
    // corrida quebra na troca de regime E em qualquer buraco entre intervalos
    // (o que houve no buraco é desconhecido. Emendar inventaria duração)
    if (runLead === null || lead !== runLead || s.t0 - runEnd > 1) {
      if (runLead !== null) (runLead ? leadRuns : blockRuns).push(runMs);
      runLead = lead; runMs = 0;
    }
    runMs += s.dt; runEnd = s.t1;
  }
  if (runLead !== null) (runLead ? leadRuns : blockRuns).push(runMs);
  const perDay = (u, ms) => (ms > 0 ? u / (ms / 864e5) : null);
  // ISOTÔNICA: mais fila NUNCA pode significar mais vazão (o comprador leva o
  // mais barato primeiro). Faixa sem amostra herda a anterior; faixa medida
  // acima da anterior é ruído de amostra pequena e vira o teto dela. Sem isso
  // uma venda solta numa faixa funda deixa a projeção otimista justamente onde
  // ela deveria ser conservadora.
  // Faixa com horas mas NENHUMA venda é ausência de amostra, não vazão zero
  // medida: uma madrugada liderando sem comprador zeraria o teto e, pela
  // isotônica, arrastaria todas as faixas mais fundas para zero junto. Nesse
  // caso a faixa herda a vizinha em vez de virar teto.
  let carry = null;
  for (const b of bands) {
    b.perDay = b.ms >= 30 * 60000 && b.units > 0 ? perDay(b.units, b.ms) : null;
    if (b.perDay == null) b.perDay = carry;
    else if (carry != null) b.perDay = Math.min(b.perDay, carry);
    if (b.perDay != null) carry = b.perDay;
  }
  // faixas rasas ainda sem nada a herdar: completa com a primeira medida
  for (let i = bands.length - 2; i >= 0; i--) if (bands[i].perDay == null) bands[i].perDay = bands[i + 1].perDay;
  const obsH = obsMs / 3600e3;
  const throughput = obsH >= 6 && unitsAll > 0 ? {
    bands: bands.map((b) => ({ lo: b.lo, hi: b.hi, hours: Math.round(b.ms / 3600e3 * 10) / 10, units: b.units, perDay: b.perDay == null ? null : Math.round(b.perDay) })),
    coverageH: Math.round(obsH), units: unitsAll,
    effPerDay: Math.round(perDay(unitsAll, obsMs)),
    dutyShare: Math.round((leadMs / obsMs) * 1000) / 1000,
    leadH: Math.round((leadMs / 3600e3) * 10) / 10,
    meanLeadMin: leadRuns.length ? Math.round(meanOf(leadRuns) / 60000) : null,
    meanBlockMin: blockRuns.length ? Math.round(meanOf(blockRuns) / 60000) : null,
    leadRuns: leadRuns.length, blockRuns: blockRuns.length,
  } : null;
  // 4) fluxo da fila à frente. Só intervalos com o MESMO preço seu: mudou o
  //    preço, a fila mudou de referência e o Δ não é dreno nem chegada.
  const queueIn = (since) => {
    let drained = 0, influx = 0, span = 0, nIn = 0, qs = 0, qms = 0;
    for (const s of iv) {
      if (s.t1 < since) continue;
      qs += s.q * s.dt; qms += s.dt;
      if (!s.same) continue;
      span += s.dt;
      if (s.dq < 0) drained -= s.dq; else if (s.dq > 0) { influx += s.dq; nIn++; }
    }
    const cov = span / 3600e3;
    if (cov < 6) return null;
    const days = span / 864e5;
    return {
      coverageH: Math.round(cov), drained, influx,
      drainPerDay: Math.round(drained / days), influxPerDay: Math.round(influx / days),
      netPerDay: Math.round((drained - influx) / days),
      arrivalsPerDay: Math.round((nIn / days) * 10) / 10,
      meanArrivalUnits: nIn ? Math.round(influx / nIn) : null,
      meanQueue: qms ? Math.round(qs / qms) : null,
    };
  };
  // janela CURTA manda quando tem cobertura (regime de mercado muda em dias);
  // 7d é a rede de segurança. Sempre rotulada pelo windowH.
  const q48 = queueIn(H48), q7 = queueIn(H7D);
  const queue = q48 ? { ...q48, windowH: 48 } : (q7 ? { ...q7, windowH: 168 } : null);
  const front = bands[0];
  const frontRate = front.ms >= 4 * 3600e3 && front.units > 0
    ? { perDay: perDay(front.units, front.ms), frontHours: Math.round(front.ms / 3600e3), units: front.units } : null;
  return { queue, throughput, frontRate };
}

// ---------- projeção de escoamento ----------
// Duas partes: TRANSIENTE (a fila de agora relaxa até a fila típica no tempo
// de vida de uma listagem, e enquanto isso você vende na vazão medida da faixa
// em que ela está) e REGIME (o resto do estoque sai na vazão de regime: a de
// calendário medida, ou duty·frente + (1-duty)·fila para um preço hipotético).
// Um modelo determinístico não volta à frente sozinho: é o duty cycle que
// representa as rajadas de liderança.
function projectClearance(o) {
  const opts = o || {};
  const myQty = Math.max(0, opts.myQty || 0);
  const horizon = opts.horizonDays || 30;
  const q0 = Math.max(0, opts.q0 || 0);
  const bands = Array.isArray(opts.bands) && opts.bands.length ? opts.bands : null;
  const regime = opts.rateRegime > 0 ? opts.rateRegime : null;
  const rateAt = (q) => {
    if (bands) for (const b of bands) if (q <= (b.hi == null ? Infinity : b.hi)) return b.perDay != null ? b.perDay : regime;
    return regime;
  };
  const bandOf = (q) => {
    if (!bands) return { lo: 0, hi: null };
    for (const b of bands) if (q <= (b.hi == null ? Infinity : b.hi)) return b;
    return bands[bands.length - 1];
  };
  const out = { days: null, never: false, ratePerDayNow: rateAt(q0), horizonDays: horizon };
  if (!myQty) { out.days = 0; return out; }
  if (regime == null && out.ratePerDayNow == null) return null;   // sem base: quem chama rotula e cai no mercado
  const target = Number.isFinite(opts.targetQueue) ? Math.max(0, opts.targetQueue) : q0;
  const tau = opts.tauDays > 0 ? opts.tauDays : 1 / 24;
  const slope = opts.netSignificant && Number.isFinite(opts.netPerDay) && opts.netPerDay !== 0
    ? -opts.netPerDay
    : (target !== q0 ? (target - q0) / tau : 0);
  let t = 0, q = q0, left = myQty, guard = 0;
  while (left > 0 && t < horizon && slope !== 0 && q !== target && guard++ < 12) {
    const r = rateAt(q) || 0;
    const b = bandOf(q);
    let dtEdge;
    if (slope < 0) { const stop = Math.max(target, (b.lo || 0) - 1); dtEdge = q > stop ? (q - stop) / -slope : 0; }
    else { const stop = Math.min(target, b.hi == null ? Infinity : b.hi + 1); dtEdge = q < stop ? (stop - q) / slope : 0; }
    const dtSell = r > 0 ? left / r : Infinity;
    const dt = Math.min(dtEdge, dtSell, horizon - t);
    if (!Number.isFinite(dt)) break;
    if (dt > 0) { left -= r * dt; t += dt; q = slope < 0 ? Math.max(target, q + slope * dt) : Math.min(target, q + slope * dt); }
    else q = slope < 0 ? Math.max(target, q - 1) : Math.min(target, q + 1);  // já na borda: passa para a faixa vizinha
    if (left <= 0.0001) { left = 0; break; }
  }
  if (left > 0) {
    const r = regime != null ? regime : rateAt(q) || 0;
    if (r > 0) { t += left / r; left = 0; }
  }
  if (left > 0 || t > horizon) { out.never = true; out.days = null; } else out.days = t;
  return out;
}

// Tempo até você CHEGAR À FRENTE. A fila não drena em linha reta: ela flutua em
// torno de uma média (chegadas × vida), então "unidades à frente ÷ ritmo" é
// ficção: a espera se MEDE. Em ordem de evidência:
//   1. corrida BLOQUEADA média do seu próprio histórico, esticada quando a
//      fila de agora está mais funda que a típica;
//   2. modelo M/G/∞ do fluxo: com λ chegadas/h de vida L, o tempo médio até a
//      frente abrir é ~(e^(λ·L) − 1)/λ, mesma conta que dá o duty cycle e que
//      bateu com o medido neste mercado (2,2h medidas × 3,6h do modelo);
//   3. sem medição, a divisão antiga pelo ritmo do mercado, ROTULADA.
function waitToFront(o) {
  const q0 = Math.max(0, (o && o.q0) || 0);
  if (!q0) return { days: 0, basis: 'liderando' };
  const stretch = o.meanQueue > 0 ? Math.max(1, q0 / o.meanQueue) : 1;
  if (o.meanBlockMin > 0 && (o.blockRuns || 0) >= 3) return { days: (o.meanBlockMin / 1440) * stretch, basis: 'medido' };
  const f = o.flowAt;
  if (f && f.perHour > 0 && f.lifeMin > 0) {
    const rho = Math.min(f.perHour * (f.lifeMin / 60), 8); // e^8 já significa "não chega"
    return { days: ((Math.exp(rho) - 1) / f.perHour / 24) * stretch, basis: 'fluxo' };
  }
  return o.dailyRate > 0 ? { days: q0 / o.dailyRate, basis: 'mercado' } : null;
}
// cfg: { shopNameMatch, slowDaysThreshold, myQtyFallback }
// measured (opcional): saída de measureRates + `flow` (flowCurve). Com ele,
// "dias p/ escoar" para de ser divisão pelo teto do mercado e passa a integrar
// a SUA vazão medida por profundidade de fila enquanto a fila anda no saldo
// medido (chegadas × dreno); a ladder projeta cada preço pelo fluxo de
// chegadas MELHORES que ele. Sem medição, tudo cai no ritmo do mercado,
// ROTULADO como tal.

module.exports = { measureRates, projectClearance, waitToFront, DEPTH_BANDS };
