// Worker worker vigia — vigia INDEPENDENTE (cron a cada 10 min).
//
// Worker próprio de propósito: sobrevive a deploy quebrado do coletor, do
// brain e do dashboard. Zero imports do engine — nada aqui cresce ou quebra
// junto com o resto. Três checagens, mensagens distintas:
//   1. `beat` (heartbeat do worker de coleta) parado >12 min  ⇒ COLETA parada
//      (o dado intradiário está sendo perdido — gravíssimo);
//   2. a última linha de `history` parada >12 min          ⇒ COLETA CEGA: o
//      worker roda e bate o coração, mas nenhuma fonte entrega dado novo. Foi
//      exatamente o buraco de 5h de 18/08/2026 (site fora + espelho congelado):
//      `beat` avançou o tempo todo e o vigia de batimento não viu nada. Vigiar
//      batimento NÃO é vigiar dado;
//   3. `brainBeat` (worker de análise) parado >15 min              ⇒ ANÁLISE parada
//      (coleta segue; alertas/vendas atrasados — grave, não catastrófico);
//   4. o PRÓPRIO D1 falhando                               ⇒ alerta direto no
//      Discord (sem depender do banco para avisar).
// Alerta 1×/h por tipo (throttle em kv) + aviso de normalização quando volta.
const STALE_COLLECT_MIN = 12;
const STALE_DATA_MIN = 12;
const STALE_BRAIN_MIN = 15;
const THROTTLE_MS = 3600e3;

let lastD1AlertMem = 0; // melhor esforço (isolate-warm): D1 caído não guarda throttle
let hookMem;            // webhook cacheado no isolate (p/ alertar mesmo com D1 fora)

// Config é OPCIONAL aqui de propósito: o vigia precisa alertar mesmo que o
// CONFIG_JSON esteja ausente ou corrompido — é justamente quando os outros
// workers quebram. Daí só saem a marca e o fuso das mensagens.
const brand = (env) => { try { return JSON.parse(env.CONFIG_JSON || '{}'); } catch { return {}; } };
const appName = (env) => String(brand(env).appName || 'Market Tracker');
const locDT = (ts, env) => new Date(ts).toLocaleString('pt-BR', { timeZone: brand(env).timeZone || 'America/Sao_Paulo' });
const LABEL = { col: 'coleta', data: 'gravação de dados', brain: 'análise' };

// webhook: secret DESTE worker (env) vence; sem ele, kv `config:discordWebhook`
// (sincronizado pelo worker principal). Para o alerta de "D1 fora" funcionar
// mesmo sem kv, recomenda-se gravar o secret aqui também (ver DEPLOY.md).
async function getHook(env) {
  if (env.DISCORD_WEBHOOK) return env.DISCORD_WEBHOOK;
  if (hookMem !== undefined) return hookMem;
  try {
    const r = await env.DB.prepare('SELECT value FROM kv WHERE key = ?').bind('config:discordWebhook').first();
    hookMem = r ? JSON.parse(r.value) : null;
  } catch { return hookMem === undefined ? null : hookMem; }
  return hookMem;
}

async function discord(env, text) {
  const hook = await getHook(env);
  if (!hook) return;
  try {
    await fetch(hook, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: text }),
      signal: AbortSignal.timeout(10000),
    });
  } catch {}
}

async function checkOne(env, kind, staleMin, limitMin, lastTs) {
  const db = env.DB;
  const kvKey = 'staleAlert:' + kind;
  const prev = await db.prepare('SELECT value FROM kv WHERE key = ?').bind(kvKey).first();
  const prevAlert = prev ? JSON.parse(prev.value) : null;
  const setKv = (v) => db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(kvKey, JSON.stringify(v));

  if (staleMin != null && staleMin <= limitMin) {
    // saudável; se havia alerta em aberto, anuncia a normalização 1×
    if (prevAlert && prevAlert.open) {
      await db.batch([setKv({ open: false, at: Date.now() })]);
      await discord(env, `**✅ ${appName(env)} — ${LABEL[kind]} normalizada**\nVoltou a rodar (último tick: ${lastTs ? locDT(lastTs, env) : '?'}).`);
    }
    return `${kind}:ok:${staleMin}min`;
  }
  if (prevAlert && prevAlert.open && Date.now() - prevAlert.at < THROTTLE_MS) return `${kind}:throttled:${staleMin}min`;
  const age = staleMin != null ? staleMin + ' min' : '?';
  const what = kind === 'col'
    ? `🚨 **COLETA parada** há ~${age} (último tick: ${lastTs ? locDT(lastTs, env) : '?'}). O histórico intradiário está sendo PERDIDO — ver logs do worker de coleta.`
    : kind === 'data'
      ? `🚨 **COLETA CEGA** há ~${age} — o coletor está VIVO (batimento em dia), mas nenhuma fonte entrega dado novo: nada gravado desde ${lastTs ? locDT(lastTs, env) : '?'}. Provável site fora do ar (o espelho costuma cair junto) — o histórico intradiário está sendo PERDIDO do mesmo jeito.`
      : `⚠️ **ANÁLISE parada** há ~${age} (último state: ${lastTs ? locDT(lastTs, env) : '?'}). A coleta segue gravando; alertas/vendas/painéis é que estão congelados — ver logs do worker de análise.`;
  const item = { t: Date.now(), category: 'coleta', level: 'warn', text: what.replace(/\*\*/g, '') };
  await db.batch([
    db.prepare('INSERT INTO news (t, category, obj) VALUES (?, ?, ?)').bind(item.t, item.category, JSON.stringify(item)),
    setKv({ open: true, at: Date.now() }),
  ]);
  await discord(env, `**${appName(env)} — watchdog**\n${what}`);
  return `${kind}:alerted:${staleMin}min`;
}

async function watchdog(env) {
  const db = env.DB;
  let beat = null, brainTs = null, dataTs = null;
  try {
    const rows = await db.batch([
      db.prepare("SELECT value FROM kv WHERE key = 'beat'"),
      db.prepare("SELECT value FROM kv WHERE key = 'brainBeat'"),
      db.prepare('SELECT MAX(t) AS t FROM history'),
    ]);
    const beatRow = rows[0].results && rows[0].results[0];
    beat = beatRow ? Number(JSON.parse(beatRow.value)) : null;
    const brRow = rows[1].results && rows[1].results[0];
    brainTs = brRow ? Number(JSON.parse(brRow.value)) : null;
    const dRow = rows[2].results && rows[2].results[0];
    dataTs = dRow && dRow.t ? Number(dRow.t) : null;
  } catch (e) {
    // o banco em si falhou: avisa direto (throttle só em memória)
    if (Date.now() - lastD1AlertMem > THROTTLE_MS) {
      lastD1AlertMem = Date.now();
      await discord(env, `**🚨 ${appName(env)} — watchdog sem acesso ao D1**\nErro lendo o banco: ${String(e && e.message || e)}. Coleta/análise provavelmente também falhando.`);
    }
    return 'd1-error';
  }
  const colStale = beat ? Math.round((Date.now() - beat) / 60000) : null;
  const brainStale = brainTs ? Math.round((Date.now() - brainTs) / 60000) : null;
  const dataStale = dataTs ? Math.round((Date.now() - dataTs) / 60000) : null;
  const r1 = await checkOne(env, 'col', colStale, STALE_COLLECT_MIN, beat);
  // "coleta cega" só faz sentido com o coletor VIVO: se o batimento também
  // parou, o alerta 1 já cobre e dois alertas para o mesmo apagão só poluem
  const colAlive = colStale != null && colStale <= STALE_COLLECT_MIN;
  const r2 = colAlive && dataTs
    ? await checkOne(env, 'data', dataStale, STALE_DATA_MIN, dataTs)
    : 'data:skip';
  const r3 = await checkOne(env, 'brain', brainStale, STALE_BRAIN_MIN, brainTs);
  return `${r1} ${r2} ${r3}`;
}

export default {
  async scheduled(controller, env, ctx) {
    try {
      const result = await watchdog(env);
      console.log(JSON.stringify({ src: 'watchdog', result }));
    } catch (e) {
      console.log(JSON.stringify({ src: 'watchdog', error: String(e && e.message || e) }));
    }
  },
  async fetch() {
    return new Response('worker vigia: vigia da coleta/análise (cron 10 min).', { status: 200 });
  },
};
