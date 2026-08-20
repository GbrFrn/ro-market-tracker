'use strict';
const { norm, nf, z, sellerKey } = require('./util');

// ---------- alertas por delta entre ciclos ----------
// cfg: { alertMinUnitsDelta }. mktDv (opcional): ΔV do volume cumulativo do
// servidor neste ciclo — dá o veredito PRELIMINAR venda × fechamento nos
// sumiços (o definitivo sai na conciliação do resolvePending, ~10 min).
function buildDeltaAlerts(prev, pos, betterIsLower, cfg, mktDv) {
  if (!prev || !prev.rows || !prev.rows.length) return [];
  const items = [];
  const you = pos.you, pYou = prev.you;
  const bc = pos.bestComp, pbc = prev.bestComp;

  if (bc && pbc && bc.price !== pbc.price) {
    const dir = bc.price > pbc.price ? 'subiu' : 'caiu';
    const worse = betterIsLower ? bc.price < pbc.price : bc.price > pbc.price;
    items.push({ level: worse ? 'warn' : 'info', text: `Δ Frente do livro ${dir}: ${z(pbc.price)} → ${z(bc.price)}.` });
  }
  if (you && pYou) {
    if (you.price !== pYou.price) items.push({ level: 'info', text: `Δ Seu preço mudou: ${z(pYou.price)} → ${z(you.price)}.` });
    if (you.rank !== pYou.rank) items.push({ level: you.rank < pYou.rank ? 'good' : 'warn', text: `Δ Seu rank: ${pYou.rank}º → ${you.rank}º.` });
    const dAhead = you.unitsAhead - pYou.unitsAhead;
    if (dAhead !== 0 && Math.abs(dAhead) >= (cfg.alertMinUnitsDelta || 20)) {
      items.push({ level: dAhead < 0 ? 'good' : 'warn', text: `Δ Fila à sua frente ${dAhead < 0 ? 'encolheu' : 'cresceu'} ${nf(Math.abs(dAhead))} un. (${nf(pYou.unitsAhead)} → ${nf(you.unitsAhead)}).` });
    }
  }
  if (you && prev.rows.some((r) => r.ssi)) {
    const better = (price, ref) => (betterIsLower ? price <= ref : price >= ref);
    const prevIds = new Set(prev.rows.map((r) => r.ssi));
    const entrants = pos.sorted.filter((r) => !r.mine && r.ssi && !prevIds.has(r.ssi) && better(r.price, you.price));
    const curIds = new Set(pos.sorted.map((r) => r.ssi));
    const gone = pYou ? prev.rows.filter((r) => !r.mine && r.ssi && !curIds.has(r.ssi) && better(r.price, pYou.price)) : [];
    // RELISTAGEM: mesmo vendedor saiu E entrou no mesmo ciclo — é UM evento
    const who = (r) => `"${r.store}"${r.seller ? ` · ${r.seller}` : ''}`; // loja · personagem (identidade rastreada)
    const keyOf = (r) => norm(r.seller || r.store || '');
    const goneByKey = new Map(gone.filter((g) => keyOf(g)).map((g) => [keyOf(g), g]));
    const entrantsClean = [];
    for (const e of entrants) {
      const g = keyOf(e) ? goneByKey.get(keyOf(e)) : null;
      if (g) {
        goneByKey.delete(keyOf(e));
        const changed = e.qty !== g.qty || e.price !== g.price;
        items.push({ level: 'info', text: `Δ ${who(e)} relistou a loja${changed ? `: ${nf(g.qty)} un. a ${z(g.price)} → ${nf(e.qty)} un. a ${z(e.price)}` : ` (fechou e reabriu — ${nf(e.qty)} un. a ${z(e.price)}, sem mudança)`}.` });
      } else entrantsClean.push(e);
    }
    for (const e of entrantsClean.slice(0, 3)) items.push({ level: 'warn', text: `Δ Loja nova à sua frente: ${who(e)} a ${z(e.price)} (${nf(e.qty)} un.).` });
    for (const g of [...goneByKey.values()].slice(0, 3)) {
      const verdict = mktDv == null ? 'vendeu tudo ou fechou; conciliação com o volume sai em ~10 min'
        : mktDv === 0 ? 'o mercado não registrou NENHUMA venda no intervalo — quase certamente fechou/moveu a loja'
        : mktDv >= g.qty ? `venda integral possível (mercado absorveu ${nf(mktDv)} un. no intervalo)`
        : `mercado absorveu só ${nf(mktDv)} un. no intervalo — no máximo parte vendeu, provavelmente fechou`;
      items.push({ level: 'good', text: `Δ Loja saiu da sua frente: ${who(g)} (estava a ${z(g.price)}, ${nf(g.qty)} un. — ${verdict}).` });
    }
  }
  if (items.length) pos.insights.items.unshift(...items);
  return items;
}

// ---------- vendas por hora do dia (horário de pico) ----------
// Δ do volume CUMULATIVO do servidor entre ciclos consecutivos, somado pela
// hora local da DETECÇÃO. rows: histórico de UM lado (mVol se repete entre os
// lados). hourOf(ts) → 0-23 no fuso do dono. Buracos de coleta >3h ficam de
// fora (a hora da detecção não representaria a hora real da venda).
function volumeByHour(rows, hourOf) {
  const sorted = [...rows].filter((r) => r.mVol != null).sort((a, b) => a.t - b.t);
  const byHour = new Array(24).fill(0);
  let total = 0;
  for (let i = 1; i < sorted.length; i++) {
    const dv = sorted[i].mVol - sorted[i - 1].mVol;
    if (dv <= 0 || sorted[i].t - sorted[i - 1].t > 3 * 3600e3) continue;
    byHour[hourOf(sorted[i].t)] += dv; total += dv;
  }
  return { byHour, total };
}

// ---------- atribuição de mudanças na fila à sua frente ----------
// Quem aumentou/diminuiu a fila entre dois ciclos: compara, por vendedor, as
// unidades de CONCORRENTES à frente do seu preço (empate conta contra, mesma
// pessimismo do rank). Retorna { items: [{n, d}], youMoved? } ou null.
// d>0 = entrou/repôs estoque na sua frente; d<0 = vendeu/saiu/reprecificou p/ trás.
// youMoved: seu preço mudou entre os ciclos — a fila foi recalculada em outra
// referência, então parte da mudança é efeito SEU, não dos concorrentes.
function aheadAttribution(prev, pos, betterIsLower) {
  if (!prev || !prev.rows || !prev.rows.length || !prev.you || !pos.you) return null;
  const aheadOf = (rows, myPrice) => {
    const m = new Map();
    for (const r of rows) {
      if (r.mine) continue;
      if (betterIsLower ? r.price <= myPrice : r.price >= myPrice) {
        const k = sellerKey(r);
        // identidade exibida = PERSONAGEM (é por ele que o tracker acompanha
        // concorrentes; a loja é só a vitrine do momento), loja como fallback
        const e = m.get(k) || { n: r.seller || r.store || '?', qty: 0 };
        e.qty += r.qty; m.set(k, e);
      }
    }
    return m;
  };
  const prevM = aheadOf(prev.rows, prev.you.price);
  const curM = aheadOf(pos.sorted, pos.you.price);
  const items = [];
  for (const [k, e] of curM) { const p = prevM.get(k); const d = e.qty - (p ? p.qty : 0); if (d) items.push({ n: e.n, d }); }
  for (const [k, p] of prevM) if (!curM.has(k)) items.push({ n: p.n, d: -p.qty });
  if (!items.length) return null;
  items.sort((a, b) => b.d - a.d);
  const out = { items: items.slice(0, 6) };
  if (prev.you.price !== pos.you.price) out.youMoved = true;
  return out;
}

// ---------- undercut: você ERA 1º e deixou de ser ----------
// Dispara no ciclo da TRANSIÇÃO (liderava antes, não lidera agora) — cobre
// listagem nova, reprecificação e relistagem mais agressiva; empate também
// conta (o empate é pessimista). Retorna null sem transição.
function detectUndercut(prev, pos, sideKey, betterIsLower) {
  if (!prev || !prev.you || !pos.you || !pos.bestComp) return null;
  if (prev.you.unitsAhead !== 0 || pos.you.unitsAhead === 0) return null;
  const bc = pos.bestComp;
  const diff = betterIsLower ? pos.you.price - bc.price : bc.price - pos.you.price;
  if (diff < 0) return null;
  const aheadShops = pos.sorted.filter((r) => !r.mine && (betterIsLower ? r.price <= pos.you.price : r.price >= pos.you.price)).length;
  const how = diff === 0
    ? `EMPATOU com seu preço (${z(bc.price)} — empate conta contra você)`
    : betterIsLower
      ? `${z(diff)} mais barato que você (${z(bc.price)} vs seu ${z(pos.you.price)})`
      : `${z(diff)} acima do seu lance (${z(bc.price)} vs seu ${z(pos.you.price)})`;
  // impacto MEDIDO da perda de liderança: a vazão da faixa 0 × a da fila que
  // acabou de se formar. É o número que decide se vale cortar ou esperar.
  const bands = pos.you.rateInfo && pos.you.rateInfo.bands;
  const rateAt = (q) => {
    if (!bands) return null;
    for (const b of bands) if (q <= (b.hi == null ? Infinity : b.hi)) return b.perDay;
    return null;
  };
  const rLead = rateAt(0), rNow = rateAt(pos.you.unitsAhead);
  const impacto = rLead != null && rNow != null && rLead > rNow
    ? ` Sua vazão medida cai de ~${nf(rLead)} para ~${nf(rNow)} un./dia enquanto essa fila estiver na frente.` : '';
  return {
    store: bc.store, seller: bc.seller || '', price: bc.price, qty: bc.qty, diff, yourPrice: pos.you.price,
    ratePerDay: rNow, rateLead: rLead,
    text: `"${bc.store}"${bc.seller ? ` · ${bc.seller}` : ''} tomou sua liderança: listou ${nf(bc.qty)} un. ${how}. Você caiu de 1º para ${pos.you.rank}º — ${nf(pos.you.unitsAhead)} un. de ${aheadShops} loja(s) agora ${sideKey === 'COMPRA' ? 'compram' : 'vendem'} antes de você.${impacto}`,
  };
}

module.exports = { buildDeltaAlerts, volumeByHour, aheadAttribution, detectUndercut };
