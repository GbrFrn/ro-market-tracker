'use strict';
/*
 * Market Tracker, runtime LOCAL (Node 18+, zero dependências).
 * Toda a lógica de contrato/cálculo/narrativa vive em lib/engine.js,
 * compartilhada com o runtime de nuvem (cloud/, Cloudflare Worker).
 * Este arquivo cuida do que é do Node: fs, HTTP local, toast do Windows,
 * Discord webhook, agendamento em loop e o circuit breaker de coleta.
 *
 * Acesso educado por design: sequencial, com intervalo entre requisições,
 * jitter no ciclo, backoff que respeita Retry-After e circuit breaker por
 * fonte, 429 na gnjoy ⇒ recuo FIXO de 1 hora (pedido do dono).
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const E = require('./lib/engine');

const ROOT = __dirname;
// Duas paradas antes de qualquer coisa: no Node 16 o erro seria "fetch is not
// defined" no meio da primeira coleta, e sem config.json seria um ENOENT cru.
if (Number(process.versions.node.split('.')[0]) < 18) {
  console.error(`Este projeto precisa do Node 18 ou superior (o seu é ${process.version}). https://nodejs.org`);
  process.exit(1);
}
// MT_CONFIG e MT_DATA_DIR existem para o modo demo (scripts/demo.mjs) rodar
// sem encostar na sua configuração nem nos seus dados.
const CONFIG_PATH = process.env.MT_CONFIG || path.join(ROOT, 'config.json');
if (!fs.existsSync(CONFIG_PATH)) {
  console.error('Falta o config.json. Rode:  npm run setup');
  process.exit(1);
}
const CONFIG = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
const DATA_DIR = process.env.MT_DATA_DIR || path.join(ROOT, 'data');
const HISTORY_FILE = path.join(DATA_DIR, 'history.jsonl');
const LATEST_FILE = path.join(DATA_DIR, 'latest.json');
const NEWS_FILE = path.join(DATA_DIR, 'news.jsonl');
const SALES_FILE = path.join(DATA_DIR, 'sales.jsonl');
const COMPETITORS_FILE = path.join(DATA_DIR, 'competitors.json');
const EVENTS_FILE = path.join(DATA_DIR, 'market-events.jsonl');
const BRIEFING_FILE = path.join(DATA_DIR, 'BRIEFING.md');
fs.mkdirSync(DATA_DIR, { recursive: true });

// Id do Server Action do modal (pode rotacionar em deploys do site, ver README).
const DAILY_ACTION_ID = CONFIG.dailyActionId || '40a3f7a2ade1ce8f0b65438f43a533e65968363fe9';
const REAPPEAR_WINDOW_MS = 2 * 3600e3;

const { nf, z, fmtDur } = E;
// identidade (nome do app, item, ticker) vem SÓ do config, ver config.example.json
const IDENT = E.appIdentity(CONFIG);

// ---------- utilidades do runtime ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const backoff = (a) => Math.min(30000, 1000 * Math.pow(2, a)) + Math.random() * 500;
const short = (u) => u.replace(/^https?:\/\/[^/]+/, '').slice(0, 80);
function log(...a) { console.log(new Date().toISOString().slice(11, 19), ...a); }

// Toast nativo do Windows (WinRT via PowerShell). Desligue com notifySalesToast=false.
const psq = (s) => "'" + String(s).replace(/'/g, "''") + "'";
function notifyToast(title, msg) {
  if (CONFIG.notifySalesToast === false) return;
  if (process.platform !== 'win32') return;
  try {
    const ps = '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null; ' +
      '$t=[Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02); ' +
      `$null=$t.GetElementsByTagName('text').Item(0).AppendChild($t.CreateTextNode(${psq(title)})); ` +
      `$null=$t.GetElementsByTagName('text').Item(1).AppendChild($t.CreateTextNode(${psq(msg)})); ` +
      `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier(${psq(IDENT.name)}).Show([Windows.UI.Notifications.ToastNotification]::new($t))`;
    spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch (e) { log('toast:', e.message); }
}

// Webhook do Discord (config.discordWebhook, segredo local; na nuvem via
// `wrangler secret put`). Falha de notificação nunca derruba o ciclo.
function notifyDiscord(title, msg) {
  const url = CONFIG.discordWebhook;
  if (!url) return;
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: `**${title}**\n${msg}` }),
    signal: AbortSignal.timeout(10000),
  }).then((r) => { if (!r.ok) log('discord:', 'HTTP ' + r.status); })
    .catch((e) => log('discord:', e.message));
}

// ---------- educação de coleta: backoff + circuit breaker por fonte ----------
// Grupo = host + família de rota (o oficial limita /trading independentemente
// do market-price). Chamada a grupo em cooldown falha NA HORA, sem rede.
// gnjoy: 429 ⇒ recuo FIXO de 1 h (config gnjoyCooldownMin); demais fontes:
// backoff progressivo 10 min dobrando até 1 h.
class RateLimited extends Error { constructor(key) { super('rate-limited: ' + key); this.rateLimited = true; this.key = key; } }
const cooldowns = new Map(); // limitKey -> { until, streak }
function limitKey(url) {
  const u = new URL(url);
  return u.host + (u.pathname.includes('/trading') ? ':trading' : ':geral');
}
const inCooldown = (key) => { const c = cooldowns.get(key); return !!c && Date.now() < c.until; };
function noteRateLimited(key, retryAfterSec) {
  const c = cooldowns.get(key) || { until: 0, streak: 0 };
  c.streak++;
  let wait = key.startsWith('ro.gnjoylatam.com')
    ? (CONFIG.gnjoyCooldownMin || 60) * 60000
    : Math.min(3600e3, 600e3 * Math.pow(2, c.streak - 1));
  if (retryAfterSec > 0) wait = Math.max(wait, retryAfterSec * 1000);
  c.until = Date.now() + wait;
  cooldowns.set(key, c);
  log(`cooldown [${key}]: pausado por ~${Math.round(wait / 60000)} min (rate limit persistente)`);
  pushNews('coleta', 'warn', `Rate limit (429) em ${key} — coleta desta fonte pausada ~${Math.round(wait / 60000)} min (até ${new Date(c.until).toLocaleTimeString('pt-BR')})`);
}
function collectorStatus() {
  const now = Date.now();
  const list = [];
  for (const [key, c] of cooldowns) if (now < c.until) list.push({ key, until: new Date(c.until).toISOString() });
  return list;
}

async function politeFetch(url, init, attempt = 0) {
  const key = limitKey(url);
  if (inCooldown(key)) throw new RateLimited(key);
  let res;
  try {
    // timeout por requisição: socket pendurado nunca congela o ciclo
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(CONFIG.fetchTimeoutMs || 20000) });
  } catch (err) {
    if (attempt < 4) { await sleep(backoff(attempt)); return politeFetch(url, init, attempt + 1); }
    throw new Error('rede: ' + err.message);
  }
  if (res.status === 429 || res.status === 503) {
    const ra = parseInt(res.headers.get('retry-after') || '0', 10);
    const wait = ra > 0 ? ra * 1000 : backoff(attempt);
    if (attempt < 2 && wait <= 60000) {
      log(`WARN ${res.status} em ${short(url)} — recuando ${Math.round(wait / 1000)}s`);
      await sleep(wait);
      return politeFetch(url, init, attempt + 1);
    }
    noteRateLimited(key, ra);
    throw new RateLimited(key);
  }
  if (!res.ok) throw new Error('HTTP ' + res.status);
  if (cooldowns.has(key)) { // estava limitada e voltou — transição vira notícia
    cooldowns.delete(key);
    pushNews('coleta', 'good', `${key} voltou a responder — fonte normalizada`);
  }
  return res;
}

// ---------- coletores (contrato compartilhado no engine) ----------
const paraCache = new Map();
// fluxo do livro por servidor|lado (chegadas/vida das listagens), vive no
// processo, como o paraCache: é rastreio interno. Não estado publicado
const flowMem = new Map();
const collectors = E.makeCollectors({
  politeFetch, sleep, log, paraCache,
  cfg: {
    itemId: CONFIG.itemId, searchWord: CONFIG.searchWord, period: CONFIG.period,
    shopNameMatch: CONFIG.shopNameMatch, deepBook: CONFIG.deepBook,
    requestGapMs: CONFIG.requestGapMs, dailyActionId: DAILY_ACTION_ID,
    paramercadoRefreshMin: CONFIG.paramercadoRefreshMin,
    userAgent: CONFIG.userAgent, cookie: CONFIG.cookie,
  },
});
const ENGINE_CFG = {
  shopNameMatch: CONFIG.shopNameMatch,
  slowDaysThreshold: CONFIG.slowDaysThreshold,
  myQtyFallback: CONFIG.myQtyFallback,
  alertMinUnitsDelta: CONFIG.alertMinUnitsDelta,
  advice: CONFIG.advice, // gatilhos do motor de ação (defaults no engine)
};

// ---------- persistência durável ----------
// Appends SÍNCRONOS: kill no meio do ciclo nunca perde registro emitido, e sem
// corrida append-assíncrono × rotação. JSONs de estado ATÔMICOS (tmp+rename).
function appendJsonl(file, obj) {
  try { fs.appendFileSync(file, JSON.stringify(obj) + '\n'); }
  catch (e) { log(`append ${path.basename(file)}:`, e.message); }
}
function writeFileAtomic(file, content) {
  try {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, file);
  } catch (e) { log(`write ${path.basename(file)}:`, e.message); }
}
const writeJsonAtomic = (file, obj) => writeFileAtomic(file, JSON.stringify(obj));
function loadJsonlTail(file, n) {
  try {
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    return lines.slice(-n).map((ln) => { try { return JSON.parse(ln); } catch (_) { return null; } }).filter(Boolean).reverse();
  } catch (_) { return []; }
}
function pushNews(category, level, text, extra) {
  const item = { t: Date.now(), category, level, text, ...(extra || {}) };
  state.newsFeed.unshift(item);
  if (state.newsFeed.length > 200) state.newsFeed.length = 200;
  appendJsonl(NEWS_FILE, item);
}

// ---------- inteligência de concorrentes (estado + ctx do engine) ----------
let intel = { sellers: {}, pending: [] };
try { if (fs.existsSync(COMPETITORS_FILE)) intel = Object.assign(intel, JSON.parse(fs.readFileSync(COMPETITORS_FILE, 'utf8'))); } catch (_) {}
const emitEvent = (ev) => appendJsonl(EVENTS_FILE, ev);
const intelCtx = { intel, emitEvent, pushNews };

// ---------- estado ----------
const state = { updatedAt: null, servers: {} };
try { if (fs.existsSync(LATEST_FILE)) Object.assign(state, JSON.parse(fs.readFileSync(LATEST_FILE, 'utf8'))); } catch (_) {}
// campos derivados do config SEMPRE refletem o config atual
state.itemId = CONFIG.itemId;
state.itemName = CONFIG.itemName;
state.shopNameMatch = CONFIG.shopNameMatch;
state.primarySide = CONFIG.primarySide;
state.appName = IDENT.name;
state.ticker = IDENT.ticker;
state.slowDaysThreshold = CONFIG.slowDaysThreshold || 7;
state.farmPerHour = CONFIG.farmPerHour || 0;
// vendas: fonte da verdade é o sales.jsonl (durável, sem cap). Migração única
// de entradas antigas que só existiam no latest.json.
{
  const fileSales = loadJsonlTail(SALES_FILE, 10000);
  const known = new Set(fileSales.map((s) => s.t + '|' + (s.units || 0)));
  const legacy = (Array.isArray(state.salesLog) ? state.salesLog : []).filter((s) => !known.has(s.t + '|' + (s.units || 0)));
  for (const s of legacy.slice().reverse()) appendJsonl(SALES_FILE, s);
  state.salesLog = loadJsonlTail(SALES_FILE, 100);
}
state.newsFeed = loadJsonlTail(NEWS_FILE, 200);
for (const k of Object.keys(state.servers)) if (!CONFIG.servers.includes(k)) delete state.servers[k];
// cooldowns sobrevivem a restart (não re-sondar fonte sabidamente limitada)
if (state.collector && Array.isArray(state.collector.cooldowns)) {
  for (const c of state.collector.cooldowns) {
    const until = Date.parse(c.until);
    if (until > Date.now()) cooldowns.set(c.key, { until, streak: 1 });
  }
}
// livro vazio restaurado: a leitura honesta é "não há o que posicionar"
for (const k of Object.keys(state.servers)) {
  for (const sideKey of E.SIDES.map((x) => x.key)) {
    const sd = state.servers[k][sideKey];
    if (sd && (!sd.rows || !sd.rows.length)) {
      sd.headline = 'Livro vazio';
      sd.insights = [{ level: 'warn', text: 'Livro deste lado veio vazio na última coleta (sem ofertas ativas ou coleta indisponível/limitada) — nada para posicionar.' }];
    }
  }
}

// ---------- histórico ----------
// Ring em memória (7 dias) espelha o arquivo durável: /api/history e o
// fallback de velocidade não releem o arquivo inteiro a cada consulta.
const HIST_MEM_MS = 7 * 864e5;
let histMem = [];
function loadHistMem() {
  histMem = [];
  try {
    if (!fs.existsSync(HISTORY_FILE)) return;
    const cutoff = Date.now() - HIST_MEM_MS;
    for (const ln of fs.readFileSync(HISTORY_FILE, 'utf8').split('\n')) {
      if (!ln) continue;
      try { const r = JSON.parse(ln); if (r.t >= cutoff) histMem.push(r); } catch (_) {}
    }
  } catch (_) {}
}

function appendHistory(server, side, market, pos, src, attr, restocking) {
  const you = pos.mine[0] || null;
  const rec = {
    t: Date.now(), server, side, src: src || 'oficial',
    mMin: market ? market.min : null, mAvg: market ? market.avg : null, mMax: market ? market.max : null, mVol: market && market.vol != null ? market.vol : null,
    // valor CRU do agregado quando a blindagem ajustou (ver engine.sanitizeMarketAvg)
    mAvgRaw: market && market.avgRaw != null ? market.avgRaw : undefined,
    best: pos.best ? pos.best.price : null,
    bestComp: pos.bestComp ? pos.bestComp.price : null,
    yourPrice: you ? you.price : null, yourRank: you ? you.rank : null, yourUnitsAhead: you ? you.unitsAhead : null,
    // estoque TOTAL das suas vitrines no ciclo, permite curva de estoque e
    // medição do SEU dreno real sem reconstruir por textos de venda
    yourQty: pos.you ? pos.you.qtyTotal : null,
  };
  // quem mudou a fila neste ciclo (só quando houve mudança, ver engine)
  if (attr) { rec.aheadDelta = attr.items; if (attr.youMoved) rec.youMoved = true; }
  // ciclos do modo repondo estoque ficam FORA das medições (measureRates)
  if (restocking) rec.restocking = true;
  appendJsonl(HISTORY_FILE, rec);
  histMem.push(rec);
  const cutoff = Date.now() - HIST_MEM_MS;
  while (histMem.length && histMem[0].t < cutoff) histMem.shift();
}

// Mantém os logs de série longa enxutos. sales.jsonl fica de FORA de propósito:
// registro de receita não expira (e é minúsculo).
function rotateHistory() {
  const cutoff = Date.now() - (CONFIG.historyMaxDays || 30) * 864e5;
  for (const file of [HISTORY_FILE, EVENTS_FILE, NEWS_FILE]) {
    try {
      if (!fs.existsSync(file)) continue;
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
      const keep = lines.filter((ln) => { try { return JSON.parse(ln).t >= cutoff; } catch (_) { return false; } });
      if (keep.length < lines.length) {
        fs.writeFileSync(file, keep.length ? keep.join('\n') + '\n' : '');
        log(`${path.basename(file)}: ${lines.length - keep.length} registro(s) antigo(s) removido(s)`);
      }
    } catch (e) { log('rotate:', e.message); }
  }
}

function trimForState(pos) {
  return {
    headline: pos.insights.headline,
    insights: pos.insights.items,
    ladder: pos.ladder,
    best: pos.best, bestComp: pos.bestComp, median: pos.median,
    totalUnits: pos.totalUnits, offerCount: pos.sorted.length, dailyRate: pos.dailyRate,
    mine: pos.mine, you: pos.you, betterIsLower: pos.betterIsLower,
    rows: pos.sorted.slice(0, 40),
  };
}

// Velocidade: config.dailyVolume > série do modal (7 dias completos) > Δvolume.
function estimateDailyRate(server) {
  if (CONFIG.dailyVolume && CONFIG.dailyVolume > 0) return { perDay: CONFIG.dailyVolume, basis: 'config' };
  const srv = state.servers[server];
  if (srv && srv.series && srv.series.length >= 2) {
    const complete = srv.series.slice(1, 8);
    const perDay = complete.reduce((s, d) => s + d.vol, 0) / complete.length;
    if (perDay > 0) return { perDay, basis: 'modal' };
  }
  const rows = readHistory(server, 'VENDA', Date.now() - 4 * 864e5).filter((r) => r.mVol != null);
  if (rows.length < 2) return null;
  const a = rows[0], b = rows[rows.length - 1];
  const days = (b.t - a.t) / 864e5;
  const delta = b.mVol - a.mVol;
  const minDays = (CONFIG.minHoursForRate || 2) / 24;
  if (days < minDays || delta <= 0) return null;
  return { perDay: delta / days, basis: 'observado' };
}

let polling = false;
// Agregado, série diária e conciliações do servidor. Devolve o contexto que o
// resto do ciclo consome: mercado, ritmo e os gatilhos já resolvidos.
async function collectMarket(server, srv) {
    let market = null;
    try { market = await collectors.fetchMarketPrice(server); }
    catch (e) { log(`market ${server}: ${e.message}`); }
    if (market) srv.svrId = market.svrId;
    await sleep(CONFIG.requestGapMs);

    // série diária: 1 requisição a cada dailySeriesRefreshMin (default 30)
    const refreshMs = (CONFIG.dailySeriesRefreshMin || 30) * 60000;
    if (srv.svrId && (!srv.seriesUpdatedAt || Date.now() - srv.seriesUpdatedAt > refreshMs)) {
      try {
        const prevLastFull = srv.series && srv.series[1] ? srv.series[1].date : null;
        srv.series = await collectors.fetchDailySeries(server, srv.svrId);
        srv.seriesUpdatedAt = Date.now();
        const lastFull = srv.series[1];
        if (lastFull && prevLastFull && lastFull.date !== prevLastFull) {
          pushNews('mercado', 'info', `${server}: dia ${lastFull.date} fechou com ${nf(lastFull.vol)} un. vendidas (médio ${z(lastFull.avg)}, faixa ${z(lastFull.min)}–${z(lastFull.max)})`);
        }
        log(`${server}: série diária ok (${srv.series.length} dias; último completo ${lastFull ? `${lastFull.date} = ${nf(lastFull.vol)} un.` : '—'})`);
      } catch (e) { log(`série ${server}: ${e.message}`); }
      await sleep(CONFIG.requestGapMs);
    }

    // agregado indisponível mas série presente ⇒ sintetiza a faixa
    if (!market && srv.series && srv.series.length >= 2) {
      market = {
        min: Math.min(...srv.series.map((d) => d.min)),
        max: Math.max(...srv.series.map((d) => d.max)),
        avg: srv.series[1].avg, vol: null, synthetic: true,
      };
    }
    // blindagem contra agregado envenenado por venda-outlier (ver engine);
    // aviso no feed só na TRANSIÇÃO (liga/desliga). Nunca a cada ciclo
    E.sanitizeMarketAvg(market, srv.series);
    const prevAvgAdjusted = !!(srv.market && srv.market.avgAdjusted);
    if (market && market.avgAdjusted && !prevAvgAdjusted) {
      pushNews('mercado', 'warn', `${server}: média do agregado do site (${z(market.avgRaw)}) descolou da realidade recente — provável venda-outlier (máx ${z(market.max)}); usando a mediana 7d ${z(market.avg)} como média praticada até normalizar.`);
    } else if (market && !market.avgAdjusted && prevAvgAdjusted) {
      pushNews('mercado', 'good', `${server}: agregado do site voltou ao normal — média praticada de volta à fonte (${z(market.avg)}).`);
    }
    const prevMktVol = srv.market && srv.market.vol != null ? srv.market.vol : null;
    // ΔV do ciclo: veredito preliminar venda × fechamento nos alertas de sumiço
    const mktDv = market && market.vol != null && prevMktVol != null ? Math.max(0, market.vol - prevMktVol) : null;
    srv.market = market;
    // log do "montante vendido": cada acréscimo do volume cumulativo vira
    // evento com o horário da DETECÇÃO, base para achar horário de pico
    if (market && market.vol != null && prevMktVol != null && market.vol > prevMktVol) {
      emitEvent({ t: Date.now(), server, type: 'mkt_vol_delta', dv: market.vol - prevMktVol, vol: market.vol });
    }
    // conciliação de vendas pendentes com o volume cumulativo do servidor
    if (market && market.vol != null) reconcilePendingSales(server, market.vol);
    const rate = estimateDailyRate(server);
    // gatilhos do motor de ação resolvidos UMA vez por servidor (relativos ao
    // mercado viram absolutos aqui, onde média e ritmo são conhecidos)
    const rules = E.adviceCfg(ENGINE_CFG, { avg: market && market.avg, dailyRate: rate && rate.perDay });
    srv.dailyRate = rate ? rate.perDay : null;
    srv.rateBasis = rate ? rate.basis : null;

  return { market, mktDv, prevMktVol, rate, rules };
}

// Um lado do livro, do fetch ao estado: posicionamento, deltas, vendas, intel,
// recomendação, histórico e notificações.
async function collectSide(server, srv, side, ctx) {
  const { market, mktDv, prevMktVol, rate, rules } = ctx;
    // primária: RSC oficial (tempo quase real); fallback: Paramercado
    let book = null;
    try { book = await collectors.fetchTrading(server, side.storeType); }
    catch (e) { log(`trading ${server}/${side.key}: ${e.rateLimited ? 'fonte oficial em cooldown (429)' : e.message}`); }
    if (!book && CONFIG.paramercadoFallback !== false) {
      try {
        book = await collectors.fetchTradingParamercado(server, side.storeType);
        log(`${server}/${side.key}: livro via Paramercado (snapshot ${new Date(book.dataTs).toLocaleTimeString('pt-BR')})`);
      } catch (e) { log(`paramercado ${server}/${side.key}: ${e.rateLimited ? 'em cooldown (429)' : e.message}`); }
    }
    if (book) {
      try {
        const prev = srv[side.key] || null;
        // baseline = estado anterior com dataTs (livro VAZIO fresco também
        // vale, "nada listado em T" é informação)
        const baseTs = prev && prev.dataTs != null ? prev.dataTs : null;
        // NUNCA regredir: dado não-mais-novo não sobrescreve nem compara
        if (baseTs != null && book.dataTs <= baseTs) {
          log(`${server}/${side.key}: ${book.source} (${new Date(book.dataTs).toLocaleTimeString('pt-BR')}) não é mais novo que o estado — mantendo`);
          await sleep(CONFIG.requestGapMs);
          return;
        }
        if (prev && prev.source && prev.source !== book.source) {
          pushNews('coleta', 'info', `${server}/${side.key}: livro passou a vir da ${book.source === 'paramercado' ? 'fonte alternativa (Paramercado, snapshot atrasado)' : 'fonte oficial (tempo quase real)'}`);
        }
        // FLUXO do livro (chegadas/vida das listagens): ssi novo = chegada,
        // ssi que some = morte. Livro truncado não dá veredito (o meio pode
        // estar faltando), então o tick inteiro é pulado, trackFlow com
        // lista vazia é no-op.
        const fk = server + '|' + side.key;
        const flow = E.trackFlow(flowMem.get(fk) || {}, book.truncated ? [] : book.list, {
          now: book.dataTs, betterIsLower: side.betterIsLower,
        });
        flowMem.set(fk, flow);
        const curve = E.flowCurve(flow, { now: Date.now() });
        const dumpWin = side.key === 'VENDA' ? E.dumpWindow(flow, rules) : null;
        // realidade medida: sua vazão por profundidade de fila + fluxo dela
        const measured = E.measureRates(
          histMem.filter((r) => r.server === server && r.side === side.key),
          state.salesLog.filter((s) => s.server === server && s.side === side.key),
          Date.now());
        measured.flow = curve;
        const pos = E.computePositioning(book.list, side.betterIsLower, market, rate, ENGINE_CFG, measured);
        // comparações MONOTÔNICAS por frescor; deltas/intel exigem livro
        // anterior NÃO-vazio; vendas só exigem baseline.
        // Modo repondo estoque: comparações SUAS pausam, e o 1º ciclo após
        // sair (prev.restocking) é baseline novo, reposição não vira venda.
        const restocking = !!(state.restockMode && state.restockMode.on);
        const prevWasRestocking = !!(prev && prev.restocking);
        const fresher = baseTs != null;
        const hadRows = !!(prev && prev.rows && prev.rows.length);
        const userCmp = fresher && !restocking && !prevWasRestocking;
        const deltas = userCmp && hadRows ? E.buildDeltaAlerts(prev, pos, side.betterIsLower, ENGINE_CFG, mktDv) : [];
        const attr = userCmp && hadRows ? E.aheadAttribution(prev, pos, side.betterIsLower) : null;
        const sales = userCmp ? E.detectSales(prev, pos, side.key) : [];
        // SUA última reprecificação neste lado, base da latência de reação
        const youMovedAt = restocking ? null : (attr && attr.youMoved ? Date.now() : (prev && prev.youMovedAt) || null);
        E.updateCompetitorIntel(intelCtx, server, side.key, fresher && hadRows ? prev : null, pos, book, rate, prevMktVol, market && market.vol != null ? market.vol : null, youMovedAt, restocking);
        // motor de ação: recomendação única do ciclo (regras auditáveis)
        const lastSale = state.salesLog.find((s) => s.server === server && s.side === side.key && !s.pending && (s.units || 0) > 0);
        const advice = restocking
          ? { action: 'pausado', title: '📦 Modo repondo estoque — recomendações pausadas até você encerrar.' }
          : E.decideAction({
            pos, sideKey: side.key, rate,
            hourLocal: new Date().getHours(),
            sinceLastSaleMin: lastSale ? Math.round((Date.now() - lastSale.t) / 60000) : null,
            comps: srv.competitors || [],
            volHours: side.key === 'VENDA' ? E.volumeByHour(histMem.filter((r) => r.server === server && r.side === 'VENDA'), (ts) => new Date(ts).getHours()) : null,
            rules,
            dumpWin,
          });
        // 1º o estado avança e o histórico grava; notificações por último
        srv[side.key] = { totalCount: book.totalCount, truncated: book.truncated, source: book.source, dataTs: book.dataTs, fetchedAt: Date.now(), storeType: side.storeType, youMovedAt, advice, restocking: restocking || undefined, ...trimForState(pos) };
        appendHistory(server, side.key, market, pos, book.source, attr, restocking);
        for (const it of deltas) pushNews('mercado', it.level, `${server}/${side.key}: ${it.text.replace(/^Δ /, '')}`);
        if (sales.length) {
          for (const ev of sales) {
            const rec = { t: Date.now(), server, side: side.key, ...ev };
            // pendente = sumiço total (venda × recriação × renovação); id
            // para o dono confirmar via POST /api/sales/confirm. Guarda o
            // volume do ciclo ANTERIOR para a conciliação com o mercado.
            if (rec.pending) {
              rec.id = rec.t.toString(36) + '-' + Math.random().toString(36).slice(2, 6);
              if (prevMktVol != null) rec.mktVolBefore = prevMktVol;
            }
            state.salesLog.unshift(rec);
            appendJsonl(SALES_FILE, rec);
            pos.insights.items.unshift({ level: rec.pending ? 'warn' : 'good', text: `Δ ${ev.text}` });
            pushNews('venda', rec.pending ? 'warn' : 'good', `${server}/${side.key}: ${ev.text}`);
            log(`${rec.pending ? 'VENDA? (confirmar)' : 'VENDA DETECTADA'} ${server}/${side.key}: ${ev.text}`);
          }
          state.salesLog.length = Math.min(state.salesLog.length, 100);
          const total = sales.reduce((s, ev) => s + ev.units, 0);
          const notifTitle = `${CONFIG.itemName} · ${server}`;
          const notifBody = sales.length === 1 ? sales[0].text : `${nf(total)} un. em ${sales.length} vitrines — veja o dashboard.`;
          notifyToast(notifTitle, notifBody);
          notifyDiscord('💰 ' + notifTitle, notifBody);
        }
        // perda de liderança (undercut): quem, quanto, quão mais barato
        const uc = userCmp && hadRows ? E.detectUndercut(prev, pos, side.key, side.betterIsLower) : null;
        if (uc) {
          pushNews('concorrente', 'warn', `${server}/${side.key}: ${uc.text}`);
          pos.insights.items.unshift({ level: 'warn', text: `Δ ${uc.text}` });
          notifyToast(`Undercut · ${server}`, uc.text);
          notifyDiscord(`⚔️ Undercut · ${CONFIG.itemName} · ${server}`, uc.text);
          log(`UNDERCUT ${server}/${side.key}: ${uc.text}`);
        }
        // ação recomendada mudou para algo ACIONÁVEL ⇒ avisa (1× por transição)
        const prevAdv = prev && prev.advice;
        if (advice && ['cortar', 'ajustar', 'listar'].includes(advice.action) &&
            (!prevAdv || prevAdv.action !== advice.action || prevAdv.targetPrice !== advice.targetPrice)) {
          const msg = advice.title + (advice.detail ? ' ' + advice.detail : '');
          pushNews('acao', 'warn', `${server}/${side.key}: ${msg}`);
          notifyToast(`⚡ Ação · ${server}`, advice.title);
          notifyDiscord(`⚡ Ação · ${CONFIG.itemName} · ${server}`, msg);
          log(`AÇÃO ${server}/${side.key}: ${advice.title}`);
        }
        // dump comprável APARECEU no livro ⇒ alerta imediato (janela de minutos)
        const dumps = fresher && hadRows ? E.detectDumpOpportunity(prev, pos, ENGINE_CFG) : [];
        for (const ev of dumps) {
          pushNews('acao', 'good', `${server}/${side.key}: ${ev.text}`);
          notifyToast(`🟢 Dump comprável · ${server}`, ev.text);
          notifyDiscord(`🟢 Oportunidade · ${CONFIG.itemName} · ${server}`, ev.text);
          log(`DUMP ${server}/${side.key}: ${ev.text}`);
        }
        const you = pos.you;
        log(`${server}/${side.key} [${book.source}]: ${book.list.length} ofertas${you ? `, você ${you.rank}º @ ${you.price} (${you.unitsAhead} à frente)` : ', você ausente'}`);
      } catch (e) { log(`engine ${server}/${side.key}: ${e.message}`); }
    }
}

async function pollOnce() {
  if (polling) return; // evita ciclos sobrepostos (timer + /api/refresh)
  polling = true;
  try {
    // resolve pendências ANTES do sumário do ciclo
    E.resolvePending(intelCtx, REAPPEAR_WINDOW_MS, {
      freezeMs: (CONFIG.salesReconcileMin || 10) * 60000,
      volOf: (srvName) => { const m = state.servers[srvName] && state.servers[srvName].market; return m && m.vol != null ? m.vol : null; },
    });
    for (const server of CONFIG.servers) {
      const srv = state.servers[server] = state.servers[server] || {};
      const ctx = await collectMarket(server, srv);
      for (const side of E.SIDES) {
        await collectSide(server, srv, side, ctx);
        await sleep(CONFIG.requestGapMs);
      }
      // lado COMPRA foi removido: limpa o que sobrou de estados antigos
      if (srv.COMPRA) delete srv.COMPRA;
      if (srv.spread !== undefined) delete srv.spread;
      E.assignCompetitorColors(intel, server);
      srv.competitors = E.competitorsSummary(intel, server, ctx.rate ? ctx.rate.perDay : null, CONFIG.competitorsMax || 50);
    }
    state.collector = { cooldowns: collectorStatus() };
    state.paramercado = collectors.paraScanMeta();
    state.updatedAt = new Date().toISOString();
    writeJsonAtomic(LATEST_FILE, state);
    writeJsonAtomic(COMPETITORS_FILE, intel);
    try { writeFileAtomic(BRIEFING_FILE, buildBriefingLocal()); } catch (e) { log('briefing:', e.message); }
  } finally { polling = false; }
}

async function loop() {
  rotateHistory();
  loadHistMem();
  setInterval(rotateHistory, 864e5).unref();
  // Coleta local desligável: com o runtime de NUVEM coletando 24/7, rodar os
  // dois dobra a carga na gnjoy sem ganho. collectEnabled=false ⇒ este processo
  // só serve dashboard/APIs sobre os arquivos data/ (sem tocar as fontes).
  if (CONFIG.collectEnabled === false) {
    log('coleta local DESLIGADA (collectEnabled=false) — servindo apenas dashboard/APIs; a nuvem coleta');
    return;
  }
  for (;;) {
    const t0 = Date.now();
    try { await pollOnce(); } catch (e) { log('ciclo erro:', e.message); }
    const wait = Math.max(15000, CONFIG.pollIntervalSec * 1000 + (Math.random() * 2 - 1) * CONFIG.jitterSec * 1000 - (Date.now() - t0));
    log(`próximo ciclo em ${Math.round(wait / 1000)}s`);
    await sleep(wait);
  }
}

// ---------- briefing ----------
function buildBriefingLocal() {
  return E.buildBriefing({
    state,
    cfg: {
      itemName: CONFIG.itemName, itemId: CONFIG.itemId, shopNameMatch: CONFIG.shopNameMatch,
      servers: CONFIG.servers, farmPerHour: CONFIG.farmPerHour,
      dataMapNote: [
        '- `data/BRIEFING.md` — este arquivo (regenerado a cada ciclo).',
        '- `data/latest.json` — estado completo atual (JSON; tudo que o dashboard vê).',
        '- `data/history.jsonl` — 1 linha por ciclo/lado: `{t, server, side, src, mMin, mAvg, mMax, mVol, best, bestComp, yourPrice, yourRank, yourUnitsAhead, yourQty}` (rotação: ' + (CONFIG.historyMaxDays || 30) + ' dias).',
        '- `data/market-events.jsonl` — eventos brutos por listagem/vendedor: `listed | delisted | qty_drop | restock | price_change | relisted_after_gap | listing_gone_seller_active | likely_soldout | gone_unclear`.',
        '- `data/news.jsonl` — feed de eventos legível (o da seção 8, completo).',
        '- `data/sales.jsonl` — TODAS as suas vendas detectadas (append-only, nunca rotacionado). Sumiço TOTAL das vitrines entra como `pending` (venda × recriação × renovação são indistinguíveis) até o dono confirmar no dashboard (`POST /api/sales/confirm`), que corrige a linha.',
        '- `data/competitors.json` — registro agregado por vendedor.',
        '- Servidor local em http://' + CONFIG.host + ':' + CONFIG.port,
      ].join('\n'),
    },
    cooldowns: collectorStatus(),
    salesAll: loadJsonlTail(SALES_FILE, 10000),
    volHours: (() => {
      const out = {};
      for (const s of CONFIG.servers) out[s] = E.volumeByHour(histMem.filter((r) => r.server === s && r.side === 'VENDA'), (ts) => new Date(ts).getHours());
      return out;
    })(),
    locT: (ts) => new Date(ts).toLocaleTimeString('pt-BR'),
    locDT: (ts) => new Date(ts).toLocaleString('pt-BR'),
  });
}

// ---------- confirmação de venda pendente ----------
// Sumiço TOTAL das vitrines é ambíguo: o evento entra como pending e o
// desfecho confirmado (E.resolveSaleOutcome) corrige a ÚNICA linha do
// sales.jsonl (correção pontual; o arquivo segue append-only no resto).
function resolveSale(id, outcome, unitsRaw) {
  const lines = fs.existsSync(SALES_FILE) ? fs.readFileSync(SALES_FILE, 'utf8').split('\n') : [];
  let rec = null;
  const out = lines.map((ln) => {
    if (!ln || rec) return ln;
    let s; try { s = JSON.parse(ln); } catch (_) { return ln; }
    if (s.id !== id || !s.pending) return ln;
    rec = E.resolveSaleOutcome(s, outcome, unitsRaw);
    return JSON.stringify(rec);
  });
  if (!rec) return null;
  writeFileAtomic(SALES_FILE, out.join('\n'));
  const i = state.salesLog.findIndex((s) => s.id === id);
  if (i >= 0) state.salesLog[i] = rec;
  pushNews('venda', outcome === 'vendeu' ? 'good' : 'info', `${rec.server}/${rec.side}: ${rec.text}`);
  writeJsonAtomic(LATEST_FILE, state);
  try { writeFileAtomic(BRIEFING_FILE, buildBriefingLocal()); } catch (e) { log('briefing:', e.message); }
  log(`CONFIRMAÇÃO ${rec.server}/${rec.side}: ${rec.text}`);
  return rec;
}

// reescreve a linha do sales.jsonl cujo id bate com o rec já mutado
// (mesma regra do resolveSale: correção pontual, arquivo segue append-only)
function rewriteSaleLine(id, rec) {
  if (!id) return;
  const lines = fs.existsSync(SALES_FILE) ? fs.readFileSync(SALES_FILE, 'utf8').split('\n') : [];
  let done = false;
  const out = lines.map((ln) => {
    if (!ln || done) return ln;
    try { if (JSON.parse(ln).id === id) { done = true; return JSON.stringify(rec); } } catch (_) {}
    return ln;
  });
  if (done) writeFileAtomic(SALES_FILE, out.join('\n'));
}

// conciliação (ideia do dono): o volume cumulativo do servidor limita quantas
// unidades PODEM ter sido vendidas desde o sumiço, ΔV=0 prova fechamento.
function reconcilePendingSales(server, curVol) {
  const windowMs = (CONFIG.salesReconcileMin || 10) * 60000;
  for (const rec of state.salesLog) {
    if (rec.server !== server) continue;
    const v = E.reconcilePendingSale(rec, curVol, Date.now(), windowMs);
    if (!v) continue;
    const txt = E.applyReconciliation(rec, v, Date.now());
    rewriteSaleLine(rec.id, rec);
    pushNews('venda', v.proves ? 'info' : (v.dv >= (rec.units || 0) ? 'warn' : 'info'), `${server}/${rec.side}: ${txt}`);
    log(`CONCILIAÇÃO ${server}/${rec.side}: ${txt}`);
  }
}

// ---------- servidor HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webp': 'image/webp' };

function readHistory(server, side, sinceMs) {
  // janela recente (≤7d) sai da memória; maiores caem no arquivo
  if (sinceMs && sinceMs >= Date.now() - HIST_MEM_MS + 60000) {
    return histMem.filter((r) => r.server === server && r.side === side && r.t >= sinceMs);
  }
  if (!fs.existsSync(HISTORY_FILE)) return [];
  const lines = fs.readFileSync(HISTORY_FILE, 'utf8').split('\n');
  const out = [];
  for (const ln of lines) {
    if (!ln) continue;
    let r; try { r = JSON.parse(ln); } catch (_) { continue; }
    if (r.server === server && r.side === side && (!sinceMs || r.t >= sinceMs)) out.push(r);
  }
  return out;
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  if (u.pathname === '/api/state') {
    res.writeHead(200, { 'Content-Type': MIME['.json'] });
    return res.end(JSON.stringify(state));
  }
  if (u.pathname === '/api/history') {
    const server_ = u.searchParams.get('server') || CONFIG.servers[0];
    const side = u.searchParams.get('side') || CONFIG.primarySide;
    const hoursRaw = parseFloat(u.searchParams.get('hours') || '48');
    const hours = Number.isFinite(hoursRaw) && hoursRaw > 0 ? hoursRaw : 48;
    res.writeHead(200, { 'Content-Type': MIME['.json'] });
    return res.end(JSON.stringify(readHistory(server_, side, Date.now() - hours * 3600e3)));
  }
  if (u.pathname === '/api/briefing') {
    try {
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
      return res.end(buildBriefingLocal());
    } catch (e) {
      res.writeHead(500, { 'Content-Type': MIME['.json'] });
      return res.end(JSON.stringify({ error: e.message }));
    }
  }
  if (u.pathname === '/api/news') {
    const cat = u.searchParams.get('category');
    const limRaw = parseInt(u.searchParams.get('limit') || '100', 10);
    const lim = Number.isFinite(limRaw) && limRaw > 0 ? Math.min(limRaw, 200) : 100;
    const items = (state.newsFeed || []).filter((n) => !cat || n.category === cat).slice(0, lim);
    res.writeHead(200, { 'Content-Type': MIME['.json'] });
    return res.end(JSON.stringify(items));
  }
  if (u.pathname === '/api/sales/confirm' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', () => {
      res.setHeader('Content-Type', MIME['.json']);
      try {
        const { id, outcome, units } = JSON.parse(body || '{}');
        if (!id || !E.SALE_OUTCOMES.includes(outcome)) { res.writeHead(400); return res.end('{"error":"esperado {id, outcome: vendeu|recriei|renovei, units?}"}'); }
        const rec = resolveSale(id, outcome, units);
        if (!rec) { res.writeHead(404); return res.end('{"error":"evento pendente não encontrado (já confirmado?)"}'); }
        res.writeHead(200); res.end(JSON.stringify(rec));
      } catch (e) { res.writeHead(400); res.end(JSON.stringify({ error: e.message })); }
    });
    return;
  }
  if (u.pathname === '/api/restock-mode' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 1024) req.destroy(); });
    req.on('end', () => {
      res.setHeader('Content-Type', MIME['.json']);
      try {
        const on = !!JSON.parse(body || '{}').on;
        const cur = state.restockMode;
        if (!!(cur && cur.on) === on) { res.writeHead(200); return res.end(JSON.stringify({ ok: true, unchanged: true, restockMode: cur })); }
        state.restockMode = on ? { on: true, since: Date.now() } : { on: false, endedAt: Date.now(), since: cur ? cur.since : null };
        pushNews('acao', 'info', on
          ? '📦 Modo repondo estoque ATIVADO — vendas, deltas de posição, undercut, medições e recomendações seus estão pausados; mercado e concorrentes seguem coletados.'
          : `📦 Modo repondo estoque DESATIVADO${cur && cur.since ? ` (durou ${Math.round((Date.now() - cur.since) / 60000)} min)` : ''} — métricas retomam no próximo ciclo com linha de base nova.`);
        writeJsonAtomic(LATEST_FILE, state); // o toggle não pode se perder num crash
        res.writeHead(200); res.end(JSON.stringify({ ok: true, restockMode: state.restockMode }));
      } catch (e) { res.writeHead(400); res.end(JSON.stringify({ error: e.message })); }
    });
    return;
  }
  if (u.pathname === '/api/refresh') {
    if (CONFIG.collectEnabled === false) {
      res.writeHead(409, { 'Content-Type': MIME['.json'] });
      return res.end('{"error":"coleta local desligada (collectEnabled=false) — use o runtime de nuvem"}');
    }
    pollOnce().catch(() => {});
    res.writeHead(202, { 'Content-Type': MIME['.json'] });
    return res.end('{"ok":true}');
  }
  // estáticos
  let p = u.pathname === '/' ? '/index.html' : u.pathname;
  const file = path.join(ROOT, 'public', path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
});

server.on('error', (e) => {
  if (e.code !== 'EADDRINUSE') throw e;
  console.error(`A porta ${CONFIG.port} já está ocupada (outro tracker rodando?). Troque "port" no config.json ou feche o outro.`);
  process.exit(1);
});
server.listen(CONFIG.port, CONFIG.host, () => {
  log(`${IDENT.name} — item ${CONFIG.itemId} (${CONFIG.itemName})`);
  log(`Dashboard:  http://${CONFIG.host}:${CONFIG.port}`);
  log(`Lojas monitoradas: "${CONFIG.shopNameMatch}"  ·  servidores: ${CONFIG.servers.join(', ')}`);
  loop();
});
