// COLETA (estágio 1 de 2) — worker de coleta, TRÊS crons em FATIAS com a
// regra de UM fetch gnjoy por invocação:
//   - fatia VENDA  (cron */2, pares): FRENTE do livro VENDA (ordenação
//     crítica, 1 página) → linha `history` VENDA + `snap` + `beat`. O dado
//     insubstituível, a cada 2 min.
//   - fatia MARKET (cron 1-59/4): agregado do site (min/máx/média/mVol — o
//     ΔmVol corrobora vendas) → snap.market + evento mkt_vol_delta + `beatB`.
//   - fatia AUX    (cron 3-59/4): UMA ação por tick, por prioridade: série
//     diária vencida OU cauda do livro VENDA (>1 página) → snap + `beatB`.
//     O livro COMPRA saiu na v1.14.0 (o dono só vende).
//
// POR QUE um fetch por invocação: no free cada invocação tem 10ms de CPU
// DUROS e cada fetch+parse gnjoy custa ~4-5ms medidos no tail (fetch+TLS+
// inflate+decode+parse do flight de ~230KB). O ciclo inteiro (5-7 fetches,
// 13-21ms+) vivia da tolerância de burst — que a plataforma retirou em
// 17/08/2026 (apagão nº 3: ~7h de exceededCpu silencioso). Duas fatias ainda
// flertavam com o teto (12ms medidos); com um fetch cada, toda invocação fica
// em ~7-8ms com folga. Burst volta a ser o que deve ser: reserva para o frio
// de isolate pós-deploy, não subsídio permanente.
//
// O que NÃO faz (mora no worker de análise, minutos ímpares, outro worker/isolate):
// deltas, vendas, undercut, intel de concorrentes, advice, Discord, state.
//
// Regra de ouro: o coletor nunca ganha custo que cresça com a idade do
// tracker (livro ≤ ~50 linhas por teto do site, série ≤ ~32 dias, snap ≤
// ~40KB; intel/state nem são lidos aqui).
import E from '../../lib/engine.js';
import { kvGetMany, kvSetStmt, insertHistoryStmt, insertEventStmt, insertNewsStmt } from './store.mjs';
import { parseCfg, makeFormatters, makePoliteFetch, sleep } from './common.mjs';

// 45s: as fatias disparam a 1 min de distância (pares × 1-59/4); com os 90s
// antigos a fatia seguinte seria pulada mesmo com a anterior já encerrada.
// Um kill duro de CPU não roda o finally e deixa o lock armado — 45s garante
// que ele expire antes do próximo tick (2 min).
const LOCK_MS = 45e3;
const TAIL_TTL_MS = 10 * 60e3; // cauda conhecida vale por 10 min (2-3 refreshes perdidos)

// opts.slice: 'VENDA' | 'MARKET' | 'AUX' | undefined (ciclo completo —
// testes e runtime legado). O ciclo completo mantém o comportamento antigo,
// com a economia adaptativa de ordenações do fetchTrading.
export async function collectSnapshot(env, opts = {}) {
  const db = env.DB;
  const cfg = parseCfg(env);
  const { locT } = makeFormatters(cfg);
  const log = (...a) => console.log(JSON.stringify({ src: 'collect', msg: a.join(' ') }));

  const slice = opts.slice || null;
  const doMarket = !slice || slice === 'MARKET';

  // TODAS as leituras kv numa ida só ao D1 (cada roundtrip da binding custa
  // CPU do isolate; 6 leituras soltas eram overhead fixo relevante nos 10ms)
  const kvs = await kvGetMany(db, ['lock', 'snap', 'cooldowns', 'restockMode', 'paraCache', ...cfg.servers.map((s) => 'rates:' + s)]);

  // lock curto contra sobreposição (fatias vizinhas + /api/refresh)
  const lock = kvs.lock != null ? kvs.lock : null;
  if (lock && Date.now() - lock < LOCK_MS) { log('coleta pulada: outra em andamento'); return 'locked'; }
  await db.batch([kvSetStmt(db, 'lock', Date.now())]);
  let lockReleased = false;

  try {
    const prevSnap = kvs.snap || { servers: {} };
    const cooldownEntries = kvs.cooldowns || [];
    const restockMode = kvs.restockMode || null;
    const restocking = !!(restockMode && restockMode.on);

    const stmts = [];
    // notícias da COLETA vão direto na tabela com marcador src:'col'; o brain
    // as funde no state.newsFeed (painel do dashboard) no tick seguinte
    const pushNews = (category, level, text) => {
      stmts.push(insertNewsStmt(db, { t: Date.now(), category, level, text, src: 'col' }));
    };
    const pf = makePoliteFetch({ cfg, cooldownEntries, pushNews, locT });

    // cache do paramercado sobrevive entre invocações em chave PRÓPRIA
    // (paridade com o runtime local, onde o Map vive no processo; fora do snap
    // de propósito — o brain parseia o snap todo tick e não usa este cache)
    const paraCache = new Map(kvs.paraCache || prevSnap.para || []);
    const collectors = E.makeCollectors({
      politeFetch: pf.politeFetch, sleep, log, paraCache,
      cfg: {
        itemId: cfg.itemId, searchWord: cfg.searchWord, period: cfg.period,
        shopNameMatch: cfg.shopNameMatch, deepBook: cfg.deepBook,
        requestGapMs: cfg.requestGapMs, dailyActionId: cfg.dailyActionId,
        paramercadoRefreshMin: cfg.paramercadoRefreshMin,
        userAgent: cfg.userAgent, cookie: cfg.cookie,
      },
    });
    const ENGINE_CFG = {
      shopNameMatch: cfg.shopNameMatch, slowDaysThreshold: cfg.slowDaysThreshold,
      myQtyFallback: cfg.myQtyFallback, alertMinUnitsDelta: cfg.alertMinUnitsDelta,
      advice: cfg.advice,
    };
    const { nf, z } = E;
    const estimateDailyRate = (series) => {
      if (cfg.dailyVolume && cfg.dailyVolume > 0) return { perDay: cfg.dailyVolume, basis: 'config' };
      if (series && series.length >= 2) {
        const complete = series.slice(1, 8);
        const perDay = complete.reduce((s, d) => s + d.vol, 0) / complete.length;
        if (perDay > 0) return { perDay, basis: 'modal' };
      }
      return null;
    };

    // Cauda do livro (ofertas longe da frente): quando a página crítica não
    // cobre o livro, funde a cauda conhecida — tailRows (refresh de 4 min da
    // fatia AUX) ou o livro do tick anterior. Rank/undercut saem da frente
    // fresca; a cauda só dá profundidade (ladder, totalUnits) e tolera atraso.
    // Linhas `mine` NÃO são carregadas: uma vitrine sua fantasma enganaria o
    // advice; a frente fresca é a única fonte da sua posição.
    const tailMerge = (freshList, prevBook, betterIsLower) => {
      const tr = prevBook && prevBook.tailRows;
      const src = (tr && Date.now() - tr.at < TAIL_TTL_MS && tr.rows)
        || (prevBook && prevBook.pos && prevBook.pos.sorted) || [];
      if (!src.length || !freshList.length) return freshList;
      const seen = new Set(freshList.map((r) => r.ssi));
      const edge = betterIsLower
        ? Math.max(...freshList.map((r) => r.price))
        : Math.min(...freshList.map((r) => r.price));
      const tail = src.filter((r) => !r.mine && !seen.has(r.ssi) && (betterIsLower ? r.price > edge : r.price < edge));
      return tail.length ? freshList.concat(tail) : freshList;
    };

    const snap = { t: 0, servers: {}, para: null, paramercado: null, cooldowns: [], active: [] };

    for (const server of cfg.servers) {
      const prev = prevSnap.servers && prevSnap.servers[server] || {};
      const cur = snap.servers[server] = {
        svrId: prev.svrId, series: prev.series, seriesUpdatedAt: prev.seriesUpdatedAt,
        market: prev.market, books: {},
      };

      // fatia AUX: UMA ação por invocação (= um fetch), por prioridade —
      // série diária vencida > cauda do livro VENDA a renovar. Desde a v1.14.0
      // não há mais livro COMPRA para buscar, então a cauda (que alimenta o
      // rastreio de fluxo) renova com muito mais frequência.
      const refreshMs = (cfg.dailySeriesRefreshMin || 30) * 60000;
      const serieDue = !!(cur.svrId && (!cur.seriesUpdatedAt || Date.now() - cur.seriesUpdatedAt > refreshMs));
      const vb = prev.books && prev.books.VENDA;
      const caudaDue = !!(vb && vb.covered === false && vb.source === 'oficial' &&
        !(vb.tailRows && Date.now() - vb.tailRows.at < TAIL_TTL_MS / 2));
      const aux = slice === 'AUX' ? (serieDue ? 'serie' : caudaDue ? 'cauda' : null) : null;

      // lados que esta fatia coleta neste tick (só VENDA existe)
      const sides = !slice || slice === 'VENDA' ? E.SIDES : [];
      for (const side of E.SIDES) {
        if (!sides.includes(side)) cur.books[side.key] = prev.books && prev.books[side.key] || null;
      }

      let market = null;
      if (doMarket) {
        try { market = await collectors.fetchMarketPrice(server); }
        catch (e) { log(`market ${server}: ${e.message}`); }
        if (market) cur.svrId = market.svrId;
        await sleep(cfg.requestGapMs);
      }

      if ((!slice && serieDue) || aux === 'serie') {
        try {
          const prevLastFull = cur.series && cur.series[1] ? cur.series[1].date : null;
          cur.series = await collectors.fetchDailySeries(server, cur.svrId);
          cur.seriesUpdatedAt = Date.now();
          const lastFull = cur.series[1];
          if (lastFull && prevLastFull && lastFull.date !== prevLastFull) {
            pushNews('mercado', 'info', `${server}: dia ${lastFull.date} fechou com ${nf(lastFull.vol)} un. vendidas (médio ${z(lastFull.avg)}, faixa ${z(lastFull.min)}–${z(lastFull.max)})`);
          }
        } catch (e) { log(`série ${server}: ${e.message}`); }
        await sleep(cfg.requestGapMs);
      }

      // cauda do livro VENDA (ordenação oposta, bruta): a fatia VENDA funde
      // via tailMerge nos ticks de 2 min; linhas mine ficam de fora
      if (aux === 'cauda') {
        try {
          const t = await collectors.fetchTrading(server, 'BUY', { sorts: ['HIGH_PRICE'] });
          cur.books.VENDA = { ...vb, tailRows: { at: Date.now(), rows: t.list.filter((r) => !r.mine) } };
          log(`cauda VENDA ${server}: ${t.list.length} ofertas renovadas`);
        } catch (e) { log(`cauda VENDA ${server}: ${e.message}`); }
      }

      if (doMarket) {
        if (!market && cur.series && cur.series.length >= 2) {
          market = {
            min: Math.min(...cur.series.map((d) => d.min)),
            max: Math.max(...cur.series.map((d) => d.max)),
            avg: cur.series[1].avg, vol: null, synthetic: true,
          };
        }
        // blindagem contra agregado envenenado por venda-outlier; aviso só na transição
        E.sanitizeMarketAvg(market, cur.series);
        const prevAvgAdjusted = !!(prev.market && prev.market.avgAdjusted);
        if (market && market.avgAdjusted && !prevAvgAdjusted) {
          pushNews('mercado', 'warn', `${server}: média do agregado do site (${z(market.avgRaw)}) descolou da realidade recente — provável venda-outlier (máx ${z(market.max)}); usando a mediana 7d ${z(market.avg)} como média praticada até normalizar.`);
        } else if (market && !market.avgAdjusted && prevAvgAdjusted) {
          pushNews('mercado', 'good', `${server}: agregado do site voltou ao normal — média praticada de volta à fonte (${z(market.avg)}).`);
        }
        const prevMktVol = prev.market && prev.market.vol != null ? prev.market.vol : null;
        cur.market = market || prev.market || null;
        if (market && market.vol != null && prevMktVol != null && market.vol > prevMktVol) {
          stmts.push(insertEventStmt(db, { t: Date.now(), server, type: 'mkt_vol_delta', dv: market.vol - prevMktVol, vol: market.vol }));
        }
      }
      const rate = estimateDailyRate(cur.series);
      cur.dailyRate = rate ? rate.perDay : null;
      cur.rateBasis = rate ? rate.basis : null;

      // medições lentas (cache do brain) só para dar realismo ao pos (ladder);
      // ausente/vencido, o pos degrada de leve — nunca recalcula aqui
      const ratesStore = kvs['rates:' + server] || {};

      for (const side of sides) {
        let book = null;
        // qualquer fatia busca SÓ a ordenação crítica (um fetch); a cauda tem
        // fatia própria. Ciclo completo mantém o merge adaptativo.
        try { book = await collectors.fetchTrading(server, side.storeType, slice ? { frontOnly: true } : {}); }
        catch (e) { log(`trading ${server}/${side.key}: ${e.rateLimited ? 'fonte oficial em cooldown (429)' : e.message}`); }
        if (!book && cfg.paramercadoFallback !== false) {
          try { book = await collectors.fetchTradingParamercado(server, side.storeType); }
          catch (e) { log(`paramercado ${server}/${side.key}: ${e.rateLimited ? 'em cooldown (429)' : e.message}`); }
        }
        const prevBook = prev.books && prev.books[side.key] || null;
        if (!book) { cur.books[side.key] = prevBook; await sleep(cfg.requestGapMs); continue; }
        try {
          const baseTs = prevBook && prevBook.dataTs != null ? prevBook.dataTs : null;
          if (baseTs != null && book.dataTs <= baseTs) { cur.books[side.key] = prevBook; await sleep(cfg.requestGapMs); continue; }
          if (prevBook && prevBook.source && prevBook.source !== book.source) {
            pushNews('coleta', 'info', `${server}/${side.key}: livro passou a vir da ${book.source === 'paramercado' ? 'fonte alternativa (Paramercado, snapshot atrasado)' : 'fonte oficial (tempo quase real)'}`);
          }
          const list = book.covered ? book.list : tailMerge(book.list, prevBook, side.betterIsLower);
          const rc = ratesStore[side.key] || { measured: null };
          const pos = E.computePositioning(list, side.betterIsLower, cur.market, rate, ENGINE_CFG, rc.measured);
          // quem mudou a fila neste TICK (janela de 2 min do coletor)
          const fresher = baseTs != null;
          const hadRows = !!(prevBook && prevBook.pos && prevBook.pos.sorted && prevBook.pos.sorted.length);
          const prevWasRestocking = !!(prevBook && prevBook.restocking);
          const userCmp = fresher && !restocking && !prevWasRestocking;
          const prevLike = hadRows ? { rows: prevBook.pos.sorted, you: prevBook.pos.you, best: prevBook.pos.best, bestComp: prevBook.pos.bestComp } : null;
          const attr = userCmp && prevLike ? E.aheadAttribution(prevLike, pos, side.betterIsLower) : null;
          const youMovedAt = restocking ? null : (attr && attr.youMoved ? Date.now() : (prevBook && prevBook.youMovedAt) || null);
          // tailRows conhecidas seguem adiante (a fatia AUX as renova a cada 4 min)
          const tailRows = prevBook && prevBook.tailRows && Date.now() - prevBook.tailRows.at < TAIL_TTL_MS ? prevBook.tailRows : undefined;
          // freshEdge = pior preço da página REALMENTE buscada. Além dele o
          // livro é lembrança do merge (tailMerge), e o brain não pode
          // declarar nascimento/morte de listagem em cima de cauda velha.
          const freshEdge = book.covered || !book.list.length ? null
            : (side.betterIsLower ? Math.max(...book.list.map((r) => r.price)) : Math.min(...book.list.map((r) => r.price)));
          cur.books[side.key] = {
            totalCount: book.totalCount, truncated: book.truncated || list.length >= 39, covered: book.covered, source: book.source,
            dataTs: book.dataTs, fetchedAt: Date.now(), storeType: side.storeType,
            youMovedAt, restocking: restocking || undefined, tailRows, pos, freshEdge,
          };
          // mercado do ÚLTIMO agregado conhecido (fatia MARKET, ≤4 min): mVol
          // repetido entre linhas dá Δ=0 e o salto seguinte carrega o
          // acumulado — Δ continua correto, só com resolução de 4 min
          stmts.push(insertHistoryStmt(db, {
            t: Date.now(), server, side: side.key, src: book.source,
            mMin: cur.market ? cur.market.min : null, mAvg: cur.market ? cur.market.avg : null, mMax: cur.market ? cur.market.max : null, mVol: cur.market && cur.market.vol != null ? cur.market.vol : null,
            mAvgRaw: cur.market && cur.market.avgRaw != null ? cur.market.avgRaw : undefined,
            best: pos.best ? pos.best.price : null, bestComp: pos.bestComp ? pos.bestComp.price : null,
            yourPrice: pos.you ? pos.you.price : null, yourRank: pos.you ? pos.you.rank : null, yourUnitsAhead: pos.you ? pos.you.unitsAhead : null,
            yourQty: pos.you ? pos.you.qtyTotal : null,
            aheadDelta: attr ? attr.items : undefined, youMoved: attr && attr.youMoved ? true : undefined,
            restocking: restocking || undefined,
          }));
          log(`${server}/${side.key} [${book.source}]: ${list.length} ofertas${pos.you ? `, você ${pos.you.rank}º @ ${pos.you.price}` : ''}`);
        } catch (e) { log(`pos ${server}/${side.key}: ${e.message}`); cur.books[side.key] = prevBook; }
        await sleep(cfg.requestGapMs);
      }
    }

    snap.t = Date.now();
    snap.para = null;
    snap.paramercado = collectors.paraScanMeta();
    snap.cooldowns = pf.cooldownsList();
    snap.active = pf.activeCooldowns();
    stmts.push(kvSetStmt(db, 'snap', snap));
    stmts.push(kvSetStmt(db, 'paraCache', [...paraCache.entries()]));
    // heartbeats por fatia: `beat` = fatia VENDA (o insubstituível, vigiado
    // pelo watchdog); `beatB` = fatias secundárias (MARKET/AUX,
    // informativo). Ciclo completo grava os dois.
    if (!slice || slice === 'VENDA') stmts.push(kvSetStmt(db, 'beat', snap.t));
    if (!slice || slice === 'MARKET' || slice === 'AUX') stmts.push(kvSetStmt(db, 'beatB', snap.t));
    stmts.push(kvSetStmt(db, 'cooldowns', snap.cooldowns));
    // liberação do lock DENTRO do batch final: uma ida a menos ao D1 no caminho
    // feliz (o finally só age se algo estourar antes daqui)
    stmts.push(kvSetStmt(db, 'lock', 0));
    await db.batch(stmts);
    lockReleased = true;
    return 'ok';
  } finally {
    if (!lockReleased) await db.batch([kvSetStmt(db, 'lock', 0)]);
  }
}
