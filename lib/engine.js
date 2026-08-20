'use strict';
/*
 * Motor compartilhado do Market Tracker — TODA a lógica pura de contrato,
 * cálculo e narrativa vive aqui, usada pelos DOIS runtimes:
 *   - server.js (Node local: fs, toast, http)
 *   - cloud/src (Cloudflare Worker: D1, webhook, cron)
 * Nada de I/O aqui dentro: dependências (fetch educado, persistência, feed)
 * entram por parâmetro. Se o site mudar o contrato ou uma regra mudar, o
 * conserto é AQUI e os dois runtimes andam juntos — sem drift de cálculo.
 * CommonJS de propósito: require() no Node, import default via bundler no Worker.
 */

// ---------- utilidades puras ----------
const COMBINING = new RegExp('[' + String.fromCharCode(0x0300) + '-' + String.fromCharCode(0x036f) + ']', 'g');
function norm(s) {
  return (s || '').normalize('NFD').replace(COMBINING, '').toUpperCase().trim();
}
const nf = (n) => Number(n).toLocaleString('pt-BR');
const z = (n) => (n == null ? '—' : Number(n).toLocaleString('pt-BR') + 'z');
const pct = (a, b) => Math.round(Math.abs(1 - a / b) * 100);
function fmtDur(d) {
  if (d == null) return null;
  if (d < 1 / 24) return '<1h';
  if (d < 1) return `${Math.round(d * 24)}h`;
  if (d < 10) return `${d.toFixed(1)} dias`;
  return `${Math.round(d)} dias`;
}
const RATE_BASIS_TXT = {
  config: 'fixado no config',
  modal: 'média real dos últimos 7 dias',
  observado: 'observado por Δvolume entre coletas',
};

// ---------- identidade (o tracker não sabe o que você vende) ----------
// Item, lojas, servidores e marca vêm do config — nenhum nome próprio no
// código. Trocar de item é editar UM arquivo, e a interface se renomeia
// sozinha. `ticker` é o símbolo curto do cabeçalho: sem ele, as iniciais do
// nome do item (como um papel na bolsa).
function appIdentity(cfg) {
  const c = cfg || {};
  const name = String(c.appName || 'Market Tracker').trim();
  const item = String(c.itemName || 'item').trim();
  const words = item.split(/\s+/).filter((w) => w.length > 2);
  const auto = (words.length > 1 ? words.map((w) => w[0]).join('') : item.slice(0, 4)).toUpperCase();
  return {
    name,
    item,
    itemId: c.itemId != null ? c.itemId : null,
    ticker: String(c.ticker || auto || 'ITEM').toUpperCase().slice(0, 8),
    title: `${name} · ${item}`,
  };
}

// ---------- extração do JSON embutido no RSC ----------
function extractProps(text) {
  // O payload RSC referencia o componente de lista como "$L2a" seguido das props.
  const marker = '"$L2a",null,';
  const m = text.indexOf(marker);
  if (m < 0) return null;
  const start = text.indexOf('{', m + marker.length);
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let k = start; k < text.length; k++) {
    const c = text[k];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
    } else {
      if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}') { depth--; if (depth === 0) { try { return JSON.parse(text.slice(start, k + 1)); } catch (_) { return null; } } }
    }
  }
  return null;
}

// Extrai um array JSON balanceado que segue `marker` (ex.: '"priceDetailDayList":').
function extractArray(text, marker) {
  const m = text.indexOf(marker);
  if (m < 0) return null;
  const start = text.indexOf('[', m + marker.length);
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let k = start; k < text.length; k++) {
    const c = text[k];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
    } else {
      if (c === '"') inStr = true;
      else if (c === '[') depth++;
      else if (c === ']') { depth--; if (depth === 0) { try { return JSON.parse(text.slice(start, k + 1)); } catch (_) { return null; } } }
    }
  }
  return null;
}

// ---------- coletores (site oficial + espelho) ----------
// Fabricados com dependências injetadas: politeFetch (com circuit breaker do
// runtime), sleep, log e o cfg. Todo o CONTRATO com os sites fica aqui.
function makeCollectors({ politeFetch, sleep, log, cfg, paraCache }) {
  const BASE = 'https://ro.gnjoylatam.com/pt/intro/shop-search';
  const PARA_BASE = 'https://www.paramercado.com.br/api/items';
  const SHOP_MATCH = norm(cfg.shopNameMatch);
  const isMyShop = (name) => norm(name).includes(SHOP_MATCH);
  const baseHeaders = () => {
    const h = { 'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8', 'User-Agent': cfg.userAgent };
    if (cfg.cookie) h.Cookie = cfg.cookie;
    return h;
  };

  async function fetchRSC(url) {
    const res = await politeFetch(url, { headers: { RSC: '1', Accept: 'text/x-component', ...baseHeaders() } });
    const text = await res.text();
    const props = extractProps(text);
    if (!props) throw new Error('parse falhou (marcador $L2a ausente — pode exigir cookie CF; veja README)');
    return props;
  }

  async function fetchMarketPrice(server) {
    const qs = new URLSearchParams({ serverType: server, period: cfg.period, searchWord: cfg.searchWord });
    const props = await fetchRSC(`${BASE}/market-price?${qs.toString()}`);
    const row = (props.list || []).find((x) => x.itemId === cfg.itemId);
    if (!row) return null;
    // svrId numérico (FREYA=3, NIDHOGG=303) vem na própria linha — chave do
    // Server Action da série diária; nada de tabela hardcoded.
    return { min: row.minItemPrice, max: row.maxItemPrice, avg: row.avgItemPrice, vol: row.totalItemCnt, svrId: row.svrId };
  }

  // Série DIÁRIA (modal do item) via Server Action do Next: POST na URL da
  // página com header Next-Action; limit=40 traz a série inteira numa requisição.
  async function fetchDailySeries(server, svrId) {
    const qs = new URLSearchParams({ serverType: server, period: cfg.period, searchWord: cfg.searchWord });
    const res = await politeFetch(`${BASE}/market-price?${qs.toString()}`, {
      method: 'POST',
      headers: { Accept: 'text/x-component', 'Next-Action': cfg.dailyActionId, 'Content-Type': 'text/plain;charset=UTF-8', ...baseHeaders() },
      body: JSON.stringify([{ type: 'price', params: { itemId: cfg.itemId, svrId, page: 1, limit: 40 } }]),
    });
    const text = await res.text();
    const list = extractArray(text, '"priceDetailDayList":');
    if (!list || !list.length) throw new Error('priceDetailDayList ausente (id do Server Action mudou? veja README)');
    return list
      .map((d) => ({ date: d.nowDate, min: d.minItemPrice, max: d.maxItemPrice, avg: d.avgItemPrice, vol: d.itemCnt }))
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)); // desc: mais recente primeiro
  }

  async function fetchTradingRaw(server, storeType, sortType) {
    const qs = new URLSearchParams({ storeType, serverType: server, searchWord: cfg.searchWord, sortType, view: 'list' });
    return fetchRSC(`${BASE}/trading?${qs.toString()}`);
  }

  // Livro por merge de ordenações (≤20 linhas por resposta). A crítica vem
  // PRIMEIRO (frente do livro); se a página dela vier incompleta (<20 linhas),
  // o livro inteiro coube nela e as demais ordenações são puladas — no free
  // tier cada parse RSC custa ~2-3ms de CPU e o teto é 10ms/invocação.
  // opts.frontOnly: só a ordenação crítica (fatia VENDA do coletor);
  // opts.sorts: lista explícita (ex.: só a cauda) — sem a crítica na lista,
  // a exigência dela não se aplica. `covered` no retorno diz se o livro veio
  // completo (false ⇒ há cauda além das páginas vistas).
  async function fetchTrading(server, storeType, opts = {}) {
    const byId = new Map();
    let totalCount = 0;
    let pageShort = false;
    const critical = storeType === 'BUY' ? 'LOW_PRICE' : 'HIGH_PRICE';
    const other = critical === 'LOW_PRICE' ? 'HIGH_PRICE' : 'LOW_PRICE';
    const sorts = opts.sorts || (opts.frontOnly || cfg.deepBook === false ? [critical] : [critical, other]);
    const okSorts = new Set();
    for (const sortType of sorts) {
      let props;
      try { props = await fetchTradingRaw(server, storeType, sortType); }
      catch (e) {
        if (e.rateLimited) throw e;
        log(`trading ${server}/${storeType}/${sortType}: ${e.message}`);
        continue;
      }
      okSorts.add(sortType);
      const prices = (props.list || []).map((x) => x.itemPrice);
      const ordered = prices.every((p, i) => i === 0 || (sortType === 'LOW_PRICE' ? p >= prices[i - 1] : p <= prices[i - 1]));
      if (!ordered) log(`WARN ${server}/${storeType}: resposta não veio ordenada por ${sortType}`);
      totalCount = Math.max(totalCount, props.totalCount || 0);
      for (const x of (props.list || [])) {
        if (x.itemId !== cfg.itemId) continue;
        byId.set(x.ssi, { ssi: x.ssi, store: x.storeName, price: x.itemPrice, qty: x.itemCnt, seller: x.itemSellerCharName || '', map: x.mapId, mine: isMyShop(x.storeName) });
      }
      if ((props.list || []).length < 20) { pageShort = true; break; } // página incompleta = livro inteiro visto
      if (sorts.length > 1) await sleep(cfg.requestGapMs);
    }
    if (sorts.includes(critical) && !okSorts.has(critical)) throw new Error(`ordenação crítica ${critical} falhou — livro sem frente confiável`);
    if (!okSorts.size) throw new Error('nenhuma ordenação respondeu');
    const covered = pageShort || (totalCount > 0 && byId.size >= totalCount);
    const truncated = byId.size >= 39;
    if (truncated) log(`WARN ${server}/${storeType}: livro no teto do merge (${byId.size} únicos) — meio possivelmente ausente`);
    return { list: [...byId.values()], totalCount: Math.max(totalCount, byId.size), truncated, covered, source: 'oficial', dataTs: Date.now() };
  }

  // Espelho comunitário (snapshot periódico; schema idêntico ao oficial).
  // Cadência ADAPTATIVA: aprendemos o intervalo entre snapshots (last_scan,
  // mediana dos últimos 8) e concentramos as checagens perto do PRÓXIMO
  // esperado — o dado novo é pego ~1 ciclo após publicado, com menos
  // requisições que um TTL fixo. Sem estatística ainda, vale o TTL do config.
  async function fetchTradingParamercado(server, storeType) {
    const ck = server + ':' + storeType;
    const meta = paraCache.get('__scan') || { last: null, intervals: [], lastFetchAt: 0 };
    const cached = paraCache.get(ck);
    if (cached) {
      const now = Date.now();
      let fresh = now - cached.at < (cfg.paramercadoRefreshMin || 5) * 60000;
      if (meta.last && meta.intervals.length >= 2) {
        const sortedIv = [...meta.intervals].sort((a, b) => a - b);
        const med = sortedIv[Math.floor(sortedIv.length / 2)];
        // antes do próximo snapshot esperado (com 45s de folga): cache serve;
        // na janela do snapshot: rechecagem no máx. a cada 60s
        fresh = now < meta.last + med - 45000 || now - meta.lastFetchAt < 60000;
      }
      if (fresh && now - cached.at < 30 * 60000) return cached.result;
    }
    const byId = new Map();
    let total = Infinity, lastScan = null, fetched = 0;
    for (let page = 1; page <= 3 && fetched < total; page++) {
      const qs = new URLSearchParams({ store_type: storeType, server, sort: 'itemPrice', dir: 'asc', page: String(page), page_size: '100', q: cfg.searchWord });
      const res = await politeFetch(`${PARA_BASE}?${qs.toString()}`, { headers: { Accept: 'application/json', 'User-Agent': cfg.userAgent, 'Accept-Language': 'pt-BR,pt;q=0.9' } });
      const j = await res.json();
      total = j.total || 0;
      lastScan = j.last_scan || lastScan;
      fetched += (j.items || []).length;
      for (const x of (j.items || [])) {
        if (x.itemId !== cfg.itemId) continue;
        byId.set(x.ssi, { ssi: x.ssi, store: x.storeName, price: x.itemPrice, qty: x.itemCnt, seller: x.itemSellerCharName || '', map: x.mapId, mine: isMyShop(x.storeName) });
      }
      if ((j.items || []).length < 100) break;
      await sleep(cfg.requestGapMs);
    }
    // clamp em Date.now(): relógio adiantado do espelho não pode vencer uma
    // leitura oficial genuinamente mais fresca
    const scanTs = lastScan ? Date.parse(lastScan) : NaN;
    meta.lastFetchAt = Date.now();
    if (Number.isFinite(scanTs)) {
      if (meta.last && scanTs > meta.last) { meta.intervals.push(scanTs - meta.last); if (meta.intervals.length > 8) meta.intervals.shift(); }
      meta.last = Math.max(meta.last || 0, scanTs);
    }
    paraCache.set('__scan', meta);
    const result = { list: [...byId.values()], totalCount: byId.size, truncated: false, covered: true, source: 'paramercado', dataTs: Number.isFinite(scanTs) ? Math.min(scanTs, Date.now()) : Date.now() };
    paraCache.set(ck, { at: Date.now(), result });
    return result;
  }

  // visão do rastreio de snapshots do espelho (p/ status no dashboard/briefing)
  function paraScanMeta() {
    const meta = paraCache.get('__scan');
    if (!meta || !meta.last) return null;
    const sortedIv = [...meta.intervals].sort((a, b) => a - b);
    const med = sortedIv.length ? sortedIv[Math.floor(sortedIv.length / 2)] : null;
    return { lastScan: meta.last, medianIntervalMin: med ? Math.round(med / 60000) : null, expectedNext: med ? meta.last + med : null };
  }

  return { fetchMarketPrice, fetchDailySeries, fetchTrading, fetchTradingParamercado, paraScanMeta, isMyShop };
}

// ---------- engine de posicionamento ----------
// Semântica invertida do site: VENDA->storeType=BUY, COMPRA->storeType=SELL.
// O lado COMPRA (ordens de compra de terceiros, `storeType=SELL`) foi
// REMOVIDO na v1.14.0 a pedido do dono: ele só vende, e o livro de compra
// custava metade das linhas de `history`, um fetch a cada 4 min e metade do
// loop dos dois runtimes — sem entrar em nenhuma decisão. A semântica
// invertida do site continua valendo e documentada: VENDA (você vendendo) é
// `storeType=BUY`, e `betterIsLower` (nunca o storeType cru) é quem manda em
// toda lógica de direção. A oportunidade de comprar barato para revender
// (dump) vive no livro de VENDA e segue intacta.
const SIDES = [
  { key: 'VENDA', storeType: 'BUY', betterIsLower: true },
];

function percentile(sortedAsc, q) {
  if (!sortedAsc.length) return null;
  const i = Math.min(sortedAsc.length - 1, Math.max(0, Math.round(q * (sortedAsc.length - 1))));
  return sortedAsc[i];
}

// Blindagem da "média praticada": o avgItemPrice do site (period=ALL) se
// comporta como média dos médios DIÁRIOS, então UM dia distorcido contamina o
// agregado por semanas (16/08/2026: ~50 un. a 9.999.999z ⇒ dia médio 1,2M ⇒
// agregado saltou 25,7k→37,5k às 6h12 e não volta sozinho). Como market.avg é
// âncora das recomendações (Equilíbrio/Mais margem) e do gráfico, o outlier
// viraria conselho de preço. Referência robusta: MEDIANA dos médios dos
// últimos dias COMPLETOS (o dia corrente é parcial — e é onde o outlier mora;
// mediana resiste a um dia ruim já fechado dentro da janela).
const AVG_OUTLIER_FACTOR = 1.25;
function robustDailyAvg(series, days = 7) {
  if (!Array.isArray(series)) return null;
  const t = series.slice(1, 1 + days).map((d) => d && d.avg).filter((v) => Number.isFinite(v) && v > 0);
  if (t.length < 3) return null; // pouca série: sem base para julgar o agregado
  return percentile(t.sort((a, b) => a - b), 0.5);
}
// Muta market: avg descolado da referência (fator) ⇒ avg vira a mediana, o
// cru fica em avgRaw e avgAdjusted marca a linha (nada se perde). Cobre também
// o fallback sintético (series[1].avg pode SER o dia envenenado).
function sanitizeMarketAvg(market, series, factor = AVG_OUTLIER_FACTOR) {
  if (!market || market.avg == null) return market;
  const ref = robustDailyAvg(series);
  if (!ref) return market;
  const r = market.avg / ref;
  if (r > factor || r < 1 / factor) {
    market.avgRaw = market.avg;
    market.avg = Math.round(ref);
    market.avgAdjusted = true;
  }
  return market;
}

function simulate(competitors, price, betterIsLower) {
  let unitsAhead = 0, rank = 1;
  for (const r of competitors) {
    const ahead = betterIsLower ? r.price < price : r.price > price;
    if (ahead || r.price === price) { unitsAhead += r.qty; rank++; } // empate: pessimista
  }
  return { price, rank, unitsAhead };
}

// ---------- medição da SUA realidade (refina com a coleta) ----------
// O "ritmo do mercado" (volume do servidor inteiro) é um TETO que não descreve
// posição nenhuma. Medido neste mercado em 14-20/08/2026: a vazão do dono foi
// ~3.300 un./dia LIDERANDO, ~570 un./dia com 1-100 un. à frente e ~200 un./dia
// com 100+ — e, no mesmo período, a fila à frente RECEBEU tanto quanto drenou
// (~4.900 un./dia dos dois lados), ou seja, no preço praticado ele nunca chega
// à frente: 40% das unidades vendidas saíram COM fila na frente e o tempo
// liderando foi 0,6% das últimas 48h. Um número único esconde exatamente o que
// decide o escoamento. Daqui saem três medidas, todas de UMA passada sobre o
// histórico que o tick já carrega (nenhuma consulta nova):
//   - queue: fluxo da fila à SUA frente — dreno, chegadas, saldo e fila média
//     (Δ de yourUnitsAhead entre ciclos consecutivos com o MESMO preço seu).
//   - throughput: SUA vazão por FAIXA DE PROFUNDIDADE da fila (vendas
//     confirmadas atribuídas ao intervalo que as produziu), mais o duty cycle
//     (fração do tempo liderando) e a duração típica de cada regime.
//   - frontRate: vazão liderando (faixa 0), base das projeções "e se eu
//     liderar" (ladder).
// Sem cobertura mínima cada medida vem null e quem consome faz fallback
// ROTULADO para o ritmo do mercado — nunca troque o rótulo sem trocar a base.
const MEASURE_MAX_GAP_MS = 30 * 60000;
// A venda é DETECTADA no fim do ciclo (na nuvem, no tick do brain ~1 min
// depois): ela pertence ao último intervalo fechado antes dela, não ao
// intervalo em que apareceu. Sem esta folga toda venda cairia no regime
// seguinte — e uma liderança de 2 min levaria o crédito da fila inteira.
const SALE_LAG_MS = 5 * 60000;
// Faixas de profundidade da fila (un. de concorrentes à frente). Bordas
// grosseiras de propósito: o que muda a vazão é a ORDEM DE GRANDEZA da fila, e
// faixa estreita demais não junta amostra para medir nada.
const DEPTH_BANDS = [[0, 0], [1, 100], [101, 300], [301, 800], [801, Infinity]];
const bandIndex = (q) => {
  for (let i = 0; i < DEPTH_BANDS.length; i++) if (q <= DEPTH_BANDS[i][1]) return i;
  return DEPTH_BANDS.length - 1;
};
const meanOf = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);

function measureRates(rows, sales, nowMs) {
  const sorted = [...rows].filter((r) => r.yourPrice != null).sort((a, b) => a.t - b.t);
  const H48 = nowMs - 48 * 3600e3, H7D = nowMs - 7 * 864e5;
  // 1) intervalos VÁLIDOS (você no livro, sem lacuna de coleta, fora do modo
  //    repondo estoque — loja fechando/reabrindo poluiria dreno e vazão).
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
    // (o que houve no buraco é desconhecido — emendar inventaria duração)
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
  let carry = null;
  for (const b of bands) {
    b.perDay = b.ms >= 30 * 60000 ? perDay(b.units, b.ms) : null;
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
  // 7d é a rede de segurança, sempre rotulada pelo windowH.
  const q48 = queueIn(H48), q7 = queueIn(H7D);
  const queue = q48 ? { ...q48, windowH: 48 } : (q7 ? { ...q7, windowH: 168 } : null);
  const front = bands[0];
  const frontRate = front.ms >= 4 * 3600e3 && front.units > 0
    ? { perDay: perDay(front.units, front.ms), frontHours: Math.round(front.ms / 3600e3), units: front.units } : null;
  return { queue, throughput, frontRate };
}
// ---------- fluxo do livro: quem chega na sua frente e quanto tempo dura ----
// A pergunta que decide o escoamento não é "quanto o mercado absorve", é
// "quantas lojas novas entram na minha frente por hora, com quantas unidades,
// e em quanto tempo elas somem". Isso se mede listagem a listagem: no jogo o
// preço de uma vitrine é IMUTÁVEL (reprecificar = fechar e reabrir com outro
// ssi), então ssi novo = CHEGADA e ssi que some = MORTE — sem heurística.
// O tracker guarda só o necessário: as vivas (`open`, ≤ tamanho do livro) e as
// encerradas recentes (`done`, teto duro). Custo por tick = O(livro).
//
// Duas armadilhas que este código evita de propósito:
//  1. CAUDA VELHA. Nos ticks de 2 min o coletor busca só a página crítica
//     (frente do livro) e remonta a cauda do merge anterior: uma listagem cara
//     "presente" pode ser lembrança. Só a região FRESCA (até `freshEdge`, o
//     pior preço da página realmente buscada) tem veredito — fora dela, nada
//     nasce e nada morre.
//  2. PRIMEIRA VISTA. No 1º tick (ou logo após um backfill) o livro inteiro
//     parece "novo". Semear sem registrar chegada evita um pico fantasma de
//     λ que envenenaria a projeção por horas.
const FLOW_MAX_DONE = 150;            // ~24h de chegadas neste mercado
const FLOW_WINDOW_MS = 36 * 3600e3;
const FLOW_MAX_LIFE_MS = 6 * 3600e3;  // vida acima disso = lacuna de coleta, não vida
function trackFlow(flow, rows, opts) {
  const o = opts || {};
  const now = o.now || Date.now();
  const f = flow && typeof flow === 'object' ? flow : {};
  f.open = f.open || {};
  f.done = Array.isArray(f.done) ? f.done : [];
  if (!Array.isArray(rows) || !rows.length) return f;   // livro vazio/falho não mata ninguém
  if (f.upd && now <= f.upd) return f;                  // livro não avançou: nada a medir
  const edge = o.freshEdge;
  const fresh = (p) => edge == null || (o.betterIsLower === false ? p >= edge : p <= edge);
  const present = new Map();
  for (const r of rows) if (r && r.ssi && !r.mine && fresh(r.price)) present.set(String(r.ssi), r);
  const seeding = !f.upd || !Object.keys(f.open).length;
  for (const [ssi, rec] of Object.entries(f.open)) {
    if (present.has(ssi)) continue;
    if (!fresh(rec.p)) continue;                        // saiu da região com veredito
    delete f.open[ssi];
    f.seq = (f.seq || 0) + 1;
    const life = now - rec.t;
    if (rec.s || life <= 0 || life > FLOW_MAX_LIFE_MS) continue; // semeada ou lacuna: sem vida medida
    f.done.push({ t: rec.t, p: rec.p, q: rec.q, l: Math.max(1, Math.round(life / 60000)) });
  }
  for (const [ssi, r] of present) {
    const cur = f.open[ssi];
    if (cur) { if (r.qty > cur.q) cur.q = r.qty; continue; } // reposição na mesma vitrine
    f.open[ssi] = seeding ? { t: now, p: r.price, q: r.qty, s: 1 } : { t: now, p: r.price, q: r.qty };
    f.seq = (f.seq || 0) + 1;
  }
  const cut = now - (o.windowMs || FLOW_WINDOW_MS);
  if (f.done.length) {
    const kept = f.done.filter((d) => d.t >= cut);
    const max = o.maxDone || FLOW_MAX_DONE;
    const trimmed = kept.length > max ? kept.slice(kept.length - max) : kept;
    if (trimmed.length !== f.done.length) { f.done = trimmed; f.seq = (f.seq || 0) + 1; }
  }
  f.upd = now;
  return f;
}

// Resumo SERIALIZÁVEL do fluxo, do tamanho de um punhado de números: é ele que
// viaja no `rates:` para o coletor usar no posicionamento (o coletor não pode
// pagar o parse dos registros crus). A distribuição de preço vira DECIS — a
// resolução se concentra onde as chegadas realmente acontecem, que é o que a
// ladder precisa para responder "e se eu cortar 300z?".
function flowCurve(flow, opts) {
  const o = opts || {};
  const now = o.now || Date.now();
  const cut = now - (o.windowMs || FLOW_WINDOW_MS);
  const f = flow || {};
  const done = (f.done || []).filter((d) => d.t >= cut);
  const open = Object.values(f.open || {}).filter((r) => r.t >= cut && !r.s);
  const arr = [...done.map((d) => ({ t: d.t, p: d.p, q: d.q, l: d.l })), ...open.map((r) => ({ t: r.t, p: r.p, q: r.q, l: null }))];
  if (arr.length < 4) return null;
  // cobertura = do registro mais antigo até agora (o teto de registros encurta
  // a janela sozinho em mercado agitado; usar a janela nominal inflaria λ)
  const t0 = Math.min(...arr.map((a) => a.t));
  const h = Math.max(0.25, (now - t0) / 3600e3);
  const byPrice = [...arr].sort((a, b) => a.p - b.p);
  const NB = 10;
  const q = [], bn = [], bu = [], bl = [];
  for (let i = 0; i <= NB; i++) q.push(byPrice[Math.min(byPrice.length - 1, Math.round((i / NB) * (byPrice.length - 1)))].p);
  for (let i = 0; i < NB; i++) {
    const lo = Math.floor((i / NB) * byPrice.length), hi = Math.max(lo + 1, Math.floor(((i + 1) / NB) * byPrice.length));
    const part = byPrice.slice(lo, hi);
    const lifes = part.filter((x) => x.l != null).map((x) => x.l);
    bn.push(part.length);
    bu.push(Math.round(meanOf(part.map((x) => x.q)) || 0));
    bl.push(lifes.length ? Math.round(meanOf(lifes)) : 0);
  }
  const lifes = arr.filter((a) => a.l != null).map((a) => a.l).sort((a, b) => a - b);
  return {
    h: Math.round(h * 10) / 10, n: arr.length, cens: arr.length - lifes.length,
    perHour: Math.round((arr.length / h) * 100) / 100,
    meanUnits: Math.round(meanOf(arr.map((a) => a.q)) || 0),
    lifeP25: lifes.length ? percentile(lifes, 0.25) : null,
    lifeP50: lifes.length ? percentile(lifes, 0.5) : null,
    lifeP75: lifes.length ? percentile(lifes, 0.75) : null,
    lifeMean: lifes.length ? Math.round(meanOf(lifes)) : null,
    q, bn, bu, bl,
  };
}

// λ(preço) e L(preço) a partir da curva: com que frequência aparece alguém
// MELHOR que este preço, com quantas unidades, e quanto tempo essa oferta dura.
// `duty` = fração do tempo em que você lideraria ali, por M/G/∞ (cada listagem
// vive um tempo independente ⇒ o nº de ofertas melhores que você é Poisson(λ·L)
// e P(nenhuma) = e^(−λ·L)). Calibrado neste mercado em 20/08/2026: λ=4,97/h e
// L=1,05h previam 0,6% do tempo liderando — o medido foi 0,6%.
function flowProject(curve, price, betterIsLower) {
  if (!curve || !curve.n || !curve.h || price == null) return null;
  let n = 0, uSum = 0, lSum = 0, lN = 0;
  for (let i = 0; i < curve.bn.length; i++) {
    const lo = curve.q[i], hi = curve.q[i + 1];
    const span = hi - lo;
    let frac;
    if (betterIsLower === false) frac = price <= lo ? 1 : price >= hi ? 0 : (span > 0 ? (hi - price) / span : 1);
    else frac = price >= hi ? 1 : price <= lo ? 0 : (span > 0 ? (price - lo) / span : 1);
    if (frac <= 0) continue;
    const part = curve.bn[i] * frac;
    n += part; uSum += part * (curve.bu[i] || 0);
    if (curve.bl[i]) { lSum += part * curve.bl[i]; lN += part; }
  }
  const perHour = n / curve.h;
  const lifeMin = lN > 0 ? lSum / lN : curve.lifeMean;
  const unitsPerHour = uSum / curve.h;
  // λ do duty leva +1 chegada (Laplace): "nenhuma chegada abaixo deste preço
  // na janela" não é prova de que nunca aparece ninguém, e sem isso um preço
  // no fundo do livro prometeria 100% de liderança em cima de amostra zero.
  // A correção some sozinha conforme as chegadas se acumulam.
  const lamDuty = (n + 1) / curve.h;
  return {
    perHour, unitsPerHour, n: Math.round(n), lifeMin,
    meanUnits: n > 0 ? Math.round(uSum / n) : 0,
    // fila típica pela lei de Little (chegadas × vida) e liderança por Poisson
    steadyQueue: lifeMin != null ? Math.round(unitsPerHour * (lifeMin / 60)) : null,
    duty: lifeMin != null ? Math.exp(-lamDuty * (lifeMin / 60)) : null,
  };
}

// ---------- projeção de escoamento ----------
// "Dias p/ escoar" deixa de ser divisão por um ritmo único. Duas partes, cada
// uma com a medida certa:
//   1. TRANSIENTE — a fila de AGORA não é a fila de sempre: ela relaxa para a
//      fila típica (medida) no tempo de vida de uma listagem. Enquanto isso,
//      você vende na vazão medida da FAIXA em que a fila está (liderar hoje
//      vale as unidades que saem hoje). Se o saldo medido chegadas × dreno for
//      GRANDE o bastante para não ser ruído, ele manda no movimento da fila.
//   2. REGIME — depois disso, a vazão de regime: a de calendário realizada
//      (medida, já mistura liderança e fila) no seu preço, ou duty·frente +
//      (1−duty)·fila para um preço hipotético. Um modelo determinístico não
//      volta à frente sozinho; é o duty que representa as rajadas de liderança.
// ≤12 segmentos (troca de faixa) + fechamento fechado: custo fixo.
//   q0 fila agora · bands vazão medida por faixa · rateRegime vazão de regime
//   targetQueue fila típica · tauDays tempo de relaxação (vida das listagens)
//   netPerDay saldo medido (>0 drena) · netSignificant se ele passa do ruído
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
// ficção — a espera se MEDE. Em ordem de evidência:
//   1. corrida BLOQUEADA média do seu próprio histórico, esticada quando a
//      fila de agora está mais funda que a típica;
//   2. modelo M/G/∞ do fluxo: com λ chegadas/h de vida L, o tempo médio até a
//      frente abrir é ~(e^(λ·L) − 1)/λ — mesma conta que dá o duty cycle e que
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
function computePositioning(list, betterIsLower, market, rate, cfg, measured) {
  const dailyRate = rate ? rate.perDay : null;
  // EMPATE DE PREÇO: pior caso — concorrente empatado vende antes de você
  // (mine por último); ssi desempata por estabilidade entre ciclos.
  const sorted = [...list].sort((a, b) =>
    (betterIsLower ? a.price - b.price : b.price - a.price) ||
    ((a.mine ? 1 : 0) - (b.mine ? 1 : 0)) ||
    String(a.ssi).localeCompare(String(b.ssi)));
  let cum = 0;
  sorted.forEach((r, i) => { r.rank = i + 1; r.unitsAhead = cum; cum += r.qty; });

  const competitors = sorted.filter((r) => !r.mine);
  const mine = sorted.filter((r) => r.mine);
  const best = sorted[0] || null;
  const bestComp = competitors[0] || null;
  const totalUnits = sorted.reduce((s, r) => s + r.qty, 0);
  const cpricesAsc = competitors.map((r) => r.price).sort((a, b) => a - b);
  const median = percentile(cpricesAsc, 0.5);
  const days = (units) => (units === 0 ? 0 : dailyRate && dailyRate > 0 ? units / dailyRate : null);
  const M = measured || {};
  const tp = M.throughput || null;
  const qf = M.queue || null;
  const curve = M.flow || null;
  const bands = tp && tp.bands && tp.bands.length ? tp.bands : null;
  // Vazão de REGIME no seu preço: a vazão de CALENDÁRIO realizada (já mistura
  // liderança, fila, undercut e madrugada) — o número mais factual que existe
  // sobre o seu escoamento. Sem medição, o teto do mercado.
  const effRate = tp && tp.effPerDay > 0 ? tp.effPerDay : null;
  const rateAtQ = (q) => {
    if (bands) for (const b of bands) if (q <= (b.hi == null ? Infinity : b.hi)) return b.perDay != null ? b.perDay : (effRate || dailyRate);
    return effRate || dailyRate;
  };

  // Âncoras: FRENTE real do livro ↔ média PRATICADA. Nunca a mediana das
  // listagens nem o max histórico.
  const avg = market ? market.avg : median;
  const front = bestComp ? bestComp.price : avg;
  let fast, balanced, margin;
  if (betterIsLower) {
    fast = front != null ? front - 1 : median;
    margin = avg != null ? Math.round(avg) : median;
    balanced = front != null && avg != null ? Math.round((front + avg) / 2) : (median || front);
  } else {
    fast = front != null ? front + 1 : median;
    margin = avg != null ? Math.round(avg) : median;
    balanced = fast != null && margin != null ? Math.round((fast + margin) / 2) : median;
  }
  const you0 = mine[0] || null;
  // Estoque = soma de TODAS as suas vitrines, não só a melhor-ranqueada.
  const myQty = mine.length ? mine.reduce((s, r) => s + r.qty, 0) : (cfg.myQtyFallback || 0);
  // Ladder simula REPOSICIONAR: o dreno medido vale só para a posição ATUAL,
  // então cada degrau é projetado pelo FLUXO de chegadas melhores que aquele
  // preço — quanto tempo você lideraria ali (Poisson), qual fila se forma e a
  // que ritmo você venderia na mistura dos dois regimes.
  const rung = (tag, price) => {
    const s = simulate(competitors, price, betterIsLower);
    const pr = curve ? flowProject(curve, price, betterIsLower) : null;
    let rateRegime = effRate || dailyRate, targetQueue = qf ? qf.meanQueue : null, tauDays = null;
    const duty = pr && pr.duty != null ? pr.duty : null;
    if (duty != null) {
      // regime naquele preço: você lidera `duty` do tempo (Poisson do fluxo) e
      // o resto fica atrás da fila que se forma ali (Little: chegadas × vida).
      // A vazão de cada regime só existe com as faixas medidas — sem elas fica
      // a do mercado, e o duty ainda informa sozinho.
      targetQueue = pr.steadyQueue;
      tauDays = pr.lifeMin ? pr.lifeMin / 1440 : null;
      if (bands) rateRegime = Math.round(duty * rateAtQ(0) + (1 - duty) * rateAtQ(pr.steadyQueue || 0));
    }
    // sem faixas medidas a projeção ainda responde no ritmo do mercado (a
    // ladder existe para COMPARAR preços; deixar "—" em todas não compara nada)
    const proj = (bands || rateRegime) ? projectClearance({ q0: s.unitsAhead, myQty, bands, rateRegime, targetQueue, tauDays }) : null;
    const w = waitToFront({ q0: s.unitsAhead, meanQueue: targetQueue, flowAt: pr, dailyRate });
    return {
      tag, ...s,
      daysToStart: w ? w.days : days(s.unitsAhead),
      daysToClearMine: proj ? proj.days : null,
      clearNever: proj && proj.never ? true : undefined,
      duty: duty != null ? Math.round(duty * 1000) / 1000 : undefined,
      perDay: rateRegime != null ? Math.round(rateRegime) : undefined,
    };
  };
  const ladder = [
    fast != null ? rung(betterIsLower ? 'Vender rápido' : 'Comprar rápido', fast) : null,
    balanced != null ? rung('Equilíbrio', balanced) : null,
    margin != null ? rung(betterIsLower ? 'Mais margem' : 'Mais barato', margin) : null,
  ].filter(Boolean);

  // Escoar TUDO: a fila que precisa sair antes da SUA ÚLTIMA unidade é a de
  // concorrentes à frente da sua PIOR vitrine — unitsAhead(pior) inclui suas
  // vitrines melhores, então desconta o próprio estoque.
  const worstMine = mine[mine.length - 1] || null;
  const compAheadOfWorst = worstMine ? Math.max(0, worstMine.unitsAhead - (myQty - worstMine.qty)) : null;
  const measuredBase = !!(bands && effRate);
  // Vazão de REGIME no seu preço. A vazão por faixa é propriedade estável (por
  // isso mede em 7d), mas o quanto você lidera muda de um dia para o outro —
  // e a vazão de calendário realizada carrega o duty ANTIGO junto. Quando o
  // fluxo de chegadas está medido, o regime é recomposto com o duty de AGORA
  // (mesma conta da ladder, para o KPI e o degrau do seu preço não brigarem).
  const flowYou = you0 && curve ? flowProject(curve, you0.price, betterIsLower) : null;
  const dutyNow = flowYou && flowYou.duty != null ? flowYou.duty : null;
  const regimeRate = measuredBase && dutyNow != null
    ? Math.round(dutyNow * rateAtQ(0) + (1 - dutyNow) * rateAtQ(flowYou.steadyQueue || 0))
    : effRate;
  // saldo da fila só manda no movimento quando NÃO é ruído: dreno e chegadas
  // aqui são da ordem de milhares/dia e a diferença entre eles costuma ser <1%
  // — extrapolar isso por horas seria falsa precisão.
  const netSignificant = !!(qf && Math.abs(qf.netPerDay) >= 0.2 * Math.max(qf.drainPerDay, qf.influxPerDay, 1));
  const tauDays = curve && curve.lifeMean ? curve.lifeMean / 1440 : (tp && tp.meanBlockMin ? tp.meanBlockMin / 1440 : 1 / 24);
  const targetQueue = netSignificant && qf.netPerDay > 0 ? 0 : (qf ? qf.meanQueue : null);
  const clear = you0 && measuredBase
    ? projectClearance({ q0: compAheadOfWorst, myQty, bands, rateRegime: regimeRate, targetQueue, tauDays, netPerDay: qf ? qf.netPerDay : null, netSignificant })
    : null;
  const wait = you0 ? waitToFront({
    q0: you0.unitsAhead, meanQueue: qf ? qf.meanQueue : null,
    meanBlockMin: tp ? tp.meanBlockMin : null, blockRuns: tp ? tp.blockRuns : 0,
    flowAt: flowYou, dailyRate,
  }) : null;
  const you = you0 ? {
    ...you0, qtyTotal: myQty, vitrines: mine.length,
    daysToStart: wait ? wait.days : days(you0.unitsAhead),
    daysToClearMine: clear ? clear.days : (compAheadOfWorst != null ? (() => { const a = days(compAheadOfWorst), b = days(myQty); return a == null || b == null ? null : a + b; })() : null),
    clearNever: clear && clear.never ? true : undefined,
    rateInfo: {
      basis: measuredBase ? 'medido' : 'mercado',
      perDay: measuredBase ? regimeRate : dailyRate,
      effPerDay: effRate,                                        // vazão realizada na janela medida
      dutyNow: dutyNow != null ? Math.round(dutyNow * 1000) / 1000 : null,
      dutyBasis: dutyNow != null ? 'fluxo' : (tp ? 'observado' : null),
      perDayNow: clear ? clear.ratePerDayNow : null,
      horizonDays: clear ? clear.horizonDays : null,
      startBasis: wait ? wait.basis : null,
      // vazão por profundidade (o que muda a conta) + cobertura da medição
      bands: bands || null,
      coverageH: tp ? tp.coverageH : null,
      units: tp ? tp.units : null,
      duty: tp ? tp.dutyShare : null,
      meanLeadMin: tp ? tp.meanLeadMin : null,
      meanBlockMin: tp ? tp.meanBlockMin : null,
      // fluxo da fila (Δ da sua frente) e chegadas listagem-a-listagem
      queue: qf ? {
        netPerDay: qf.netPerDay, drainPerDay: qf.drainPerDay, influxPerDay: qf.influxPerDay,
        arrivalsPerDay: qf.arrivalsPerDay, meanArrivalUnits: qf.meanArrivalUnits,
        meanQueue: qf.meanQueue, windowH: qf.windowH, coverageH: qf.coverageH,
        netSignificant,
      } : null,
      arrivals: curve ? {
        perHour: curve.perHour, meanUnits: curve.meanUnits, hours: curve.h, n: curve.n,
        lifeP50: curve.lifeP50, lifeP75: curve.lifeP75, lifeMean: curve.lifeMean,
        ahead: (() => { const p = flowProject(curve, you0.price, betterIsLower); return p ? { perHour: Math.round(p.perHour * 100) / 100, meanUnits: p.meanUnits, lifeMin: p.lifeMin != null ? Math.round(p.lifeMin) : null, duty: p.duty != null ? Math.round(p.duty * 1000) / 1000 : null, steadyQueue: p.steadyQueue } : null; })(),
      } : null,
    },
  } : null;
  const insights = buildInsights({ mine, competitors, bestComp, market, betterIsLower, median, sorted, rate, you, cfg });
  return { betterIsLower, sorted, mine, best, bestComp, median, totalUnits, dailyRate, you, ladder, insights };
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

// ---------- motor de ação ----------
// Transforma a leitura do livro em UMA recomendação acionável por ciclo, com
// regras FIXAS e auditáveis (nada de caixa-preta).
//
// Os gatilhos são RELATIVOS ao mercado, não números mágicos: um limite em
// zeny ou em unidades só faz sentido para o item em que foi calibrado, e este
// tracker não sabe o que você vende. Preço vira PORCENTAGEM da média
// praticada; fila vira HORAS DE FLUXO do mercado (`un./h` = ritmo diário ÷ 24).
// Assim o mesmo default serve para um consumível de 20k e para um equipamento
// de 200M. Quem já calibrou o próprio item põe o valor ABSOLUTO no
// `config.advice` (mesmo nome, sem sufixo) e ele vence o relativo.
//
// A calibração de referência veio de uma auditoria manual do mercado do item
// 607 em 14/08/2026 (stacks ≤90 un. drenaram em 2–15 min; captura ~97%
// liderando contra ~18% na fila) — os percentuais abaixo são a tradução dela
// para uma escala que viaja entre itens.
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

// ---------- política de notificação (o que MERECE interromper o dono) ------
// Medido em 14-20/08/2026: 192 alertas de "🟢 Oportunidade" em 6 dias (30/dia
// no pico), com lucro estimado MEDIANO de 16.478z — e 41% deles com lucro
// ZERO. Pior: a MESMA listagem re-alertava a cada 2 min sempre que sumia e
// voltava da página observada do livro (uma stack de 118 un. disparou 6 vezes
// em 20 min). Notificação que chega toda hora vira ruído, e aí o alerta bom
// morre junto com o resto. Nos mesmos 6 dias, "lucro ≥ 300k E margem ≥ 20%"
// deixaria passar DOIS alertas — os dois de 57% de margem (336k e 561k).
// Três travas, todas explícitas e auditáveis:
//   1. IDENTIDADE — cada listagem (ssi) notifica UMA vez; sumir e voltar não
//      re-notifica (é o mesmo dinheiro na mesa, não uma oportunidade nova).
//   2. MATERIALIDADE — por tipo: lucro absoluto E margem no dump; salto de
//      patamar na vazão; recomendação REALMENTE diferente na ação.
//   3. CADÊNCIA — cooldown por tipo e teto por hora; dentro do cooldown só
//      passa o que for `beatFactor`× melhor que o último enviado.
// Vendas SUAS não passam por aqui: dinheiro entrando sempre avisa.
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
// ---------- cores de identidade dos concorrentes ----------
// Alocação DINÂMICA: a cor significa "um dos até 4 rivais que mais importam
// AGORA". Segue a entidade ENQUANTO ela importa (nada de embaralhar a cada
// ciclo — a cor só serve se der reconhecimento), mas o slot é realocado
// sozinho quando o cenário muda:
//   · sumiu do livro por >12h (saiu de vez; ausência curta = renovação de
//     loja/madrugada e NÃO derruba a cor) ⇒ libera;
//   · mudou de lado/servidor ⇒ libera;
//   · desafiante PRESENTE com score > 1,5×(+20) o do detentor mais fraco ⇒
//     toma o slot dele (1 troca por ciclo; detentor ausente cai primeiro).
//     A histerese evita flap entre rivais parelhos; a margem absoluta evita
//     roubo entre irrelevantes.
// score = unidades vendidas 7d ×10 + estoque atual (mesmo espírito do ranking
// da tabela). Pool distinto das cores das séries dos gráficos.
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

// ---------- detecção de vendas ----------
// Correto para QUALQUER número de vitrines, decompondo por certeza:
//  1) queda de qty numa listagem que SOBREVIVE (mesmo ssi) = venda CERTA — não
//     dá para retirar unidades sem fechar a vitrine. Valuation ao preço
//     ANTERIOR (as unidades venderam enquanto listadas a ele).
//  2) vitrines que SOMEM são compensadas com as que APARECEM no mesmo ciclo
//     (relistagem, total×total); o EXCEDENTE que não voltou é AMBÍGUO (venda ×
//     vitrine fechada/renovada — vale também quando OUTRA vitrine sua segue no
//     livro) e vira UM evento pendente: confirmação do dono + conciliação com
//     o volume, nunca venda confirmada de ofício.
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
const sellerKey = (r) => norm(r.seller || '') || ('LOJA:' + norm(r.store));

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

// ---------- briefing (markdown para humanos e LLMs) ----------
function mdTable(headers, rows) {
  const cell = (c) => String(c == null ? '—' : c).replace(/\|/g, '∣').replace(/\r?\n/g, ' ');
  const line = (c) => '| ' + c.map(cell).join(' | ') + ' |';
  return [line(headers), line(headers.map(() => '---')), ...rows.map(line)].join('\n');
}

// deps: { state, cfg, cooldowns: [{key, until}], salesAll, locT(ts), locDT(ts) }
// locT/locDT: formatadores de hora/data-hora do runtime (no Worker, com
// timeZone América/São_Paulo explícito — o edge roda em UTC).
// salesTotals (opcional, runtime de nuvem): totais {n, t24, t7, tAll, pend}
// pré-agregados no SQL — sales nunca rotaciona e parsear tudo no Worker
// cresceria sem teto. Sem ele (runtime local), calcula do array como sempre.
function buildBriefing({ state, cfg, cooldowns, salesAll, salesTotals, locT, locDT, volHours }) {
  const L = [];
  const push = (s) => L.push(s);
  push(`# BRIEFING DE MERCADO — ${cfg.itemName} (item ${cfg.itemId})`);
  push('');
  push(`> Gerado automaticamente pelo Market Tracker em ${locDT(Date.now())} (regenerado a cada ciclo).`);
  push('> **Para agentes/LLMs**: este é o ponto de entrada da análise de mercado. Leia inteiro — a seção "Como interpretar" evita erros clássicos e a seção final mapeia os dados brutos para aprofundar.');
  push('');
  push('## 1. Contexto e objetivo do dono');
  push(`- Vende **${cfg.itemName}** nas lojas "**${cfg.shopNameMatch}**" no servidor **${cfg.servers.join(', ')}** (lado VENDA).`);
  push(`- Farm próprio: ~**${cfg.farmPerHour || '?'} un./hora** de jogo ativo, com a venda aberta em paralelo (entrada contínua de estoque).`);
  push('- Objetivo: equilibrar **rapidez de escoamento × preço**, reagir a concorrência (undercuts, farmers recorrentes) e nunca deixar o estoque parado sem motivo.');
  push('- A análise esperada de um LLM: recomendar preço/ação AGORA, com justificativa nos dados abaixo.');
  push('');
  push('## 2. Estado da coleta (confiabilidade do que você vê)');
  if (cooldowns.length) for (const c of cooldowns) push(`- ⚠ **${c.key}** em cooldown (429) até ${locT(Date.parse(c.until) || c.until)}.`);
  else push('- Todas as fontes respondendo normalmente.');
  push(`- Última coleta completa: ${state.updatedAt ? locDT(Date.parse(state.updatedAt)) : '—'}.`);
  push('- Fontes: RSC oficial (tempo quase real) como primária; espelho Paramercado (snapshot ~20–30 min atrasado) como fallback do livro. Comparações entre ciclos são monotônicas por frescor (dado velho nunca sobrescreve novo). 429 na gnjoy ⇒ recuo fixo de 1 h.');
  if (state.restockMode && state.restockMode.on) {
    push(`- 📦 **MODO REPONDO ESTOQUE ativo desde ${locDT(state.restockMode.since)}** — o dono está repondo a loja: métricas PRÓPRIAS pausadas (vendas, deltas de posição, undercut, medições, recomendações). Mercado e concorrentes seguem coletados normalmente. NÃO interprete sumiço/variação das lojas do dono neste período como venda.`);
  }
  push('');
  for (const server of cfg.servers) {
    const srv = state.servers[server] || {};
    push(`## 3. ${server} — sua posição agora`);
    for (const sideKey of ['VENDA', 'COMPRA']) {
      const d = srv[sideKey];
      if (!d) continue;
      push(`### ${sideKey} ${d.source ? `(fonte: ${d.source}${d.dataTs ? `, dados de ${locT(d.dataTs)}` : ''})` : ''}`);
      if (!d.rows || !d.rows.length) { push('- Livro vazio (sem ofertas ativas ou coleta indisponível).'); push(''); continue; }
      if (d.you) {
        push(`- **Você: ${d.you.rank}º a ${z(d.you.price)}**, ${nf(d.you.qtyTotal != null ? d.you.qtyTotal : d.you.qty)} un. em estoque${d.you.vitrines > 1 ? ` somando suas ${d.you.vitrines} vitrines` : ''}, **${nf(d.you.unitsAhead)} un. de concorrentes na frente** (empate de preço conta contra você).`);
        const ri = d.you.rateInfo || {};
        if (ri.basis === 'medido') {
          const nowRate = ri.perDayNow != null ? ri.perDayNow : ri.perDay;
          push(`- **Escoamento na vazão MEDIDA do dono** (${ri.coverageH}h observadas, ${nf(ri.units)} un. vendidas; sem contar farm): ~${nf(Math.round(nowRate))} un./dia com ${nf(d.you.unitsAhead)} un. à frente${ri.duty != null ? `, liderando ${ri.duty >= 0.1 ? Math.round(ri.duty * 100) : (ri.duty * 100).toFixed(1)}% DESSE tempo` : ''} ⇒ ${d.you.clearNever ? `**o estoque NÃO escoa em ${ri.horizonDays} dias neste preço**` : `estoque inteiro em ~**${fmtDur(d.you.daysToClearMine)}**`}${d.you.daysToStart != null ? `; chega à frente da fila em ~${fmtDur(d.you.daysToStart)}` : '; a fila à frente NÃO abre sozinha neste preço'}.`);
          if (ri.bands && ri.bands.length) {
            push(`  - Vazão por profundidade da fila (medida): ${ri.bands.filter((b) => b.hours > 0).map((b) => `${b.lo}${b.hi == null ? '+' : '-' + b.hi} un. à frente ⇒ ${b.perDay != null ? nf(b.perDay) + ' un./dia' : 's/ amostra'} (${b.hours}h)`).join(' · ')}`);
          }
          const q = ri.queue, ar = ri.arrivals && ri.arrivals.ahead;
          if (q) push(`  - Fluxo da fila (${q.windowH}h, ${q.coverageH}h de cobertura): dreno ${nf(q.drainPerDay)} un./dia × chegadas ${nf(q.influxPerDay)} un./dia ⇒ saldo **${q.netPerDay > 0 ? '+' : ''}${nf(q.netPerDay)} un./dia**; fila típica ~${nf(q.meanQueue)} un.`);
          if (ar) push(`  - Chegadas NA FRENTE do dono: ~${ar.perHour.toFixed(ar.perHour < 1 ? 2 : 1)} lojas/h com ~${nf(ar.meanUnits)} un. cada${ar.lifeMin != null ? `, cada uma sumindo em ~${Math.round(ar.lifeMin)} min` : ''}${ar.duty != null ? ` (modelo M/G/∞: liderança ${(ar.duty * 100).toFixed(1)}% do tempo)` : ''}.`);
        } else if (d.you.daysToStart != null) {
          push(`- Fila à frente escoa em ~${fmtDur(d.you.daysToStart)}; estoque inteiro em ~${fmtDur(d.you.daysToClearMine)} (ritmo do mercado — a medição da vazão real do dono substitui o teto conforme a coleta acumula; sem contar farm).`);
        }
      } else push(`- Sua loja NÃO está listada neste lado.`);
      if (d.advice) {
        push(`- **⚡ Ação recomendada AGORA** (motor de regras \`${d.advice.rule}\`): **${d.advice.title}**${d.advice.detail ? ` ${d.advice.detail}` : ''}`);
        if (d.advice.dumpBuy) push(`  - 🟢 ${d.advice.dumpBuy.text}`);
        for (const n of d.advice.notes || []) push(`  - ${n}`);
        if (d.advice.tip) push(`  - ${d.advice.tip}`);
      }
      push(`- Headline: ${d.headline || '—'} · ${d.rows.length} ofertas · ${nf(d.totalUnits)} un. no livro · spread ${srv.spread != null ? z(srv.spread) : '—'}.`);
      if (d.ladder && d.ladder.length) {
        push('');
        push('**Trade-off de preço (simulado agora):**');
        push(mdTable(['Estratégia', 'Preço', 'Rank', 'Fila à frente', 'Lidera ~', 'Vazão est.', '~Escoa tudo'],
          d.ladder.map((l) => [l.tag, z(l.price), l.rank + 'º', nf(l.unitsAhead) + ' un.',
            l.duty != null ? Math.round(l.duty * 100) + '%' : '—',
            l.perDay != null ? nf(l.perDay) + ' un./dia' : '—',
            l.clearNever ? 'não escoa em 30d' : (l.daysToClearMine != null ? fmtDur(l.daysToClearMine) : '—')])));
      }
      push('');
      push('**Livro completo:**');
      push(mdTable(['#', 'Loja', 'Preço', 'Qtd', 'Un. à frente', 'Vendedor'],
        d.rows.map((r) => [r.rank + 'º', (r.mine ? '**[VOCÊ] ' : '') + r.store + (r.mine ? '**' : ''), z(r.price), nf(r.qty), nf(r.unitsAhead), r.seller || '—'])));
      push('');
    }
    push(`## 4. ${server} — mercado e volume`);
    const m = srv.market;
    if (m) push(`- Agregado histórico: média praticada **${z(m.avg)}**, extremos ${z(m.min)}–${z(m.max)}${m.vol != null ? `, volume acumulado ${nf(m.vol)} un.` : ''}${m.avgAdjusted ? ` (AJUSTADA — agregado do site em ${z(m.avgRaw)}, distorcido por venda-outlier; use a ajustada)` : ''}${m.synthetic ? ' (sintetizado da série diária)' : ''}.`);
    push(`- Velocidade diária real: ${srv.dailyRate ? `**~${nf(Math.round(srv.dailyRate))} un./dia** (fonte: ${srv.rateBasis})` : 'calibrando'}.`);
    const series = srv.series || [];
    if (series.length >= 2) {
      const complete = series.slice(1);
      const last7 = complete.slice(0, 7), prev7 = complete.slice(7, 14);
      const sum = (a, f) => a.reduce((s, d) => s + f(d), 0);
      if (last7.length && prev7.length) {
        const v1 = sum(last7, (d) => d.vol) / last7.length, v0 = sum(prev7, (d) => d.vol) / prev7.length;
        const p1 = sum(last7, (d) => d.avg) / last7.length, p0 = sum(prev7, (d) => d.avg) / prev7.length;
        push(`- Tendência 7d vs 7d anteriores: volume ${v1 >= v0 ? '+' : ''}${Math.round((v1 / v0 - 1) * 100)}% (${Math.round(v0)}→${Math.round(v1)} un./dia) · preço médio ${p1 >= p0 ? '+' : ''}${Math.round((p1 / p0 - 1) * 100)}% (${z(Math.round(p0))}→${z(Math.round(p1))}).`);
      }
      push(`- Hoje (parcial): ${series[0] ? `${nf(series[0].vol)} un. até agora, médio ${z(series[0].avg)}` : '—'}.`);
      push('');
      push('**Série diária (14 dias mais recentes; hoje primeiro, parcial):**');
      push(mdTable(['Data', 'Vendidas', 'Mínimo', 'Máximo', 'Médio', 'Giro (un.×médio)'],
        series.slice(0, 14).map((d) => [d.date, nf(d.vol), z(d.min), z(d.max), z(d.avg), nf(Math.round((d.vol || 0) * (d.avg || 0)))])));
    }
    const vh = volHours && volHours[server];
    if (vh && vh.total > 0) {
      const top = vh.byHour.map((u, h) => ({ h, u })).filter((x) => x.u > 0).sort((a, b) => b.u - a.u).slice(0, 5);
      push(`- **Horários de pico de venda** (Δ do volume entre ciclos, últimos 7d, hora local; melhora com mais dados): ${top.map((x) => `${String(x.h).padStart(2, '0')}h — ${nf(x.u)} un. (${Math.round((x.u / vh.total) * 100)}%)`).join(' · ')}.`);
    }
    push('');
    push(`## 5. ${server} — concorrentes (memória de longo prazo)`);
    const comps = srv.competitors || [];
    if (comps.length) {
      push(mdTable(['Loja · Vendedor', 'Perfil', 'Status', 'Vendidos 7d', 'Giro 7d', 'Preço médio 7d', 'Vendidos total', 'Reposições', 'Cortes 7d', 'Liderou 7d'],
        comps.map((c) => [
          c.store + (c.seller ? ` · ${c.seller}` : ''),
          c.badges.join(', ') || '—',
          c.active ? `ativo ${z(c.lastPrice)}×${nf(c.lastQty)}` : (c.pendingKind === 'vendeu' ? 'sumiu — provavelmente vendeu' : c.pendingKind === 'fechou' ? 'sumiu — fechou (provado pelo volume)' : c.pendingKind === 'indeterminado' ? 'sumiu — indeterminado' : 'sumiu — aguardando 2h'),
          nf(c.sold7), z(c.gross7), c.avgPrice7 != null ? z(c.avgPrice7) + (c.priceTrend7 != null ? ` (${c.priceTrend7 >= 0 ? '+' : ''}${Math.round(c.priceTrend7 * 100)}%)` : '') : '—',
          nf(c.estSold), nf(c.restocks), nf(c.cuts7 != null ? c.cuts7 : c.undercuts), (c.led7 != null ? c.led7 : c.ledCycles) + '×',
        ])));
      push('');
      push('Regras dos perfis (janela de 7 dias — comportamento ATUAL, não ficha corrida): "farmer recorrente" = repôs ≥2× e vendeu volume relevante 7d; "corta seu preço" = reprecificou de ≥ para < o seu ≥2× em 7d; "reage a você" = cortou ≤30 min depois de VOCÊ reprecificar (latência mediana no dashboard); "baixando preço" = preço dele caiu ≥5% em 7d; "lidera a fila" = frente do livro ≥5 leituras em 7d. Sumiços: janela onde o volume do servidor cresceu MENOS que o estoque dele ⇒ "fechou" (prova automática); com volume suficiente e sem retorno em 2h ⇒ "provavelmente vendeu". Reaparecimento com menos unidades que ao sumir ⇒ diferença creditada como venda (teto pelo ΔV do volume); voltar com MAIS = reposição, com igual/menos = relistagem.');
      const fams = new Map();
      for (const c of comps) if (c.family && c.store) fams.set(norm(c.store), { store: c.store, chars: c.family.chars, sold7: c.family.sold7 });
      if (fams.size) {
        push('');
        for (const f of fams.values()) push(`- ⚑ Possível MESMO jogador: a loja "${f.store}" aparece com **${f.chars} personagens** (juntos ~${nf(f.sold7)} un. 7d) — trate como UM concorrente ao avaliar ameaça.`);
      }
    } else push('- Registro ainda em construção (cresce a cada ciclo).');
    push('');
  }
  push('## 6. Suas vendas registradas');
  const sales = salesAll || [];
  if (sales.length || (salesTotals && salesTotals.n)) {
    const day = Date.now() - 864e5, week = Date.now() - 7 * 864e5;
    const tot = (arr) => ({ u: arr.reduce((s, x) => s + (x.units || 0), 0), z: arr.reduce((s, x) => s + (x.units || 0) * (x.price || 0), 0) });
    // pendentes (sumiço total sem confirmação do dono) ficam FORA dos totais:
    // podem ser recriação/renovação da loja, não venda.
    const confirmed = sales.filter((x) => !x.pending);
    const pend = salesTotals ? salesTotals.pend : tot(sales.filter((x) => x.pending));
    const t24 = salesTotals ? salesTotals.t24 : tot(confirmed.filter((x) => x.t >= day));
    const t7 = salesTotals ? salesTotals.t7 : tot(confirmed.filter((x) => x.t >= week));
    const tAll = salesTotals ? salesTotals.tAll : tot(confirmed);
    push(`- Últimas 24h: **${nf(t24.u)} un. = ${nf(t24.z)}z** · 7 dias: ${nf(t7.u)} un. = ${nf(t7.z)}z · registradas no total: ${nf(tAll.u)} un. = ${nf(tAll.z)}z.${pend.u ? ` · **${nf(pend.u)} un. aguardando confirmação do dono** (venda × recriação × renovação — fora dos totais até confirmar no dashboard).` : ''}`);
    push('');
    push(mdTable(['Quando', 'Evento'], sales.slice(0, 20).map((s) => [locDT(s.t), s.text + (s.pending ? ' **(aguardando confirmação)**' : '') + (s.reconstructed ? ' *(reconstruída)*' : '')])));
  } else push('- Nenhuma venda registrada ainda (detecção compara estoque entre ciclos).');
  push('');
  push('## 7. Modelo de farm & sustentabilidade');
  const fSrv = state.servers[cfg.servers[0]] || {};
  const fRate = fSrv.dailyRate, fPrice = fSrv.VENDA && fSrv.VENDA.you ? fSrv.VENDA.you.price : (fSrv.market ? Math.round(fSrv.market.avg) : null);
  push(`- Entrada: ${cfg.farmPerHour || '?'} un./h farmada ⇒ ${fPrice ? `**${nf((cfg.farmPerHour || 0) * fPrice)}z por hora de farm** no preço de referência (${z(fPrice)})` : 'aguardando preço'}.`);
  if (fRate) {
    push(`- Mercado absorve ~${nf(Math.round(fRate))} un./dia; farm de ${cfg.farmPerHour} un./h por H horas/dia entrega ${cfg.farmPerHour}·H un./dia ⇒ sustentável enquanto ${cfg.farmPerHour}·H < ${Math.round(fRate)} (H < ${(fRate / (cfg.farmPerHour || 1)).toFixed(1)}h/dia${fRate / (cfg.farmPerHour || 1) >= 24 ? ' — ou seja, SEMPRE sustentável no ritmo atual, mesmo 24h/dia' : ''}).`);
    push('- Modelo de escoamento (v1.13.0): a vazão do dono é MEDIDA por profundidade da fila (un./dia com 0, 1-100, 100-300… un. à frente) e a fila anda no saldo medido entre chegadas e dreno; o "ritmo do mercado" só entra como rótulo de fallback quando falta cobertura. Chegadas e vida das listagens à frente saem do rastreio listagem-a-listagem (ssi novo = chegada, ssi que some = morte).');
  }
  push('');
  push('## 8. Feed de eventos recentes (mais novos primeiro)');
  const feed = (state.newsFeed || []).slice(0, 25);
  if (feed.length) push(mdTable(['Quando', 'Categoria', 'Evento'], feed.map((n) => [locDT(n.t), n.category, n.text])));
  else push('- Feed vazio ainda.');
  push('');
  push('## 9. Como interpretar (leia antes de recomendar qualquer coisa)');
  push('- **Semântica invertida do site**: VENDA (você vendendo) = `storeType=BUY`; COMPRA (ordens de compra) = `storeType=SELL`. Os dados aqui já estão mapeados para os termos corretos.');
  push('- **Empate de preço é pessimista**: concorrente empatado conta como vendendo ANTES de você (a ordem real no jogo é desconhecida).');
  push('- **`min/max` do agregado são extremos históricos de meses** — nunca os use como preço atual; âncoras corretas = frente do livro e média praticada.');
  push('- **Volume do agregado é ACUMULADO**; o diário real está na série (seção 4).');
  push('- **Fontes**: oficial ≈ tempo real; Paramercado = snapshot 20–30 min atrasado (rotulado). Em cooldown 429, o livro pode estar congelado no último dado fresco — a seção 2 diz o estado.');
  push('- **Estimativas de concorrentes são heurísticas explícitas** (quedas de estoque observadas + sumiços prováveis) — pisos, não valores exatos: o tracker só vê o que coleta, e uma queda de estoque pode incluir retirada manual pelo dono da loja.');
  push('- **"Ação recomendada" é um motor de REGRAS fixas** (auditáveis; calibradas na auditoria de 14/08/2026 — drenagens medidas, capturas por posição). É heurística de apoio, não garantia; gatilhos configuráveis em `config.advice` (ver README).');
  push('- Teto do merge do livro ~40 ofertas únicas; COMPRA vazia costuma ser real (sem ordens).');
  push('');
  push('## 10. Perguntas que uma boa análise responde');
  push('1. O preço atual maximiza (receita × velocidade) dado fila, ritmo e farm — ou vale reprecificar? Para qual das três âncoras?');
  push('2. Há ameaça estrutural (farmer recorrente/undercutter) exigindo resposta, ou o cenário é de concorrência pontual?');
  push('3. A tendência 7d (preço/volume) sugere segurar estoque ou acelerar saída?');
  push('4. O ritmo de vendas registrado bate com o esperado pela posição na fila? Se não, o que explicaria?');
  push('5. Alguma anomalia no feed (dumping abaixo do custo, sumiço em massa, spread cruzado) abre oportunidade?');
  push('');
  push('## 11. Dados brutos e APIs (para aprofundar)');
  push(cfg.dataMapNote);
  push('- APIs: `/api/state` (estado completo em JSON), `/api/history?server=&side=&hours=`, `/api/news?category=&limit=`, `/api/briefing`, `/api/refresh`.');
  push('');
  return L.join('\n');
}

module.exports = {
  norm, nf, z, pct, fmtDur, RATE_BASIS_TXT, appIdentity,
  extractProps, extractArray,
  makeCollectors,
  SIDES, percentile, robustDailyAvg, sanitizeMarketAvg, simulate, measureRates, computePositioning, buildInsights,
  trackFlow, flowCurve, flowProject, projectClearance, waitToFront, dumpWindow,
  buildDeltaAlerts, detectSales, detectUndercut, SALE_OUTCOMES, resolveSaleOutcome, aheadAttribution,
  reconcilePendingSale, applyReconciliation, volumeByHour, assignCompetitorColors,
  DEFAULT_ADVICE, adviceCfg, decideAction, detectDumpOpportunity,
  DEFAULT_NOTIFY, notifyCfg, gateNotify, detectRegimeShift,
  sellerKey, touchSeller, updateCompetitorIntel, resolvePending, classifySeller, competitorsSummary,
  sellerCard, finalizeCards, assignColorSlotsToCards, trimSeller,
  mdTable, buildBriefing,
};
