'use strict';
const $ = (s) => document.querySelector(s);
const fmtZ = (n) => (n == null ? '—' : Number(n).toLocaleString('pt-BR') + 'z');
const fmtN = (n) => (n == null ? '—' : Number(n).toLocaleString('pt-BR'));
const fmtZBig = (n) => { // 23.040.000 -> "23,04M z"
  if (n == null) return '—';
  const a = Math.abs(n);
  if (a >= 1e9) return (n / 1e9).toLocaleString('pt-BR', { maximumFractionDigits: 2 }) + 'B z';
  if (a >= 1e6) return (n / 1e6).toLocaleString('pt-BR', { maximumFractionDigits: 2 }) + 'M z';
  if (a >= 1e4) return (n / 1e3).toLocaleString('pt-BR', { maximumFractionDigits: 0 }) + 'k z';
  return Number(n).toLocaleString('pt-BR') + 'z';
};
const fmtK = (n) => { // rótulo curto de eixo
  const a = Math.abs(n);
  if (a >= 1e6) return (n / 1e6).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + 'M';
  if (a >= 1e3) return (n / 1e3).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + 'k';
  return String(Math.round(n));
};
const hhmm = (t) => new Date(t).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
const SIDE_LABEL = { VENDA: 'VENDA', COMPRA: 'COMPRA' };
function fmtDur(d) {
  if (d == null) return '—';
  if (d < 1 / 24) return '<1h';
  if (d < 1) return Math.round(d * 24) + 'h';
  if (d < 10) return d.toFixed(1) + 'd';
  return Math.round(d) + 'd';
}
function escapeHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

// tokens dos gráficos (mesma paleta validada do styles.css)
const CH = { grid: '#2c2c2a', axis: '#383835', mut: '#898781', cross: 'rgba(255,255,255,.30)', surface: '#1a1a19' };
const STATUS = { good: '#0ca30c', warn: '#fab219', serious: '#ec835a', crit: '#d03b3b' };

let STATE = null;
let sel = { server: null, side: null };

// Preferências do navegador ficam sob um prefixo único. `ls()` migra o que
// existia sob o prefixo antigo uma vez, para ninguém perder ajuste ao atualizar.
const LS = 'mt:';
const lsGet = (k) => {
  const v = localStorage.getItem(LS + k);
  if (v !== null) return v;
  const old = null;
  if (old !== null) localStorage.setItem(LS + k, old);
  return old;
};
const lsSet = (k, v) => localStorage.setItem(LS + k, String(v));
// no deploy em nuvem com DASH_TOKEN: localStorage.setItem('mt:token', '...')
const API_TOKEN = lsGet('token');
const api = (p) => fetch(API_TOKEN ? p + (p.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(API_TOKEN) : p);

async function getState() {
  try {
    STATE = await (await api('/api/state')).json();
    if (!STATE.servers || !Object.keys(STATE.servers).length) { $('#foot').innerHTML = '<span class="err">Aguardando primeira coleta… (o backend busca a cada ~90s; clique em Atualizar para forçar)</span>'; return; }
    if (!sel.server || !STATE.servers[sel.server]) sel.server = Object.keys(STATE.servers)[0];
    if (!sel.side) sel.side = pickSide();
    initFarmInputs();
    render();
    maybeNotifyBrowser();
  } catch (e) { $('#foot').innerHTML = '<span class="err">Backend offline. Rode: node server.js</span>'; }
}

function pickSide() {
  const srv = STATE.servers[sel.server] || {};
  return srv.VENDA ? 'VENDA' : (STATE.primarySide || 'VENDA');
}

function segButtons(el, values, current, onPick, label) {
  el.innerHTML = '';
  for (const v of values) {
    const b = document.createElement('button');
    b.textContent = label ? label(v) : v;
    if (v === current) b.className = 'active';
    b.onclick = () => onPick(v);
    el.appendChild(b);
  }
}

function render() {
  segButtons($('#serverSeg'), Object.keys(STATE.servers), sel.server, (v) => { sel.server = v; sel.side = pickSide(); render(); refreshHist(); });

  // marca e ticker vêm do config (via /api/state): trocar de item renomeia a
  // interface inteira sem tocar em HTML
  const appName = STATE.appName || 'Market Tracker';
  $('#ticker').innerHTML = `${escapeHtml(STATE.ticker || '—')}${STATE.itemId != null ? ` <span class="muted">/ ${escapeHtml(String(STATE.itemId))}</span>` : ''}`;
  $('#itemName').textContent = STATE.itemName + ' · lojas: ' + STATE.shopNameMatch;
  if (document.title !== `${appName} · ${STATE.itemName}`) document.title = `${appName} · ${STATE.itemName}`;
  // beatT = heartbeat AO VIVO do coletor (emendado no /api/state); updatedAt é
  // a última ANÁLISE (brain, até ~2 min atrás por design — workers separados)
  const beatMs = STATE.beatT || (STATE.updatedAt ? Date.parse(STATE.updatedAt) : null);
  const upEl = $('#updatedAt');
  upEl.textContent = beatMs ? new Date(beatMs).toLocaleString('pt-BR') : '—';
  upEl.title = 'análise: ' + (STATE.updatedAt ? new Date(STATE.updatedAt).toLocaleString('pt-BR') : '—');
  upEl.style.color = beatMs && Date.now() - beatMs > 6 * 60000 ? '#d03b3b' : '';

  const srv = STATE.servers[sel.server] || {};
  const data = srv[sel.side];
  renderStatus(data);
  renderKpis(srv, data, srv.market);
  renderFarm(srv, data);
  renderAdvice(data);
  renderInsights(data);
  renderSales();
  renderLadder(data);
  renderBook(srv, data);
  renderCompetitors(srv);
  renderNews();
  renderVolChart();
}

// ---------- feed de eventos ----------
const NEWS_CATS = [
  { key: '', label: 'todos' },
  { key: 'acao', label: 'ações' },
  { key: 'venda', label: 'vendas' },
  { key: 'concorrente', label: 'concorrentes' },
  { key: 'mercado', label: 'mercado' },
  { key: 'coleta', label: 'coleta' },
];
let newsCat = lsGet('newsCat') || '';
function renderNewsCtl() {
  const el = $('#newsCtl'); if (!el) return;
  el.innerHTML = '';
  for (const c of NEWS_CATS) {
    const b = document.createElement('button');
    b.className = 'chip range' + (newsCat === c.key ? ' on' : '');
    b.textContent = c.label;
    b.onclick = () => { newsCat = c.key; lsSet('newsCat', newsCat); renderNewsCtl(); renderNews(); };
    el.appendChild(b);
  }
}
function renderNews() {
  const el = $('#newsFeed'); if (!el) return;
  const items = (STATE.newsFeed || []).filter((n) => !newsCat || n.category === newsCat).slice(0, 40);
  if (!items.length) { el.innerHTML = '<div class="empty">Sem eventos ' + (newsCat ? 'nesta categoria ' : '') + 'ainda — o feed cresce a cada acontecimento.</div>'; return; }
  el.innerHTML = items.map((n) => `
    <div class="newsRow">
      <span class="when num">${new Date(n.t).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</span>
      <span class="g ${n.level}" aria-hidden="true"></span>
      <span class="cat">${escapeHtml(n.category)}</span>
      <span class="txt">${escapeHtml(n.text)}</span>
    </div>`).join('');
}

// ---------- concorrentes (memória de longo prazo) ----------
const BADGE_TIP = {
  'farmer recorrente': 'Repôs estoque ≥2× e vendeu volume relevante nos últimos 7 dias — concorrente de longo prazo fazendo o mesmo farm',
  'repõe estoque': 'Já repôs estoque ≥2× (farm ativo), volume ainda baixo',
  'corta seu preço': 'Reprecificou de acima para abaixo do SEU preço ≥2× nos últimos 7 dias — reage ao seu posicionamento AGORA',
  'reage a você': 'Cortou o preço em ≤30 min depois de VOCÊ reprecificar — vigilante do livro; a latência mediana aparece no selo',
  'baixando preço': 'O preço dele caiu ≥5% nos últimos 7 dias — pressão de baixa em curso',
  'lidera a fila': 'Foi a frente do livro em ≥5 leituras nos últimos 7 dias',
  'pontual': 'Poucas aparições até agora — sem padrão',
};
function renderCompetitors(srv) {
  const el = $('#compTable'); if (!el) return;
  $('#compTitle').textContent = 'Concorrentes · VENDA · ' + sel.server;
  const comps = srv.competitors || [];
  const nAtivos = comps.filter((c) => c.active).length;
  $('#compMeta').textContent = comps.length ? `${comps.length} vendedores · ${nAtivos} ativos` : '';
  if (!comps.length) { el.innerHTML = ''; $('#compMeta').textContent = 'mapeando — cresce a cada ciclo'; return; }
  const fmtAgo = (t) => {
    const h = (Date.now() - t) / 3600e3;
    return h < 1 ? Math.round(h * 60) + 'min' : h < 48 ? h.toFixed(1) + 'h' : Math.round(h / 24) + 'd';
  };
  const rows = comps.map((c) => {
    const badges = c.badges.map((b) => {
      const extra = b === 'reage a você' && c.reactMedianMin != null ? ` ~${c.reactMedianMin}min` : '';
      return `<span class="badgechip${b === 'farmer recorrente' || b === 'reage a você' ? ' hot' : ''}" title="${escapeHtml(BADGE_TIP[b] || '')}">${escapeHtml(b + extra)}</span>`;
    }).join('') + (c.family ? `<span class="badgechip fam" title="A loja ${escapeHtml(c.store)} aparece com ${c.family.chars} personagens diferentes — provável MESMO jogador (juntos ${fmtN(c.family.sold7)} un. em 7d). Trate como UM concorrente.">⚑ ${c.family.chars} chars</span>` : '');
    let status, statusCls = '';
    if (c.active) { status = `ativo · ${fmtZ(c.lastPrice)} × ${fmtN(c.lastQty)}`; }
    else if (c.pendingKind === 'vendeu') { status = `sumiu há ${fmtAgo(c.missingSince || c.lastSeen)} — provavelmente vendeu tudo`; statusCls = 'up'; }
    else if (c.pendingKind === 'fechou') { status = `sumiu há ${fmtAgo(c.missingSince || c.lastSeen)} — fechou a loja (provado pelo volume)`; statusCls = 'muted'; }
    else if (c.pendingKind === 'indeterminado') { status = `sumiu há ${fmtAgo(c.missingSince || c.lastSeen)} — indeterminado`; statusCls = 'muted'; }
    else { status = `sumiu há ${fmtAgo(c.missingSince || c.lastSeen)} — aguardando (2h) p/ classificar`; statusCls = 'muted'; }
    const trend = c.priceTrend7 != null ? ` · preço 7d ${c.priceTrend7 >= 0 ? '+' : ''}${Math.round(c.priceTrend7 * 100)}%${c.avgPrice7 != null ? ` (médio ${fmtZ(c.avgPrice7)})` : ''}` : '';
    const tip = `Visto pela 1ª vez ${new Date(c.firstSeen).toLocaleString('pt-BR')} · ${c.cyclesSeen} leituras · liderou a fila ${c.ledCycles}× (vida toda) · cortou seu preço ${c.undercuts}× (vida toda) · relistou ${fmtN(c.relists || 0)}× (fechou/reabriu, sem estoque novo) · vendidos desde o início: ${fmtN(c.estSold)} un.${trend}`;
    return `<tr title="${escapeHtml(tip)}">
      <td>${idsw(c.colorSlot != null ? COMP_COLORS[c.colorSlot % COMP_COLORS.length] : null)}${escapeHtml(c.store)}${c.seller ? `<span class="muted"> · ${escapeHtml(c.seller)}</span>` : ''}</td>
      <td class="badges">${badges || '<span class="muted">—</span>'}</td>
      <td class="${statusCls}">${status}</td>
      <td>${fmtN(c.sold7)}</td>
      <td>${fmtZBig(c.gross7 || 0)}</td>
      <td>${fmtN(c.restocks)}</td>
    </tr>`;
  }).join('');
  el.innerHTML = `<thead><tr>
    <th title="Nome de loja mais usado · personagem vendedor">Loja · Vendedor</th>
    <th title="Classificação por regras explícitas em janela de 7 dias — passe o cursor em cada selo">Perfil</th>
    <th title="No livro agora, ou análise do sumiço (conciliada com o volume do servidor)">Status</th>
    <th title="Unidades vendidas estimadas nos últimos 7 dias">Vendidos 7d</th>
    <th title="Faturamento estimado dele nos últimos 7 dias (un. × preço em cada venda observada)">Giro 7d</th>
    <th title="Vezes que repôs estoque ou relistou após sumir">Reposições</th>
  </tr></thead><tbody>${rows}</tbody>`;
}

// ---------- status da coleta (429/cooldown + fonte do livro) ----------
function renderStatus(data) {
  const el = $('#statusBar');
  const cds = (STATE.collector && STATE.collector.cooldowns) || [];
  const parts = [];
  for (const c of cds) {
    const until = hhmm(c.until);
    if (c.key.includes('gnjoylatam') && c.key.includes('trading')) parts.push(`site oficial limitando o LIVRO (429) — pausado até ${until}`);
    else if (c.key.includes('gnjoylatam')) parts.push(`site oficial limitando preço/série (429) — pausado até ${until}`);
    else if (c.key.includes('paramercado')) parts.push(`Paramercado limitando (429) — pausado até ${until}`);
    else parts.push(`${c.key} em cooldown até ${until}`);
  }
  if (data && data.source === 'paramercado') parts.push(`livro via Paramercado (snapshot ${data.dataTs ? hhmm(data.dataTs) : '—'}; atraso típico 20–30 min)`);
  const rm = STATE.restockMode;
  if (rm && rm.on) parts.unshift(`📦 MODO REPONDO ESTOQUE desde ${hhmm(rm.since)} — suas métricas estão pausadas (vendas, alertas, medições); o mercado segue sendo coletado. Encerre no botão 📦 quando terminar.`);
  el.hidden = !parts.length;
  el.textContent = parts.join('  ·  ');
  const dot = document.querySelector('.dot');
  if (dot) dot.classList.toggle('degraded', cds.length > 0);
  syncRestockBtn();
}

// ---------- modo repondo estoque ----------
const apiPost = (p, body) => fetch(API_TOKEN ? p + '?token=' + encodeURIComponent(API_TOKEN) : p, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
});
function syncRestockBtn() {
  const b = $('#restockBtn'); if (!b) return;
  const on = !!(STATE && STATE.restockMode && STATE.restockMode.on);
  b.classList.toggle('restocking', on);
  b.textContent = on ? '📦 Repondo…' : '📦 Repor';
  b.title = on
    ? 'MODO REPONDO ESTOQUE ATIVO — clique para encerrar e retomar suas métricas (baseline novo, a reposição não vira venda)'
    : 'Vai fechar a loja para repor estoque? Ative para pausar suas métricas (vendas/alertas/medições) sem parar a coleta do mercado';
}
async function toggleRestock() {
  const b = $('#restockBtn'); if (!b || b.disabled) return;
  const on = !!(STATE && STATE.restockMode && STATE.restockMode.on);
  b.disabled = true; b.textContent = '📦 …';
  try {
    const r = await apiPost('/api/restock-mode', { on: !on });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    if (j && j.restockMode !== undefined) STATE.restockMode = j.restockMode;
  } catch (e) {
    // erro VISÍVEL — falha silenciosa fez o botão parecer morto uma vez; nunca mais
    b.textContent = '📦 erro'; b.disabled = false;
    b.title = 'Falha ao alternar: ' + e.message + ' — recarregue (Ctrl+F5) e tente de novo';
    return;
  }
  b.disabled = false;
  // feedback IMEDIATO com a resposta do servidor — sem esperar ciclo nem poll
  renderStatus((STATE.servers && STATE.servers[sel.server] || {})[sel.side]);
  getState();
}
// delegação no documento: sobrevive a qualquer mistura de HTML/JS em cache
document.addEventListener('click', (e) => {
  if (e.target && e.target.closest && e.target.closest('#restockBtn')) toggleRestock();
});

// ---------- KPIs ----------
const BASIS_LABEL = { config: 'config', modal: 'média 7d real', observado: 'Δvolume' };
function kpi(k, v, d, cls, tip) {
  return `<div class="kpi"${tip ? ` title="${escapeHtml(tip)}"` : ''}><div class="k">${k}</div><div class="v num">${v}</div>${d ? `<div class="d ${cls || 'flat'}">${d}</div>` : ''}</div>`;
}

// KPI de escoamento: o número vem da vazão MEDIDA por profundidade de fila
// (não do teto do mercado), e o subtítulo diz em cima de que evidência ele está.
function kpiEscoar(you, slowDays) {
  const ri = you.rateInfo || {};
  const q = ri.queue, ar = ri.arrivals && ri.arrivals.ahead;
  const qty = fmtN(you.qtyTotal != null ? you.qtyTotal : you.qty);
  const vitr = (you.vitrines || 1) > 1 ? ` em ${you.vitrines} vitrines` : '';
  const val = you.clearNever ? `>${ri.horizonDays || 30}d` : fmtDur(you.daysToClearMine);
  const sub = ri.basis === 'medido'
    ? `${qty} un.${vitr} · ~${fmtN(Math.round(ri.perDayNow != null ? ri.perDayNow : ri.perDay))} un./dia na fila de agora`
    : `${qty} un.${vitr} · teto do mercado (calibrando a sua vazão)`;
  const tip = ri.basis === 'medido'
    ? [
      `Vazão MEDIDA na sua loja: ${ri.coverageH}h observadas, ${fmtN(ri.units)} un. vendidas.`,
      `Por profundidade da fila: ${(ri.bands || []).filter((b) => b.hours > 0).map((b) => `${b.lo}${b.hi == null ? '+' : '-' + b.hi} un. à frente → ${b.perDay != null ? fmtN(b.perDay) + ' un./dia' : 's/ amostra'} (${b.hours}h)`).join('; ')}.`,
      ri.duty != null ? `Liderou ${(ri.duty * 100).toFixed(ri.duty >= 0.1 ? 0 : 1)}% do tempo observado (corrida típica: ${ri.meanLeadMin} min liderando, ${ri.meanBlockMin} min atrás da fila).` : '',
      ri.dutyNow != null ? `A projeção usa a liderança de AGORA (${(ri.dutyNow * 100).toFixed(ri.dutyNow >= 0.1 ? 0 : 1)}%, pelo fluxo de chegadas neste preço): a vazão por faixa é estável, quem muda de um dia para o outro é quanto você fica na frente. Vazão de regime resultante: ~${fmtN(ri.perDay)} un./dia${ri.effPerDay ? ` (realizada na janela medida: ${fmtN(ri.effPerDay)} un./dia)` : ''}.` : '',
      q ? `Fila (${q.windowH}h): dreno ${fmtN(q.drainPerDay)} × chegadas ${fmtN(q.influxPerDay)} un./dia ⇒ saldo ${q.netSignificant ? (q.netPerDay > 0 ? '+' : '') + fmtN(q.netPerDay) + ' un./dia' : '≈0 (dentro do ruído)'}; fila típica ${fmtN(q.meanQueue)} un.` : '',
      ar ? `Chegam ~${ar.perHour.toFixed(ar.perHour < 1 ? 2 : 1)} lojas/h na sua frente com ~${fmtN(ar.meanUnits)} un., sumindo em ~${Math.round(ar.lifeMin)} min.` : '',
      'A conta integra a vazão da faixa enquanto a fila anda e depois usa a vazão de regime. Sem farm.',
    ].filter(Boolean).join(' ')
    : 'Ainda sem cobertura para medir a SUA vazão (precisa de ~6h com a loja listada e vendas registradas): número no ritmo do mercado inteiro, que é um teto otimista. Fica factual sozinho conforme a coleta acumula.';
  return kpi('Dias p/ escoar', val, sub, you.clearNever || you.daysToClearMine > slowDays ? 'warn' : 'up', tip);
}

function renderKpis(srv, data, market) {
  const vendaBest = srv.VENDA && srv.VENDA.best ? srv.VENDA.best.price : null;
  const you = data && data.you;
  const mAvg = market ? market.avg : null, mMin = market ? market.min : null, mMax = market ? market.max : null;
  const mVol = market && market.vol != null ? market.vol : null;
  const rateTxt = srv.dailyRate ? `~${fmtN(Math.round(srv.dailyRate))} un./dia (${BASIS_LABEL[srv.rateBasis] || srv.rateBasis})` : 'calibrando velocidade…';
  const slowDays = STATE.slowDaysThreshold || 7;
  let posV = '—', posD = 'sua loja fora do livro', posCls = 'down';
  if (you) {
    posV = you.rank + 'º · ' + fmtZ(you.price);
    posD = you.unitsAhead === 0 ? 'lidera a fila' : `${fmtN(you.unitsAhead)} un. à frente${you.daysToStart != null ? ` · frente em ~${fmtDur(you.daysToStart)}` : ' · frente não abre'}`;
    posCls = you.unitsAhead === 0 ? 'up' : (you.unitsAhead > 0 ? 'warn' : 'flat');
  }
  const html = [
    kpi('Menor à venda', fmtZ(vendaBest), 'oferta mais barata', 'flat', 'Preço da oferta mais barata do lado VENDA (inclui as suas)'),
    kpi('Preço médio', fmtZ(mAvg), market && market.avgAdjusted ? `ajustada — agregado do site em ${fmtZ(market.avgRaw)} (outlier)` : `praticado ${fmtZ(mMin)}–${fmtZ(mMax)}`, market && market.avgAdjusted ? 'warn' : 'flat', 'Média das transações reais (agregado histórico do site). Min–máx são extremos históricos, não o preço de agora. Quando o agregado descola da mediana dos últimos 7 dias (venda-outlier no site), o tracker exibe a mediana e marca "ajustada"'),
    kpi('Volume', fmtN(mVol), rateTxt, 'flat', 'Volume acumulado do agregado; abaixo, a velocidade diária real e a fonte dela'),
    kpi(`Sua posição (${SIDE_LABEL[sel.side]})`, posV, posD, posCls, 'Rank no livro e unidades de CONCORRENTES que transacionam antes das suas. Empate de preço conta contra você'),
    you ? kpiEscoar(you, slowDays) : '',
  ].join('');
  $('#kpis').innerHTML = html;
}

// ---------- FARM & FATURAMENTO ----------
let farmInit = false;
function initFarmInputs() {
  if (farmInit) return;
  farmInit = true;
  const rate = lsGet('farmRate');
  const hours = lsGet('farmHours');
  $('#farmRate').value = rate != null ? rate : (STATE.farmPerHour || 40);
  $('#farmHours').value = hours != null ? hours : 6;
  for (const id of ['#farmRate', '#farmHours']) {
    $(id).addEventListener('input', () => {
      lsSet('farmRate', $('#farmRate').value);
      lsSet('farmHours', $('#farmHours').value);
      const srv = STATE && STATE.servers[sel.server];
      if (srv) renderFarm(srv, srv[sel.side]);
    });
  }
}

function farmStat(label, value, sub, tip, cls) {
  return `<div class="fstat"${tip ? ` title="${escapeHtml(tip)}"` : ''}><div class="fk">${label}</div><div class="fv num ${cls || ''}">${value}</div>${sub ? `<div class="fd">${sub}</div>` : ''}</div>`;
}

function renderFarm(srv, data) {
  const rate = Math.max(0, parseFloat($('#farmRate').value) || 0);
  const hours = Math.min(24, Math.max(0, parseFloat($('#farmHours').value) || 0));
  const you = data && data.you;
  const market = srv.market;
  const price = you ? you.price : (market ? Math.round(market.avg) : null);
  const mktRate = srv.dailyRate || null;
  $('#farmSrc').textContent = price ? (you ? `no seu preço (${fmtZ(price)})` : `sem loja no livro — usando média (${fmtZ(price)})`) : 'aguardando dados de preço';

  const stats = [];
  const zPerHour = price != null ? rate * price : null;
  const dailyIn = rate * hours;
  stats.push(farmStat('Valor da hora farmada', zPerHour != null ? fmtZBig(zPerHour) : '—', `${fmtN(rate)} un./h × ${fmtZ(price)}`, 'Faturamento bruto que cada hora de farm gera quando essas unidades venderem no preço de referência'));
  stats.push(farmStat('Entrada de farm', `${fmtN(dailyIn)} un./dia`, `${fmtZBig(price != null ? dailyIn * price : null)} /dia em estoque`, 'Unidades novas por dia no ritmo informado (aproximação contínua: un./h × h/dia)'));
  // estoque/receita somam TODAS as suas vitrines (cada uma no próprio preço)
  const myQtyT = you ? (you.qtyTotal != null ? you.qtyTotal : you.qty) : 0;
  const myGross = (data && data.mine && data.mine.length) ? data.mine.reduce((s, r) => s + r.qty * r.price, 0) : (you ? you.qty * you.price : 0);
  if (you) stats.push(farmStat('Estoque atual', `${fmtN(myQtyT)} un.${(you.vitrines || 1) > 1 ? ` (${you.vitrines} vitrines)` : ''}`, fmtZBig(myGross) + ' brutos', 'Suas unidades listadas neste lado (todas as vitrines), cada uma no próprio preço'));

  let verdictHtml = '', modelTxt = '';
  // A vazão que decide sustentabilidade é a SUA (medida), não a do mercado
  // inteiro: o mercado absorver 2.000 un./dia não adianta se as suas saem a 380.
  const ri = (you && you.rateInfo) || {};
  const measured = ri.basis === 'medido' && ri.perDay > 0;
  const myRate = measured ? ri.perDay : mktRate;
  const rateLbl = measured ? `sua vazão medida (~${fmtN(Math.round(myRate))} un./dia)` : `ritmo do mercado (~${fmtN(Math.round(mktRate || 0))} un./dia, ${BASIS_LABEL[srv.rateBasis] || srv.rateBasis})`;
  if (myRate && you) {
    const drain = myRate - dailyIn; // vazão líquida com o farm entrando
    if (drain > 0) {
      const tTotal = myQtyT / drain;
      const unitsTotal = myQtyT + dailyIn * tTotal;
      stats.push(farmStat('Zerar com farm ativo', '~' + fmtDur(tTotal), `vs ${you.clearNever ? 'não escoa' : fmtDur(you.daysToClearMine)} sem farm`, 'Tempo até o estoque chegar a zero vendendo na sua vazão e recebendo o farm ao mesmo tempo', tTotal > (STATE.slowDaysThreshold || 7) ? 'warn' : 'up'));
      stats.push(farmStat('Faturamento ao zerar', fmtZBig(myGross + Math.max(0, unitsTotal - myQtyT) * you.price), `${fmtN(Math.round(unitsTotal))} un. no total`, 'Estoque atual (cada vitrine no próprio preço) + o que o farm adiciona até lá no seu preço atual'));
      verdictHtml = `<div class="ins good"><span class="g good"></span><span>Sustentável: você escoa ~${fmtN(Math.round(myRate))} un./dia (${measured ? 'medido na sua loja' : 'teto do mercado'}) e o farm entrega ${fmtN(dailyIn)} un./dia — o estoque zera em ~${fmtDur(tTotal)} e o faturamento roda a ~${fmtZBig(myRate * you.price)}/dia enquanto suas unidades escoam.</span></div>`;
    } else {
      const growth = dailyIn - myRate;
      verdictHtml = `<div class="ins warn"><span class="g warn"></span><span>Seu farm (${fmtN(dailyIn)} un./dia) entrega mais do que você escoa (~${fmtN(Math.round(myRate))} un./dia${measured ? ', medido na sua loja' : ', teto do mercado'}): o estoque cresce ~${fmtN(Math.round(growth))} un./dia e nunca zera neste preço. Opções: preço mais agressivo (veja a ladder), vender também no outro servidor, ou reduzir horas de farm.</span></div>`;
      stats.push(farmStat('Zerar com farm ativo', 'nunca', `estoque cresce ${fmtN(Math.round(growth))} un./dia`, 'A entrada de farm supera a vazão de saída', 'down'));
    }
    modelTxt = `Modelo: seu estoque sai na ${rateLbl}${measured ? ` — vazão medida por profundidade de fila em ${ri.coverageH}h observadas, recomposta com a liderança de agora${ri.effPerDay ? ` (a realizada na janela foi ${fmtN(ri.effPerDay)} un./dia)` : ''}` : ''}, enquanto o farm entra continuamente. A fila à frente (${fmtN(you.unitsAhead)} un.) entra na conta pela faixa medida${ri.perDayNow != null ? ` (~${fmtN(Math.round(ri.perDayNow))} un./dia na fila de agora)` : ''}. Horas de farm são aproximação contínua.`;
  } else if (!you) {
    verdictHtml = `<div class="ins"><span class="g info"></span><span>Sua loja não está neste lado do livro — mostrando só o potencial do farm no preço médio. Abra a venda para as projeções de escoamento.</span></div>`;
    modelTxt = 'Sem posição no livro não há fila nem projeção de escoamento; os valores acima usam a média praticada como referência.';
  } else {
    verdictHtml = `<div class="ins"><span class="g info"></span><span>Velocidade do mercado ainda calibrando — as projeções de escoamento aparecem no próximo ciclo com série diária.</span></div>`;
  }
  $('#farmStats').innerHTML = stats.join('');
  $('#farmVerdict').innerHTML = verdictHtml;
  $('#farmModel').textContent = modelTxt;
}

// ---------- ação agora (motor de regras do engine) ----------
const ACTION_STYLE = {
  cortar: { cls: 'warn', label: 'CORTAR' },
  ajustar: { cls: 'warn', label: 'AJUSTAR' },
  listar: { cls: 'bad', label: 'LISTAR JÁ' },
  esperar: { cls: 'info', label: 'ESPERAR' },
  manter: { cls: 'good', label: 'MANTER' },
};
function renderAdvice(data) {
  const el = $('#advice'); if (!el) return;
  // fato controlado por VOCÊ vence o blob do ciclo: com o modo repondo ativo,
  // a recomendação do último ciclo (ex.: "liste já") é mascarada NA HORA —
  // o servidor converge no ciclo seguinte, mas a tela não pode mandar você
  // listar enquanto você declarou estar repondo.
  if (STATE.restockMode && STATE.restockMode.on) {
    $('#adviceRule').textContent = 'modo repondo estoque';
    el.innerHTML = `
      <div class="adv esperar">
        <div class="advTop"><span class="advAct esperar">PAUSADO</span></div>
        <div class="advTitle">📦 Repondo estoque — recomendações pausadas até você encerrar no botão 📦.</div>
        <div class="advWhy">Sua saída do livro agora é reposição, não abandono: nada de "liste já" nem alertas de posição. O mercado continua sendo coletado normalmente.</div>
      </div>`;
    return;
  }
  const a = data && data.advice;
  $('#adviceRule').textContent = a ? a.rule : '';
  if (!a) { el.innerHTML = '<div class="empty">O motor de ação cobre o lado VENDA — sem recomendação para este lado.</div>'; return; }
  const st = ACTION_STYLE[a.action] || ACTION_STYLE.esperar;
  const extras = []
    .concat(a.dumpBuy ? [{ level: 'good', text: a.dumpBuy.text }] : [])
    .concat((a.notes || []).map((n) => ({ level: 'info', text: n })))
    .concat(a.tip ? [{ level: 'info', text: a.tip }] : []);
  el.innerHTML = `
    <div class="adv ${st.cls}">
      <div class="advTop">
        <span class="advAct ${st.cls}">${st.label}</span>
        ${a.targetPrice != null ? `<span class="advPrice num">${fmtZ(a.targetPrice)}</span>` : ''}
      </div>
      <div class="advTitle">${escapeHtml(a.title)}</div>
      ${a.detail ? `<div class="advWhy">${escapeHtml(a.detail)}</div>` : ''}
    </div>
    ${extras.map((x) => `<div class="ins ${x.level}"><span class="g ${x.level}"></span><span>${escapeHtml(x.text)}</span></div>`).join('')}`;
}

// ---------- insights / vendas / ladder / livro ----------
function renderInsights(data) {
  if (!data) { $('#insights').innerHTML = '<div class="ins"><span class="g info"></span><span>Sem dados para este lado ainda.</span></div>'; $('#headline').textContent = '—'; return; }
  $('#headline').textContent = data.headline || '—';
  $('#insights').innerHTML = (data.insights || []).map((i) => `<div class="ins ${i.level}"><span class="g ${i.level}"></span><span>${escapeHtml(i.text)}</span></div>`).join('');
}

function renderSales() {
  const logEl = $('#sales'); if (!logEl) return;
  const sales = STATE.salesLog || [];
  $('#salesMeta').textContent = sales.length ? `${sales.length} evento(s)` : '';
  if (!sales.length) { logEl.innerHTML = '<div class="empty">Nenhuma venda detectada ainda — comparo sua quantidade a cada ciclo (~90s; na fonte alternativa, a cada snapshot).</div>'; return; }
  logEl.innerHTML = sales.slice(0, 8).map((s) => `
    <div class="saleRow"><span class="g ${s.pending ? 'warn' : 'good'}"></span><span class="when num">${new Date(s.t).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</span><span>${escapeHtml(s.server)} · ${escapeHtml(s.text)}${s.pending ? `
      <span class="saleActions" data-id="${escapeHtml(s.id || '')}">
        <button data-out="vendeu" title="Foi venda real — conta nos totais (pergunta quantas, para venda parcial antes de fechar)">vendeu</button>
        <button data-out="renovei" title="Fechei e reabri com estoque ADICIONADO — não foi venda">renovei</button>
        <button data-out="recriei" title="Fechei e reabri com o MESMO estoque — não foi venda">recriei</button>
      </span>${s.mktRecon ? `<span class="reconHint" title="Δ do volume total do servidor desde o ciclo anterior ao sumiço — teto do que PODE ter sido venda sua">conciliação: mercado absorveu ${fmtN(s.mktRecon.dv)} un. no período — ${s.mktRecon.dv >= s.units ? 'venda integral plausível' : `no máx. ${fmtN(Math.min(s.mktRecon.dv, s.units))} das suas podem ter vendido`}</span>` : ''}` : ''}</span></div>`).join('');
}

// desfecho do sumiço total: só o dono sabe se foi venda, recriação ou renovação
async function confirmSale(id, outcome) {
  let units;
  if (outcome === 'vendeu') {
    const rec = (STATE.salesLog || []).find((s) => s.id === id);
    const cap = rec && rec.mktRecon && rec.mktRecon.dv < rec.units ? ` — conciliação: no máx. ${rec.mktRecon.dv} podem ter vendido` : '';
    const v = prompt(`Quantas unidades foram realmente VENDIDAS? (Enter = todas${rec ? ` as ${rec.units}` : ''}${cap})`);
    if (v === null) return;
    if (v.trim() !== '') units = parseInt(v, 10);
  }
  try {
    const p = API_TOKEN ? '/api/sales/confirm?token=' + encodeURIComponent(API_TOKEN) : '/api/sales/confirm';
    const r = await fetch(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, outcome, units }) });
    if (!r.ok) alert('Falha ao confirmar: ' + ((await r.json()).error || r.status));
  } catch (e) { alert('Falha ao confirmar: ' + e.message); }
  await getState(); render();
}

function maybeNotifyBrowser() {
  if (!('Notification' in window)) return;
  const newest = (STATE.salesLog || [])[0];
  const last = parseInt(lsGet('lastSaleT') || '0', 10);
  if (newest && newest.t > last) {
    const brand = STATE.appName || 'Market Tracker';
    if (Notification.permission === 'granted' && last > 0) new Notification(newest.pending ? `${brand} · confirme: venda ou fechamento?` : `${brand} · venda detectada`, { body: newest.text });
    lsSet('lastSaleT', String(newest.t));
  }
}

function renderLadder(data) {
  if (!data || !data.ladder || !data.ladder.length) { $('#ladder').innerHTML = ''; return; }
  const rows = data.ladder.map((l) => `<tr><td>${l.tag}</td><td>${fmtZ(l.price)}</td><td>${l.rank}º</td><td>${fmtN(l.unitsAhead)} un.</td>` +
    `<td>${l.duty != null ? Math.round(l.duty * 100) + '%' : '—'}</td>` +
    `<td>${l.perDay != null ? fmtN(l.perDay) + ' un./dia' : '—'}</td>` +
    `<td>${l.clearNever ? '>30d' : (l.daysToClearMine != null ? fmtDur(l.daysToClearMine) : '—')}</td></tr>`).join('');
  $('#ladder').innerHTML = `<thead><tr>
    <th title="Estratégia de preço: liderar a fila, meio-termo, ou vender na média praticada">Estratégia</th>
    <th title="Preço sugerido pela âncora">Preço</th>
    <th title="Posição resultante no livro">Rank</th>
    <th title="Unidades de concorrentes que venderiam antes das suas nesse preço">Fila à frente</th>
    <th title="Fração do tempo em que você estaria na FRENTE nesse preço, pelo fluxo medido de chegadas mais baratas e pela vida delas (Poisson: e^−λ·L)">Lidera ~</th>
    <th title="Vazão estimada nesse preço: lidera uma fração do tempo (vendendo na sua vazão medida de liderança) e passa o resto atrás da fila que se forma ali">Vazão est.</th>
    <th title="Tempo até TODO o seu estoque sair nesse preço, integrando a vazão medida por profundidade de fila">~Escoa tudo</th>
  </tr></thead><tbody>${rows}</tbody>`;
}

// cores de identidade dos concorrentes relevantes (slots atribuídos no engine;
// a cor segue a ENTIDADE, nunca o rank). Pool distinto das séries dos gráficos.
const COMP_COLORS = ['#d55181', '#9085e9', '#e66767', '#008300'];
const normId = (s) => (s || '').normalize('NFD').replace(new RegExp('[\\u0300-\\u036f]', 'g'), '').toUpperCase().trim();
const compKey = (seller, store) => normId(seller) || ('LOJA:' + normId(store));
function compColorMap(srv) {
  const m = new Map();
  for (const c of (srv.competitors || [])) if (c.colorSlot != null) m.set(compKey(c.seller, c.store), COMP_COLORS[c.colorSlot % COMP_COLORS.length]);
  return m;
}
const idsw = (color) => color ? `<span class="idsw" style="background:${color}"></span>` : '';

function renderBook(srv, data) {
  $('#bookTitle').textContent = 'Livro de ofertas · ' + SIDE_LABEL[sel.side] + ' · ' + sel.server;
  if (!data || !data.rows || !data.rows.length) { $('#book').innerHTML = ''; $('#bookMeta').textContent = 'sem ofertas deste lado'; return; }
  const colors = compColorMap(srv);
  const nOffers = data.offerCount != null ? data.offerCount : data.rows.length;
  const src = data.source === 'paramercado' ? ` · fonte Paramercado (snapshot ${data.dataTs ? hhmm(data.dataTs) : '—'})` : '';
  const when = data.fetchedAt ? ' · coleta ' + hhmm(data.fetchedAt) : '';
  $('#bookMeta').textContent = `${nOffers} ofertas · ${fmtN(data.totalUnits)} un.${src}${when}` + (data.truncated ? ' · meio do livro pode faltar (teto do merge)' : '');
  const rows = data.rows.map((r) => `
    <tr class="${r.mine ? 'you' : ''}">
      <td>${r.rank}º</td>
      <td>${r.mine ? '' : idsw(colors.get(compKey(r.seller, r.store)))}${escapeHtml(r.store)}${r.mine ? '<span class="tag-you">VOCÊ</span>' : ''}</td>
      <td>${fmtZ(r.price)}</td>
      <td>${fmtN(r.qty)}</td>
      <td>${fmtN(r.unitsAhead)}</td>
      <td class="muted">${escapeHtml(r.seller || '')}</td>
    </tr>`).join('');
  $('#book').innerHTML = `<thead><tr><th>#</th><th>Loja</th><th>Preço</th><th>Qtd</th><th title="Unidades de TODAS as lojas acima desta linha — inclusive as suas, para lojas abaixo de você">Un. à frente*</th><th>Vendedor</th></tr></thead><tbody>${rows}</tbody>`;
}

// ---------- infraestrutura dos gráficos ----------
const tipEl = document.createElement('div');
tipEl.className = 'charttip'; tipEl.hidden = true;
document.body.appendChild(tipEl);
function showTip(html, cx, cy) {
  tipEl.innerHTML = html; tipEl.hidden = false;
  const r = tipEl.getBoundingClientRect();
  let x = cx + 16, y = cy - r.height - 12;
  if (x + r.width > window.innerWidth - 8) x = cx - r.width - 16;
  if (x < 4) x = 4;
  if (y < 6) y = cy + 18;
  tipEl.style.left = x + 'px'; tipEl.style.top = y + 'px';
}
function hideTip() { tipEl.hidden = true; }
const sw = (color) => `<span class="sw" style="background:${color}"></span>`;

function setupCanvas(cv, H) {
  const ctx = cv.getContext('2d');
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = cv.clientWidth;
  cv.width = W * dpr; cv.height = H * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  return { ctx, W, H };
}
function niceStep(raw) {
  const p = Math.pow(10, Math.floor(Math.log10(raw || 1)));
  const n = raw / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
}
function drawXLabels(ctx, hist, X, minX, maxX, W, H, pad) {
  const spanH = (maxX - minX) / 3600e3;
  const fmtX = (t) => spanH > 50
    ? new Date(t).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }) + ' ' + hhmm(t)
    : hhmm(t);
  ctx.fillStyle = CH.mut;
  const ticks = Math.min(6, hist.length);
  for (let i = 0; i < ticks; i++) {
    const t = minX + (i / (ticks - 1 || 1)) * (maxX - minX);
    const label = fmtX(t);
    const tx = Math.min(W - pad.r - ctx.measureText(label).width, Math.max(pad.l, X(t) - 18));
    ctx.fillText(label, tx, H - 8);
  }
}

// ---------- histórico: DOIS painéis empilhados (preço em cima, fila embaixo) ----------
// Um eixo por painel, X compartilhado, crosshair e tooltip únicos — nada de
// eixo duplo. Cores: paleta categórica validada (ordem fixa de slots).
const SERIES_DEF = [
  { key: 'mAvg', label: 'Preço médio', color: '#3987e5', tip: 'Média praticada a cada coleta (agregado do site; quando um outlier distorce o agregado, vale a mediana 7d — cru em mAvgRaw)' },
  { key: 'bestComp', label: 'Frente do livro', color: '#d95926', tip: 'Melhor preço concorrente (EXCLUINDO suas lojas) — o que você precisa bater' },
  { key: 'yourPrice', label: 'Você', color: '#199e70', tip: 'Seu preço listado' },
  { key: 'yourUnitsAhead', label: 'Fila à sua frente', color: '#c98500', pane: 'q', fill: 'rgba(201,133,0,.14)', fmt: (v) => fmtN(v) + ' un.', tip: 'Unidades de concorrentes vendendo antes das suas (painel de baixo, em un.) — encolhendo = você anda na fila; salto = alguém entrou na sua frente' },
];
const RANGES = [{ h: 6, label: '6h' }, { h: 24, label: '24h' }, { h: 72, label: '3d' }, { h: 168, label: '7d' }];
let chartHours = parseFloat(lsGet('chartHours')) || 72;
let seriesOn = (() => {
  let stored = null; try { stored = JSON.parse(lsGet('seriesOn')); } catch (_) {}
  const on = { mAvg: true, bestComp: true, yourPrice: true, yourUnitsAhead: true };
  if (stored) for (const s of SERIES_DEF) if (typeof stored[s.key] === 'boolean') on[s.key] = stored[s.key];
  return on;
})();
let histCache = [];
let histMeta = { key: '', hours: 0 }; // o que o cache cobre (servidor|lado, janela)
let histGeom = null;

function renderHistCtl() {
  const el = $('#histCtl');
  el.innerHTML = '';
  for (const s of SERIES_DEF) {
    const b = document.createElement('button');
    b.className = 'chip' + (seriesOn[s.key] ? ' on' : '');
    b.title = s.tip + ' — clique para ligar/desligar';
    b.innerHTML = `${sw(s.color)}${s.label}`;
    b.onclick = () => { seriesOn[s.key] = !seriesOn[s.key]; lsSet('seriesOn', JSON.stringify(seriesOn)); renderHistCtl(); renderHistChart(); };
    el.appendChild(b);
  }
  const sep = document.createElement('span'); sep.className = 'ctlSep'; el.appendChild(sep);
  for (const r of RANGES) {
    const b = document.createElement('button');
    b.className = 'chip range' + (chartHours === r.h ? ' on' : '');
    b.textContent = r.label;
    b.title = `Mostrar as últimas ${r.label === '3d' ? '72 horas' : r.label}`;
    b.onclick = () => { chartHours = r.h; lsSet('chartHours', String(r.h)); renderHistCtl(); refreshHist(); };
    el.appendChild(b);
  }
}

async function refreshHist() {
  if (!sel.server || !sel.side) return;
  // Incremental: se o cache já cobre este servidor/lado/janela, pede só as
  // linhas novas (?since=) — poupa a cota diária de leituras do D1 free (o
  // full fetch a cada poll de 30s relia a janela inteira). Full fetch só no
  // primeiro load, na troca de servidor/lado ou ao AMPLIAR a janela.
  const key = sel.server + '|' + sel.side;
  const cutoff = Date.now() - chartHours * 3600e3;
  const canIncr = histMeta.key === key && histMeta.hours >= chartHours && histCache.length > 0;
  try {
    if (canIncr) {
      const lastT = histCache[histCache.length - 1].t;
      const rows = await (await api(`/api/history?server=${sel.server}&side=${sel.side}&hours=${chartHours}&since=${lastT}`)).json();
      if (rows.length) histCache = histCache.concat(rows);
      histCache = histCache.filter((r) => r.t >= cutoff); // mesma janela do full fetch
      histMeta.hours = chartHours;
    } else {
      histCache = await (await api(`/api/history?server=${sel.server}&side=${sel.side}&hours=${chartHours}`)).json();
      histMeta = { key, hours: chartHours };
    }
  } catch (_) {
    // incremental falhou: mantém o gráfico atual e força full no próximo poll
    if (!canIncr) histCache = [];
    histMeta.hours = 0;
  }
  renderHistChart();
}

function renderHistChart(hoverT) {
  const cvP = $('#chart'), cvQ = $('#chartQ'), qLbl = $('#qLbl');
  if (!cvP) return;
  const hist = histCache;
  const visPrice = SERIES_DEF.filter((s) => seriesOn[s.key] && !s.pane);
  const qDef = SERIES_DEF.find((s) => s.pane === 'q');
  const qVisible = qDef && seriesOn[qDef.key] && hist.some((h) => h[qDef.key] != null);
  cvQ.style.display = qVisible ? '' : 'none';
  qLbl.style.display = qVisible ? '' : 'none';

  const pad = { l: 58, r: 12, t: 12, b: 24 };
  const P = setupCanvas(cvP, 280);
  P.ctx.font = '10.5px system-ui';
  if (!hist.length) {
    histGeom = null;
    P.ctx.fillStyle = CH.mut; P.ctx.font = '13px system-ui';
    P.ctx.fillText('Coletando histórico… os pontos aparecem a cada ciclo (~90s).', pad.l, P.H / 2);
    return;
  }

  const xs = hist.map((h) => h.t);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const X = (t) => pad.l + (maxX === minX ? 0.5 : (t - minX) / (maxX - minX)) * (P.W - pad.l - pad.r);

  // ponto mais próximo do hover (compartilhado pelos dois painéis)
  let best = null;
  if (hoverT != null) for (const h of hist) if (!best || Math.abs(h.t - hoverT) < Math.abs(best.t - hoverT)) best = h;

  // ----- painel de PREÇO -----
  {
    const { ctx, W, H } = P;
    const padP = { ...pad, b: qVisible ? 8 : 24 }; // rótulos de data ficam no painel de baixo quando ele existe
    const allY = [];
    for (const s of visPrice) for (const h of hist) if (h[s.key] != null) allY.push(h[s.key]);
    if (!allY.length) {
      ctx.fillStyle = CH.mut;
      ctx.fillText(visPrice.length ? 'Sem valores de preço no período.' : 'Nenhuma série de preço ligada — use a legenda acima.', padP.l, H / 2);
    } else {
      let minY = Math.min(...allY), maxY = Math.max(...allY);
      const padY = (maxY - minY) * 0.12 || maxY * 0.05 || 1; minY -= padY; maxY += padY;
      const Y = (v) => padP.t + (1 - (v - minY) / (maxY - minY)) * (H - padP.t - padP.b);
      const step = niceStep((maxY - minY) / 4);
      ctx.lineWidth = 1;
      for (let v = Math.ceil(minY / step) * step; v <= maxY; v += step) {
        const y = Y(v);
        ctx.strokeStyle = CH.grid; ctx.beginPath(); ctx.moveTo(padP.l, y); ctx.lineTo(W - padP.r, y); ctx.stroke();
        ctx.fillStyle = CH.mut; ctx.fillText(fmtK(v), 8, y + 3);
      }
      if (!qVisible) drawXLabels(ctx, hist, X, minX, maxX, W, H, padP);
      for (const s of visPrice) {
        ctx.strokeStyle = s.color; ctx.lineWidth = 2; ctx.lineJoin = 'round'; ctx.beginPath(); let started = false;
        for (const h of hist) {
          if (h[s.key] == null) continue;
          const x = X(h.t), y = Y(h[s.key]);
          if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
        }
        ctx.stroke();
        let last = null;
        for (const h of hist) if (h[s.key] != null) last = h;
        if (last) { ctx.fillStyle = s.color; ctx.beginPath(); ctx.arc(X(last.t), Y(last[s.key]), 3, 0, 2 * Math.PI); ctx.fill(); }
      }
      if (best) {
        const x = X(best.t);
        ctx.strokeStyle = CH.cross; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(x, padP.t); ctx.lineTo(x, H - padP.b); ctx.stroke();
        for (const s of visPrice) if (best[s.key] != null) {
          ctx.beginPath(); ctx.arc(x, Y(best[s.key]), 5.5, 0, 2 * Math.PI); ctx.fillStyle = CH.surface; ctx.fill();
          ctx.beginPath(); ctx.arc(x, Y(best[s.key]), 4, 0, 2 * Math.PI); ctx.fillStyle = s.color; ctx.fill();
        }
      }
    }
  }

  // ----- painel da FILA (un., eixo próprio) -----
  if (qVisible) {
    const Q = setupCanvas(cvQ, 100);
    const ctx = Q.ctx, W = Q.W, H = Q.H;
    ctx.font = '10.5px system-ui';
    const padQ = { l: pad.l, r: pad.r, t: 6, b: 22 };
    const allU = hist.filter((h) => h[qDef.key] != null).map((h) => h[qDef.key]);
    const maxU = (Math.max(...allU) || 1) * 1.15;
    const YU = (v) => padQ.t + (1 - v / maxU) * (H - padQ.t - padQ.b);
    ctx.lineWidth = 1;
    for (const v of [0, niceStep(maxU / 2)]) {
      if (v > maxU) continue;
      const y = YU(v);
      ctx.strokeStyle = v === 0 ? CH.axis : CH.grid; ctx.beginPath(); ctx.moveTo(padQ.l, y); ctx.lineTo(W - padQ.r, y); ctx.stroke();
      ctx.fillStyle = CH.mut; ctx.fillText(fmtK(v), 8, y + 3);
    }
    drawXLabels(ctx, hist, X, minX, maxX, W, H, padQ);
    // degraus + área (a fila muda em saltos); buracos quebram em segmentos
    const runs = []; let run = [];
    for (const h of hist) {
      if (h[qDef.key] == null) { if (run.length) { runs.push(run); run = []; } continue; }
      run.push([X(h.t), YU(h[qDef.key])]);
    }
    if (run.length) runs.push(run);
    const baseY = YU(0);
    for (const pts of runs) {
      ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) { ctx.lineTo(pts[i][0], pts[i - 1][1]); ctx.lineTo(pts[i][0], pts[i][1]); }
      ctx.strokeStyle = qDef.color; ctx.lineWidth = 2; ctx.stroke();
      ctx.lineTo(pts[pts.length - 1][0], baseY); ctx.lineTo(pts[0][0], baseY); ctx.closePath();
      ctx.fillStyle = qDef.fill; ctx.fill();
    }
    // ▲ = concorrentes AUMENTARAM a fila neste ponto (detalhe no tooltip)
    ctx.fillStyle = STATUS.serious;
    for (const h of hist) {
      if (h[qDef.key] == null || !h.aheadDelta) continue;
      const net = h.aheadDelta.reduce((sum, a) => sum + a.d, 0);
      if (net <= 0) continue;
      const x = X(h.t), y = YU(h[qDef.key]) - 6;
      ctx.beginPath(); ctx.moveTo(x, y - 4); ctx.lineTo(x - 3.5, y + 1); ctx.lineTo(x + 3.5, y + 1); ctx.closePath(); ctx.fill();
    }
    if (best) {
      const x = X(best.t);
      ctx.strokeStyle = CH.cross; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, padQ.t); ctx.lineTo(x, H - padQ.b); ctx.stroke();
      if (best[qDef.key] != null) {
        ctx.beginPath(); ctx.arc(x, YU(best[qDef.key]), 5.5, 0, 2 * Math.PI); ctx.fillStyle = CH.surface; ctx.fill();
        ctx.beginPath(); ctx.arc(x, YU(best[qDef.key]), 4, 0, 2 * Math.PI); ctx.fillStyle = qDef.color; ctx.fill();
      }
    }
  }

  histGeom = { X, hist, pad, W: P.W, minX, maxX, hover: best || null };
  return best;
}

// hover unificado dos dois painéis, com rAF (1 redesenho por frame no máximo)
let hoverPending = null, hoverRaf = 0;
function chartHover(e) {
  hoverPending = { x: e.clientX, y: e.clientY };
  if (hoverRaf) return;
  hoverRaf = requestAnimationFrame(() => {
    hoverRaf = 0;
    const ev = hoverPending;
    if (!ev || !histGeom) return;
    const r = $('#chart').getBoundingClientRect();
    const { pad, W, minX, maxX } = histGeom;
    const frac = Math.min(1, Math.max(0, (ev.x - r.left - pad.l) / (W - pad.l - pad.r)));
    const best = renderHistChart(minX + frac * (maxX - minX));
    if (!best) { hideTip(); return; }
    const vis = SERIES_DEF.filter((s) => seriesOn[s.key]);
    const rows = vis.map((s) => best[s.key] != null ? `<div class="tr">${sw(s.color)}${s.label}: <b>${s.fmt ? s.fmt(best[s.key]) : fmtZ(best[s.key])}</b></div>` : '').join('');
    const extra = (!seriesOn.yourUnitsAhead && best.yourUnitsAhead != null) ? `<div class="tr muted">fila à sua frente: ${fmtN(best.yourUnitsAhead)} un.</div>` : '';
    const attr = (best.aheadDelta && best.aheadDelta.length)
      ? `<div class="tr muted">quem mudou a fila${best.youMoved ? ' (seu preço mudou — parte do efeito é seu)' : ''}:</div>` +
        best.aheadDelta.map((a) => `<div class="tr"><span style="color:${a.d > 0 ? STATUS.serious : STATUS.good}">${a.d > 0 ? '▲' : '▼'}</span> ${escapeHtml(a.n)}: <b>${a.d > 0 ? '+' : '−'}${fmtN(Math.abs(a.d))} un.</b></div>`).join('')
      : '';
    const srcTag = best.src === 'paramercado' ? '<div class="tr muted">fonte: Paramercado</div>' : '';
    showTip(`<div class="tt">${new Date(best.t).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</div>${rows}${extra}${attr}${srcTag}`, ev.x, ev.y);
  });
}
for (const id of ['#chart', '#chartQ']) {
  $(id).addEventListener('pointermove', chartHover, { passive: true });
  $(id).addEventListener('pointerleave', () => { hoverPending = null; hideTip(); renderHistChart(); }, { passive: true });
}

// ---------- volume diário: barras (um eixo só; preço do dia vai no tooltip) ----------
let volGeom = null;
function renderVolChart(hoverIdx) {
  const cv = $('#volChart'); if (!cv) return;
  const { ctx, W, H } = setupCanvas(cv, 180);
  const pad = { l: 58, r: 12, t: 10, b: 22 };
  ctx.font = '10.5px system-ui';
  const srv = STATE && STATE.servers && STATE.servers[sel.server];
  const series = srv && srv.series && srv.series.length ? [...srv.series].reverse() : []; // asc por data
  if (!series.length) { volGeom = null; ctx.fillStyle = CH.mut; ctx.font = '13px system-ui'; ctx.fillText('Série diária ainda não coletada (chega no 1º ciclo).', pad.l, H / 2); return; }

  const now = new Date();
  const today = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
  const maxVol = Math.max(1, ...series.map((s) => s.vol || 0));
  const iw = (W - pad.l - pad.r) / series.length;
  const bw = Math.max(2, Math.min(iw - 2, iw * 0.7)); // gap ≥2px entre barras
  const YV = (v) => pad.t + (1 - v / maxVol) * (H - pad.t - pad.b);

  const stepV = niceStep(maxVol / 3);
  ctx.lineWidth = 1;
  for (let v = 0; v <= maxVol; v += stepV) {
    const y = YV(v);
    ctx.strokeStyle = v === 0 ? CH.axis : CH.grid; ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(W - pad.r, y); ctx.stroke();
    ctx.fillStyle = CH.mut; ctx.fillText(fmtK(v), 8, y + 3);
  }

  const bar = (x, y, w, h) => {
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, w, h, [3, 3, 0, 0]); else ctx.rect(x, y, w, h);
  };
  series.forEach((s, i) => {
    const x = pad.l + i * iw + (iw - bw) / 2;
    const y = YV(s.vol || 0), hgt = Math.max(0, H - pad.b - y);
    const partial = i === series.length - 1 && s.date === today;
    const hl = i === hoverIdx;
    if (partial) {
      bar(x, y, bw, Math.max(hgt, 1));
      ctx.fillStyle = 'rgba(57,135,229,.12)'; ctx.fill();
      ctx.strokeStyle = '#3987e5'; ctx.lineWidth = hl ? 2 : 1.5; ctx.stroke();
    } else {
      bar(x, y, bw, hgt);
      ctx.fillStyle = hl ? '#5598e7' : '#3987e5'; ctx.fill();
    }
  });

  ctx.fillStyle = CH.mut;
  const stepL = Math.max(1, Math.round(series.length / 6));
  for (let i = 0; i < series.length; i += stepL) {
    const parts = series[i].date.split('-');
    ctx.fillText(parts[2] + '/' + parts[1], pad.l + i * iw, H - 8);
  }
  volGeom = { pad, iw, series, W, H, today };
}

let volRaf = 0, volEvt = null;
$('#volChart').addEventListener('pointermove', (e) => {
  volEvt = { x: e.clientX, y: e.clientY };
  if (volRaf) return;
  volRaf = requestAnimationFrame(() => {
    volRaf = 0;
    if (!volGeom || !volEvt) return;
    const r = $('#volChart').getBoundingClientRect();
    const px = volEvt.x - r.left;
    const { pad, iw, series, W, today } = volGeom;
    if (px < pad.l || px > W - pad.r) { hideTip(); renderVolChart(); return; }
    const idx = Math.min(series.length - 1, Math.max(0, Math.floor((px - pad.l) / iw)));
    renderVolChart(idx);
    const s = series[idx];
    const partial = idx === series.length - 1 && s.date === today;
    const p = s.date.split('-');
    showTip(`<div class="tt">${p[2]}/${p[1]}/${p[0]}${partial ? ' · <span class="warn">em andamento</span>' : ''}</div>
      <div class="tr">${sw('#3987e5')}vendidas: <b>${fmtN(s.vol)} un.</b></div>
      <div class="tr muted">preço médio do dia: ${fmtZ(s.avg)}</div>
      <div class="tr muted">faixa do dia: ${fmtZ(s.min)} – ${fmtZ(s.max)}</div>
      <div class="tr muted">giro: ~${fmtZBig((s.vol || 0) * (s.avg || 0))}</div>`, volEvt.x, volEvt.y);
  });
}, { passive: true });
$('#volChart').addEventListener('pointerleave', () => { volEvt = null; hideTip(); renderVolChart(); }, { passive: true });

// legenda do gráfico de volume (estática)
(function volLegend() {
  const el = $('#volCtl'); if (!el) return;
  el.innerHTML = `
    <span class="chip on static" title="Unidades vendidas no dia">${sw('#3987e5')}Un./dia</span>
    <span class="chip on static" title="Dia em andamento (barra vazada) — total ainda parcial"><span class="sw" style="background:transparent;border:1.5px solid #3987e5"></span>Hoje (parcial)</span>`;
})();

// ---------- boot ----------
const notifBtn = $('#notifBtn');
function syncNotifBtn() {
  if (!('Notification' in window)) { notifBtn.style.display = 'none'; return; }
  const p = Notification.permission;
  notifBtn.textContent = p === 'granted' ? 'Avisos ativos' : 'Ativar avisos';
  notifBtn.title = p === 'granted' ? 'Notificações do navegador ativas para vendas' : 'Clique para ativar notificações do navegador quando sua loja vender';
}
notifBtn.onclick = async () => { if ('Notification' in window && Notification.permission !== 'granted') await Notification.requestPermission(); syncNotifBtn(); };
syncNotifBtn();

$('#refreshBtn').onclick = async () => {
  $('#refreshBtn').textContent = 'Coletando…';
  try { await api('/api/refresh'); } catch (_) {}
  setTimeout(async () => { await getState(); await refreshHist(); $('#refreshBtn').textContent = 'Atualizar'; }, 4000);
};
// redesenha nos resize/rotação via observer do painel (com rAF)
let roRaf = 0;
const ro = new ResizeObserver(() => {
  if (roRaf) return;
  roRaf = requestAnimationFrame(() => { roRaf = 0; renderHistChart(); renderVolChart(); });
});
ro.observe($('#chart').parentElement);
$('#sales').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-out]');
  if (!btn) return;
  const wrap = btn.closest('.saleActions');
  if (wrap && wrap.dataset.id) confirmSale(wrap.dataset.id, btn.dataset.out);
});
// aba oculta não coleta nem re-renderiza; ao voltar, atualiza na hora
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { getState(); refreshHist(); }
});
renderHistCtl();
renderNewsCtl();
(async () => { await getState(); await refreshHist(); })();
setInterval(async () => { if (document.hidden) return; await getState(); await refreshHist(); }, 30000);
