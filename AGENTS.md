# AGENTS.md — Market Tracker

> **Você foi chamado para ANALISAR O MERCADO / dizer ao dono o que fazer (não para editar código)?**
> Leia **`data/BRIEFING.md`** — cenário completo, histórico digerido, regras de interpretação e mapa dos dados brutos, regenerado a cada ciclo. Com o servidor rodando, `GET http://127.0.0.1:5607/api/briefing` traz a versão ao vivo. O resto DESTE arquivo é para quem edita código.

Brief para agentes de código que trabalham neste repositório. Leia inteiro antes de editar; as invariantes abaixo são a razão de o produto estar correto.

## O que é

Coletor + dashboard (estilo terminal financeiro) que monitora UM item do shop-search de `ro.gnjoylatam.com` (qual item e quais lojas vêm do `config.json` — nada de nome próprio no código) e diz ao dono se ele está precificado para equilibrar rapidez de saída com preço. Node.js 18+, **zero dependências** (apenas `http`, `fs`, `fetch` nativos). Não há build.

## Invariantes (não quebre)

- **Só existe o lado VENDA (v1.14.0).** O livro de COMPRA (ordens de compra de terceiros) foi removido a pedido do dono — ele só vende, e aquele lado custava metade das linhas de `history`, um fetch a cada 4 min e metade do loop dos dois runtimes sem entrar em decisão nenhuma. `SIDES` tem uma entrada; a fatia secundária do coletor virou `AUX` (série OU cauda). Não reintroduza sem pedido: a oportunidade de comprar barato (dump) vive no livro de VENDA.
- **Notificação passa por POLÍTICA, nunca direto.** `gateNotify` (engine) decide o que interrompe o dono: identidade (uma listagem = um alerta), materialidade (limiar por tipo) e cadência (cooldown + teto/hora). O feed do dashboard recebe tudo; o Discord, só o que passa — com o motivo da recusa anotado. O spam de 192 alertas de dump em 5 dias (lucro mediano de 16k, 41% com lucro zero) nasceu de notificar direto do detector. Vendas SUAS são a única exceção.
- **Semântica invertida VENDA/COMPRA.** O site troca os rótulos. `VENDA` (você vendendo) ⇒ `storeType=BUY`, e o mais barato vende primeiro (`betterIsLower=true`). `COMPRA` (ordens de compra) ⇒ `storeType=SELL`, maior lance primeiro. Isso vive em `SIDES` no `server.js`; toda lógica de direção deriva de `betterIsLower`, nunca do `storeType` cru.
- **"Unidades à frente" exclui as suas.** `simulate()` roda sobre `competitors = sorted.filter(r => !r.mine)`. A posição do usuário e a ladder descontam o próprio estoque. Se mexer aqui, mantenha essa exclusão — contar as próprias unidades inverte a recomendação.
- **Empate de preço é pessimista e determinístico.** A ordem real de venda num empate é desconhecida; o sort de `computePositioning` põe concorrente empatado NA FRENTE do usuário (e desempata por `ssi` para estabilidade), consistente com `simulate()`, que também conta empate contra. Não torne o empate otimista.
- **Contrato de extração RSC.** Os dados vêm no payload RSC (header `RSC: 1`, resposta `text/x-component`) como props do componente `$L2a`. `extractProps()` faz parse de chaves balanceadas a partir de `"$L2a",null,`. Se o site mudar esse marcador, conserte em um lugar (`extractProps`).
- **Série diária via Server Action.** `fetchDailySeries()` faz POST na URL do market-price com header `Next-Action` (id no topo do `server.js`, pode rotacionar em deploys — override em `config.dailyActionId`) e lê `priceDetailDayList` (`itemCnt` = vendas do dia). O `svrId` numérico vem da linha do market-price, nunca hardcoded. `limit=40` traz tudo em 1 requisição.
- **Livro completo por merge.** Cada resposta traz ≤20 linhas. Reconstruímos o livro mesclando `LOW_PRICE` + `HIGH_PRICE` por `ssi`. Não presuma que uma única requisição traz tudo. Teto ~40 únicos (flag `truncated`); se a ordenação que traz a FRENTE do lado falhar, o lado falha inteiro (nunca posicione sem frente confiável).
- **Âncoras vêm da média praticada, não da mediana das listagens.** A mediana do livro é inflada por ofertas caras paradas. As recomendações usam a frente do livro e `market.avg` — nos DOIS lados: "rápido" = frente real ±1z; nunca use o `max` histórico como âncora.
- **Velocidade por prioridade de fonte.** `config.dailyVolume` > série do modal (média dos 7 dias completos; o dia corrente é parcial e fica de fora) > Δvolume observado (`market.vol` é cumulativo). Está em `estimateDailyRate`. Isso é o **teto do mercado**, não a vazão de ninguém.
- **Escoamento é VAZÃO MEDIDA, não divisão pelo teto.** `measureRates` mede a realidade do dono numa passada sobre o histórico que o tick já carrega: `throughput` (un./dia por FAIXA DE PROFUNDIDADE da fila — 3.300 liderando × 200 com 100+ à frente neste mercado —, com a venda atribuída ao intervalo que a PRODUZIU, não ao que a detectou, e curva **isotônica**: mais fila nunca dá mais vazão) e `queue` (dreno × chegadas × saldo × fila típica). `trackFlow` mede o resto listagem a listagem (`ssi` novo = chegada, `ssi` que some = morte — o preço da vitrine é imutável no jogo), e só na região FRESCA do livro (`freshEdge`; além dela a cauda é lembrança do merge e não dá veredito). `projectClearance` integra a vazão da faixa enquanto a fila relaxa para a típica e fecha na vazão de regime; `waitToFront` usa a espera MEDIDA e, sem amostra, o M/G/∞ do fluxo (`e^(−λ·L)`, calibrado contra o duty cycle medido). Saldo de fila abaixo de 20% do dreno é RUÍDO e não vira tendência. Sem cobertura, tudo cai no ritmo do mercado com rótulo — nunca troque o rótulo da base sem trocar a base.
- **Circuit breaker é lei — por fonte.** 429/503 além de 2 retries ⇒ `RateLimited` no grupo `limitKey(url)` (host + família de rota) ⇒ chamadas àquele grupo falham na hora, sem rede, até o cooldown (10 min → 1 h) expirar. Não adicione retries por cima e não tente imitar navegador para passar pelo filtro (o limite do `/trading` distingue cliente; a resposta certa é o fallback, nunca o disfarce).
- **Fallback do livro = Paramercado, sempre rotulado.** `fetchTradingParamercado` (API JSON aberta, schema idêntico ao oficial, snapshot ~20-30 min) entra só quando o oficial está em cooldown. `source`/`dataTs` acompanham o lado inteiro.
- **Comparações são monotônicas por frescor.** Deltas, vendas e inteligência de concorrentes comparam a linha de base com QUALQUER fonte cujo `dataTs` seja mais novo (venda entre snapshot do espelho e leitura oficial é real — já foi perdida uma por gating de "mesma fonte"; não reintroduza). Dado mais velho que o estado atual NUNCA sobrescreve nem compara (ecoaria vendas já vistas).
- **Inteligência de concorrentes é heurística explícita.** `updateCompetitorIntel`/`resolvePending`/`classifySeller` — identidade por vendedor (char) com fallback na loja; sumiço sem retorno em 2h vira "provavelmente vendeu" só se (fila dele + estoque) cabia em `mktRate × dias × 1.5`. Eventos brutos vão para `data/market-events.jsonl`; agregado em `data/competitors.json`. Mantenha as regras auditáveis (nada de caixa-preta) e documentadas no painel.
- **Zero dependências.** Nada de `npm install`. Se precisar de algo, escreva com os módulos nativos.

## Mapa do código

**Arquitetura de dois runtimes sobre um motor**: `lib/engine.js` concentra TODA a lógica pura (contrato dos sites, posicionamento, insights, deltas, vendas, inteligência, briefing) com dependências injetadas; `server.js` é o runtime Node local (fs, toast, http, loop) e `cloud/` o runtime Cloudflare — desde a v1.10.0, **4 workers free sobre a mesma D1** (apagões de CPU de 15-16/08/2026: o plano free dá 10 ms/invocação e o ciclo monolítico gastava 25-42): `<app>-collector` (`collect.mjs`, TRÊS crons em fatias com UM fetch gnjoy por invocação desde a v1.11.0 — apagão nº 3 de 17/08/2026 provou que cada fetch+parse custa ~4-5 ms e o ciclo inteiro não cabe nos 10 ms de UMA invocação free: `*/2` = fatia VENDA (frente do livro + `beat`), `1-59/4` = fatia MARKET (agregado/ΔmVol + `beatB`), `3-59/4` = fatia COMPRA (série OU cauda OU livro COMPRA + `beatB`); fontes→posicionamento→`history`/`snap`; NÃO lê state/intel; nenhuma fatia depende de burst; cron budget da conta CHEIO: 5/5), `<app>-brain` (`analyze.mjs`, cron 1-59/2 — consome `snap`: deltas/vendas/intel/advice/Discord/`state`; pode morrer sem parar a coleta; modo degradado pula recálculos E o intel inteiro; desde a v1.13.0 também rastreia o FLUXO do livro em `flow:<servidor>` — O(livro) por tick — e publica a curva de chegadas por preço no `rates:<servidor>`, que o coletor já lê; desde a v1.12.0 o intel é UMA LINHA POR VENDEDOR (`intel:s:<key>`, pendências em `intel:pending`): lê só o elenco do livro, reescreve só os sujos, cards de concorrente reconstruídos um a um e teto estrutural 7d/150 na rotação diária), `<app>-watchdog` (`watchdog-worker.mjs`, standalone, vigia `beat`/`brainBeat`/**`MAX(t)` do history**/D1 — coletor vivo sem gravar dado é "COLETA CEGA", o buraco de 5h de 18/08) e `<app>` (`index.mjs`, sem cron — senha+dashboard+APIs). Deploy em `cloud/DEPLOY.md`; configs `wrangler*.jsonc` (o `CONFIG_JSON` é triplicado — manter idêntico). **Regra: lógica de mercado/contrato muda SÓ no engine** — nunca duplique num runtime. **Regra da nuvem: o coletor não pode ganhar custo que cresça com a idade do tracker** (blob que acumula, janela que alarga) — casa nova de trabalho pesado é o brain.

- `server.js` — tudo do backend, em seções comentadas:
  - educação de coleta (`politeFetch` com backoff/`Retry-After` + circuit breaker por fonte: `limitKey`, `cooldowns`, `collectorStatus` → `state.collector`).
  - fetch/parse RSC (`fetchRSC`, `extractProps`, `extractArray`).
  - coletores (`fetchMarketPrice`, `fetchDailySeries` via Server Action, `fetchTrading` com merge dual-sort e validação de ordenação, `fetchTradingParamercado` fallback com cache).
  - engine (`SIDES`, `computePositioning`, `simulate`, `buildInsights`, `buildDeltaAlerts`, `detectSales`, `estimateDailyRate`, `trackFlow`/`flowCurve`/`projectClearance`).
  - notificações (`notifyToast` — toast WinRT via PowerShell, gated por `notifySalesToast`).
  - estado/histórico (`rotateHistory` 1×/dia) + servidor HTTP (`/api/state`, `/api/history`, `/api/refresh`, estáticos).
- `config.json` — parâmetros; ver README para cada campo.
- `public/` — dashboard sem framework (`app.js` consome `/api/state`, desenha os charts em canvas: histórico + volume diário).
- `data/` — `history.jsonl` (append, rotacionado), `latest.json` (snapshot). Gerados.

Fluxo por ciclo: `pollOnce` (com guarda anti-overlap e cooldown) → para cada servidor: market-price → série diária (se vencida) → estima velocidade → para cada lado: livro → `computePositioning` → `buildDeltaAlerts` vs. ciclo anterior → grava estado e histórico.

## Validação OBRIGATÓRIA antes de qualquer deploy (regras de sangue)

Cada regra abaixo existe porque um bug REAL chegou ao dono. Não são opcionais.

1. **`node --test`** (suíte em `test/`) — a regressão dos bugs de produção: a venda engolida na troca de fontes, o botão morto por blob defasado, relist fantasma, vendedor multi-vitrine, medições no modo reposição. **Bug corrigido sem teste novo é bug que volta**: ao consertar qualquer defeito, escreva o teste que o pegaria ANTES de deployar o conserto.
2. **Superfície real, não o endpoint**: mudança com efeito visível no dashboard só está validada VISTA na superfície — clique/estado na UI (ou o handler `fetch` completo com D1 simulado, como em `test/worker.test.mjs`). `curl` no endpoint NÃO valida um botão: o bug do 📦 passou por curl e morreu no clique.
3. **Um fato, um dono**: se um valor mora em duas representações (chave kv própria × blob de estado; fonte oficial × espelho; server × dashboard), enumere TODOS os leitores de cada morada e teste a costura. Os dois piores bugs do projeto nasceram exatamente de costura não testada entre cópias de um mesmo fato. Fato controlado pelo DONO (ex.: modo repondo) vence o blob do ciclo em TODA superfície, imediatamente.
4. **Deploy**: `node --check` nos tocados → `npm test` → deploy do(s) worker(s) tocado(s) (`npm run deploy:all` se em dúvida) → sondar a superfície ALTERADA de ponta a ponta → observar 1 tick de coleta E 1 de análise completarem (`beat` e `updatedAt` avançam; `npx wrangler tail o worker correspondente|o worker correspondente --format json` mostra `outcome` e `cpuTime`).
5. **Custo cresce, teto não**: o plano free tem 10 ms de CPU invisíveis por invocação e mata com `exceededCpu` SEM log (só o `outcome` do tail mostra). Trabalho caro novo mora no BRAIN (nunca no coletor), com cache persistido NA HORA (não no batch final), teto de 1 recálculo/tick e caminho degradado — ver apagões de 15-16/08 no CHANGELOG.

## Como validar uma mudança

Rode `node --check server.js`, suba `node server.js` e confira `http://127.0.0.1:5607/api/state` (ou o dashboard). Um ciclo real leva ~20-25s. É a verificação suficiente — não adicione camadas extras de re-checagem além de confirmar que a mudança funciona.

## Escopo e estilo de trabalho

<scope_and_style>
Entregue o que foi pedido, no escopo pretendido. Faça as decisões de rotina você mesmo e só pergunte quando leituras diferentes do pedido levariam a trabalhos materialmente diferentes. Se algo parecer errado ou houver caminho melhor, diga em uma frase e siga com a tarefa como pedida, sem estreitar, ampliar ou transformar por conta própria. Termine a tarefa inteira e pare antes de ações claramente além do que foi pedido.

Respostas ao usuário: comece pelo resultado ("o que mudou / o que achei"), detalhe depois. Mantenha conciso; corrija uma afirmação anterior só quando o erro mudaria o código, a conclusão ou a decisão do usuário.

Delegue a subagentes apenas para trabalho grande e genuinamente paralelo (ex.: investigação ampla multi-arquivo). Não delegue o que você resolve em poucas chamadas, nem use subagente para conferir seu próprio trabalho. Mantenha a contagem baixa.
</scope_and_style>

## Ética de coleta (linha do projeto)

Os dados são públicos e sem login; a coleta é leitura. A coleta é **educada por design**: sequencial, espaçada, com jitter e backoff. Não implemente nada para derrotar rate limit, WAF ou detecção de bot (rotação de IP, resolver desafio, paralelismo agressivo, forjar tokens). Se um limite for atingido, a resposta certa é recuar e reduzir cadência — nunca contornar a proteção. Um tracker eficiente fica abaixo do limite; não fura.

## Melhorias abertas

- Redescoberta automática do id do Server Action (hoje: recaptura manual no navegador quando o site faz deploy; ver README › Série diária).
