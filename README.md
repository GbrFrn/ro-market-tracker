# Market Tracker

Terminal de mercado para as lojas de jogadores do **Ragnarok Online LATAM** (`ro.gnjoylatam.com`). Você escolhe um item; ele coleta o livro de ofertas a cada ~2 minutos, reconstrói o livro completo, acompanha os concorrentes por personagem e responde à única pergunta que importa para quem vende:

> **estou precificado para equilibrar rapidez de saída com preço — e, se não estou, o que fazer agora?**

O diferencial não é mostrar preço: é **medir a sua realidade**. Quanto VOCÊ escoa por dia em cada profundidade de fila, quantas lojas entram na sua frente por hora, quanto tempo elas duram, e quantas horas faltam para o seu estoque acabar. Nada de tratar o "ritmo do mercado" como se fosse o seu.

Sem dependências: Node.js 18+ (`fetch`, `http` e `fs` nativos). Não há build nem `npm install`.

## Como rodar

```bash
cp config.example.json config.json      # edite: item, nome das suas lojas, servidor
node server.js                          # dashboard em http://127.0.0.1:5607
```

Três campos decidem tudo:

| Campo | O que é | Como descobrir |
|---|---|---|
| `itemId` | id numérico do item no site | abra o *shop search*, busque o item e leia o `itemId` da linha |
| `searchWord` | termo de busca | o nome do item como o site escreve |
| `shopNameMatch` | trecho do nome das SUAS lojas | sem acento e em maiúsculas; casa "MINHA LOJA", "Minha Loja 2"… |

O resto tem default sensato — inclusive os gatilhos do motor de ação, que são **relativos ao mercado** e por isso servem tanto para um consumível de 20k quanto para um equipamento de 200M. `appName` e `ticker` renomeiam a interface inteira.

### 24/7 na nuvem (opcional)

O mesmo motor roda em **quatro workers Cloudflare no plano free**, com dashboard protegido por senha. Passo a passo em [`cloud/DEPLOY.md`](cloud/DEPLOY.md); em resumo:

```bash
cp wrangler.example.jsonc wrangler.jsonc            # e as três variantes
npx wrangler d1 create market-tracker               # cole o database_id nos quatro
npx wrangler d1 execute market-tracker --remote --file cloud/schema.sql
npm run config:sync                                 # config.json -> CONFIG_JSON dos workers
npm run deploy:all
```

`npm run config:sync` é a única forma correta de mexer no `CONFIG_JSON`: são quatro cópias e config duplicada é config divergente (`npm run config:check` falha se alguma sair de sincronia).

## O que ele entrega

- **KPIs de mercado** — menor preço à venda, média e faixa praticadas, volume, sua posição na fila e o tempo para escoar o estoque **na sua vazão medida**.
- **Livro de ofertas completo** — reconstruído além do limite de 20 linhas do site, com suas lojas destacadas e as unidades à sua frente.
- **Escoamento medido** — vazão por profundidade de fila, quanto do tempo você lidera, fluxo de chegadas na sua frente e a vida das listagens (ver *Velocidade de escoamento*).
- **Trade-off de preço** — três estratégias simuladas (rápido / equilíbrio / margem) com a fila resultante, quanto do tempo você lideraria ali e em quanto tempo o estoque sairia.
- **⚡ Ação agora** — uma recomendação acionável por ciclo (`manter` / `esperar` / `cortar para X` / `ajustar` / `listar`), com a regra que disparou e os números do gatilho.
- **Memória de concorrentes** — perfil por *personagem* (vendas estimadas, reposições, cortes sobre o seu preço, liderança, sumiços classificados) com selos como "farmer recorrente" e "reage a você".
- **Detecção de vendas suas** — queda de estoque entre ciclos vira venda registrada; sumiço total vira pendência, conciliada com o volume do servidor.
- **Notificações que não viram ruído** — Discord/toast só para o que muda decisão (ver *O que vira notificação*).
- **Alertas por delta** — mudanças desde o último ciclo no topo dos insights: frente do livro moveu, seu rank mudou, loja nova entrou na sua frente, loja saiu.
- **Painel Farm & Faturamento** — se você produz o item, informe un./h e horas/dia: ele compara a entrada com a SUA vazão e diz se o estoque zera ou cresce.
- **Briefing para LLM** — `/api/briefing` gera um markdown com cenário, medições e regras de interpretação, pronto para colar num agente de análise ([`docs/prompt-analise.md`](docs/prompt-analise.md)).
- **Gráficos** — preço médio, frente do livro, seu preço e sua fila ao longo do tempo; volume diário real com faixa min–máx.

## Configuração (`config.json`)

Copie de `config.example.json`. O arquivo real é ignorado pelo git — ele guarda o nome das suas lojas, o webhook do Discord e, se precisar, o cookie.

| Campo | Significado |
|---|---|
| `appName` / `ticker` | Marca da interface. `ticker` vazio = iniciais do nome do item. |
| `itemId` / `itemName` / `searchWord` | Item alvo. `searchWord` é a busca textual; o filtro final é por `itemId`. |
| `shopNameMatch` | Trecho do nome das suas lojas (sem acento, maiúsculas). |
| `servers` | Servidores monitorados (ex.: `["FREYA"]`). |
| `primarySide` | Lado monitorado — só existe `VENDA` (ver *Escopo*). |
| `timeZone` | Fuso das horas exibidas e dos baldes de volume por hora. |
| `deepBook` | `true` mescla as duas ordenações para reconstruir o livro completo. |
| `dailyVolume` | Vendas/dia fixas para o cálculo de escoamento. `0` = medir automaticamente. |
| `farmPerHour` | Default do painel Farm: unidades produzidas por hora de jogo ativo. |
| `dailySeriesRefreshMin` | Intervalo entre coletas da série diária. Default 30 — ela só ganha 1 linha por dia. |
| `ratesRefreshMin` | Intervalo entre recálculos das medições (48h/7d). Default 30. |
| `dailyActionId` | Id do Server Action da série diária. Vazio = id embutido; troque se o site fizer deploy (ver *Série diária*). |
| `historyMaxDays` | Rotação do histórico. Default 30. |
| `alertMinUnitsDelta` | Variação mínima da fila (un.) para gerar alerta Δ. |
| `competitorsMax` | Teto de concorrentes exibidos na tabela. |
| `notifySalesToast` | Toast nativo do Windows nas vendas (só runtime local). |
| `discordWebhook` | Webhook das notificações no runtime local. Na nuvem: `wrangler secret put DISCORD_WEBHOOK`. |
| `paramercadoFallback` / `paramercadoRefreshMin` | Espelho comunitário como fonte alternativa do livro (ver *Fonte alternativa*). |
| `minHoursForRate` | Horas mínimas de histórico antes de estimar velocidade pelo Δvolume. |
| `slowDaysThreshold` | Acima disso, o escoamento é sinalizado como lento. |
| `myQtyFallback` | Estoque assumido quando suas lojas não estão no livro. |
| `advice` | Gatilhos do motor de ação. Vazio = relativos ao mercado (ver *Motor de ação*). |
| `notify` | Limiares das notificações (ver *O que vira notificação*). |
| `gnjoyCooldownMin` | Recuo após 429 do site oficial. Default 60 min. |
| `fetchTimeoutMs` | Timeout por requisição. |
| `pollIntervalSec` / `jitterSec` / `requestGapMs` | Cadência da coleta local. Defaults conservadores de propósito. |
| `collectEnabled` | `false` = este processo só serve o dashboard (use quando a nuvem já coleta; dois coletores dobram a carga na fonte). |
| `port` / `host` | Onde o dashboard local sobe. `127.0.0.1` = só local. |
| `cookie` / `userAgent` | Cabeçalhos da coleta (ver *Fallback de cookie*). |

## Escopo

Um item, do lado **VENDA**, em um ou mais servidores. O lado COMPRA (ordens de compra de terceiros) existiu e foi removido: não entrava em nenhuma decisão de quem vende e custava metade das linhas de histórico e um fetch a cada 4 minutos. A oportunidade de *comprar barato para revender* continua viva — ela mora no livro de VENDA, como alerta de dump.

## Arquitetura

O site é Next.js com renderização no servidor (React Server Components). Não há API pública de mercado no cliente — os dados vêm no payload RSC. O tracker:

1. **Extrai JSON do RSC.** Requisita a mesma URL da página com o header `RSC: 1`; a resposta (`text/x-component`) traz o dataset como props limpas do componente `$L2a`, que são extraídas por um parser de chaves balanceadas. Sem parsing de HTML.
2. **Reconstrói o livro completo.** Cada resposta traz no máx. 20 linhas. Buscando as duas ordenações (`LOW_PRICE` + `HIGH_PRICE`) e mesclando por `ssi` (id único da vitrine), o livro completo é recuperado usando a própria feature de ordenação do site. O teto do merge é ~40 ofertas únicas; se atingido, o meio do livro pode faltar e o dashboard avisa. A ordenação que traz a *frente* do livro é crítica: se ela falhar num ciclo, o lado inteiro é descartado em vez de calcular posicionamento sem frente confiável.
3. **Coleta a série diária (modal).** O modal de detalhe do item é alimentado por um *Server Action* do Next.js — ver *Série diária* abaixo.
4. **Calcula posicionamento.** Ordena pela lógica do lado, marca suas lojas, e para cada preço candidato simula rank e unidades à frente — sempre **excluindo suas próprias unidades** da contagem de "à frente". **Empate de preço é resolvido de forma pessimista e determinística**: a ordem real de venda num empate é desconhecida (provavelmente antiguidade da loja), então o concorrente empatado conta como vendendo *antes* de você — no livro, na fila e nas simulações.
5. **Gera insights e trade-off** ancorados na frente do livro e na média *praticada* (transações), não na mediana das listagens (que é inflada por ofertas caras paradas). Nos dois lados, "rápido" = cobrir a frente real do livro por 1z; "margem" = ficar na média praticada.

### Série diária (modal de detalhe do item)

A série de preço/volume **por dia** — a mesma do modal paginado (10 linhas por página) — vem de um *Server Action* do Next.js: `POST` na própria URL do market-price com o header `Next-Action: <id>` e body `[{"type":"price","params":{"itemId":<itemId>,"svrId":<id numérico>,"page":1,"limit":40}}]`. Com `limit=40` a série inteira (~32 dias) vem em **uma** requisição, em vez das 4 paginadas da UI. A resposta traz `priceDetailDayList`: `nowDate`, `min/max/avgItemPrice` e `itemCnt` (unidades vendidas no dia).

- O `svrId` numérico (FREYA é 3, NIDHOGG é 303, e assim por diante) é lido dinamicamente da própria linha do market-price — nada hardcoded.
- O **id do action** vem do bundle do site e pode mudar em deploys. Se o log acusar `priceDetailDayList ausente`, recapture no navegador (DevTools → Network → POST na URL do market-price, header `Next-Action`) e cole em `dailyActionId` no config. Nenhum cookie é necessário (testado); se o Cloudflare desafiar, vale o mesmo fallback de cookie abaixo.
- A série é coletada a cada `dailySeriesRefreshMin` (default 30 min), não a cada ciclo — ela só ganha 1 linha por dia.

### Semântica VENDA / COMPRA (atenção)

O site inverteu os rótulos de tipo de loja; o tracker mapeia para os termos corretos internamente. Só o lado VENDA é coletado, mas a tabela vale como referência de contrato:



| Termo no tracker | `storeType` no site | Lógica |
|---|---|---|
| **VENDA** (você vende) | `BUY` | O mais barato vende primeiro. |
| **COMPRA** (ordens de compra) | `SELL` | O maior lance é atendido primeiro. *(removido do tracker — ver Escopo.)* |

### Velocidade de escoamento

Duas camadas, e a de cima só existe quando há medição para ela.

**1. Ritmo do MERCADO** (`rateBasis`) — o teto: quanto o servidor inteiro absorve por dia. Prioridade de fonte:

1. **`dailyVolume` do config** — override manual explícito.
2. **Série diária do modal** (`basis: modal`) — média dos últimos **7 dias completos**; o dia corrente está sempre em andamento e fica de fora. É a fonte normal desde o 1º ciclo.
3. **Δvolume observado** (`basis: observado`) — fallback: o `volume` do agregado `period=ALL` é **acumulado** (confirmado empiricamente, monotônico), então `Δvolume/Δtempo` entre coletas estima vendas/dia. Precisa de `minHoursForRate` de histórico.

**2. Sua VAZÃO medida** (desde a v1.13.0) — o que o KPI "dias p/ escoar" usa quando existe. O ritmo do mercado é um teto que não descreve posição nenhuma: no mercado real de 14–20/08/2026 o dono vendeu **~3.300 un./dia liderando, ~570 un./dia com 1–100 un. à frente e ~200 un./dia com 100+**, liderando apenas **0,6% das últimas 48h** — e 40% das unidades saíram COM fila na frente. Três medidas saem de uma passada sobre o histórico que o tick já carrega (`measureRates`, nenhuma consulta nova):

| Medida | O que é | Cobertura mínima |
|---|---|---|
| `throughput.bands` | sua vazão (un./dia) por **faixa de profundidade da fila** (0, 1–100, 101–300, 301–800, 801+), com as vendas confirmadas atribuídas ao regime que as produziu; curva **isotônica** (mais fila nunca significa mais vazão) | 6h observadas + ≥1 venda |
| `throughput.dutyShare` | fração do tempo em que você esteve na FRENTE, com a duração típica de cada corrida (liderando × atrás da fila) | idem |
| `queue` | fluxo da fila à sua frente: **dreno × chegadas × saldo**, chegadas/dia, unidades por chegada e a **fila típica** (Δ de `yourUnitsAhead` entre ciclos com o MESMO preço seu) | 6h na janela de 48h; senão 7 dias, rotulado |

Mais o **fluxo listagem a listagem** (`trackFlow`, no brain, custo O(livro) por tick): no jogo o preço de uma vitrine é imutável — reprecificar é fechar e reabrir com outro `ssi` —, então **`ssi` novo = chegada** e **`ssi` que some = morte**. Daí saem a taxa de chegadas por preço (λ), quantas unidades cada uma traz e **quanto tempo elas duram** (mediana ~22 min neste mercado; dumps ≤22k, ~16 min). Só a região **fresca** do livro conta: nos ticks de 2 min o coletor busca uma página e remonta a cauda do merge, então além do `freshEdge` nada nasce nem morre. A janela dos alertas de dump (`dumpWindow`) é um recorte desse mesmo rastreio — um fato, um dono.

**Vazão de regime = faixa medida × liderança de AGORA.** A vazão por faixa é propriedade estável do mercado (mede-se em 7 dias); quanto você fica na frente muda de um dia para o outro. Por isso o regime é recomposto como `duty_agora·(vazão liderando) + (1−duty_agora)·(vazão na fila típica)`, com `duty_agora` vindo do fluxo das últimas horas — a mesma conta que a ladder faz no seu preço, para KPI e ladder não brigarem. A vazão de calendário realizada na janela medida fica ao lado como contraste: a diferença entre as duas é o que denuncia mudança de regime.

**Como o KPI é calculado.** `projectClearance` integra a vazão medida enquanto a fila anda: a fila de agora relaxa até a fila típica no tempo de vida de uma listagem (ou segue o saldo medido, quando ele passa do ruído — dreno e chegadas são da ordem de milhares/dia e a diferença entre eles costuma ser <1%), e o restante do estoque sai na **vazão de regime**. O "tempo até chegar à frente" (`waitToFront`) é a sua **espera medida** (corrida bloqueada média, esticada se a fila de agora estiver mais funda que a típica); sem amostra, o modelo M/G/∞ do fluxo — `P(nenhuma oferta melhor) = e^(−λ·L)`, que previu 0,6% de liderança contra 0,6% medidos em 20/08/2026.

**Ladder** — cada preço candidato é projetado pelo fluxo de chegadas **melhores que ele**: `Lidera ~` é `e^(−λ(p)·L(p))`, `Vazão est.` é `duty·(vazão liderando) + (1−duty)·(vazão na fila que se forma ali)` e `~Escoa tudo` sai da mesma integração. É assim que "vale a pena cortar 300z?" vira número.

Sem cobertura para medir, tudo cai no ritmo do mercado — **sempre rotulado** no KPI, no insight e no briefing ("teto do mercado" × "sua vazão medida"). A precisão sobe sozinha conforme a coleta acumula.
### O que vira notificação (e o que não vira)

O feed do dashboard recebe **tudo**; o Discord/toast só recebe o que passa na política (`gateNotify`, no engine). O motivo é medido: em 14–20/08/2026 saíram **192 alertas de "🟢 Oportunidade" em 5 dias** (39/dia no pico) com lucro estimado **mediano de 16.478z**, 41% deles com lucro **zero**, e a mesma stack repetindo a cada 2 min sempre que sumia e voltava da página observada do livro. Alerta que chega toda hora vira ruído — e leva junto o alerta bom.

Três travas, todas auditáveis (o motivo da recusa fica no feed e no log):

| Trava | O que faz |
|---|---|
| **Identidade** | cada listagem (`ssi`) notifica **uma vez**; sumir e voltar não é oportunidade nova |
| **Materialidade** | limiar por tipo (lucro absoluto **e** margem; salto de patamar; recomendação realmente diferente) |
| **Cadência** | cooldown por tipo + teto de 6 notificações/hora; dentro do cooldown só passa o que for 2× melhor que o último |

| Notificação | Quando dispara | Padrão |
|---|---|---|
| 💰 **Venda sua** | queda de estoque numa vitrine sua (ou sumiço a confirmar) | sempre — dinheiro entrando não passa pela política |
| 🟢 **Oportunidade (dump)** | stack comprável aparece no livro | lucro ≥ **300.000z** *e* margem ≥ **20%** sobre o custo (`notify.dumpMinProfit`, `notify.dumpMinMargin`), 1 listagem = 1 alerta, cooldown de 2h |
| ⚔️ **Undercut** | você era 1º e deixou de ser | cooldown de 20 min; o texto traz o impacto MEDIDO ("sua vazão cai de ~2.765 para ~360 un./dia") |
| ⚡ **Ação** | recomendação muda para `cortar`/`ajustar`/`listar` | só quando a ação ou o alvo mudam de verdade (±2% no alvo é ruído), cooldown de 30 min |
| 📈/📉 **Escoamento** | sua vazão medida **dobra ou cai pela metade** | novidade da v1.14.0 — compara com o último patamar NOTIFICADO (não com o tick anterior), cooldown de 6h |

Replay dos alertas reais de 14–20/08 com a política ligada: **192 → 2** (os dois de 57–58% de margem, 336k e 561k de lucro). Ajuste os limiares em `config.notify` (mesmas chaves de `DEFAULT_NOTIFY` no engine) se quiser mais ou menos conversa.


### Motor de ação ("Ação agora")

Cada ciclo, o engine reduz o livro a **uma recomendação acionável** (`decideAction`, só no lado VENDA), avaliando regras fixas nesta ordem — os números vêm da auditoria de 14/08/2026 (stacks ≤90 un. drenaram em 2–15 min; captura ~97% liderando vs ~18% na fila; dumps ≤22k sumiram em 8–20 min):

| Regra | Gatilho (defaults em `config.advice`) | Ação |
|---|---|---|
| `R0-fora-do-livro` | sua loja não está no livro | **listar** 1z abaixo do concorrente não-dump mais barato |
| `R2-fila-tier` | fila na sua faixa (até `tierBandZ`=1.000z abaixo) ≥ `tierQueueMax`=120 un. | **cortar** para 1z abaixo do não-dump mais barato à frente (piso `hardFloor`) |
| `R2-seca` | ≥ `dryMinutes`=45 min sem venda sua entre `dryHourStart`–`dryHourEnd` (16h–23h) com fila à frente | idem |
| `R4-dump-na-frente` | corte dispararia, mas só há dump (< `dumpFollowFloor`=22.500z) na frente | **esperar** — nunca cortar atrás de dump |
| `R3-empate` | concorrente EMPATADO no seu preço (empate vende antes de você) | **ajustar** −1z |
| `R5-lider` | 0 un. à frente | **manter** (informa a folga até o próximo) |
| `R1-stack-pequeno` | fila ≤ `smallStackMax`=60 un. | **esperar** (drenagem estimada informada) |
| `R1b-fila-media` | fila entre os dois gatilhos | **esperar vigiando** (informa o que dispararia o corte) |

Transversais: dump comprável no livro (≤ `dumpBuyMax`=22.000z e ≤ `dumpBuyMaxQty`=130 un.) vira sugestão de compra com custo e lucro estimado; nota de farmer recorrente abaixo de você ("vá direto 1z abaixo dele, sem escadinha"); aviso de preço redondo; dica da janela de renovação (vale de volume medido 14h–23h). Transições para `cortar`/`ajustar`/`listar` notificam (toast/Discord) **uma vez por mudança**; a aparição de dump comprável notifica na hora (`detectDumpOpportunity`). É heurística de apoio auditável — a regra disparada e os números do gatilho acompanham cada recomendação.

## Coleta educada (por que não toma 429)

A eficiência vem de pedir pouco e pedir certo, não de burlar proteção. Por padrão a coleta é sequencial, com intervalo entre requisições, jitter no ciclo e backoff exponencial que respeita `Retry-After`. São ~10 requisições por ciclo de 90s (~6/min) — muito abaixo de qualquer limite razoável.

Se mesmo assim o site responder 429/503 além de poucas tentativas, entra o **circuit breaker por fonte**: o grupo atingido (ex.: `ro.gnjoylatam.com:trading` — o site limita o `/trading` independentemente do market-price) entra em cooldown de 10 min (dobrando até 1 h enquanto persistir) e chamadas a ele falham na hora, sem tocar a rede; o resto da coleta segue normal. Recuar, nunca insistir — um limite atingido é sinal para reduzir cadência, não para contorná-lo. O estado fica visível no dashboard (banner âmbar + dot) e em `/api/state` (`collector.cooldowns`).

### Fonte alternativa do livro (Paramercado)

Quando o `/trading` oficial está em cooldown, o livro vem de **paramercado.com.br** — espelho comunitário do mercado LATAM com API JSON aberta (`/api/items`) cujo schema replica o oficial (até o `ssi`), com paginação de até 100 linhas. É **snapshot periódico** (o site atualiza a cada ~20–30 min; campo `last_scan`), enquanto o oficial é quase tempo real — por isso ele é fallback, nunca primário. O dashboard rotula o livro com a fonte e a hora do snapshot. As comparações entre ciclos (alertas Δ, vendas, inteligência de concorrentes) são **monotônicas por frescor**: qualquer par de fontes vale, desde que o dado novo seja mais recente que a linha de base — uma venda ocorrida entre o snapshot do espelho e a leitura oficial é real e é detectada; já um snapshot **mais velho** que o estado atual nunca sobrescreve nem gera comparação (senão ele "ressuscitaria" estoque e ecoaria vendas já registradas). `robots.txt` deles permite acesso geral (`User-agent: * → Allow: /`); a consulta respeita cache de `paramercadoRefreshMin` e o mesmo backoff/cooldown educado.

### Fallback de cookie (Cloudflare)

Testado, o Node acessa os endpoints normalmente. Se em algum momento o Cloudflare passar a desafiar requisições sem sessão, copie o cookie `cf_clearance` (e afins) do seu navegador para o campo `cookie` do `config.json`. É reuso da sua própria sessão de leitura, não bypass de proteção.

## Limitações conhecidas

- **Id do Server Action pode rotacionar** em deploys do site; a série diária para com aviso no log até recapturar o id (ver *Série diária*). Enquanto isso a velocidade cai no fallback `observado` e o resto do tracker segue normal.
- **Faixa histórica:** `min/max` do `period=ALL` são extremos históricos de meses (podem ser ordens de grandeza acima e abaixo do preço de hoje), úteis como contexto, não como preço atual. As recomendações usam a frente do livro e a média praticada.
- **Coluna "Un. à frente"** é cumulativa da fila inteira: para vitrines listadas *abaixo* das suas, inclui as suas unidades (factual — elas vendem antes). O cabeçalho tem tooltip explicando.
- **Rate limit do `/trading` oficial** distingue o cliente (o navegador passa, requisições de script tomam 429 no mesmo IP). O tracker **não** tenta imitar navegador nem contornar o filtro — em cooldown, o livro vem do fallback Paramercado (20–30 min de atraso) até o limite expirar. A detecção de vendas herda esse atraso enquanto estiver na fallback.

## Estrutura

```
ro-market-tracker/
  lib/engine.js       MOTOR: contrato do site, posicionamento, medições, insights, briefing
  server.js           runtime LOCAL (fs, HTTP, toast, loop de coleta)
  cloud/src/          runtime NUVEM: collector, brain, watchdog e dashboard (mesmo motor)
  cloud/schema.sql    esquema do D1
  cloud/DEPLOY.md     passo a passo do deploy
  public/             dashboard sem framework (index.html, styles.css, app.js)
  scripts/            sync de config, backfill e migração local→D1
  test/               node --test (engine, pipeline de nuvem, worker HTTP)
  docs/               prompt de análise por LLM
  data/               gerado em runtime (ignorado pelo git)
```

## Análise por LLM ("me diga o que fazer")

Aponte qualquer agente/LLM para o briefing: **`GET /api/briefing`** (ou `data/BRIEFING.md` no runtime local), regenerado a cada ciclo com o cenário completo — posição, livro, série diária com tendências, vendas registradas, concorrentes, feed de eventos, modelo de farm, regras de interpretação e o mapa dos dados brutos. Um prompt pronto está em [`docs/prompt-analise.md`](docs/prompt-analise.md); o `AGENTS.md` da raiz redireciona agentes de análise para lá automaticamente.

## Feed de eventos

Log cronológico persistente (`data/news.jsonl` + painel no dashboard, com filtros por categoria): vendas suas, movimentos de concorrentes (reposição, corte abaixo do seu preço, sumiço classificado), mudanças de mercado (deltas de fila/frente/rank, fechamento do dia da série), e transições da coleta (429/cooldown, troca de fonte, normalização). Os insights mostram o retrato de agora; o feed é a memória do que aconteceu.

## API local

- `GET /api/state` — estado computado mais recente (todos os servidores/lados, feed, concorrentes).
- `GET /api/history?server=<servidor>&side=VENDA&hours=72` — série para o gráfico.
- `GET /api/news?category=venda&limit=100` — feed de eventos (categorias: venda, concorrente, mercado, coleta).
- `GET /api/briefing` — briefing markdown completo para análise (LLMs/humanos).
- `GET /api/refresh` — dispara uma coleta imediata.
