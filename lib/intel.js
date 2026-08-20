'use strict';
const { norm, nf, z, sellerKey } = require('./util');
const { DEFAULT_ADVICE } = require('./advice');

// ---------- cores de identidade dos concorrentes ----------
// A cor significa "um dos até 4 rivais que mais importam AGORA" e segue a
// ENTIDADE enquanto ela importa — embaralhar a cada ciclo destruiria o
// reconhecimento. O slot é liberado por ausência longa (>12h) ou troca de
// mercado, e um desafiante presente só rouba com folga (histerese contra flap).
// score = vendas 7d x10 + estoque atual.
const COMP_COLOR_SLOTS = 4;
const COLOR_RELEASE_MS = 12 * 3600e3;
const COLOR_STEAL_RATIO = 1.5;
function assignCompetitorColors(intel, server) {
  const now = Date.now(), week = now - 7 * 864e5, release = now - COLOR_RELEASE_MS;
  const scored = [], used = new Set();
  for (const s of Object.values(intel.sellers)) {
    if (s.lastServer !== server || s.lastSide !== 'VENDA') {
      if (s.colorSlot != null) delete s.colorSlot; // saiu deste mercado ⇒ libera
      continue;
    }
    if (s.colorSlot != null && s.lastSeen < release) delete s.colorSlot; // sumiu ⇒ libera
    scored.push({ s, score: s.soldEvents.filter((e) => e.t >= week).reduce((a, e) => a + e.units, 0) * 10 + (s.lastQty || 0) });
    if (s.colorSlot != null) used.add(s.colorSlot);
  }
  // candidato precisa estar ATIVO (visto nas últimas 12h): quem sumiu não
  // ganha cor nova pelo score de estoque velho — cor é do elenco ATUAL
  const cand = scored
    .filter((c) => c.s.colorSlot == null && c.s.lastSeen >= release && c.score > 0)
    .sort((a, b) => b.score - a.score);
  // 1) slots livres vão para os mais relevantes sem cor
  for (const { s } of cand) {
    if (used.size >= COMP_COLOR_SLOTS) break;
    for (let i = 0; i < COMP_COLOR_SLOTS; i++) if (!used.has(i)) { s.colorSlot = i; used.add(i); break; }
  }
  // 2) tudo ocupado: desafiante presente MUITO mais forte desloca o detentor
  //    mais fraco (ausente primeiro), herdando o slot dele
  if (used.size >= COMP_COLOR_SLOTS) {
    const holders = scored.filter((c) => c.s.colorSlot != null)
      .sort((a, b) => ((a.s.missingSince ? 0 : 1) - (b.s.missingSince ? 0 : 1)) || (a.score - b.score));
    const weak = holders[0];
    const strong = cand.find((c) => c.s.colorSlot == null && !c.s.missingSince);
    if (weak && strong && strong.score > weak.score * COLOR_STEAL_RATIO + 20) {
      strong.s.colorSlot = weak.s.colorSlot;
      delete weak.s.colorSlot;
    }
  }
}


// Marcação de SUJOS: quando o intel vem carregado por partes (nuvem, uma linha
// kv por vendedor), o tick só pode reescrever quem realmente mudou — reescrever
// todo mundo devolveria o custo de blob que o fatiamento veio matar. Se
// `intel.dirty`/`intel.removed` existirem, o engine anota aqui; sem eles
// (runtime local, blob único) nada muda.
function markDirty(intel, k) { if (intel.dirty) intel.dirty.add(k); }
function markRemoved(intel, k) { if (intel.removed) intel.removed.add(k); if (intel.dirty) intel.dirty.delete(k); }

// passive=true (ramo de sumiço): atualiza só os campos "last*", sem inflar as
// frequências de nome nem limpar o estado de sumiço.
function touchSeller(intel, r, server, side, t, passive) {
  const k = sellerKey(r);
  markDirty(intel, k);
  const s = intel.sellers[k] = intel.sellers[k] || {
    key: k, stores: {}, chars: {}, firstSeen: t, cyclesSeen: 0,
    estSold: 0, soldEvents: [], restocks: 0, disappearances: 0, reappearances: 0,
    undercuts: 0, ledCycles: 0, priceObs: [],
  };
  if (!passive || !Object.keys(s.stores).length) {
    s.stores[r.store] = (s.stores[r.store] || 0) + 1;
    if (r.seller) s.chars[r.seller] = (s.chars[r.seller] || 0) + 1;
  }
  if (!passive) { s.missingSince = null; s.pendingKind = null; }
  s.lastSeen = t; s.lastPrice = r.price; s.lastQty = r.qty;
  s.lastServer = server; s.lastSide = side; s.lastSsi = r.ssi;
  return s;
}

// Desfaz o vendedor-fantasma: leituras SEM nome de personagem criam a entrada
// "LOJA:<nome>"; quando o mesmo par loja+personagem aparece, a entrada
// fantasma é fundida na identidade real (contadores somados, pendências
// re-apontadas) — a mesma pessoa nunca vira dois registros.
function mergeSellerEntries(dst, src) {
  for (const [k, v] of Object.entries(src.stores || {})) dst.stores[k] = (dst.stores[k] || 0) + v;
  for (const [k, v] of Object.entries(src.chars || {})) dst.chars[k] = (dst.chars[k] || 0) + v;
  dst.firstSeen = Math.min(dst.firstSeen || Infinity, src.firstSeen || Infinity);
  dst.cyclesSeen += src.cyclesSeen || 0; dst.estSold += src.estSold || 0;
  dst.restocks += src.restocks || 0; dst.disappearances += src.disappearances || 0;
  dst.reappearances += src.reappearances || 0; dst.undercuts += src.undercuts || 0;
  dst.ledCycles += src.ledCycles || 0; dst.relists = (dst.relists || 0) + (src.relists || 0);
  dst.soldEvents = [...(src.soldEvents || []), ...(dst.soldEvents || [])].slice(-100);
  dst.priceObs = [...(src.priceObs || []), ...(dst.priceObs || [])].slice(-25);
  dst.ledObs = [...(src.ledObs || []), ...(dst.ledObs || [])].slice(-50);
  dst.undercutObs = [...(src.undercutObs || []), ...(dst.undercutObs || [])].slice(-50);
  dst.reactObs = [...(src.reactObs || []), ...(dst.reactObs || [])].slice(-25);
}

// prevVol/curVol (opcionais): volume cumulativo do ciclo ANTERIOR e do ATUAL —
// baseline da conciliação por volume nos sumiços e TETO do crédito de venda em
// reaparecimentos (o mercado precisa ter absorvido o que "sumiu").
// youMovedAt (opcional): timestamp da SUA última reprecificação neste lado —
// corte de concorrente dentro de reactWindowMin depois disso vira observação
// de "reage a você" (latência medida por personagem).
function updateCompetitorIntel(ctx, server, side, prevFresh, pos, book, rate, prevVol, curVol, youMovedAt, pauseMy) {
  const { intel, emitEvent, pushNews } = ctx;
  const t = book.dataTs || Date.now();
  const noteReaction = (s) => {
    if (!youMovedAt || t - youMovedAt > DEFAULT_ADVICE.reactWindowMin * 60000 || t <= youMovedAt) return;
    s.reactObs = s.reactObs || [];
    s.reactObs.push({ t, min: Math.max(1, Math.round((t - youMovedAt) / 60000)) });
    if (s.reactObs.length > 25) s.reactObs.shift();
  };
  const cur = pos.sorted.filter((r) => !r.mine && r.ssi);
  const curBySsi = new Map(cur.map((r) => [r.ssi, r]));
  const prevRows = (prevFresh && prevFresh.rows || []).filter((r) => !r.mine && r.ssi);
  const prevBySsi = new Map(prevRows.map((r) => [r.ssi, r]));
  // pauseMy (modo repondo estoque): métricas RELATIVAS A VOCÊ pausam (cortes
  // sobre seu preço, reação à sua reprecificação); presença/vendas/reposições
  // dos concorrentes seguem 100% ativas
  const myPrice = pauseMy ? null : (pos.you ? pos.you.price : (prevFresh && prevFresh.you ? prevFresh.you.price : null));
  // "corta seu preço" tem direção POR LADO: VENDA = listar/reprecificar ABAIXO
  // de você; COMPRA = lance ACIMA do seu (antes era hardcoded para VENDA)
  const beatsMe = (price) => (myPrice == null ? false : side === 'COMPRA' ? price > myPrice : price < myPrice);

  // total atual por vendedor (reaparecimentos comparam TOTAL×TOTAL)
  const curQtyBySeller = new Map();
  for (const r of cur) { const k = sellerKey(r); curQtyBySeller.set(k, (curQtyBySeller.get(k) || 0) + r.qty); }

  const seenCycle = new Set(); // cyclesSeen: 1 por VENDEDOR por ciclo, não por vitrine
  const reappearedDone = new Set();
  for (const r of cur) {
    const s = touchSeller(intel, r, server, side, t);
    // funde o fantasma "LOJA:<nome>" quando a identidade real (char) aparece
    if (r.seller) {
      const ghostKey = 'LOJA:' + norm(r.store);
      const ghost = intel.sellers[ghostKey];
      if (ghost && ghost !== s) {
        mergeSellerEntries(s, ghost);
        delete intel.sellers[ghostKey];
        markRemoved(intel, ghostKey);
        for (const pd of intel.pending) if (pd.sellerKey === ghostKey) pd.sellerKey = s.key;
      }
    }
    if (!seenCycle.has(s.key)) { seenCycle.add(s.key); s.cyclesSeen++; }
    // priceObs deduplicado: só mudança de preço ou amostra a cada ≥10 min —
    // um push por CICLO por vendedor era o maior termo de bytes do intel
    // (parse+stringify do blob a cada tick = CPU; apagão de 16/08/2026).
    // avgPrice7/priceTrend7 passam a ponderar por MUDANÇA, não por presença.
    const lastPo = s.priceObs[s.priceObs.length - 1];
    if (!lastPo || lastPo.price !== r.price || t - lastPo.t >= 10 * 60000) {
      s.priceObs.push({ t, price: r.price }); if (s.priceObs.length > 25) s.priceObs.shift();
    }
    if (pos.bestComp && pos.bestComp.ssi === r.ssi) {
      s.ledCycles++;
      s.ledObs = s.ledObs || []; s.ledObs.push(t); if (s.ledObs.length > 50) s.ledObs.shift();
    }
    // Reaparecimento pós-sumiço: independe do baseline do livro (usa o estado
    // próprio de pendências). Tratado 1× por vendedor, comparando o total
    // pendente com o total ATUAL dele: voltou com MAIS = reposição; igual ou
    // menos = relistagem; o que NÃO voltou é venda estimada no intervalo fora
    // do livro, com teto pelo ΔV do volume do servidor.
    if (!reappearedDone.has(s.key)) {
      const pends = intel.pending.filter((pd) => pd.sellerKey === s.key);
      if (pends.length) {
        reappearedDone.add(s.key);
        const pendQty = pends.reduce((sum, pd) => sum + pd.qty, 0);
        const nowQty = curQtyBySeller.get(s.key) || r.qty;
        s.reappearances++;
        if (nowQty > pendQty) s.restocks++; else s.relists = (s.relists || 0) + 1;
        let missing = Math.max(0, pendQty - nowQty);
        const volBase = pends.map((pd) => pd.volBefore).filter((v) => v != null);
        if (missing > 0 && volBase.length && curVol != null) missing = Math.min(missing, Math.max(0, curVol - Math.min(...volBase)));
        if (missing > 0) {
          s.estSold += missing;
          s.soldEvents.push({ t, units: missing, price: pends[0].price, kind: 'gap' }); if (s.soldEvents.length > 100) s.soldEvents.shift();
          pushNews('concorrente', 'info', `"${r.store}"${r.seller ? ` · ${r.seller}` : ''} voltou ao livro com ${nf(nowQty)} un. (tinha ${nf(pendQty)} ao sumir) — ~${nf(missing)} un. vendidas no intervalo (estimado, teto pelo volume)`);
        }
        for (const pd of pends) emitEvent({ t, server, side, type: 'relisted_after_gap', seller: r.seller, store: r.store, gapMin: Math.round((t - pd.t) / 60000), sold: missing || 0 });
        intel.pending = intel.pending.filter((pd) => pd.sellerKey !== s.key);
      }
    }
    if (!prevRows.length) continue; // sem baseline fresco — só presença
    const p = prevBySsi.get(r.ssi);
    if (p) {
      if (r.qty < p.qty) {
        const units = p.qty - r.qty;
        s.estSold += units;
        s.soldEvents.push({ t, units, price: p.price, kind: 'drop' }); if (s.soldEvents.length > 100) s.soldEvents.shift();
        emitEvent({ t, server, side, type: 'qty_drop', seller: r.seller, store: r.store, ssi: r.ssi, price: p.price, from: p.qty, to: r.qty });
      } else if (r.qty > p.qty) {
        s.restocks++;
        emitEvent({ t, server, side, type: 'restock', seller: r.seller, store: r.store, ssi: r.ssi, price: r.price, from: p.qty, to: r.qty });
        pushNews('concorrente', 'info', `"${r.store}"${r.seller ? ` · ${r.seller}` : ''} repôs estoque: ${nf(p.qty)} → ${nf(r.qty)} un. a ${z(r.price)} (${s.restocks}ª reposição — farm ativo)`);
      }
      if (p.price !== r.price) {
        const undercut = !beatsMe(p.price) && beatsMe(r.price);
        if (undercut) {
          s.undercuts++;
          s.undercutObs = s.undercutObs || []; s.undercutObs.push(t); if (s.undercutObs.length > 50) s.undercutObs.shift();
          noteReaction(s);
          pushNews('concorrente', 'warn', `"${r.store}"${r.seller ? ` · ${r.seller}` : ''} ${side === 'COMPRA' ? 'cobriu seu lance' : 'cortou abaixo do seu preço'}: ${z(p.price)} → ${z(r.price)} (você a ${z(myPrice)}; ${s.undercuts}º corte)`);
        }
        emitEvent({ t, server, side, type: 'price_change', seller: r.seller, store: r.store, ssi: r.ssi, from: p.price, to: r.price });
      }
    } else {
      // listagem NOVA já melhor que seu preço também é corte (conta no perfil
      // do vendedor; o alerta de perda de liderança é o detectUndercut)
      if (beatsMe(r.price)) {
        s.undercuts++;
        s.undercutObs = s.undercutObs || []; s.undercutObs.push(t); if (s.undercutObs.length > 50) s.undercutObs.shift();
        noteReaction(s);
      }
      emitEvent({ t, server, side, type: 'listed', seller: r.seller, store: r.store, ssi: r.ssi, price: r.price, qty: r.qty });
    }
  }
  const curSellerKeys = new Set(cur.map((r) => sellerKey(r)));
  for (const p of prevRows) {
    if (curBySsi.has(p.ssi)) continue;
    const k = sellerKey(p);
    if (curSellerKeys.has(k)) {
      // vendedor segue ativo (relistagem/outra vitrine) — não é sumiço
      const sa = intel.sellers[k];
      if (sa) { sa.relists = (sa.relists || 0) + 1; markDirty(intel, k); }
      emitEvent({ t, server, side, type: 'listing_gone_seller_active', seller: p.seller, store: p.store, ssi: p.ssi, price: p.price, qty: p.qty });
      continue;
    }
    const s = touchSeller(intel, p, server, side, t, true);
    s.disappearances++; s.missingSince = t; s.lastSeen = (prevFresh && prevFresh.dataTs) || t;
    intel.pending.push({ sellerKey: s.key, store: p.store, seller: p.seller || '', ssi: p.ssi, t, qty: p.qty, price: p.price, unitsAhead: p.unitsAhead || 0, server, side, mktRate: rate ? rate.perDay : null, volBefore: prevVol != null ? prevVol : null });
    emitEvent({ t, server, side, type: 'delisted', seller: p.seller, store: p.store, ssi: p.ssi, price: p.price, qty: p.qty });
  }
}

// pendências de sumiço, em dois estágios:
// 1) CONCILIAÇÃO POR VOLUME (recon: { volOf(server), freezeMs }): ~freezeMs
//    após o sumiço, congela o ΔV do mercado na janela. ΔV < estoque dele PROVA
//    que não vendeu tudo ⇒ resolve na hora como "fechou" (sem esperar 2h e sem
//    somar em estSold). É a distinção automática venda × fechamento.
// 2) sem prova de fechamento: sem retorno na janela de 2h ⇒ vendeu (se
//    plausível pelo ritmo E pelo ΔV congelado) / indeterminado.
function resolvePending(ctx, windowMs, recon) {
  const { intel, emitEvent, pushNews } = ctx;
  const now = Date.now();
  intel.pending = intel.pending.filter((pd) => {
    const s = intel.sellers[pd.sellerKey];
    if (recon && pd.dvWindow == null && pd.volBefore != null && now - pd.t >= recon.freezeMs) {
      const cur = recon.volOf(pd.server);
      if (cur != null && cur >= pd.volBefore) {
        pd.dvWindow = cur - pd.volBefore;
        if (pd.dvWindow < pd.qty && (!s || s.missingSince)) {
          if (s) { s.pendingKind = 'fechou'; markDirty(intel, pd.sellerKey); }
          emitEvent({ t: now, server: pd.server, side: pd.side, type: 'gone_closed_proven', sellerKey: pd.sellerKey, qty: pd.qty, dv: pd.dvWindow });
          pushNews('concorrente', 'info', `"${pd.store || pd.sellerKey}"${pd.seller ? ` · ${pd.seller}` : ''} sumiu do livro e o mercado só absorveu ${nf(pd.dvWindow)} un. na janela (ele tinha ${nf(pd.qty)}) — fechou/moveu a loja, NÃO foi venda total`);
          return false;
        }
      }
    }
    if (now - pd.t < windowMs) return true;
    if (s && !s.missingSince) { // reapareceu entre a pendência e a janela
      emitEvent({ t: now, server: pd.server, side: pd.side, type: 'pending_cleared_active', sellerKey: pd.sellerKey, qty: pd.qty });
      return false;
    }
    // A MEDIÇÃO de volume domina o veredito quando existe (dvWindow cobre a
    // janela real da venda); o proxy por ritmo só decide sem dado de volume.
    const days = (now - pd.t) / 864e5;
    const plausible = pd.dvWindow != null
      ? pd.dvWindow >= pd.qty
      : (pd.mktRate ? (pd.unitsAhead + pd.qty) <= pd.mktRate * days * 1.5 : false);
    if (s) {
      markDirty(intel, pd.sellerKey);
      if (plausible) {
        s.estSold += pd.qty;
        s.soldEvents.push({ t: pd.t, units: pd.qty, price: pd.price, kind: 'soldout' }); if (s.soldEvents.length > 100) s.soldEvents.shift();
        s.pendingKind = 'vendeu';
      } else s.pendingKind = 'indeterminado';
    }
    emitEvent({ t: now, server: pd.server, side: pd.side, type: plausible ? 'likely_soldout' : 'gone_unclear', sellerKey: pd.sellerKey, qty: pd.qty, price: pd.price, dv: pd.dvWindow });
    const dvTxt = pd.dvWindow != null ? ` (mercado absorveu ${nf(pd.dvWindow)} un. na janela do sumiço)` : '';
    const pdWho = `"${pd.store || pd.sellerKey}"${pd.seller ? ` · ${pd.seller}` : ''}`;
    const pdVerb = pd.side === 'COMPRA' ? 'comprou' : 'vendeu';
    pushNews('concorrente', plausible ? 'good' : 'info', plausible
      ? `${pdWho} sumiu do livro e não voltou em 2h — provavelmente ${pdVerb} tudo (${nf(pd.qty)} un. a ${z(pd.price)})${dvTxt}`
      : `${pdWho} sumiu do livro há 2h sem retorno — desfecho indeterminado (tinha ${nf(pd.qty)} un. a ${z(pd.price)})${dvTxt}`);
    return false;
  });
}

// Selos por JANELA de 7 dias (comportamento atual, não ficha corrida): quem
// cortou seu preço meses atrás não carrega o selo para sempre. Contadores de
// vida inteira continuam nos tooltips. priceObs alimenta tendência de preço.
function classifySeller(s, mktRate) {
  const week = Date.now() - 7 * 864e5;
  const ev7 = s.soldEvents.filter((e) => e.t >= week);
  const sold7 = ev7.reduce((a, e) => a + e.units, 0);
  const gross7 = ev7.reduce((a, e) => a + e.units * (e.price || 0), 0);
  const led7 = (s.ledObs || []).filter((x) => x >= week).length;
  const cuts7 = (s.undercutObs || []).filter((x) => x >= week).length;
  const po7 = (s.priceObs || []).filter((o) => o.t >= week);
  const avgPrice7 = po7.length ? Math.round(po7.reduce((a, o) => a + o.price, 0) / po7.length) : null;
  const priceTrend7 = po7.length >= 5 && po7[0].price > 0 ? (po7[po7.length - 1].price - po7[0].price) / po7[0].price : null;
  // latência de reação: cortes dele ≤ reactWindowMin depois de VOCÊ mover
  const react7 = (s.reactObs || []).filter((o) => o.t >= week);
  const reactMins = react7.map((o) => o.min).sort((a, b) => a - b);
  const reactMedianMin = reactMins.length ? reactMins[Math.floor(reactMins.length / 2)] : null;
  const badges = [];
  const farmThreshold = Math.max(150, mktRate ? mktRate * 7 * 0.03 : 150);
  if (s.restocks >= 2 && sold7 >= farmThreshold) badges.push('farmer recorrente');
  else if (s.restocks >= 2) badges.push('repõe estoque');
  if (cuts7 >= 2) badges.push('corta seu preço');
  if (react7.length >= 1) badges.push('reage a você');
  if (priceTrend7 != null && priceTrend7 <= -0.05) badges.push('baixando preço');
  if (led7 >= 5) badges.push('lidera a fila');
  if (!badges.length && s.cyclesSeen <= 3) badges.push('pontual');
  return { badges, sold7, gross7, led7, cuts7, avgPrice7, priceTrend7, react7: react7.length, reactMedianMin };
}

// Poda das séries de UM vendedor antes de gravar: nenhuma métrica exibida
// olha além de 7 dias (classifySeller inteiro trabalha na janela da semana),
// então observação mais velha que isso é byte morto — e byte morto no caminho
// quente é CPU (o registro médio caiu de ~1,6KB para ~1KB com isto).
const SERIES_CAPS = { soldEvents: 40, priceObs: 12, ledObs: 30, undercutObs: 30, reactObs: 12 };
function trimSeller(s, nowMs) {
  const week = (nowMs || Date.now()) - 7 * 864e5;
  const cut = (arr, tOf, cap) => {
    if (!Array.isArray(arr)) return arr;
    const a = arr.filter((x) => tOf(x) >= week);
    return a.length > cap ? a.slice(-cap) : a;
  };
  const tObj = (x) => (x && x.t) || 0, tNum = (x) => x || 0;
  s.soldEvents = cut(s.soldEvents, tObj, SERIES_CAPS.soldEvents);
  s.priceObs = cut(s.priceObs, tObj, SERIES_CAPS.priceObs);
  if (s.ledObs) s.ledObs = cut(s.ledObs, tNum, SERIES_CAPS.ledObs);
  if (s.undercutObs) s.undercutObs = cut(s.undercutObs, tNum, SERIES_CAPS.undercutObs);
  if (s.reactObs) s.reactObs = cut(s.reactObs, tObj, SERIES_CAPS.reactObs);
  return s;
}

// Card de UM vendedor (linha da tabela de concorrentes). Extraído para que o
// runtime de nuvem possa reconstruir só os cards dos vendedores TOCADOS no
// tick — o custo da tabela deixa de ser proporcional ao elenco inteiro.
// `key` viaja no card: é a costura que permite atualizar in-place.
function sellerCard(s, mktRate) {
  const { badges, sold7, gross7, led7, cuts7, avgPrice7, priceTrend7, react7, reactMedianMin } = classifySeller(s, mktRate);
  const store = Object.keys(s.stores).sort((a, b) => s.stores[b] - s.stores[a])[0] || '';
  const seller = Object.keys(s.chars || {}).sort((a, b) => s.chars[b] - s.chars[a])[0] || '';
  return {
    key: s.key, store, seller, badges, sold7, gross7, led7, cuts7, avgPrice7, priceTrend7, react7, reactMedianMin,
    colorSlot: s.colorSlot != null ? s.colorSlot : null,
    estSold: s.estSold, restocks: s.restocks, relists: s.relists || 0, undercuts: s.undercuts,
    ledCycles: s.ledCycles, cyclesSeen: s.cyclesSeen, lastPrice: s.lastPrice, lastQty: s.lastQty,
    active: !s.missingSince, missingSince: s.missingSince || null, pendingKind: s.pendingKind || null,
    firstSeen: s.firstSeen, lastSeen: s.lastSeen,
  };
}

// Ordena, corta no teto e anota a família (mesma loja em chars diferentes).
function finalizeCards(cards, max) {
  const out = [...cards];
  out.sort((a, b) => (b.sold7 - a.sold7) || (b.estSold - a.estSold) || ((b.lastQty || 0) - (a.lastQty || 0)));
  const top = out.slice(0, max || 50);
  // MESMA LOJA em personagens diferentes ⇒ provável mesmo jogador (heurística
  // explícita, ex.: LOUZADA com 2 chars). Anotação de exibição — as entradas
  // continuam separadas (a identidade rastreada é o personagem).
  const byStore = new Map();
  for (const c of top) {
    const k = norm(c.store);
    if (!k) continue;
    if (!byStore.has(k)) byStore.set(k, []);
    byStore.get(k).push(c);
  }
  for (const group of byStore.values()) {
    if (group.length < 2) continue;
    const sold7 = group.reduce((s, c) => s + c.sold7, 0);
    for (const c of group) c.family = { chars: group.length, sold7 };
  }
  return top;
}

// Caminho de BLOB inteiro (runtime local): card de todo mundo, de uma vez.
function competitorsSummary(intel, server, mktRate, max) {
  const out = [];
  for (const s of Object.values(intel.sellers)) {
    if (s.lastServer !== server || s.lastSide !== 'VENDA') continue;
    out.push(sellerCard(s, mktRate));
  }
  return finalizeCards(out, max);
}

// Cores sobre os CARDS (runtime de nuvem): mesma regra de
// `assignCompetitorColors`, mas sem precisar do elenco inteiro em memória —
// o slot passa a morar no card (que é o que o dashboard lê). Mutação in-place.
function assignColorSlotsToCards(cards) {
  const release = Date.now() - COLOR_RELEASE_MS;
  const used = new Set();
  const scoreOf = (c) => (c.sold7 || 0) * 10 + (c.lastQty || 0);
  for (const c of cards) {
    if (c.colorSlot != null && (c.lastSeen || 0) < release) c.colorSlot = null; // sumiu ⇒ libera
    if (c.colorSlot != null) used.add(c.colorSlot);
  }
  const cand = cards
    .filter((c) => c.colorSlot == null && (c.lastSeen || 0) >= release && scoreOf(c) > 0)
    .sort((a, b) => scoreOf(b) - scoreOf(a));
  // 1) slots livres vão para os mais relevantes sem cor
  for (const c of cand) {
    if (used.size >= COMP_COLOR_SLOTS) break;
    for (let i = 0; i < COMP_COLOR_SLOTS; i++) if (!used.has(i)) { c.colorSlot = i; used.add(i); break; }
  }
  // 2) tudo ocupado: desafiante presente MUITO mais forte desloca o detentor
  //    mais fraco (ausente primeiro), herdando o slot dele
  if (used.size >= COMP_COLOR_SLOTS) {
    const holders = cards.filter((c) => c.colorSlot != null)
      .sort((a, b) => ((a.missingSince ? 0 : 1) - (b.missingSince ? 0 : 1)) || (scoreOf(a) - scoreOf(b)));
    const weak = holders[0];
    const strong = cand.find((c) => c.colorSlot == null && !c.missingSince);
    if (weak && strong && scoreOf(strong) > scoreOf(weak) * COLOR_STEAL_RATIO + 20) {
      strong.colorSlot = weak.colorSlot;
      weak.colorSlot = null;
    }
  }
  return cards;
}

module.exports = { assignCompetitorColors, touchSeller, mergeSellerEntries, updateCompetitorIntel, resolvePending, classifySeller, trimSeller, sellerCard, finalizeCards, competitorsSummary, assignColorSlotsToCards };
