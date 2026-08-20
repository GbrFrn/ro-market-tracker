'use strict';
const { norm, nf, z, pct, fmtDur } = require('./util');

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
// Cada seção do briefing é uma função que devolve as próprias linhas: dá para
// ler (e mudar) uma seção sem rolar o arquivo inteiro. `ctx` é o mesmo objeto
// que buildBriefing recebe, mais os formatadores.
function secContexto(ctx) {
  const L = [];
  const push = (s) => L.push(s);
  const { state, cfg, cooldowns, locT, locDT } = ctx;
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
  return L;
}

function secServidores(ctx) {
  const L = [];
  const push = (s) => L.push(s);
  const { state, cfg, locT, locDT, volHours } = ctx;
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
  return L;
}

function secVendas(ctx) {
  const L = [];
  const push = (s) => L.push(s);
  const { state, cfg, salesAll, salesTotals, locDT } = ctx;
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
  return L;
}

function secInterpretacao(ctx) {
  const L = [];
  const push = (s) => L.push(s);
  const { cfg } = ctx;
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
  return L;
}

// deps injetadas pelo runtime: locT/locDT (fuso do dono), salesTotals
// pré-agregado no SQL na nuvem, volHours dos baldes de volume por hora.
function buildBriefing(ctx) {
  const { cfg, locDT } = ctx;
  return [
    `# BRIEFING DE MERCADO — ${cfg.itemName} (item ${cfg.itemId})`,
    '',
    `> Gerado automaticamente em ${locDT(Date.now())} (regenerado a cada ciclo).`,
    '> **Para agentes/LLMs**: este é o ponto de entrada da análise. Leia inteiro — a seção "Como interpretar" evita erros clássicos e a seção final mapeia os dados brutos.',
    '',
    ...secContexto(ctx),
    ...secServidores(ctx),
    ...secVendas(ctx),
    ...secInterpretacao(ctx),
  ].join('\n');
}

module.exports = { mdTable, buildBriefing };
