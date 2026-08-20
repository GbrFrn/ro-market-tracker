// ANÁLISE (estágio 2 de 2) — worker de análise, cron 1-59/2 (minutos ímpares,
// ~1 min depois de cada coleta do worker de coleta).
//
// Consome o `snap` gravado pelo coletor e faz TODO o resto do antigo ciclo:
// deltas de posição, detecção de vendas, undercut, inteligência de
// concorrentes, motor de ação, notificações Discord e o blob `state` do
// dashboard. Roda em worker/isolate PRÓPRIO: se estourar o teto de CPU do
// plano free, morre SOZINHO — a coleta (worker separado) não perde um tick e
// este worker se recupera no minuto ímpar seguinte via modo degradado.
//
// Defesas de CPU (lições dos apagões de 15-16/08 e do apagão nº 4, 18/08):
//  1. modo degradado: sem análise completa há >8 min ⇒ pula recálculos
//     pesados E o intel inteiro (nem lê) — barato por construção;
//  2. no máximo UM recálculo de medições por tick, persistido na hora;
//  3. custo do tick proporcional ao LIVRO, não à idade do tracker: o intel é
//     UMA LINHA POR VENDEDOR (`intel:s:<key>`) — lê só quem pode mudar,
//     reescreve só quem mudou — e a tabela de concorrentes é reconstruída
//     card a card. O teto estrutural (≤7d, máx. 150) mora na rotação diária;
//  4. nada de varredura de histórico no caminho quente: volume por hora é
//     acumulado tick a tick em baldes e as medições só leem SUAS linhas.
import E from '../../lib/engine.js';
import { kvGet, kvGetMany, kvSetStmt, insertEventStmt, insertNewsStmt, insertSaleStmt, findSaleByJsonId, updateSaleStmt, queryHistorySlim, rotate, intelLoadSellers, intelSetManyStmts, intelDeleteStmt, intelIndex, insertEventsStmts, insertNewsStmts } from './store.mjs';
import { parseCfg, makeFormatters, makeHourOf, makeDayOf, volHoursAdd, volHoursView, discordSend } from './common.mjs';

const REAPPEAR_WINDOW_MS = 2 * 3600e3;
const LOCK_MS = 90e3;
const NEWS_FEED_MAX = 60;      // dashboard mostra 40; 200 era só peso no blob
const INTEL_MAX_DAYS = 7;      // nenhuma métrica exibida olha além de 7d
const INTEL_MAX_SELLERS = 150; // teto duro do elenco rastreado
const CARDS_SLOW_LANE = 6;     // cards de ausentes revalidados por tick (decaimento do 7d)

export async function analyzeCycle(env) {
  const db = env.DB;
  const cfg = parseCfg(env);
  const { locT } = makeFormatters(cfg);
  const log = (...a) => console.log(JSON.stringify({ src: 'analyze', msg: a.join(' ') }));
  const { nf, z } = E;

  // TODAS as chaves do tick numa ÚNICA ida ao D1: cada roundtrip da binding
  // custa CPU do isolate (~0,3-1 ms) e o brain fazia ~10 leituras soltas —
  // a mesma gordura que o coletor cortou na v1.11.0 (kvGetMany).
  const kvKeys = ['lock:brain', 'snap', 'state', 'lastCycleOk', 'intel:pending', 'restockMode', 'lastRotate', 'notify'];
  for (const srvName of cfg.servers) kvKeys.push('rates:' + srvName, 'volHours:' + srvName, 'flow:' + srvName);
  const kvs = await kvGetMany(db, kvKeys);

  const lock = kvs['lock:brain'];
  if (lock && Date.now() - lock < LOCK_MS) { log('análise pulada: outra em andamento'); return 'locked'; }
  await db.batch([kvSetStmt(db, 'lock:brain', Date.now())]);

  let lockReleased = false;
  try {
    const snap = kvs.snap || null;
    const state = kvs.state || { updatedAt: null, servers: {} };
    // heartbeat PRÓPRIO (vigiado pelo watchdog): "o brain rodou", mesmo sem
    // snap novo — coletor morto não pode virar alerta falso de análise morta
    const beatStmt = kvSetStmt(db, 'brainBeat', Date.now());
    if (!snap || !snap.t) { await db.batch([beatStmt]); log('sem snapshot ainda — coletor não rodou'); return 'no-snap'; }
    if (state.snapT && snap.t <= state.snapT) { await db.batch([beatStmt]); log('snapshot já processado — coletor parado?'); return 'no-new-snap'; }

    const lastCycleOk = kvs.lastCycleOk || 0;
    const degraded = lastCycleOk > 0 && Date.now() - lastCycleOk > 8 * 60000;
    if (degraded) log('modo degradado: sem análise completa há >8 min — pulando recálculos pesados e intel');

    // ---------- intel PARCIAL: só o elenco deste tick ----------
    // Uma linha kv por vendedor (`intel:s:<key>`); o tick lê apenas quem pode
    // mudar — livro atual, livro anterior (sumiços), pendências e os fantasmas
    // "LOJA:<nome>" — mais uma pitada de cards antigos (slow lane) para o 7d
    // dos ausentes decair. Custo por tick vira função do LIVRO, não da idade.
    const intel = degraded ? null : { sellers: {}, pending: [], dirty: new Set(), removed: new Set() };
    let cardsSlow = [];
    if (!degraded) {
      intel.pending = Array.isArray(kvs['intel:pending']) ? kvs['intel:pending'] : [];
      const need = new Set(intel.pending.map((pd) => pd.sellerKey).filter(Boolean));
      const addRow = (r) => {
        if (!r || r.mine) return;
        need.add(E.sellerKey(r));
        if (r.seller) need.add(E.sellerKey({ seller: '', store: r.store })); // fantasma a fundir
      };
      for (const sSnap of Object.values(snap.servers || {})) {
        for (const b of Object.values((sSnap && sSnap.books) || {})) for (const r of ((b && b.pos && b.pos.sorted) || [])) addRow(r);
      }
      for (const srvState of Object.values(state.servers || {})) {
        for (const s of E.SIDES) for (const r of ((srvState[s.key] && srvState[s.key].rows) || [])) addRow(r);
        cardsSlow = [...(srvState.competitors || [])].filter((c) => c.key)
          .sort((a, b) => (a.cardT || 0) - (b.cardT || 0)).slice(0, CARDS_SLOW_LANE);
        for (const c of cardsSlow) need.add(c.key);
      }
      intel.sellers = await intelLoadSellers(db, [...need]);
    }

    state.itemId = cfg.itemId; state.itemName = cfg.itemName; state.shopNameMatch = cfg.shopNameMatch;
    state.primarySide = cfg.primarySide; state.slowDaysThreshold = cfg.slowDaysThreshold || 7;
    const ident = E.appIdentity(cfg);
    state.appName = ident.name; state.ticker = ident.ticker;
    state.farmPerHour = cfg.farmPerHour || 0;
    state.newsFeed = Array.isArray(state.newsFeed) ? state.newsFeed : [];
    if (state.dumpStats) delete state.dumpStats; // v1.13.0: rastreio unificado no `flow:` (um fato, um dono)
    state.salesLog = Array.isArray(state.salesLog) ? state.salesLog : [];
    for (const k of Object.keys(state.servers)) if (!cfg.servers.includes(k)) delete state.servers[k];

    const stmts = [];
    const salesForNotify = [];
    const ucForNotify = [];
    const acaoForNotify = [];
    const dumpForNotify = [];
    const regimeForNotify = [];
    // política de notificação: o que MERECE interromper o dono (identidade,
    // materialidade, cadência) — o feed do dashboard continua recebendo tudo
    const notifyStore = kvs.notify || {};
    let notifyDirty = false;
    // eventos e notícias do tick vão para buffers e viram POUCOS statements
    // multi-linha no batch final (statement do D1 custa CPU do isolate)
    const newsBuf = [];
    const eventsBuf = [];
    const pushNews = (category, level, text, extra) => {
      const item = { t: Date.now(), category, level, text, ...(extra || {}) };
      state.newsFeed.unshift(item);
      if (state.newsFeed.length > NEWS_FEED_MAX) state.newsFeed.length = NEWS_FEED_MAX;
      newsBuf.push(item);
    };
    const emitEvent = (ev) => eventsBuf.push(ev);
    const intelCtx = { intel, emitEvent, pushNews };

    // notícias que o COLETOR gravou direto na tabela (rate limit, dia fechou,
    // troca de fonte, avg ajustada) entram no feed do dashboard aqui
    const mergeFrom = state.newsMergedT || (Date.now() - 15 * 60000);
    const colNews = await db.prepare('SELECT obj FROM news WHERE t > ? ORDER BY t ASC LIMIT 50').bind(mergeFrom).all();
    for (const r of (colNews.results || [])) {
      try {
        const item = JSON.parse(r.obj);
        if (item.src !== 'col') continue;
        state.newsFeed.unshift(item);
        if (state.newsFeed.length > NEWS_FEED_MAX) state.newsFeed.length = NEWS_FEED_MAX;
      } catch {}
    }
    state.newsMergedT = Date.now();

    // modo repondo estoque: métricas SUAS pausam; mercado segue integral
    const restockMode = kvs.restockMode || null;
    state.restockMode = restockMode;
    const restocking = !!(restockMode && restockMode.on);
    if (restocking && Date.now() - (restockMode.lastReminder || restockMode.since || 0) > 2 * 3600e3) {
      restockMode.lastReminder = Date.now();
      stmts.push(kvSetStmt(db, 'restockMode', restockMode));
      const hrs = Math.round((Date.now() - (restockMode.since || Date.now())) / 3600e3 * 10) / 10;
      pushNews('acao', 'info', `📦 Modo repondo estoque ativo há ${hrs}h — métricas próprias pausadas; desligue no dashboard quando terminar a reposição.`);
    }

    const ENGINE_CFG = {
      shopNameMatch: cfg.shopNameMatch, slowDaysThreshold: cfg.slowDaysThreshold,
      myQtyFallback: cfg.myQtyFallback, alertMinUnitsDelta: cfg.alertMinUnitsDelta,
      advice: cfg.advice,
    };
    const hourOfTz = makeHourOf(cfg);
    const dayOfTz = makeDayOf(cfg);
    const trimForState = (pos) => ({
      headline: pos.insights.headline, insights: pos.insights.items, ladder: pos.ladder,
      best: pos.best, bestComp: pos.bestComp, median: pos.median,
      totalUnits: pos.totalUnits, offerCount: pos.sorted.length, dailyRate: pos.dailyRate,
      mine: pos.mine, you: pos.you, betterIsLower: pos.betterIsLower,
      rows: pos.sorted.slice(0, 40),
    });

    if (!degraded) E.resolvePending(intelCtx, REAPPEAR_WINDOW_MS, {
      freezeMs: (cfg.salesReconcileMin || 10) * 60000,
      volOf: (srvName) => { const m = state.servers[srvName] && state.servers[srvName].market; return m && m.vol != null ? m.vol : null; },
    });

    for (const server of cfg.servers) {
      const sSnap = snap.servers && snap.servers[server];
      if (!sSnap) continue;
      const srv = state.servers[server] = state.servers[server] || {};
      srv.svrId = sSnap.svrId;
      srv.series = sSnap.series;
      srv.seriesUpdatedAt = sSnap.seriesUpdatedAt;
      srv.dailyRate = sSnap.dailyRate != null ? sSnap.dailyRate : null;
      srv.rateBasis = sSnap.rateBasis || null;
      const rate = srv.dailyRate ? { perDay: srv.dailyRate, basis: srv.rateBasis } : null;
      // gatilhos do motor de ação resolvidos UMA vez por servidor: relativos ao
      // mercado (% da média praticada, horas de fluxo) viram números absolutos
      // aqui, onde média e ritmo são conhecidos
      const rules = E.adviceCfg(ENGINE_CFG, { avg: sSnap.market && sSnap.market.avg, dailyRate: srv.dailyRate });

      const market = sSnap.market;
      const prevMktVol = srv.market && srv.market.vol != null ? srv.market.vol : null;
      const mktDv = market && market.vol != null && prevMktVol != null ? Math.max(0, market.vol - prevMktVol) : null;
      srv.market = market;

      // volume por hora do dia: acumulado TICK A TICK em baldes (dia×hora),
      // não mais recalculado varrendo 7 dias de history a cada meia hora
      const volKey = 'volHours:' + server;
      const volStorePrev = kvs[volKey] || {};
      const volStore = mktDv ? volHoursAdd(volStorePrev, dayOfTz(Date.now()), hourOfTz(Date.now()), mktDv) : volStorePrev;
      if (mktDv) stmts.push(kvSetStmt(db, volKey, volStore));
      const volHoursNow = volHoursView(volStore);

      // conciliação de pendências pelo ΔV do volume (prova fechamento)
      if (market && market.vol != null) {
        const windowMs = (cfg.salesReconcileMin || 10) * 60000;
        for (const rec of state.salesLog) {
          if (rec.server !== server) continue;
          const v = E.reconcilePendingSale(rec, market.vol, Date.now(), windowMs);
          if (!v) continue;
          const txt = E.applyReconciliation(rec, v, Date.now());
          const found = await findSaleByJsonId(db, rec.id);
          if (found) stmts.push(updateSaleStmt(db, found.rid, rec));
          pushNews('venda', v.proves ? 'info' : (v.dv >= (rec.units || 0) ? 'warn' : 'info'), `${server}/${rec.side}: ${txt}`);
        }
      }

      // fluxo do livro (chegadas/vida das listagens) em chave própria: é
      // rastreio INTERNO — fica fora do `state`, que é servido a cada poll do
      // dashboard. Custo por tick = O(livro), como o antigo rastreio de dumps.
      const flowStore = kvs['flow:' + server] || {};
      let flowDirty = false;

      // medições lentas (48h/7d) com cache em chave própria — 1 recálculo máx.
      const ratesStore = kvs['rates:' + server] || {};
      // lados que não existem mais (COMPRA, v1.14.0) seguiriam sendo
      // parseados e reescritos a cada tick — limpa de uma vez
      for (const store of [flowStore, ratesStore]) {
        for (const k of Object.keys(store)) {
          if (!E.SIDES.some((sd) => sd.key === k)) { delete store[k]; flowDirty = true; }
        }
      }
      const ratesTtlMs = (cfg.ratesRefreshMin || 30) * 60000;
      let ratesRefreshed = false;
      const ratesCacheOf = async (sideKey) => {
        const c = ratesStore[sideKey];
        const fresh = c && Date.now() - c.at < ratesTtlMs;
        if (fresh || degraded || ratesRefreshed) return c || { measured: null };
        const rows = await queryHistorySlim(db, server, sideKey, Date.now() - 7 * 864e5);
        const rec = {
          at: Date.now(),
          measured: E.measureRates(rows, state.salesLog.filter((s) => s.server === server && s.side === sideKey), Date.now()),
        };
        ratesStore[sideKey] = rec;
        ratesRefreshed = true;
        await db.batch([kvSetStmt(db, 'rates:' + server, ratesStore)]); // salva JÁ, fora do batch final
        return rec;
      };

      for (const side of E.SIDES) {
        const bSnap = sSnap.books && sSnap.books[side.key];
        if (!bSnap || !bSnap.pos) continue;
        const prev = srv[side.key] || null;
        const baseTs = prev && prev.dataTs != null ? prev.dataTs : null;
        if (baseTs != null && bSnap.dataTs <= baseTs) continue; // nada novo neste lado
        try {
          const pos = bSnap.pos;
          // FLUXO do livro, tick a tick sobre o livro fresco e mesmo em
          // degradado (é O(livro)): ssi novo = chegada, ssi que some = morte.
          // Alimenta o escoamento (λ e vida por preço, via `rates:`) e a
          // janela dos dumps — um rastreio, dois consumidores.
          // livro incompleto SEM a borda fresca (coletor antigo num deploy em
          // andamento) não dá veredito nenhum: pula o tick em vez de matar
          // listagem que só está fora da página buscada
          const flowRows = bSnap.freshEdge == null && bSnap.covered === false ? [] : pos.sorted;
          const seqBefore = (flowStore[side.key] || {}).seq || 0;
          flowStore[side.key] = E.trackFlow(flowStore[side.key] || {}, flowRows, {
            now: bSnap.dataTs, freshEdge: bSnap.freshEdge, betterIsLower: side.betterIsLower,
          });
          // só grava quando ALGO nasceu/morreu: reescrever ~8KB por tick só
          // para mexer no carimbo é a mesma gordura que derrubou o brain em
          // 18/08 (o tick já pula livro não-avançado pelo dataTs)
          if ((flowStore[side.key].seq || 0) !== seqBefore) flowDirty = true;
          const curve = E.flowCurve(flowStore[side.key], { now: Date.now() });
          const dumpWin = side.key === 'VENDA' ? E.dumpWindow(flowStore[side.key], rules) : null;
          if (prev && prev.source && prev.source !== bSnap.source) {
            pushNews('coleta', 'info', `${server}/${side.key}: livro passou a vir da ${bSnap.source === 'paramercado' ? 'fonte alternativa (Paramercado, snapshot atrasado)' : 'fonte oficial (tempo quase real)'}`);
          }
          const rc = await ratesCacheOf(side.key);
          // a curva do fluxo viaja no `rates:` (o coletor já lê essa chave):
          // é ela que deixa o posicionamento do PRÓXIMO tick projetar preço a
          // preço sem o coletor pagar o parse dos registros crus do fluxo
          if (rc) { rc.measured = { ...(rc.measured || {}), flow: curve }; ratesStore[side.key] = rc; }
          const fresher = baseTs != null;
          const hadRows = !!(prev && prev.rows && prev.rows.length);
          // o flag de reposição DO TICK DA COLETA manda nas métricas (o toggle
          // pode ter mudado entre a coleta e a análise)
          const sideRestocking = !!bSnap.restocking;
          const prevWasRestocking = !!(prev && prev.restocking);
          const userCmp = fresher && !sideRestocking && !prevWasRestocking;
          const deltas = userCmp && hadRows ? E.buildDeltaAlerts(prev, pos, side.betterIsLower, ENGINE_CFG, mktDv) : [];
          const attr = userCmp && hadRows ? E.aheadAttribution(prev, pos, side.betterIsLower) : null;
          const sales = userCmp ? E.detectSales(prev, pos, side.key) : [];
          const youMovedAt = bSnap.youMovedAt || null;
          if (!degraded) E.updateCompetitorIntel(intelCtx, server, side.key, fresher && hadRows ? prev : null, pos, { dataTs: bSnap.dataTs }, rate, prevMktVol, market && market.vol != null ? market.vol : null, youMovedAt, sideRestocking);
          const yri = pos.you && pos.you.rateInfo;
          const regimeRate = yri && yri.basis === 'medido' && yri.perDay > 0 ? yri.perDay : (rate ? rate.perDay : null);
          const lastSale = state.salesLog.find((s) => s.server === server && s.side === side.key && !s.pending && (s.units || 0) > 0);
          const advice = (restocking || sideRestocking)
            ? { action: 'pausado', title: '📦 Modo repondo estoque — recomendações pausadas até você encerrar.' }
            : E.decideAction({
              pos, sideKey: side.key, rate,
              hourLocal: hourOfTz(Date.now()),
              sinceLastSaleMin: lastSale ? Math.round((Date.now() - lastSale.t) / 60000) : null,
              comps: srv.competitors || [],
              volHours: side.key === 'VENDA' ? volHoursNow : null,
              rules,
              dumpWin,
            });
          srv[side.key] = {
            totalCount: bSnap.totalCount, truncated: bSnap.truncated, source: bSnap.source,
            dataTs: bSnap.dataTs, fetchedAt: bSnap.fetchedAt, storeType: side.storeType,
            youMovedAt, advice, restocking: sideRestocking || undefined, ...trimForState(pos),
          };
          for (const it of deltas) pushNews('mercado', it.level, `${server}/${side.key}: ${it.text.replace(/^Δ /, '')}`);
          for (const ev of sales) {
            const rec = { t: Date.now(), server, side: side.key, ...ev };
            if (rec.pending) {
              rec.id = rec.t.toString(36) + '-' + Math.random().toString(36).slice(2, 6);
              if (prevMktVol != null) rec.mktVolBefore = prevMktVol;
            }
            state.salesLog.unshift(rec);
            stmts.push(insertSaleStmt(db, rec));
            pos.insights.items.unshift({ level: rec.pending ? 'warn' : 'good', text: `Δ ${ev.text}` });
            pushNews('venda', rec.pending ? 'warn' : 'good', `${server}/${side.key}: ${ev.text}`);
            salesForNotify.push(rec);
          }
          state.salesLog.length = Math.min(state.salesLog.length, 100);
          if ((sales.length || (attr && attr.youMoved)) && ratesStore[side.key]) ratesStore[side.key].at = 0;
          const uc = userCmp && hadRows ? E.detectUndercut(prev, pos, side.key, side.betterIsLower) : null;
          if (uc) {
            pushNews('concorrente', 'warn', `${server}/${side.key}: ${uc.text}`);
            pos.insights.items.unshift({ level: 'warn', text: `Δ ${uc.text}` });
            const g = E.gateNotify(notifyStore, 'undercut', { ...uc, scope: server }, cfg, Date.now());
            notifyDirty = true;
            if (g.send) ucForNotify.push({ server, text: uc.text });
            else log(`undercut sem notificação: ${g.why}`);
          }
          const prevAdv = prev && prev.advice;
          if (advice && ['cortar', 'ajustar', 'listar'].includes(advice.action) &&
              (!prevAdv || prevAdv.action !== advice.action || prevAdv.targetPrice !== advice.targetPrice)) {
            const msg = advice.title + (advice.detail ? ' ' + advice.detail : '');
            pushNews('acao', 'warn', `${server}/${side.key}: ${msg}`);
            const g = E.gateNotify(notifyStore, 'acao', { ...advice, scope: server }, cfg, Date.now());
            notifyDirty = true;
            if (g.send) acaoForNotify.push({ server, text: msg });
            else log(`acao sem notificação: ${g.why}`);
          }
          // Dump: TUDO que aparece vira evento no feed; só o que passa na
          // política (identidade + materialidade + cadência) interrompe o dono.
          // Sem isso eram 30 alertas/dia com lucro mediano de 16k, a mesma
          // stack repetindo a cada 2 min (medido em 14-20/08/2026).
          for (const ev of (fresher && hadRows ? E.detectDumpOpportunity(prev, pos, rules, dumpWin, regimeRate) : [])) {
            const refRevenue = regimeRate > 0 ? regimeRate * (pos.you ? pos.you.price : (market && market.avg) || 0) : 0;
            const g = E.gateNotify(notifyStore, 'dump', { ...ev, refRevenue, scope: server }, cfg, Date.now());
            notifyDirty = true;
            pushNews('acao', 'good', `${server}/${side.key}: ${ev.text}${g.send ? '' : ` [sem notificação: ${g.why}]`}`);
            if (g.send) dumpForNotify.push({ server, text: ev.text });
          }
          // Mudança de PATAMAR da vazão medida (a notificação que só existe
          // porque agora a vazão é medida): dobrou ou caiu pela metade ⇒ a
          // decisão de preço e de farm muda de verdade.
          if (side.key === cfg.primarySide && pos.you) {
            const lastRegime = (notifyStore.last && notifyStore.last['regime:' + server]) ? notifyStore.last['regime:' + server].v : null;
            const shift = E.detectRegimeShift(pos.you, lastRegime);
            if (shift) {
              const g = E.gateNotify(notifyStore, 'regime', { ...shift, scope: server }, cfg, Date.now());
              notifyDirty = true;
              if (g.send) {
                pushNews('acao', shift.up ? 'good' : 'warn', `${server}: ${shift.text}`);
                regimeForNotify.push({ server, text: shift.text, up: shift.up });
              }
            }
          }
        } catch (e) { log(`engine ${server}/${side.key}: ${e.message}`); }
      }
      // v1.14.0: lado COMPRA removido — spread e livro de compra saem do
      // estado servido ao dashboard (nada os lia para decidir preço)
      if (srv.COMPRA) delete srv.COMPRA;
      if (srv.spread !== undefined) delete srv.spread;
      // tabela de concorrentes INCREMENTAL: reconstrói só os cards de quem o
      // tick tocou (+ a slow lane), preserva os demais e reordena. Antes isso
      // exigia o elenco inteiro em memória a cada 2 min.
      if (!degraded) {
        const cut = Date.now() - INTEL_MAX_DAYS * 864e5;
        const byKey = new Map();
        // cards gravados antes da v1.12.0 não têm `key`: em vez de sumirem da
        // tabela no primeiro tick após o deploy, seguem exibidos até o
        // vendedor reaparecer (aí o card com key os substitui) ou envelhecerem
        const legacy = [];
        for (const c of (srv.competitors || [])) {
          if ((c.lastSeen || 0) < cut) continue;
          if (c.key) byKey.set(c.key, c); else legacy.push(c);
        }
        const refresh = new Set([...intel.dirty, ...cardsSlow.map((c) => c.key)]);
        for (const k of refresh) {
          const s = intel.sellers[k];
          if (!s || s.lastServer !== server || s.lastSide !== 'VENDA' || (s.lastSeen || 0) < cut) { byKey.delete(k); continue; }
          const prevCard = byKey.get(k);
          const card = E.sellerCard(s, srv.dailyRate);
          card.colorSlot = prevCard && prevCard.colorSlot != null ? prevCard.colorSlot : null;
          card.cardT = Date.now();
          byKey.set(k, card);
        }
        for (const k of intel.removed) byKey.delete(k);
        const known = new Set([...byKey.values()].map((c) => `${c.store}|${c.seller}`));
        const kept = [...byKey.values(), ...legacy.filter((c) => !known.has(`${c.store}|${c.seller}`))];
        srv.competitors = E.finalizeCards(E.assignColorSlotsToCards(kept), cfg.competitorsMax || 50);
      }
      stmts.push(kvSetStmt(db, 'rates:' + server, ratesStore)); // invalidações (at=0) também persistem
      if (flowDirty) stmts.push(kvSetStmt(db, 'flow:' + server, flowStore));
    }

    // ---------- persistência do intel: SÓ os vendedores tocados ----------
    // Reescrever o elenco inteiro devolveria o custo de blob que o
    // fatiamento veio matar; o teto estrutural (≤7d, máx. 150) migrou para a
    // poda diária, junto da rotação.
    if (!degraded) {
      const sujos = [];
      for (const k of intel.dirty) {
        const s = intel.sellers[k];
        if (s) sujos.push(E.trimSeller(s));
      }
      // UM statement por lote de 40 (não um por vendedor): o custo de bind por
      // statement do D1 é o que sobrou de gordura no tick
      if (sujos.length) stmts.push(...intelSetManyStmts(db, sujos));
      if (intel.removed.size) stmts.push(intelDeleteStmt(db, [...intel.removed]));
      stmts.push(kvSetStmt(db, 'intel:pending', intel.pending));
    }

    // ---------- persistência transacional + notificações ----------
    state.collector = { cooldowns: snap.active || [] };
    state.paramercado = snap.paramercado || null;
    state.collectedAt = new Date(snap.t).toISOString();
    state.snapT = snap.t;
    state.updatedAt = new Date().toISOString();
    if (notifyDirty) stmts.push(kvSetStmt(db, 'notify', notifyStore));
    if (eventsBuf.length) stmts.push(...insertEventsStmts(db, eventsBuf));
    if (newsBuf.length) stmts.push(...insertNewsStmts(db, newsBuf));
    stmts.push(kvSetStmt(db, 'state', state));
    stmts.push(kvSetStmt(db, 'lastCycleOk', Date.now()));
    stmts.push(beatStmt);
    // liberação do lock no batch final: uma ida a menos ao D1 no caminho feliz
    // (o finally só age se algo estourar antes daqui) — mesmo padrão do coletor
    stmts.push(kvSetStmt(db, 'lock:brain', 0));
    await db.batch(stmts);
    lockReleased = true;

    // notificações só DEPOIS de persistido (semântica at-most-once)
    if (salesForNotify.length) {
      const total = salesForNotify.reduce((s, ev) => s + (ev.units || 0), 0);
      const body = salesForNotify.length === 1 ? salesForNotify[0].text : `${nf(total)} un. em ${salesForNotify.length} eventos — veja o dashboard.`;
      await discordSend(env, db, `**${salesForNotify.every((r) => r.pending) ? '❓' : '💰'} ${cfg.itemName} · ${cfg.servers[0]}**\n${body}`, log);
    }
    for (const u of ucForNotify) await discordSend(env, db, `**⚔️ Undercut · ${cfg.itemName} · ${u.server}**\n${u.text}`, log);
    for (const n of [
      ...acaoForNotify.map((a) => ({ title: `⚡ Ação · ${cfg.itemName} · ${a.server}`, text: a.text })),
      ...dumpForNotify.map((d) => ({ title: `🟢 Oportunidade · ${cfg.itemName} · ${d.server}`, text: d.text })),
      ...regimeForNotify.map((r) => ({ title: `${r.up ? '📈' : '📉'} Escoamento · ${cfg.itemName} · ${r.server}`, text: r.text })),
    ]) await discordSend(env, db, `**${n.title}**\n${n.text}`, log);

    // rotação ~1×/dia + PODA do elenco (teto estrutural: vistos ≤7d, máx.
    // 150 por recência). Sai do caminho quente: o índice usa json_extract no
    // SQLite e a poda roda uma vez por dia, não a cada 2 min.
    const lastRotate = kvs.lastRotate || 0;
    if (Date.now() - lastRotate > 864e5) {
      await rotate(db, cfg.historyMaxDays || 30);
      const idx = await intelIndex(db);
      const cut = Date.now() - INTEL_MAX_DAYS * 864e5;
      const alive = idx.filter((x) => x.lastSeen >= cut).sort((a, b) => b.lastSeen - a.lastSeen);
      const drop = [...idx.filter((x) => x.lastSeen < cut), ...alive.slice(INTEL_MAX_SELLERS)].map((x) => x.key);
      if (drop.length) {
        for (let i = 0; i < drop.length; i += 60) await db.batch([intelDeleteStmt(db, drop.slice(i, i + 60))]);
        log(`poda do intel: ${drop.length} vendedores removidos (${alive.length - Math.min(alive.length, INTEL_MAX_SELLERS)} por teto)`);
      }
      await db.batch([kvSetStmt(db, 'lastRotate', Date.now())]);
    }
    return 'ok';
  } finally {
    if (!lockReleased) await db.batch([kvSetStmt(db, 'lock:brain', 0)]);
  }
}
