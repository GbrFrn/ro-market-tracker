// Market Tracker — Worker (Cloudflare): portão de senha + cron + APIs + dashboard.
// Com assets.run_worker_first, TODA requisição passa por aqui: sem sessão (ou
// token), qualquer rota devolve a página de login; autenticado, os estáticos
// saem do binding ASSETS e as /api/* dos handlers abaixo.
// Segredo: DASH_TOKEN (wrangler secret put). Sem ele definido, tudo fica aberto.
import E from '../../lib/engine.js';
import { kvGet, kvGetRawText, kvSetStmt, insertNewsStmt, queryHistorySlim, queryHistoryRawJson, queryNewsRawJson, querySales, salesTotals, findSaleByJsonId, updateSaleStmt } from './store.mjs';
import { parseCfg, makeFormatters, makeHourOf } from './common.mjs';
import { collectSnapshot } from './collect.mjs';

// Este worker NÃO tem mais cron: desde a separação em workers (pós-apagões de
// CPU de 15-16/08/2026), a coleta mora no worker de coleta (*/2), a análise no
// worker de análise (1-59/2) e a vigilância no worker vigia (10 min) — cada um com o
// próprio orçamento de 10ms de CPU do plano free e o próprio isolate. Aqui
// ficam só o portão de senha, o dashboard e as APIs.

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8' },
});

const enc = new TextEncoder();
// Nome do cookie e rótulo da sessão são genéricos de propósito: o repositório
// não sabe (nem precisa saber) que produto você monitora.
const COOKIE = 'mt_auth';
const SESSION_TAG = 'mt-session-v1';
function safeEqual(a, b) {
  const ab = enc.encode(a), bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  return crypto.subtle.timingSafeEqual(ab, bb);
}

// valor de sessão = HMAC(DASH_TOKEN, rótulo fixo): derivado do segredo, nunca o
// segredo em si no cookie; trocar o DASH_TOKEN invalida todas as sessões.
async function sessionValue(env) {
  const key = await crypto.subtle.importKey('raw', enc.encode(env.DASH_TOKEN), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(SESSION_TAG));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function getCookie(req, name) {
  const raw = req.headers.get('Cookie') || '';
  for (const part of raw.split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1);
  }
  return null;
}

async function isAuthed(req, url, env) {
  if (!env.DASH_TOKEN) return true;
  // 1) cookie de sessão (navegador)
  const cookie = getCookie(req, COOKIE);
  if (cookie && safeEqual(cookie, await sessionValue(env))) return true;
  // 2) token direto (curl/LLMs): ?token= ou Authorization: Bearer
  const given = url.searchParams.get('token') || (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  return given ? safeEqual(given, env.DASH_TOKEN) : false;
}

// A tela de login é o ÚNICO HTML do worker: nome e item vêm do config.
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function loginPage(err, ident) {
  return new Response(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>${esc(ident.name)} · acesso</title><link rel="icon" type="image/svg+xml" href="/icon.svg"/>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0d0d0d;color:#c3c2b7;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;color-scheme:dark}
.card{background:#1a1a19;border:1px solid rgba(255,255,255,.10);border-radius:10px;padding:32px 36px;text-align:center;width:min(90vw,340px)}
.card img{width:44px;height:44px;image-rendering:pixelated}
h1{font-size:16px;margin:12px 0 2px;color:#fff;font-weight:650}p{color:#898781;font-size:12.5px;margin:0 0 18px}
input{width:100%;box-sizing:border-box;background:#131312;border:1px solid rgba(255,255,255,.10);border-radius:8px;color:#fff;padding:11px 12px;font-size:14px;margin-bottom:10px}
input:focus{outline:none;border-color:#3987e5}
button{width:100%;background:#fff;color:#0d0d0d;border:0;border-radius:8px;padding:11px;font-size:14px;font-weight:650;cursor:pointer}
.err{color:#d03b3b;font-size:12px;margin:0 0 12px}</style></head>
<body><form class="card" method="POST" action="/auth">
<img src="/icon.svg" alt=""/><h1>${esc(ident.name)}</h1><p>${esc(ident.item)} · acesso restrito</p>
${err ? '<p class="err">Senha incorreta.</p>' : ''}
<input type="password" name="password" placeholder="senha" autofocus autocomplete="current-password"/>
<button type="submit">Entrar</button></form></body></html>`, {
    status: err ? 401 : 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);

    // pré-auth: ícone (usado pela própria tela de login) e o POST de login
    if (url.pathname === '/icon.svg') return env.ASSETS.fetch(req);
    if (url.pathname === '/auth' && req.method === 'POST' && env.DASH_TOKEN) {
      let pass = '';
      try { pass = String((await req.formData()).get('password') || ''); } catch {}
      if (pass && safeEqual(pass, env.DASH_TOKEN)) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: '/',
            'Set-Cookie': `${COOKIE}=${await sessionValue(env)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000`,
          },
        });
      }
      return loginPage(true, E.appIdentity(parseCfg(env)));
    }
    if (url.pathname === '/sair') {
      return new Response(null, {
        status: 302,
        headers: { Location: '/', 'Set-Cookie': `${COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0` },
      });
    }

    if (!(await isAuthed(req, url, env))) {
      if (url.pathname.startsWith('/api/')) return json({ error: 'unauthorized' }, 401);
      return loginPage(false, E.appIdentity(parseCfg(env)));
    }

    // autenticado: estáticos via ASSETS; APIs abaixo
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    const cfg = parseCfg(env);

    try {
      if (url.pathname === '/api/state') {
        // repassa o blob cru: zero parse+stringify no endpoint mais chamado.
        // EXCETO restockMode: a verdade mora na chave própria (o blob só
        // atualiza no ciclo, até 2 min depois) — sem esta emenda, o toggle do
        // botão parecia morto: o clique gravava e a tela relia o valor velho.
        // Emenda TEXTUAL no fim do JSON: duplicata posterior vence no parse.
        let raw = await kvGetRawText(env.DB, 'state');
        if (raw) {
          const mode = await kvGet(env.DB, 'restockMode', null);
          if (mode) raw = raw.slice(0, -1) + ',"restockMode":' + JSON.stringify(mode) + '}';
          // heartbeat AO VIVO do coletor (o state é escrito pelo brain, até
          // ~2 min atrás): o dashboard mostra a frescura REAL da coleta
          const beat = await kvGet(env.DB, 'beat', null);
          if (beat) raw = raw.slice(0, -1) + ',"beatT":' + Number(beat) + '}';
        }
        return new Response(raw || '{"updatedAt":null,"servers":{}}', { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
      }
      if (url.pathname === '/api/history') {
        const server = url.searchParams.get('server') || cfg.servers[0];
        const side = url.searchParams.get('side') || cfg.primarySide;
        const hoursRaw = parseFloat(url.searchParams.get('hours') || '48');
        const hours = Number.isFinite(hoursRaw) && hoursRaw > 0 ? hoursRaw : 48;
        // ?since=<t da última linha que o cliente tem> → só linhas novas (o
        // dashboard poll a cada 30s; sem isso ele relia a janela inteira do
        // D1 a cada poll). Sempre limitado pela janela `hours`.
        const sinceRaw = parseFloat(url.searchParams.get('since') || '');
        const fromMs = Math.max(Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw + 1 : 0, Date.now() - hours * 3600e3);
        // texto JSON montado por concatenação — zero parse/stringify no worker
        const body = await queryHistoryRawJson(env.DB, server, side, fromMs);
        return new Response(body, { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
      }
      if (url.pathname === '/api/news') {
        const cat = url.searchParams.get('category');
        const limRaw = parseInt(url.searchParams.get('limit') || '100', 10);
        const lim = Number.isFinite(limRaw) && limRaw > 0 ? Math.min(limRaw, 200) : 100;
        return new Response(await queryNewsRawJson(env.DB, cat, lim), { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
      }
      if (url.pathname === '/api/briefing') {
        const state = await kvGet(env.DB, 'state', { updatedAt: null, servers: {} });
        // tabela do briefing mostra 20 vendas; totais de vida inteira vêm de
        // SUM no D1 (sales nunca rotaciona — parsear tudo cresceria p/ sempre)
        const salesAll = await querySales(env.DB, 50);
        const totals = await salesTotals(env.DB);
        const { locT, locDT } = makeFormatters(cfg);
        // horários de pico: reusa o cache do brain (≤30 min, chave rates:<s> —
        // era state._ratesCache até a v1.8.4; a leitura aqui ficou para trás e
        // caía SEMPRE no caminho caro); fallback: 1 leitura 7d
        const hourOf = makeHourOf(cfg);
        const volHours = {};
        for (const s of cfg.servers) {
          const cached = (await kvGet(env.DB, 'rates:' + s, {})).VENDA;
          volHours[s] = cached && cached.volHours
            ? cached.volHours
            : E.volumeByHour(await queryHistorySlim(env.DB, s, 'VENDA', Date.now() - 7 * 864e5), hourOf);
        }
        const md = E.buildBriefing({
          state,
          cfg: {
            itemName: cfg.itemName, itemId: cfg.itemId, shopNameMatch: cfg.shopNameMatch,
            servers: cfg.servers, farmPerHour: cfg.farmPerHour,
            dataMapNote: [
              '- Runtime de NUVEM (Cloudflare Worker + D1). Tabelas: `history`, `events`, `news`, `sales` (append-only; sales nunca rotaciona) e `kv` (`state`, `intel:s:<vendedor>`, `rates:<servidor>` com as medições de vazão, `flow:<servidor>` com chegadas/vida das listagens, `volHours:<servidor>`, `cooldowns`).',
              '- O runtime local (pasta do projeto) mantém os mesmos dados em `data/*.jsonl|json` — os dois usam o MESMO lib/engine.js.',
              '- Acesso autenticado: envie `Authorization: Bearer <senha>` ou `?token=<senha>`.',
            ].join('\n'),
          },
          cooldowns: (state.collector && state.collector.cooldowns) || [],
          salesAll, salesTotals: totals, locT, locDT, volHours,
        });
        return new Response(md, { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } });
      }
      // desfecho do sumiço total confirmado pelo dono (venda × recriação ×
      // renovação). Corrige a linha em `sales` e o blob `state`; o blob pode
      // perder a corrida com um cron concorrente (raro e inofensivo — a tabela
      // é a fonte da verdade do briefing e some do pendente no ciclo seguinte).
      if (url.pathname === '/api/sales/confirm' && req.method === 'POST') {
        let bodyIn = {};
        try { bodyIn = await req.json(); } catch {}
        const { id, outcome, units } = bodyIn || {};
        if (!id || !/^[a-z0-9-]+$/.test(String(id)) || !E.SALE_OUTCOMES.includes(outcome)) return json({ error: 'esperado {id, outcome: vendeu|recriei|renovei, units?}' }, 400);
        const found = await findSaleByJsonId(env.DB, String(id));
        if (!found || !found.rec.pending) return json({ error: 'evento pendente não encontrado (já confirmado?)' }, 404);
        const rec = E.resolveSaleOutcome(found.rec, outcome, units);
        const state = await kvGet(env.DB, 'state', { updatedAt: null, servers: {} });
        const i = (state.salesLog || []).findIndex((s) => s.id === rec.id);
        if (i >= 0) state.salesLog[i] = rec;
        const item = { t: Date.now(), category: 'venda', level: outcome === 'vendeu' ? 'good' : 'info', text: `${rec.server}/${rec.side}: ${rec.text}` };
        state.newsFeed = state.newsFeed || []; state.newsFeed.unshift(item); if (state.newsFeed.length > 60) state.newsFeed.length = 60;
        const batch = [updateSaleStmt(env.DB, found.rid, rec), insertNewsStmt(env.DB, item), kvSetStmt(env.DB, 'state', state)];
        // confirmação muda sold7 ⇒ vence o cache lento do lado (chave própria
        // rates:<server> desde v1.8.4; o brain recalcula no próximo tick)
        const ratesStore = await kvGet(env.DB, 'rates:' + rec.server, null);
        if (ratesStore && ratesStore[rec.side]) { ratesStore[rec.side].at = 0; batch.push(kvSetStmt(env.DB, 'rates:' + rec.server, ratesStore)); }
        await env.DB.batch(batch);
        return json(rec);
      }
      // modo "repondo estoque": pausa as métricas PRÓPRIAS mantendo a coleta
      // de mercado. Chave kv própria (fonte da verdade p/ o ciclo) + notícia.
      if (url.pathname === '/api/restock-mode' && req.method === 'POST') {
        let on = null;
        try { on = !!(await req.json()).on; } catch { return json({ error: 'esperado {on: true|false}' }, 400); }
        const cur = await kvGet(env.DB, 'restockMode', null);
        if (!!(cur && cur.on) === on) return json({ ok: true, unchanged: true, restockMode: cur });
        const mode = on ? { on: true, since: Date.now() } : { on: false, endedAt: Date.now(), since: cur ? cur.since : null };
        const item = {
          t: Date.now(), category: 'acao', level: 'info',
          text: on
            ? '📦 Modo repondo estoque ATIVADO — vendas, deltas de posição, undercut, medições e recomendações seus estão pausados; mercado e concorrentes seguem coletados.'
            : `📦 Modo repondo estoque DESATIVADO${cur && cur.since ? ` (durou ${Math.round((Date.now() - cur.since) / 60000)} min)` : ''} — métricas retomam no próximo ciclo com linha de base nova (a diferença de estoque da reposição não vira venda).`,
        };
        await env.DB.batch([kvSetStmt(env.DB, 'restockMode', mode), insertNewsStmt(env.DB, item)]);
        return json({ ok: true, restockMode: mode });
      }
      if (url.pathname === '/api/refresh') {
        // dispara uma coleta imediata da fatia VENDA (frente do livro — o que
        // se quer ver fresco; um fetch cabe nos 10ms de CPU desta invocação, o
        // ciclo completo não). Agregado/mercado tem fatia própria no cron
        // (≤4 min). A análise (state/alertas) vem no próximo minuto ímpar.
        ctx.waitUntil(collectSnapshot(env, { slice: 'VENDA' }).catch((e) => console.log(JSON.stringify({ src: 'refresh', error: String(e && e.message || e) }))));
        // sincroniza o webhook do Discord (secret DESTE worker) para o kv:
        // worker de análise/worker vigia leem env→kv (env vence se o secret existir
        // lá). O segredo nunca sai por HTTP; rotação = secret put aqui + refresh.
        if (env.DISCORD_WEBHOOK) ctx.waitUntil(env.DB.batch([kvSetStmt(env.DB, 'config:discordWebhook', env.DISCORD_WEBHOOK)]).catch(() => {}));
        return json({ ok: true, note: 'coleta disparada; análise no próximo minuto ímpar' }, 202);
      }
      return json({ error: 'rota desconhecida' }, 404);
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 500);
    }
  },
};
