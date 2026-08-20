'use strict';
const { nf, z, fmtDur, percentile } = require('./util');

// ---------- motor de ação ----------
// Reduz o livro a UMA recomendação por ciclo, com regras fixas e auditáveis.
//
// Os gatilhos são relativos ao mercado, não números mágicos: um limite em zeny
// ou em unidades só vale para o item em que foi calibrado. Preço vira % da
// média praticada; fila vira HORAS DE FLUXO (ritmo diário / 24). Quem já
// calibrou o próprio item põe o valor absoluto em `config.advice` — ele vence.
const DEFAULT_ADVICE = {
  smallStackHours: 0.7,   // fila ≤ ~40 min de fluxo: stack pequeno, drena sozinho
  tierBandPct: 0.04,      // "seu tier" = concorrentes até 4% abaixo do seu preço
  tierQueueHours: 1.35,   // fila no tier ≥ ~1h20 de fluxo ⇒ cortar
  dumpFollowPct: 0.87,    // abaixo de 87% da média praticada é dump: nunca corte atrás
  dumpBuyMaxPct: 0.85,    // dump comprável: preço ≤ 85% da média…
  dumpBuyMaxHours: 1.5,   // …e stack ≤ ~1h30 de fluxo (revenda rápida no seu tier)
  dryMinutes: 45,         // seca: minutos sem venda sua p/ disparar corte em hora quente
  dryHourStart: 16,
  dryHourEnd: 23,
  hardFloor: null,        // piso duro de corte, em zeny (só você sabe seu custo)
  reactWindowMin: 30,     // corte ≤ isto após VOCÊ mover ⇒ concorrente "reage a você"
  // Absolutos opcionais — presentes, vencem o relativo correspondente:
  smallStackMax: null, tierBandZ: null, tierQueueMax: null,
  dumpFollowFloor: null, dumpBuyMax: null, dumpBuyMaxQty: null,
};

// Resolve os gatilhos para ESTE mercado. ctx: { avg, dailyRate } — a média
// praticada e o ritmo do mercado do momento. Sem contexto (primeiros ciclos), o
// gatilho relativo fica `null` e a regra que depende dele simplesmente NÃO
// dispara: melhor calada que chutando um número.
function adviceCfg(cfg, ctx) {
  const A = Object.assign({}, DEFAULT_ADVICE, (cfg && cfg.advice) || {});
  const avg = ctx && ctx.avg > 0 ? ctx.avg : null;
  const perHour = ctx && ctx.dailyRate > 0 ? ctx.dailyRate / 24 : null;
  const pick = (fixed, base, factor) => (fixed != null ? fixed : base != null ? Math.max(1, Math.round(base * factor)) : null);
  A.smallStackMax = pick(A.smallStackMax, perHour, A.smallStackHours);
  A.tierBandZ = pick(A.tierBandZ, avg, A.tierBandPct);
  A.tierQueueMax = pick(A.tierQueueMax, perHour, A.tierQueueHours);
  A.dumpFollowFloor = pick(A.dumpFollowFloor, avg, A.dumpFollowPct);
  A.dumpBuyMax = pick(A.dumpBuyMax, avg, A.dumpBuyMaxPct);
  A.dumpBuyMaxQty = pick(A.dumpBuyMaxQty, perHour, A.dumpBuyMaxHours);
  return A;
}

// Um stack é "dump comprável" quando os DOIS gatilhos existem e ele cabe nos
// dois. Sem gatilho resolvido não há dump — nunca um `undefined` virando 0.
const isDumpBuy = (r, A) => !!(A.dumpBuyMax && A.dumpBuyMaxQty && !r.mine && r.price <= A.dumpBuyMax && r.qty > 0 && r.qty <= A.dumpBuyMaxQty);
// deps: pos (computePositioning), rate {perDay}, hourLocal 0-23 (fuso do dono),
// sinceLastSaleMin (min desde a última venda SUA confirmada neste lado; null =
// sem registro), comps (competitorsSummary do ciclo anterior — p/ nota de
// farmer), volHours ({byHour,total} — p/ dica de janela de renovação) e `rules`
// (gatilhos JÁ resolvidos por adviceCfg: quem chama é que conhece o mercado —
// e `advice` neste código é sempre a RECOMENDAÇÃO, nunca o gatilho).
function decideAction({ pos, sideKey, rate, hourLocal, sinceLastSaleMin, comps, volHours, rules, dumpWin }) {
  if (sideKey !== 'VENDA' || !pos || !pos.betterIsLower) return null;
  const A = rules || adviceCfg(null, null);
  const you = pos.you, bc = pos.bestComp;
  const perHour = rate && rate.perDay ? rate.perDay / 24 : null;
  const drainTxt = (units) => (perHour ? `~${Math.max(1, Math.round((units / perHour) * 60))} min no ritmo do mercado` : 'ritmo ainda calibrando');
  const competitors = pos.sorted.filter((r) => !r.mine);
  const ahead = you ? competitors.filter((r) => r.price <= you.price) : []; // empate pessimista
  const tierAhead = you && A.tierBandZ ? ahead.filter((r) => r.price >= you.price - A.tierBandZ).reduce((s, r) => s + r.qty, 0) : 0;
  const dumpAhead = you && A.dumpFollowFloor ? ahead.filter((r) => r.price < A.dumpFollowFloor).reduce((s, r) => s + r.qty, 0) : 0;
  const tiedUnits = you ? ahead.filter((r) => r.price === you.price).reduce((s, r) => s + r.qty, 0) : 0;
  const notes = [];

  // dump comprável no livro (estado, não transição — o alerta de transição é
  // detectDumpOpportunity): comprar o stack e revender no seu tier
  let dumpBuy = null;
  const dumpCand = competitors.filter((r) => isDumpBuy(r, A)).sort((a, b) => a.price - b.price)[0];
  if (dumpCand) {
    const ref = you ? you.price : null;
    const profit = ref != null ? (ref - dumpCand.price) * dumpCand.qty : null;
    dumpBuy = {
      store: dumpCand.store, seller: dumpCand.seller || '', price: dumpCand.price, qty: dumpCand.qty,
      cost: dumpCand.price * dumpCand.qty, estProfit: profit,
      text: `Dump comprável no livro: "${dumpCand.store}" — ${nf(dumpCand.qty)} un. a ${z(dumpCand.price)} (custo ${nf(dumpCand.price * dumpCand.qty)}z${profit != null && profit > 0 ? `; revenda ao seu preço ≈ +${nf(profit)}z` : ''}). Decida rápido: ${dumpWindowTxt(dumpWin)}.`,
    };
  }

  // nota de farmer recorrente abaixo de você (regra: não descer degrau a
  // degrau — 1z abaixo do preço DELE de uma vez)
  if (you && Array.isArray(comps)) {
    const farmer = comps.find((c) => c.active && (c.restocks || 0) >= 2 && c.lastPrice != null && c.lastPrice <= you.price);
    if (farmer) notes.push(`Farmer com ${farmer.restocks} reposições está a ${z(farmer.lastPrice)} ("${farmer.store}") — se ele cortar de novo, vá DIRETO 1z abaixo dele, sem escadinha.`);
  }
  if (you && you.price % 500 === 0) notes.push(`Seu preço termina em número redondo (${z(you.price)}) — compradores e rivais ancoram aí; prefira sempre −1z do cluster.`);

  // dica de janela de renovação: vale de volume entre 14h e 23h (só com dados)
  let tip = null;
  if (volHours && volHours.total > 0) {
    const hrs = [];
    for (let h = 14; h <= 23; h++) if (volHours.byHour[h] > 0) hrs.push({ h, u: volHours.byHour[h] });
    if (hrs.length >= 5) {
      const valley = hrs.reduce((a, b) => (b.u < a.u ? b : a));
      const peak = hrs.reduce((a, b) => (b.u > a.u ? b : a));
      tip = `Renovação/reposição de vitrine: prefira ~${valley.h}h (vale medido: ${nf(valley.u)} un. vs pico ${nf(peak.u)} un. às ${peak.h}h) — nunca dentro do pico.`;
    }
  }

  const nums = { unitsAhead: you ? you.unitsAhead : null, tierAhead, dumpAhead, tiedUnits, sinceLastSaleMin };
  const out = (o) => Object.assign({ notes, dumpBuy, tip, nums }, o);
  const clampFloor = (p) => (A.hardFloor != null ? Math.max(p, A.hardFloor) : p);

  // R0 — fora do livro (alvo ignora dumps: nunca listar atrás de preço-fogueira)
  if (!you) {
    const nonDump = competitors.filter((r) => !A.dumpFollowFloor || r.price >= A.dumpFollowFloor);
    const target = nonDump.length ? clampFloor(Math.min(...nonDump.map((r) => r.price)) - 1) : (bc ? bc.price - 1 : null);
    const dumpsBelow = bc && nonDump.length && bc.price < A.dumpFollowFloor;
    return out({
      action: 'listar', rule: 'R0-fora-do-livro', urgency: 'bad',
      targetPrice: target,
      title: 'Você está FORA do livro — cada minuto fora é fluxo perdido.',
      detail: target != null
        ? `Liste já a ${z(target)} (1z abaixo do concorrente não-dump mais barato${dumpsBelow ? `; ignora dump a ${z(bc.price)}, que drena sozinho` : ''}).`
        : 'Liste já (livro sem concorrentes no momento).',
    });
  }
  // R5 — sozinho no livro
  if (!bc) {
    return out({
      action: 'manter', rule: 'R5-lider', urgency: 'good',
      title: 'Sem concorrentes no livro — mantenha o preço.',
      detail: 'Você é a única oferta rastreada deste lado.',
    });
  }
  // R2 — fila do tier grande OU seca em horário quente ⇒ cortar
  const tierHit = A.tierQueueMax != null && tierAhead >= A.tierQueueMax;
  const dryHit = sinceLastSaleMin != null && sinceLastSaleMin >= A.dryMinutes && hourLocal >= A.dryHourStart && hourLocal <= A.dryHourEnd && you.unitsAhead > 0;
  if (tierHit || dryHit) {
    const nonDump = ahead.filter((r) => !A.dumpFollowFloor || r.price >= A.dumpFollowFloor);
    const why = [
      tierHit ? `${nf(tierAhead)} un. na sua faixa de preço (gatilho: ${nf(A.tierQueueMax)})` : null,
      dryHit ? `${nf(sinceLastSaleMin)} min sem venda sua em horário quente (gatilho: ${A.dryMinutes} min)` : null,
    ].filter(Boolean).join(' + ');
    if (nonDump.length) {
      const target = clampFloor(Math.min(...nonDump.map((r) => r.price)) - 1);
      if (target < you.price) {
        return out({
          action: 'cortar', rule: tierHit ? 'R2-fila-tier' : 'R2-seca', urgency: 'warn', targetPrice: target,
          title: `Cortar para ${z(target)} — a fila da sua faixa não vai drenar sozinha.`,
          detail: `${why}. Alvo = 1z abaixo do concorrente não-dump mais barato à frente${A.hardFloor != null ? ` (piso duro ${z(A.hardFloor)})` : ''}. Ignora dumps < ${z(A.dumpFollowFloor)} (${nf(dumpAhead)} un. — drenam sozinhos).`,
        });
      }
    }
    return out({
      action: 'esperar', rule: 'R4-dump-na-frente', urgency: 'info',
      title: 'Fila cheia, mas só de dump — esperar drenar, nunca cortar atrás.',
      detail: `${nf(dumpAhead)} un. abaixo de ${z(A.dumpFollowFloor)} na frente (${drainTxt(you.unitsAhead)}). Cortar atrás de dump queima margem do estoque inteiro.`,
    });
  }
  // R3 — empate de preço (empate vende ANTES de você por design)
  if (tiedUnits > 0) {
    const target = clampFloor(you.price - 1);
    if (target < you.price) {
      return out({
        action: 'ajustar', rule: 'R3-empate', urgency: 'warn', targetPrice: target,
        title: `Ajustar para ${z(target)} — há ${nf(tiedUnits)} un. EMPATADAS no seu preço.`,
        detail: 'Empate conta contra você (pessimismo por design): −1z desfaz o empate por custo simbólico.',
      });
    }
  }
  // R5 — liderando
  if (you.unitsAhead === 0) {
    const next = competitors.find((c) => c.price > you.price);
    const room = next ? next.price - you.price - 1 : 0;
    return out({
      action: 'manter', rule: 'R5-lider', urgency: 'good',
      title: `Manter ${z(you.price)} — você lidera a fila (captura medida ~97% do fluxo).`,
      detail: room > 0 ? `Folga: dá para subir até ${z(you.price + room)} sem perder a ponta (próximo a ${z(next.price)}).` : 'Sem folga acima; segure a ponta.',
    });
  }
  // R1 — stack pequeno na frente
  if (you.unitsAhead <= A.smallStackMax) {
    return out({
      action: 'esperar', rule: 'R1-stack-pequeno', urgency: 'info',
      title: `Esperar — só ${nf(you.unitsAhead)} un. na frente (stacks assim drenaram em 2–15 min).`,
      detail: `Drenagem estimada: ${drainTxt(you.unitsAhead)}. Reavalie em 20 min; se não drenar em 2 reavaliações, trate como fila do tier (regra do corte).`,
    });
  }
  // R1b — fila média: abaixo do gatilho de corte
  return out({
    action: 'esperar', rule: 'R1b-fila-media', urgency: 'info',
    title: `Esperar vigiando — ${nf(you.unitsAhead)} un. na frente (${nf(tierAhead)} na sua faixa).`,
    detail: `Abaixo do gatilho de corte (${nf(A.tierQueueMax)} na faixa). Corte se a faixa chegar lá ou se secar ${A.dryMinutes}+ min entre ${A.dryHourStart}h–${A.dryHourEnd}h. Drenagem estimada: ${drainTxt(you.unitsAhead)}.`,
  });
}

// ---------- vida MEDIDA dos dumps (fim dos números fixos de auditoria) -----
// Recorte do MESMO rastreio de fluxo (trackFlow): "quanto tempo um stack
// comprável sobrevive aqui" é a vida das listagens que nasceram dentro do
// critério de dump. Havia um rastreador só para isso, com um segundo mapa
// `open` sobre o mesmo livro — dois donos do mesmo fato, custo dobrado e livre
// para divergir. Janela p25–p75; null enquanto n<4 (aí os textos caem no
// baseline da auditoria de 14/08/2026, rotulado como tal).
function dumpWindow(flow, rules) {
  const A = rules || {};
  const a = ((flow && flow.done) || [])
    .filter((d) => isDumpBuy({ price: d.p, qty: d.q }, A))
    .map((d) => d.l)
    .sort((x, y) => x - y);
  if (a.length < 4) return null;
  const lo = Math.max(1, percentile(a, 0.25));
  const hi = Math.max(lo + 1, percentile(a, 0.75));
  return { lo, hi, n: a.length };
}
const dumpWindowTxt = (win) => win
  ? `stacks assim têm sumido em ~${win.lo}–${win.hi} min por aqui (medido em ${win.n} casos)`
  : 'na auditoria de 14/08, stacks assim sumiram em 8–20 min';

// ---------- oportunidade de dump (transição, p/ alerta imediato) ----------
// Dispara quando um stack comprável (preço ≤ dumpBuyMax, qty ≤ dumpBuyMaxQty)
// APARECE no livro (listagem nova ou reprecificação para dentro do gatilho).
// A janela do texto vem de dumpWindow(flow) — medida deste mercado, não número
// fixo. O que MERECE virar notificação é decidido depois, em gateNotify: aqui
// tudo que aparece é evento (o feed do dashboard mostra todos).
// rateRegime (opcional): sua vazão medida — vira "revenda escoa em ~Xh".
function detectDumpOpportunity(prev, pos, rules, dumpWin, rateRegime) {
  if (!prev || !prev.rows || !prev.rows.length) return [];
  const A = rules || {};
  const hit = (r) => isDumpBuy(r, A);
  const prevHit = new Set(prev.rows.filter(hit).map((r) => r.ssi));
  const events = [];
  for (const r of pos.sorted) {
    if (!hit(r) || !r.ssi || prevHit.has(r.ssi)) continue;
    const ref = pos.you ? pos.you.price : (pos.bestComp ? pos.bestComp.price : null);
    const profit = ref != null ? (ref - r.price) * r.qty : null;
    const cost = r.price * r.qty;
    const revenda = rateRegime > 0 ? fmtDur(r.qty / rateRegime) : null;
    events.push({
      ssi: r.ssi, store: r.store, seller: r.seller || '', price: r.price, qty: r.qty, cost, refPrice: ref, estProfit: profit,
      margin: profit != null && cost > 0 ? profit / cost : null,
      text: `Dump à venda AGORA: "${r.store}"${r.seller ? ` · ${r.seller}` : ''} listou ${nf(r.qty)} un. a ${z(r.price)} — custo total ${nf(cost)}z${profit != null && profit > 0 ? `, revenda ao seu preço (${z(ref)}) ≈ +${nf(profit)}z (${Math.round((profit / cost) * 100)}% sobre o custo${revenda ? `, escoa em ~${revenda} na sua vazão medida` : ''})` : ''}. Janela curta: ${dumpWindowTxt(dumpWin)}.`,
    });
  }
  return events;
}

module.exports = { DEFAULT_ADVICE, adviceCfg, isDumpBuy, decideAction, dumpWindow, dumpWindowTxt, detectDumpOpportunity };
