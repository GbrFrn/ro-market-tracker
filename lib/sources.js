'use strict';
const { norm } = require('./util');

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

module.exports = { extractProps, extractArray, makeCollectors };
