'use strict';
const { nf, fmtDur } = require('./util');

const DEFAULT_NOTIFY = {
  dumpMinProfitPct: 0.025,  // lucro mínimo = 2,5% da receita/dia em jogo (item-agnóstico)
  dumpMinProfit: null,      // piso ABSOLUTO em zeny (opcional; vence o relativo)
  dumpMinMargin: 0.20,      // lucro ÷ custo (evita "lucro grande" de stack enorme com spread fino)
  dumpCooldownMin: 120,
  dumpBeatFactor: 2,        // dentro do cooldown, só passa o dobro do último
  actionCooldownMin: 30,
  actionPriceEps: 0.02,     // alvo mexeu menos que isso ⇒ mesma recomendação
  undercutCooldownMin: 20,  // guerra de preço não vira metralhadora
  regimeFactor: 2,          // vazão tem de dobrar (ou cair pela metade)
  regimeCooldownMin: 360,
  maxPerHour: 6,            // rede de segurança sobre TUDO que passa pelo gate
  seenMax: 150,             // teto do mapa de identidade (ssi -> quando notificou)
};
const notifyCfg = (cfg) => Object.assign({}, DEFAULT_NOTIFY, (cfg && cfg.notify) || {});

// store (kv `notify`): { seen: {ssi:t}, last: {kind:{t,v}}, h: {t,n} }
// Retorna { send, why } — `why` entra no log/feed para a decisão ser auditável.
function gateNotify(store, kind, item, cfg, nowMs) {
  const N = notifyCfg(cfg);
  const now = nowMs || Date.now();
  const s = store && typeof store === 'object' ? store : {};
  s.seen = s.seen || {}; s.last = s.last || {}; s.h = s.h || { t: 0, n: 0 };
  // escopo (servidor/lado) separa históricos que não podem se misturar: dois
  // servidores têm patamares de vazão e recomendações independentes
  const lk = item && item.scope ? kind + ':' + item.scope : kind;
  const last = s.last[lk] || null;
  const since = last ? now - last.t : Infinity;
  const deny = (why) => ({ send: false, why });
  let value = null;

  if (kind === 'dump') {
    const id = item.ssi ? String(item.ssi) : `${item.store}|${item.qty}|${item.price}`;
    if (s.seen[id]) return deny('listagem já notificada');
    const profit = item.estProfit || 0;
    const margin = item.margin != null ? item.margin : (item.cost > 0 ? profit / item.cost : 0);
    // piso de lucro: absoluto se configurado, senão uma fração da receita
    // diária em jogo (vazão × preço) — 300k num item de 23k é o mesmo "peso"
    // que 3M num item de 230k. Sem referência de receita não há como julgar
    // materialidade: cala em vez de chutar.
    const minProfit = N.dumpMinProfit != null ? N.dumpMinProfit
      : (item.refRevenue > 0 ? item.refRevenue * N.dumpMinProfitPct : null);
    if (minProfit == null) return deny('sem referência de receita para julgar o lucro');
    if (profit < minProfit) return deny(`lucro ${nf(Math.round(profit))}z < mínimo ${nf(Math.round(minProfit))}z`);
    if (margin < N.dumpMinMargin) return deny(`margem ${Math.round(margin * 100)}% < mínima ${Math.round(N.dumpMinMargin * 100)}%`);
    if (since < N.dumpCooldownMin * 60000 && profit < (last.v || 0) * N.dumpBeatFactor) {
      return deny(`cooldown (${Math.round(since / 60000)} min do último) e não é ${N.dumpBeatFactor}× melhor`);
    }
    value = profit;
    s.seen[id] = now;
  } else if (kind === 'acao') {
    // mesma ação com alvo praticamente igual não é notícia nova
    if (last && last.rule === item.rule && last.action === item.action) {
      const a = item.targetPrice, b = last.target;
      const same = a == null || b == null || Math.abs(a - b) <= Math.abs(b) * N.actionPriceEps;
      if (same && since < N.actionCooldownMin * 60000) return deny('mesma recomendação, alvo dentro da margem de ruído');
    }
    value = item.targetPrice != null ? item.targetPrice : 0;
  } else if (kind === 'undercut') {
    if (since < N.undercutCooldownMin * 60000) return deny(`cooldown de undercut (${Math.round(since / 60000)} min)`);
    value = item.price || 0;
  } else if (kind === 'regime') {
    const cur = item.perDay || 0, prev = last ? last.v : null;
    if (!(cur > 0)) return deny('sem vazão medida');
    // linha de base não é notícia — e `t: 0` para o cooldown não punir a
    // PRIMEIRA mudança de patamar de verdade
    if (prev == null) { s.last[lk] = { t: 0, v: cur }; return { send: false, why: 'primeira medição (linha de base)' }; }
    const ratio = cur > prev ? cur / prev : prev / cur;
    if (ratio < N.regimeFactor) return deny(`variação ${(ratio).toFixed(1)}× abaixo do gatilho (${N.regimeFactor}×)`);
    if (since < N.regimeCooldownMin * 60000) return deny(`cooldown de regime (${Math.round(since / 60000)} min)`);
    value = cur;
  }

  // teto horário: rede de segurança contra qualquer surpresa nova
  const hourStart = Math.floor(now / 3600e3) * 3600e3;
  if (s.h.t !== hourStart) s.h = { t: hourStart, n: 0 };
  if (s.h.n >= N.maxPerHour) return deny(`teto de ${N.maxPerHour} notificações nesta hora`);
  s.h.n++;

  s.last[lk] = { t: now, v: value, rule: item.rule, action: item.action, target: item.targetPrice };
  // poda do mapa de identidade (mantém os mais recentes)
  const ids = Object.keys(s.seen);
  if (ids.length > N.seenMax) {
    for (const id of ids.sort((a, b) => s.seen[a] - s.seen[b]).slice(0, ids.length - N.seenMax)) delete s.seen[id];
  }
  return { send: true, why: 'passou nos critérios' };
}

// ---------- mudança de PATAMAR do escoamento ----------
// A notificação que só existe porque a vazão passou a ser medida: quando a
// vazão de regime dobra ou cai pela metade, a decisão de preço/farm muda de
// verdade — e isso não aparece em nenhum alerta de linha do livro. Compara com
// o último patamar NOTIFICADO (não com o tick anterior), então oscilação não
// dispara. Retorna null sem base medida.
function detectRegimeShift(you, prevNotified) {
  const ri = you && you.rateInfo;
  if (!ri || ri.basis !== 'medido' || !(ri.perDay > 0)) return null;
  const cur = ri.perDay;
  if (prevNotified == null) return { perDay: cur, first: true };
  const up = cur > prevNotified;
  const ratio = up ? cur / prevNotified : prevNotified / cur;
  const ar = ri.arrivals && ri.arrivals.ahead;
  const qtyT = you.qtyTotal != null ? you.qtyTotal : you.qty;
  const txt = `Escoamento mudou de patamar: sua vazão ${up ? 'SUBIU' : 'CAIU'} de ~${nf(Math.round(prevNotified))} para ~${nf(Math.round(cur))} un./dia (${ratio.toFixed(1)}×). ` +
    `Suas ${nf(qtyT)} un. ${you.clearNever ? 'não escoam no horizonte de projeção' : `escoam em ~${fmtDur(you.daysToClearMine)}`} neste preço` +
    (ar ? `; entram ~${ar.perHour.toFixed(ar.perHour < 1 ? 2 : 1)} lojas/h na sua frente com ~${nf(ar.meanUnits)} un.${ar.lifeMin != null ? `, sumindo em ~${Math.round(ar.lifeMin)} min` : ''}` : '') +
    (ri.queue && ri.queue.meanQueue != null ? ` (fila típica ~${nf(ri.queue.meanQueue)} un.)` : '') + '.';
  return { perDay: cur, prev: prevNotified, ratio, up, text: txt };
}
module.exports = { DEFAULT_NOTIFY, notifyCfg, gateNotify, detectRegimeShift };
