// Utilitários compartilhados pelos workers da nuvem (main/collector/brain).
// A separação em workers é a defesa DEFINITIVA contra o teto de 10ms de CPU
// do plano free (apagões de 15/08 e 16/08/2026): cada invocação de cada worker
// tem o SEU orçamento de CPU e o seu isolate — a análise pesada nunca mais
// compete com a coleta.

const DEFAULT_ACTION_ID = '40a3f7a2ade1ce8f0b65438f43a533e65968363fe9';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const backoff = (a) => Math.min(30000, 1000 * Math.pow(2, a)) + Math.random() * 500;

export function parseCfg(env) {
  const cfg = JSON.parse(env.CONFIG_JSON);
  cfg.dailyActionId = cfg.dailyActionId || DEFAULT_ACTION_ID;
  return cfg;
}

export function makeFormatters(cfg) {
  const tz = cfg.timeZone || 'America/Sao_Paulo'; // o edge roda em UTC
  return {
    locT: (ts) => new Date(ts).toLocaleTimeString('pt-BR', { timeZone: tz }),
    locDT: (ts) => new Date(ts).toLocaleString('pt-BR', { timeZone: tz }),
  };
}

// Hora local SEM Intl por linha: mede o offset do fuso UMA vez (o Intl.format
// por linha do histórico custava milissegundos de CPU por ciclo — parte do
// estouro de 15/08/2026) e o resto vira aritmética. Offset fixo dentro do
// ciclo é seguro: America/Sao_Paulo não tem horário de verão desde 2019.
export function makeHourOf(cfg) {
  const tz = cfg.timeZone || 'America/Sao_Paulo';
  const now = Date.now();
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: tz })
    .formatToParts(now).map((x) => [x.type, x.value]));
  const d = new Date(now);
  const offMin = ((Number(p.hour) * 60 + Number(p.minute)) - (d.getUTCHours() * 60 + d.getUTCMinutes()) + 1440) % 1440;
  return (ts) => Math.floor((ts / 60000 + offMin) / 60) % 24;
}

// Offset do fuso (minutos) medido UMA vez — base de makeHourOf e makeDayOf.
function tzOffsetMin(cfg) {
  const tz = cfg.timeZone || 'America/Sao_Paulo';
  const now = Date.now();
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: tz })
    .formatToParts(now).map((x) => [x.type, x.value]));
  const d = new Date(now);
  return ((Number(p.hour) * 60 + Number(p.minute)) - (d.getUTCHours() * 60 + d.getUTCMinutes()) + 1440) % 1440;
}

// Dia local como 'YYYY-MM-DD' (chave dos baldes de volume por hora).
export function makeDayOf(cfg) {
  const offMin = tzOffsetMin(cfg);
  return (ts) => new Date(ts + offMin * 60000).toISOString().slice(0, 10);
}

// ---------- volume por hora, INCREMENTAL ----------
// Antes: cada recálculo relia 7 dias de history (milhares de linhas) só para
// somar ΔmVol por hora — dezenas de ms de CPU num teto de 10 (apagão nº 4).
// Agora o brain soma o Δ do PRÓPRIO tick num balde por dia/hora; a leitura é
// O(7×24). Mesma semântica: só Δ positivo entra, dias além de 7 caem fora.
export const VOL_HOURS_DAYS = 7;

export function volHoursAdd(store, dayKey, hour, dv) {
  const s = store && typeof store === 'object' ? store : {};
  const days = s.days && typeof s.days === 'object' ? s.days : {};
  if (dv > 0) {
    const bucket = Array.isArray(days[dayKey]) && days[dayKey].length === 24 ? days[dayKey] : new Array(24).fill(0);
    bucket[hour] = (bucket[hour] || 0) + dv;
    days[dayKey] = bucket;
  }
  const keep = Object.keys(days).sort().slice(-VOL_HOURS_DAYS);
  const kept = {};
  for (const k of keep) kept[k] = days[k];
  return { days: kept };
}

export function volHoursView(store) {
  const days = (store && store.days) || {};
  const byHour = new Array(24).fill(0);
  let total = 0;
  for (const bucket of Object.values(days)) {
    if (!Array.isArray(bucket)) continue;
    for (let h = 0; h < 24; h++) { byHour[h] += bucket[h] || 0; total += bucket[h] || 0; }
  }
  return { byHour, total };
}

// ---------- circuit breaker por fonte + fetch educado ----------
// cooldownEntries: [{key, until, streak}] (persistido pelo chamador).
// pushNews: callback para avisos de rate limit/normalização.
export class RateLimited extends Error {
  constructor(key) { super('rate-limited: ' + key); this.rateLimited = true; this.key = key; }
}

export function makePoliteFetch({ cfg, cooldownEntries, pushNews, locT }) {
  const cooldowns = new Map(cooldownEntries.map((c) => [c.key, { until: c.until, streak: c.streak || 1 }]));
  const limitKey = (url) => { const u = new URL(url); return u.host + (u.pathname.includes('/trading') ? ':trading' : ':geral'); };
  const inCooldown = (key) => { const c = cooldowns.get(key); return !!c && Date.now() < c.until; };
  const noteRateLimited = (key, ra) => {
    const c = cooldowns.get(key) || { until: 0, streak: 0 };
    c.streak++;
    let wait = key.startsWith('ro.gnjoylatam.com')
      ? (cfg.gnjoyCooldownMin || 60) * 60000
      : Math.min(3600e3, 600e3 * Math.pow(2, c.streak - 1));
    if (ra > 0) wait = Math.max(wait, ra * 1000);
    c.until = Date.now() + wait;
    cooldowns.set(key, c);
    pushNews('coleta', 'warn', `Rate limit (429) em ${key} — coleta desta fonte pausada ~${Math.round(wait / 60000)} min (até ${locT(c.until)})`);
  };
  async function politeFetch(url, init, attempt = 0) {
    const key = limitKey(url);
    if (inCooldown(key)) throw new RateLimited(key);
    let res;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(cfg.fetchTimeoutMs || 20000) });
    } catch (err) {
      if (attempt < 2) { await sleep(backoff(attempt)); return politeFetch(url, init, attempt + 1); }
      throw new Error('rede: ' + (err && err.message));
    }
    if (res.status === 429 || res.status === 503) {
      const ra = parseInt(res.headers.get('retry-after') || '0', 10);
      const wait = ra > 0 ? ra * 1000 : backoff(attempt);
      if (attempt < 1 && wait <= 15000) { await sleep(wait); return politeFetch(url, init, attempt + 1); }
      noteRateLimited(key, ra);
      throw new RateLimited(key);
    }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    if (cooldowns.has(key)) {
      cooldowns.delete(key);
      pushNews('coleta', 'good', `${key} voltou a responder — fonte normalizada`);
    }
    return res;
  }
  return {
    politeFetch,
    cooldownsList: () => [...cooldowns.entries()].map(([key, c]) => ({ key, until: c.until, streak: c.streak })),
    activeCooldowns: () => [...cooldowns.entries()].filter(([, c]) => Date.now() < c.until).map(([key, c]) => ({ key, until: new Date(c.until).toISOString() })),
  };
}

// Webhook do Discord: secret do worker (env) VENCE; sem ele, cai no kv
// `config:discordWebhook` (sincronizado pelo worker principal via /api/refresh
// — o segredo nunca trafega por HTTP). Cache no isolate: 1 leitura por warm-up.
let cachedWebhook;
export async function getWebhook(env, db) {
  if (env.DISCORD_WEBHOOK) return env.DISCORD_WEBHOOK;
  if (cachedWebhook !== undefined) return cachedWebhook;
  try {
    const r = await db.prepare('SELECT value FROM kv WHERE key = ?').bind('config:discordWebhook').first();
    cachedWebhook = r ? JSON.parse(r.value) : null;
  } catch { cachedWebhook = undefined; return null; } // D1 falhou: tenta de novo depois
  return cachedWebhook;
}

// Envio Discord com timeout — melhor esforço, nunca derruba o ciclo.
export async function discordSend(env, db, content, log) {
  const hook = await getWebhook(env, db);
  if (!hook) return;
  try {
    const r = await fetch(hook, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok && log) log('discord: HTTP ' + r.status);
  } catch (e) { if (log) log('discord: ' + e.message); }
}
