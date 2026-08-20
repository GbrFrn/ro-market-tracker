'use strict';
const { nf, z } = require('./util');

// ---------- conciliação de venda pendente com o volume do mercado ----------
// O agregado do site traz o volume CUMULATIVO de vendas do servidor a cada
// ciclo. Desde o ciclo ANTERIOR ao sumiço total das suas vitrines
// (rec.mktVolBefore), o mercado inteiro absorveu ΔV unidades — então NO
// MÁXIMO ΔV das suas podem ter sido vendidas. ΔV=0 (após a janela de espera,
// p/ o agregado alcançar) PROVA que não foi venda e resolve sozinho; ΔV>0
// vira teto anotado e a decisão continua com o dono.
function reconcilePendingSale(rec, curVol, nowMs, windowMs) {
  if (!rec || !rec.pending || rec.mktRecon || rec.mktVolBefore == null || curVol == null) return null;
  if (nowMs - rec.t < windowMs) return null;
  const dv = Math.max(0, curVol - rec.mktVolBefore);
  return { dv, proves: dv === 0 };
}

// aplica o veredito (muta rec); retorna o texto para o feed
function applyReconciliation(rec, verdict, nowMs) {
  const store = rec.store ? `"${rec.store}"` : 'Sua loja';
  rec.mktRecon = { dv: verdict.dv, at: nowMs };
  if (verdict.proves) {
    const orig = rec.units || 0;
    rec.pending = false; rec.outcome = 'fechada'; rec.auto = true;
    rec.origUnits = orig; rec.units = 0; rec.confirmedAt = nowMs;
    rec.text = `${store} — conciliado com o volume do mercado: o servidor não vendeu NENHUMA unidade do item no período, então as ${nf(orig)} un. não foram venda — loja fechada/recriada.`;
    return rec.text;
  }
  return verdict.dv >= (rec.units || 0)
    ? `${store}: o mercado absorveu ${nf(verdict.dv)} un. desde o sumiço — venda integral das suas ${nf(rec.units)} un. é plausível; confirme no dashboard.`
    : `${store}: o mercado absorveu só ${nf(verdict.dv)} un. desde o sumiço — no máximo ${nf(verdict.dv)} das suas ${nf(rec.units)} un. podem ter sido vendidas; confirme no dashboard.`;
}

// ---------- detecção de vendas ----------
// Decomposta por certeza, e correta com qualquer número de vitrines:
//  1) queda de qty numa listagem que SOBREVIVE = venda CERTA (não dá para tirar
//     unidades sem fechar a vitrine), avaliada ao preço anterior;
//  2) vitrine que SOME é compensada com a que aparece no mesmo ciclo
//     (relistagem); o excedente é AMBÍGUO e vira pendência para o dono
//     confirmar — nunca venda confirmada de ofício.
function detectSales(prev, pos, sideKey) {
  if (!prev || !prev.mine || !prev.mine.length) return [];
  if (!prev.mine.some((r) => r.ssi)) return [];
  const verb = sideKey === 'VENDA' ? 'vendeu' : 'comprou';
  const curBySsi = new Map(pos.mine.map((r) => [r.ssi, r]));
  const prevSsi = new Set(prev.mine.map((p) => p.ssi));
  const events = [];
  for (const p of prev.mine) {
    if (!p.ssi) continue;
    const cur = curBySsi.get(p.ssi);
    if (cur && cur.qty < p.qty) {
      const extra = cur.price !== p.price ? ` (preço agora ${z(cur.price)})` : '';
      events.push({ units: p.qty - cur.qty, price: p.price, store: p.store, text: `"${p.store}" ${verb} ${nf(p.qty - cur.qty)} un. a ${z(p.price)} — restam ${nf(cur.qty)} un.${extra}` });
    }
  }
  const vanished = prev.mine.filter((p) => p.ssi && !curBySsi.has(p.ssi));
  const vanishedUnits = vanished.reduce((s, r) => s + r.qty, 0);
  const appearedUnits = pos.mine.filter((r) => r.ssi && !prevSsi.has(r.ssi)).reduce((s, r) => s + r.qty, 0);
  const remainder = vanishedUnits - appearedUnits;
  if (vanished.length && remainder > 0) {
    // preço médio ponderado das vitrines que sumiram (as unidades eram delas)
    const price = Math.round(vanished.reduce((s, r) => s + r.qty * r.price, 0) / vanishedUnits);
    const stores = [...new Set(vanished.map((v) => v.store))].join('", "');
    events.push({
      units: remainder, price, store: vanished[0].store, soldOut: true, pending: true,
      text: pos.mine.length
        ? `Vitrine "${stores}" saiu do livro e ${nf(remainder)} un. (a ~${z(price)}) não voltaram nas demais: ${verb} ou fechou/renovou essa vitrine? Confirme no dashboard.`
        : `"${stores}" saiu do livro: ${verb} as últimas ${nf(remainder)} un. a ${z(price)}? Pode ter sido venda, recriação ou renovação da loja — confirme no dashboard.`,
    });
  }
  return events;
}

// ---------- confirmação de desfecho pelo dono ----------
// Sumiço TOTAL das vitrines entra em detectSales como `pending` (venda real ×
// recriação com o mesmo estoque × renovação com estoque somado são
// indistinguíveis pelo livro — só o dono sabe). Esta é a correção do registro
// quando ele confirma, usada pelos DOIS runtimes (POST /api/sales/confirm).
// outcome: 'vendeu' (unitsRaw opcional para venda parcial antes de fechar) |
// 'recriei' | 'renovei'. Muta e retorna o próprio rec.
const SALE_OUTCOMES = ['vendeu', 'recriei', 'renovei'];
function resolveSaleOutcome(rec, outcome, unitsRaw) {
  const orig = rec.units || 0;
  const units = outcome === 'vendeu' ? Math.max(0, Math.min(orig, Number.isFinite(+unitsRaw) ? Math.round(+unitsRaw) : orig)) : 0;
  const store = rec.store ? `"${rec.store}"` : 'Sua loja';
  rec.pending = false; rec.outcome = outcome; rec.origUnits = orig; rec.units = units; rec.confirmedAt = Date.now();
  rec.text = outcome === 'vendeu'
    ? (units === orig
      ? `${store} — confirmado pelo dono: vendeu as últimas ${nf(units)} un. a ${z(rec.price)}.`
      : `${store} — confirmado pelo dono: vendeu ${nf(units)} das ${nf(orig)} un. a ${z(rec.price)} antes de fechar.`)
    : outcome === 'recriei'
      ? `${store} — confirmado pelo dono: loja recriada com o mesmo estoque (${nf(orig)} un.) — não foi venda.`
      : `${store} — confirmado pelo dono: loja renovada com estoque adicionado — não foi venda (${nf(orig)} un. voltaram ao livro).`;
  return rec;
}

// ---------- inteligência de concorrentes ----------
// ctx: { intel, emitEvent(ev), pushNews(category, level, text) }

module.exports = { reconcilePendingSale, applyReconciliation, detectSales, SALE_OUTCOMES, resolveSaleOutcome };
