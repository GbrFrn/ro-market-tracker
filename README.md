# Market Tracker

Terminal de mercado para as lojas de jogadores do Ragnarok Online LATAM (`ro.gnjoylatam.com`). Você escolhe um item e ele coleta o livro de ofertas a cada 2 minutos, reconstrói o livro completo, acompanha os concorrentes por personagem e responde à pergunta de quem vende: estou precificado para equilibrar rapidez de saída com preço, e o que faço agora?

A conta que ele faz não é a do mercado, é a sua. Quanto você escoa por dia em cada profundidade de fila, quantas lojas entram na sua frente por hora, quanto tempo elas duram e quantas horas faltam para o seu estoque acabar.

Node.js 18+ e nada mais. Sem dependências, sem build, sem `npm install`.

## Como rodar

```bash
npm run setup      # assistente: busca o item no site e escreve o config.json
node server.js     # dashboard em http://127.0.0.1:5607
```

O assistente pergunta cinco coisas (servidor, item, nome das suas lojas, nome do app e fuso) e confere no livro se as suas vitrines aparecem. Para repetir a instalação sem prompts:

```bash
node scripts/setup.mjs --server FREYA --item "Elunium" --shop "MINHA LOJA"
```

Se preferir editar à mão, copie `config.example.json` para `config.json`. Três campos decidem tudo:

| Campo | O que é | Como descobrir |
|---|---|---|
| `itemId` | id numérico do item no site | o assistente resolve; à mão, abra o *shop search* e leia o `itemId` da linha |
| `searchWord` | termo de busca | o nome do item como o site escreve |
| `shopNameMatch` | trecho do nome das suas lojas | sem acento e em maiúsculas; casa "MINHA LOJA", "Minha Loja 2" |

O resto tem default razoável, inclusive os gatilhos do motor de ação, que são relativos ao mercado e por isso servem tanto para um consumível de 20k quanto para um equipamento de 200M. `appName` e `ticker` renomeiam a interface inteira.

### 24/7 na nuvem (opcional)

O mesmo motor roda em quatro workers Cloudflare no plano gratuito, com dashboard protegido por senha:

```bash
npm run setup:cloud   # cria a base D1, prepara os wrangler*.jsonc e aplica o esquema
npm run deploy:all
```

O assistente termina imprimindo os dois comandos de segredo que faltam (senha do dashboard e webhook do Discord). Passo a passo completo em [`cloud/DEPLOY.md`](cloud/DEPLOY.md).

`npm run config:sync` é a única forma correta de mexer no `CONFIG_JSON`: são quatro cópias, e config duplicada é config divergente. `npm run config:check` falha se alguma sair de sincronia.

## O que ele entrega

- **KPIs de mercado**: menor preço à venda, média e faixa praticadas, volume, sua posição na fila e o tempo para escoar o estoque na sua vazão medida.
- **Livro de ofertas completo**: reconstruído além do limite de 20 linhas do site, com suas lojas destacadas e as unidades à sua frente.
- **Escoamento medido**: vazão por profundidade de fila, quanto do tempo você lidera, fluxo de chegadas na sua frente e a vida das listagens ([detalhes](docs/escoamento.md)).
- **Trade-off de preço**: três estratégias simuladas (rápido, equilíbrio, margem) com a fila resultante, quanto do tempo você lideraria ali e em quanto tempo o estoque sairia.
- **Ação agora**: uma recomendação por ciclo (`manter`, `esperar`, `cortar para X`, `ajustar`, `listar`), com a regra que disparou e os números do gatilho.
- **Memória de concorrentes** por personagem: vendas estimadas, reposições, cortes sobre o seu preço, liderança e sumiços classificados, com selos como "farmer recorrente" e "reage a você".
- **Detecção das suas vendas**: queda de estoque entre ciclos vira venda registrada; sumiço total vira pendência, conciliada com o volume do servidor.
- **Notificações filtradas**: Discord e toast só para o que muda decisão ([critérios](docs/notificacoes.md)).
- **Alertas por delta** no topo dos insights: frente do livro moveu, seu rank mudou, loja nova entrou na sua frente, loja saiu.
- **Painel Farm & Faturamento**: se você produz o item, informe unidades por hora e horas por dia; ele compara a entrada com a sua vazão e diz se o estoque zera ou cresce.
- **Briefing para LLM**: `/api/briefing` gera um markdown com cenário, medições e regras de interpretação, pronto para colar num agente de análise ([prompt](docs/prompt-analise.md)).
- **Gráficos** de preço médio, frente do livro, seu preço e sua fila ao longo do tempo, mais o volume diário com faixa min-máx.
## Configuração (`config.json`)

Copie de `config.example.json`. O arquivo real fica fora do git porque guarda o nome das suas lojas, o webhook do Discord e, se precisar, o cookie.

| Campo | Significado |
|---|---|
| `appName` / `ticker` | Marca da interface. `ticker` vazio = iniciais do nome do item. |
| `itemId` / `itemName` / `searchWord` | Item alvo. `searchWord` é a busca textual; o filtro final é por `itemId`. |
| `shopNameMatch` | Trecho do nome das suas lojas (sem acento, maiúsculas). |
| `servers` | Servidores monitorados (ex.: `["FREYA"]`). |
| `primarySide` | Lado monitorado. Só existe `VENDA` (ver *Escopo*). |
| `timeZone` | Fuso das horas exibidas e dos baldes de volume por hora. |
| `deepBook` | `true` mescla as duas ordenações para reconstruir o livro completo. |
| `dailyVolume` | Vendas/dia fixas para o cálculo de escoamento. `0` = medir automaticamente. |
| `farmPerHour` | Default do painel Farm: unidades produzidas por hora de jogo ativo. |
| `dailySeriesRefreshMin` | Intervalo entre coletas da série diária. Default 30, já que ela só ganha uma linha por dia. |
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
| `pollIntervalSec` / `jitterSec` / `requestGapMs` | Cadência da coleta local. Os defaults são conservadores. |
| `collectEnabled` | `false` = este processo só serve o dashboard (use quando a nuvem já coleta; dois coletores dobram a carga na fonte). |
| `port` / `host` | Onde o dashboard local sobe. `127.0.0.1` = só local. |
| `cookie` / `userAgent` | Cabeçalhos da coleta (ver *Fallback de cookie*). |

## Escopo

Um item, do lado **VENDA**, em um ou mais servidores. O lado COMPRA (ordens de compra de terceiros) existiu e foi removido: não entrava em nenhuma decisão de quem vende e custava metade das linhas de histórico e um fetch a cada 4 minutos. A oportunidade de comprar barato para revender continua viva no livro de VENDA, como alerta de dump.

## Como funciona

O site é Next.js com renderização no servidor: não há API pública de mercado, então os dados saem do payload RSC e o livro é reconstruído mesclando as duas ordenações. Cada assunto tem uma página própria:

- [Como funciona](docs/como-funciona.md): contrato do site, reconstrução do livro, série diária, coleta educada e limitações conhecidas.
- [Velocidade de escoamento](docs/escoamento.md): como a sua vazão é medida e como o "dias p/ escoar" é calculado.
- [O que vira notificação](docs/notificacoes.md): a política que separa o imperdível do ruído.
- [Motor de ação](docs/motor-de-acao.md): as regras que viram a recomendação do ciclo.
- [Prompt de análise](docs/prompt-analise.md): para jogar os dados num LLM e pedir estratégia.
- [Deploy na Cloudflare](cloud/DEPLOY.md): os quatro workers, o D1 e os segredos.

## Estrutura

```
ro-market-tracker/
  lib/                MOTOR (um subsistema por arquivo: sources, position, rates,
                      flow, advice, notify, sales, alerts, intel, briefing)
  server.js           runtime LOCAL (fs, HTTP, toast, loop de coleta)
  cloud/src/          runtime NUVEM: collector, brain, watchdog e dashboard (mesmo motor)
  cloud/schema.sql    esquema do D1
  cloud/DEPLOY.md     passo a passo do deploy
  public/             dashboard sem framework (index.html, styles.css, app.js)
  scripts/            sync de config, backfill e migração local→D1
  test/               node --test (engine, pipeline de nuvem, worker HTTP)
  docs/               como funciona, escoamento, notificações, motor de ação
  data/               gerado em runtime (ignorado pelo git)
```

## Análise por LLM ("me diga o que fazer")

Aponte qualquer agente/LLM para o briefing: **`GET /api/briefing`** (ou `data/BRIEFING.md` no runtime local), regenerado a cada ciclo com o cenário completo, posição, livro, série diária com tendências, vendas registradas, concorrentes, feed de eventos, modelo de farm, regras de interpretação e o mapa dos dados brutos. Um prompt pronto está em [`docs/prompt-analise.md`](docs/prompt-analise.md); o `AGENTS.md` da raiz redireciona agentes de análise para lá automaticamente.

## Feed de eventos

Log cronológico persistente (`data/news.jsonl` + painel no dashboard, com filtros por categoria): vendas suas, movimentos de concorrentes (reposição, corte abaixo do seu preço, sumiço classificado), mudanças de mercado (deltas de fila/frente/rank, fechamento do dia da série), e transições da coleta (429/cooldown, troca de fonte, normalização). Os insights mostram o retrato de agora; o feed é a memória do que aconteceu.

## API local

- `GET /api/state`: estado computado mais recente (todos os servidores/lados, feed, concorrentes).
- `GET /api/history?server=<servidor>&side=VENDA&hours=72`: série para o gráfico.
- `GET /api/news?category=venda&limit=100`: feed de eventos (categorias: venda, concorrente, mercado, coleta).
- `GET /api/briefing`: briefing markdown completo para análise (LLMs/humanos).
- `GET /api/refresh`: dispara uma coleta imediata.
