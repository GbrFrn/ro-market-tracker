# Changelog

> Os números, incidentes e calibrações citados aqui vêm do **deployment de
> referência** que originou o projeto (um consumível do servidor de referência,
> coletado de 14/08/2026 em diante). Eles são o registro de por que cada
> decisão existe — o código em si não conhece item nenhum.

Formato baseado em [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/). Versionamento [SemVer](https://semver.org/lang/pt-BR/).

## [1.19.0] — 2026-08-20

### Corrigido: nome de loja no CHANGELOG

A entrada da primeira versão citava o nome das lojas do deployment de referência, o que identificava o dono dentro do jogo. A verificação que eu tinha feito antes do primeiro commit falhou por um motivo bobo e importante: `grep -i` não dobra caixa em caractere acentuado, então o nome em maiúsculas passou por um filtro escrito em minúsculas. Toda checagem de vazamento agora normaliza acento e caixa antes de comparar.

O nome saiu do arquivo e de todos os commits (`git filter-branch`), e o repositório foi recriado do zero para não sobrar objeto órfão alcançável por SHA. De quebra, o CHANGELOG deixou de citar item, servidor e nomes dos workers publicados: o registro técnico não precisa deles.

### Adicionado: modo demo e CI

- **`npm run demo`** sobe o dashboard com um mercado inventado (item, lojas, vendedores e histórico de 3 dias), sem rede e sem tocar na sua configuração. Os números passam pelo mesmo motor do runtime real, então a tela mostra cálculo, não desenho. Serve para ver o projeto antes de configurar e é a origem das imagens do README.
- `server.js` aceita `MT_CONFIG` e `MT_DATA_DIR`, que é como o demo roda isolado.
- **GitHub Actions**: testes em Node 18, 20 e 22 a cada push e PR, mais checagem de sintaxe de todos os arquivos.
- Quatro badges no README: CI, Node 18+, zero dependências e licença. Todos verificáveis, nenhum contador de estrela.

## [1.18.0] — 2026-08-20

### Adicionado: o assistente leva até o ar

`npm run setup` agora pergunta **onde** você quer rodar antes de qualquer outra coisa. No PC, escreve o `config.json` e oferece subir o servidor. Na Cloudflare, conduz o caminho inteiro:

1. checa se existe sessão; se não, explica que a conta é gratuita, abre a página de cadastro e depois roda o `wrangler login`;
2. cria a base D1 ou reaproveita a que já existe;
3. escreve os quatro `wrangler*.jsonc` com nome e `database_id` no lugar;
4. cria as tabelas e sincroniza a configuração;
5. pergunta a senha do dashboard (sugere uma), publica e grava a senha logo depois do primeiro worker subir, para não existir janela com o dashboard aberto;
6. pergunta se você quer notificações, ensina onde achar o webhook do Discord e grava o segredo na análise e no vigia.

No fim imprime a URL e a senha. Nada de copiar comando de documentação.

Uma trava importante: se o projeto já tem workers publicados, o assistente sugere o nome atual e **não renomeia nada** sem você pedir. Nome de worker é endereço, e trocar criaria um conjunto novo com o antigo ainda coletando na mesma base.

### Mudado: README de 142 para 58 linhas

Ficou o que responde "isso serve para mim e o que preciso ter": descrição em um parágrafo, **tabela de requisitos mínimos** (Node 18+, sistema, disco, rede, conta Cloudflare opcional), instalação em um comando, o que o projeto faz em sete linhas e o índice da documentação. A tabela de configuração inteira virou `docs/configuracao.md`, e as rotas e o feed viraram `docs/api.md`.

## [1.17.0] — 2026-08-20

### Adicionado: assistente de configuração

- **`npm run setup`** pergunta cinco coisas e escreve o `config.json`. O item é **buscado no próprio site**: você digita "elunium", ele lista os itens negociados com id, volume e preço médio, e você escolhe pelo número. Ninguém mais precisa caçar `itemId` no DevTools. Depois confere no livro se as suas vitrines aparecem com o `shopNameMatch` informado.
- **`npm run setup:cloud`** cria a base D1 (ou reaproveita a existente), escreve os quatro `wrangler*.jsonc` a partir dos exemplos com nome e `database_id` no lugar, aplica o esquema e sincroniza a config. Termina imprimindo os dois comandos de segredo e o deploy, sem executá-los por você.
- Modo sem prompt para reinstalar: `node scripts/setup.mjs --server FREYA --item "Elunium" --shop "MINHA LOJA"`.

### Mudado: texto

- Os travessões saíram da documentação e dos comentários: 124 na doc e 334 no código, trocados por vírgula, dois-pontos ou ponto conforme a frase, com uma segunda passada para desfazer as vírgulas emendando orações independentes. Também saíram construções como "não é X: é Y", "nada de", "de propósito" e "é assim que vira número".
- README ganhou o caminho novo de instalação (dois comandos) e perdeu o tom de anúncio.

## [1.16.0] — 2026-08-20

### Mudado — estrutura: um subsistema por arquivo, comentário só onde ele paga

Passada de qualidade antes do código ficar público. Nenhuma regra de mercado mudou: o briefing gerado com o estado de produção saiu **byte a byte igual** ao anterior (fora duas linhas de cabeçalho encurtadas de propósito), e o posicionamento devolve os mesmos números.

- **`lib/engine.js` (2.179 linhas, 47 funções) virou 12 módulos** com um assunto cada — `util`, `sources`, `market`, `position`, `rates`, `flow`, `advice`, `notify`, `sales`, `alerts`, `intel`, `briefing` — e um barrel que preserva a superfície pública inteira. Os dois runtimes e os testes não mudaram uma linha de import. Maior arquivo agora: 431 linhas.
- **Funções gigantes divididas** pelo que cada pedaço faz: `computePositioning` (155) virou `rankBook` + `rateContext` + `priceAnchors` + `ladderRung` + `yourPosition` + 25 linhas de orquestração; `buildBriefing` (186) virou quatro seções que devolvem as próprias linhas; `pollOnce` (214) virou `collectMarket` + `collectSide` + 30 linhas de ciclo.
- **Comentário passou de narrativa a invariante**: sumiram os relatos de incidente com data e número (isso é o que o CHANGELOG existe para guardar) e as duplicatas do README. Ficou o "por que" que faz um código correto parecer errado — semântica invertida do site, empate pessimista, cauda velha sem veredito, o teto de 10 ms. Densidade de comentário no motor: 20% → 14%, e nenhum bloco de 20 linhas sobreviveu.
- **Documentação em camadas**: README (139 linhas) é a porta de entrada — o que é, como rodar em dois comandos, config e escopo. A profundidade foi para `docs/`: como funciona, escoamento, notificações, motor de ação, prompt de análise.
- `state.appName`/`state.ticker` também no runtime local (o dashboard já lia do config na nuvem).

## [1.15.0] — 2026-08-20

### Mudado — o repositório deixa de conhecer o item, a loja e a conta de alguém

Preparação para o código ser público. A regra que passa a valer: **nome próprio mora no `config.json`, nunca no código.** O deployment de referência continua exatamente como está — todos os seus valores viraram config.

- **Identidade por config** (`appIdentity` no engine): `appName` e `ticker` renomeiam título, aba, tela de login, toast e notificações do navegador. Sem `ticker`, ele sai das iniciais do nome do item (como um papel na bolsa). O HTML não carrega mais nome de item nenhum: quem preenche é o dashboard, a partir do `/api/state`.
- **Gatilhos do motor de ação viraram RELATIVOS ao mercado**: preço em % da média praticada, fila em HORAS DE FLUXO (`ritmo diário ÷ 24`). Os mesmos defaults servem para um consumível de 20k e para um equipamento de 200M — antes eram números em zeny calibrados para um item só. `adviceCfg(cfg, { avg, dailyRate })` resolve tudo UMA vez por ciclo, onde o mercado é conhecido, e quem já calibrou põe o absoluto no `config.advice` (ele vence). Sem mercado conhecido o gatilho fica `null` e a regra **não dispara** — melhor calada que chutando número.
- **Limiar de notificação de dump também virou relativo**: `dumpMinProfitPct` (2,5% da receita/dia em jogo) no lugar de 300.000z fixos — o mesmo "peso" em qualquer escala de preço. O absoluto continua disponível.
- **`CONFIG_JSON` tem UMA fonte**: `npm run config:sync` gera as quatro cópias a partir do `config.json` (sem segredos, sem os campos que só o runtime local usa) e `npm run config:check` falha se alguma sair de sincronia — o `deploy` roda o sync antes. O comentário "manter em sincronia" era um bug esperando acontecer.
- **Segredos e dados fora do versionamento**: `.gitignore` cobre `config.json`, os `wrangler*.jsonc` reais, `data/`, `reports/`, `.wrangler/` e os `.sql` gerados. Entram no lugar `config.example.json` e quatro `wrangler.*.example.jsonc` com placeholders.
- **Ícone próprio**: o sprite do jogo (material de terceiros) deu lugar a um `icon.svg` neutro — candlesticks na paleta do dashboard.
- **Estrutura**: `scripts/` (sync de config, backfill, migração local→D1, ponte D1 sem nome de banco hardcoded) e `docs/` (prompt de análise por LLM, agora com placeholders). Migrações one-off já aplicadas e SQL gerado saíram do repo.
- **Chaves de navegador e cookie renomeados** para prefixos neutros (`mt:`/`mt_auth`), com migração silenciosa das preferências antigas. Trocar o nome do cookie desloga uma vez — é o preço de não carregar a marca de ninguém no código.
- **LICENSE (MIT)**, `.gitattributes` (LF) e README reescrito para quem chega de fora: o que é, como rodar em 3 comandos, o que cada campo do config faz e qual é o escopo.
- **Testes novos (2)**: gatilhos relativos resolvendo para dois mercados de escalas opostas (e o absoluto do config vencendo), e a identidade derivada do config. Total: 60.

## [1.14.0] — 2026-08-20

### Mudado — notificação com POLÍTICA (fim do spam) e adeus ao lado COMPRA

**(a) 192 alertas de "🟢 Oportunidade" em 5 dias.** Medido no próprio feed: 39/dia no pico, lucro estimado **mediano de 16.478z**, **41% deles com lucro ZERO** — e a mesma stack repetindo a cada 2 min sempre que sumia e voltava da página observada do livro (118 un. a 19.998z dispararam 6 vezes em 20 min). O detector notificava direto, sem ninguém perguntando se aquilo merecia interromper o dono.

- **`gateNotify` no engine**: uma política, três travas auditáveis — **identidade** (uma listagem = um alerta; `ssi` que some e volta não é oportunidade nova), **materialidade** (limiar por tipo) e **cadência** (cooldown por tipo, teto de 6/hora, e dentro do cooldown só passa o que for 2× melhor). O feed do dashboard continua recebendo TUDO, agora com o motivo da recusa anotado na própria linha (`[sem notificação: margem 17% < mínima 20%]`).
- **Dump**: lucro ≥ **300.000z** *e* margem ≥ **20%** sobre o custo. Replay dos alertas reais de 14–20/08 com a política ligada: **192 → 2** (99% a menos), e os dois que passam são justamente os de 57–58% de margem (336k e 561k de lucro). O texto ganhou margem em % e "escoa em ~Xh na sua vazão medida" — o que decide se vale o capital.
- **Undercut** com cooldown de 20 min e **impacto MEDIDO** no texto ("sua vazão cai de ~2.765 para ~360 un./dia enquanto essa fila estiver na frente") — mesma frequência, muito mais decisão.
- **Ação** só re-notifica quando a recomendação muda de verdade: alvo mexendo ±2% é ruído do livro, não conselho novo.
- **📈/📉 Escoamento (NOVO)**: a notificação que só existe porque a v1.13.0 passou a medir a vazão — quando ela **dobra ou cai pela metade**, avisa com os números (fila típica, chegadas/h, vida das listagens). Compara com o último patamar NOTIFICADO, não com o tick anterior, e tem cooldown de 6h: oscilação não dispara.
- **Vendas suas seguem fora da política** — dinheiro entrando sempre avisa.

**(b) Lado COMPRA removido.** O livro de ordens de compra de terceiros não entrava em nenhuma decisão do dono (que só vende) e custava: um fetch gnjoy a cada 4 min, **metade das linhas de `history`**, metade do loop dos dois runtimes, mais o rastreio de fluxo e o blob de estado do lado inútil.

- `SIDES` tem uma entrada só; a terceira fatia do coletor virou **`AUX`** (série diária vencida OU cauda do livro VENDA). Sem o livro COMPRA disputando a vaga, **a cauda renova com muito mais frequência** — e é ela que alimenta o rastreio de fluxo do escoamento.
- Saem do dashboard os KPIs "Maior compra" e "Spread" e o seletor de lado; saem do estado `srv.COMPRA` e `srv.spread` (removidos no primeiro tick).
- A semântica invertida do site continua documentada e valendo (`VENDA` = `storeType=BUY`; direção sempre por `betterIsLower`). A oportunidade de comprar barato para revender (dump) vive no livro de VENDA e ficou intacta.

- **Testes novos (5)**: identidade (mesma listagem não repete), materialidade com os números REAIS de produção (mediana de 16k morre no lucro; 413k a 17% morre na margem; 561k a 57% passa), cadência (cooldown, "2× melhor" e teto por hora), ação repetida × ação diferente, e mudança de patamar da vazão (linha de base → 2,8× dispara → eco segurado pelo cooldown). Mais a fatia `AUX` sem pendência provando que agora ela não faz fetch nenhum. Total: 56.

## [1.13.0] — 2026-08-20

### Mudado — "dias p/ escoar" deixa de ser divisão pelo teto do mercado

**O número estava otimista por construção.** O modelo antigo tinha duas fases (fila drena no ritmo medido dela → estoque vende no seu ritmo LIDERANDO) e, no fundo, dividia o estoque por um ritmo único. Medindo os 6 dias de coleta acumulados (lado VENDA, 14–20/08/2026) apareceu o tamanho do erro:

- a vazão do dono **cai uma ordem de grandeza com a fila**: ~3.300 un./dia liderando, ~570 un./dia com 1–100 un. à frente, ~200 un./dia com 100+;
- ele **liderou 0,6% das últimas 48h** (17% nos 7 dias) — dividir o estoque pelo ritmo de liderança projetava um dia inteiro de ponta que nunca acontece;
- **40% das unidades vendidas saíram COM fila na frente** — o modelo "só vende quem lidera" também estaria errado no sentido oposto;
- a fila à frente **recebe tanto quanto drena** (~4.900 un./dia dos dois lados, saldo <1%): "unidades à frente ÷ ritmo" prometia uma abertura de fila que o fluxo não sustenta.

**O que passa a valer** (tudo de UMA passada sobre o histórico que o tick já carrega — nenhuma consulta nova):

- **`measureRates` reescrito** — devolve `throughput` (sua vazão por **faixa de profundidade da fila**, com vendas confirmadas atribuídas ao regime que as produziu, curva **isotônica**: mais fila nunca significa mais vazão; + duty cycle e duração típica das corridas liderando × bloqueado) e `queue` (dreno × chegadas × **saldo** × fila típica, janela de 48h com fallback rotulado de 7d). `queueDrain` saiu; `frontRate` continua, agora com base correta.
- **Atribuição da venda ao regime**: a venda é DETECTADA no fim do ciclo (na nuvem, no tick do brain ~1 min depois) — ela pertence ao último intervalo fechado antes dela. Sem essa folga, toda venda caía no regime seguinte e 2 min de liderança levavam o crédito da fila inteira.
- **Fluxo listagem a listagem (`trackFlow`)**: no jogo o preço de uma vitrine é imutável (reprecificar = fechar e reabrir com outro `ssi`), então **`ssi` novo = chegada** e **`ssi` que some = morte**. Daí saem λ(preço) — quantas lojas/hora entram na sua frente e com quantas unidades — e **quanto tempo elas duram** (mediana 22 min aqui). Custo O(livro) por tick, no brain, em chave própria (`flow:<servidor>`) fora do `state` (que é servido a cada poll do dashboard).
- **Duas armadilhas fechadas no rastreio**: (a) *cauda velha* — nos ticks de 2 min o coletor busca só a página crítica e remonta a cauda do merge, então o coletor agora publica o `freshEdge` e além dele nada nasce nem morre; (b) *primeira vista* — no 1º tick o livro inteiro parece novo, e semear sem registrar chegada evita um pico fantasma de λ.
- **`projectClearance`**: a fila de agora relaxa até a fila típica no tempo de vida de uma listagem (ou segue o saldo medido, **quando ele passa do ruído**) e o estoque sai na vazão da faixa durante o transiente e na vazão de regime depois. Um modelo determinístico não volta à frente sozinho — é o duty cycle que representa as rajadas de liderança.
- **`waitToFront`**: "tempo até chegar à frente" passa a ser a **espera medida** (corrida bloqueada média, esticada se a fila de agora está mais funda que a típica); sem amostra, o modelo M/G/∞ do fluxo — `P(nenhuma oferta melhor) = e^(−λ·L)`. Calibração: com λ=4,97/h e L=1,05h o modelo previa 0,6% de liderança; o medido foi 0,6%.
- **A vazão de regime é recomposta com o duty de AGORA**: a vazão por faixa é propriedade estável (por isso mede em 7d), mas o quanto você fica na frente muda de um dia para o outro — e a vazão de calendário realizada carrega o duty ANTIGO junto. Com o fluxo medido, o regime vira `duty_agora·frente + (1−duty_agora)·fila`, a mesma conta do degrau da ladder no seu preço (KPI e ladder deixam de brigar). No livro de 20/08: 17% de liderança nas 68h medidas × 5,5% no fluxo das últimas horas ⇒ 836 → 502 un./dia; o insight mostra os dois — é a diferença entre eles que denuncia mudança de regime.
- **Ladder projeta preço a preço**: colunas novas **Lidera ~** (`e^(−λ(p)·L(p))`) e **Vazão est.** (`duty·frente + (1−duty)·fila que se forma ali`), e `~Escoa tudo` no lugar de "~Escoar". "Vale a pena cortar 300z?" virou número: no livro de 20/08, 20.999z ⇒ 16% de liderança e 9h para escoar 266 un.; 23.497z ⇒ 6% e 13h.
- **Painel Farm agora usa a SUA vazão**, não a do mercado inteiro: sustentabilidade é farm × o que VOCÊ escoa (o mercado absorver 2.000 un./dia não adianta se as suas saem a 380).
- **KPI, insight e briefing dizem em cima de que evidência estão**: horas observadas, unidades vendidas, vazão por faixa, saldo da fila (com "dentro do ruído" quando é ruído) e as chegadas na sua frente. Sem cobertura, "teto do mercado", rotulado como sempre.
- **Um fato, um dono**: o rastreio de vida dos dumps (`trackDumpLifetimes`, segundo mapa `open` sobre o mesmo livro) foi absorvido pelo fluxo — `dumpWindow(flow, cfg)` é um recorte dele. `state.dumpStats` é removido do blob no primeiro tick.
- **Backfill**: `node cloud/backfill-flow.mjs` semeia `flow:<servidor>` com os `listed`/`delisted` que a tabela `events` já guarda (150 vidas medidas, mediana 22 min, 7,2 KB) — a medição nasce pronta em vez de "calibrando".
- **λ do duty com +1 chegada (Laplace)**: "nenhuma chegada abaixo deste preço na janela" não prova que ninguém aparece — sem a correção, um corte fundo prometia 100% de liderança em cima de amostra zero. A correção some sozinha conforme as chegadas se acumulam.
- **Gravação do fluxo só quando algo nasce ou morre** (contador `seq`): reescrever ~8 KB por tick para mexer só no carimbo é a gordura que derrubou o brain em 18/08.
- **Testes novos (9)**: vazão por faixa + atribuição da venda ao regime + isotônica; saldo de fila no ruído; `projectClearance` (transiente × regime, vazão zero = não escoa, sem base = null para o chamador rotular); `waitToFront` nas três bases; λ/duty por preço; `computePositioning` medido × rotulado; `trackFlow` (semeadura, cauda velha, livro vazio/atrasado); costura brain → `rates:` → coletor. Total: 51. Perfil local com blobs de produção: `measureRates` 0,54 ms (só nos ticks de recálculo), `trackFlow` 0,013 ms, `flowCurve` 0,077 ms, blob do fluxo 0,15 ms — na nuvem o tick do brain seguiu em ~9-10 ms de CPU, dentro do teto do free.

## [1.12.0] — 2026-08-18

### Mudado — intel POR VENDEDOR e vigia de DADO (apagão nº 4 do brain + buraco de 5h da coleta)

**Dois incidentes no mesmo dia, causas diferentes.**

**(a) Buraco de 5h na coleta (05:40→10:40Z / 02:40→07:40 local).** O worker de coleta rodou os ~150 ticks da janela em plena saúde (analytics: 100% `success`, 0 erros, CPU p99 8-9 ms) e **não gravou uma linha**: a fonte oficial falhava a cada tick e o espelho Paramercado estava congelado no MESMO intervalo (último `last_scan` publicado às 05:36Z, voltou 10:39Z) — quando os dois crawlers cegam junto, é o site que caiu. Como o fallback só entrega dado com `dataTs` mais novo que a base, nada foi gravado. **E ninguém avisou**: o watchdog vigiava `beat`, que avançou o tempo todo. *Vigiar batimento não é vigiar dado.*

- **Watchdog ganhou a checagem de DADO**: `MAX(t)` de `history` parado >12 min com o coletor VIVO ⇒ alerta **COLETA CEGA** (texto próprio: fonte fora, não worker morto) + notícia no feed + normalização quando volta. Se o `beat` também parou, essa checagem é pulada — um apagão, um alerta.

**(b) Apagão nº 4: o worker de análise estourando a CPU.** Previsto no CHANGELOG da v1.10.0 ("brain media 28-39 ms e AINDA depende de burst") e chegou: **322 de 730 invocações mortas por `exceededResources` em 18/08 (44%; 20% em 17/08)**, com rajadas de 04h-11h em que ~85% dos ticks morriam. Perfil com blobs de produção: o tick mediano gastava 22-27 ms (teto 10) e o blob `intel` (246 KB) respondia por ~80% disso — parse + stringify + bind do elenco INTEIRO a cada 2 min, para tocar ~25 vendedores. Os outliers de 100-190 ms eram os ticks de recálculo de medições, que traziam 7 dias de `history` (4,5 mil linhas) para o isolate.

- **`intel` deixou de ser blob**: agora é **uma linha kv por vendedor** (`intel:s:<sellerKey>`), com as pendências em `intel:pending`. O tick lê só o elenco que pode mudar (livro atual + livro anterior + pendências + fantasmas `LOJA:<nome>`) e reescreve **só quem mudou** (marcação de sujos no engine: `intel.dirty`/`intel.removed`). Custo por tick vira função do LIVRO, não da idade do tracker.
- **Tabela de concorrentes INCREMENTAL**: `E.sellerCard` reconstrói o card de um vendedor só; os demais são preservados no `state` e reordenados (`E.finalizeCards`), com as cores atribuídas sobre os cards (`E.assignColorSlotsToCards`, mesma regra de slots/roubo). Uma "slow lane" revalida 6 cards antigos por tick para o 7d dos ausentes decair. Cards gravados antes desta versão (sem `key`) seguem exibidos até o vendedor reaparecer.
- **Séries por vendedor podadas na escrita** (`E.trimSeller`): nada além de 7 dias (nenhuma métrica exibida olha mais longe) e tetos menores — registro médio de ~1,6 KB → ~1 KB.
- **Poda do elenco saiu do caminho quente**: o teto estrutural (≤7d, máx. 150 por recência) passou para a rotação diária, usando um índice `key + lastSeen` resolvido por `json_extract` no SQLite.
- **Volume por hora agora é INCREMENTAL** (`volHours:<server>`): o brain soma o Δ do próprio tick num balde dia×hora (janela de 7 dias) em vez de varrer 7 dias de `history` a cada recálculo. Backfill na migração.
- **`queryHistorySlim` filtra `yourPrice IS NOT NULL` no SQLite**: `measureRates` descarta essas linhas de qualquer jeito — em modo repondo estoque, 100% do que vinha era lixo.
- **Escritas em LOTE (medido na nuvem, pós-deploy)**: com o intel em linhas, o tick passou a emitir ~25 statements de upsert em vez de 1 — e statement no D1 custa CPU do isolate (~0,3-1 ms cada, já medido na v1.11.0), então o tick ficou em 15-19 ms mesmo com 10× menos bytes. Agora vendedores sujos vão num único `INSERT ... VALUES (?,?),(?,?)... ON CONFLICT DO UPDATE` por lote de 40, e eventos/notícias do tick (5-15 statements) idem, em lotes de 33. **Bytes não são a única moeda: roundtrip de statement também é.**
- **Leitura do tick numa ÚNICA ida ao D1** (medido depois do lote: ticks quentes ainda em 13-15 ms): o brain fazia ~10 leituras soltas (`lock:brain`, `snap`, `state`, `lastCycleOk`, `intel:pending`, `restockMode`, `rates:*`, `volHours:*`, `lastRotate`) — a mesma gordura que o coletor cortou na v1.11.0 e que o brain nunca tinha recebido. Agora tudo vem num `kvGetMany`, e a liberação do `lock:brain` entrou no batch final (o `finally` só age em erro).
- **Perfil medido com os blobs reais de produção** (mesma máquina, mediana de 5 execuções): tick normal **6,2 → 2,2 ms**; tick com recálculo **9,9 → 5,4 ms**; degradado 1,1 → 1,0 ms.
- **Migração**: `node cloud/migrate-intel.mjs` gera o SQL (blob → linhas + backfill dos baldes) e `wrangler d1 execute --file` aplica. O blob `intel` fica como cópia de segurança até ser removido à mão.
- **Testes novos (7)**: intel parcial (ausente não é lido nem reescrito); cards incrementais (tocado atualiza, ausente preservado com a cor, card sem vendedor no banco sai); cards legados sem `key` sobrevivem ao deploy e não duplicam; poda na rotação diária; baldes de volume (Δ positivo, janela de 7 dias) e o acúmulo pelo brain; watchdog de COLETA CEGA (alerta + normalização) e ausência de alerta duplo com o coletor morto. Total: 42.

## [1.11.0] — 2026-08-17

### Mudado — coleta em FATIAS de cron (apagão nº 3: a plataforma retirou a tolerância de burst do coletor)

**O incidente.** 17/08 02:09→~09:00 local (~7 h): todo tick do worker de coleta morria com `exceededCpu` a `cpuTime=10` cravados, sem log — o watchdog alertou COLETA parada e o intradiário parou de gravar. Nenhum deploy no meio, fontes respondendo em ~0,15 s, blobs pequenos (snap 8 KB, paraCache 4 KB): nada NOSSO mudou. A v1.10.0 estimava a fatia de coleta em ~2-4 ms, mas o custo real medido era **13-21 ms** (~2-3 ms de CPU por fetch+parse RSC × 5-7 por tick) — acima do teto de 10 ms do free, vivendo da MESMA tolerância de burst que causou os apagões 1 e 2. O burst é cortesia por isolate, não contrato: quando a Cloudflare parou de tolerar, o kill duro nem executava o `finally` (lock ficava armado, bloqueando também o `/api/refresh` em ~75% da janela).

**A solução: nenhuma invocação depende de burst.** Medição no tail pós-fatiamento inicial: cada fetch+parse gnjoy custa **~4-5 ms** (fetch+TLS+inflate+decode do flight de ~230 KB — o payload do site cresceu; o objeto útil de 7 KB fica a 97% do fim) e o overhead fixo (9 idas ao D1) somava mais uns ~2-3 ms — duas fatias com 2 fetches ainda mediam 12 ms. Regra final: **UM fetch gnjoy por invocação**, TRÊS crons no mesmo worker (cada invocação com o SEU orçamento de 10 ms; alvo ~7-8 ms):

| Cron | Fatia | Faz | Fetches |
|---|---|---|---|
| `*/2` (pares) | **VENDA** | FRENTE do livro VENDA (ordenação crítica) → `history` VENDA + `snap` + `beat` | 1 |
| `1-59/4` (1,5,9,…) | **MARKET** | agregado do site (min/máx/média/mVol — ΔmVol corrobora vendas) → `snap.market` + evento + `beatB` | 1 |
| `3-59/4` (3,7,11,…) | **COMPRA** | UMA ação por prioridade: série vencida OU cauda VENDA OU livro COMPRA → `history` COMPRA + `snap` + `beatB` | 1 |

- **Ordenações adaptativas** (`fetchTrading`): a crítica vem PRIMEIRO; página com <20 linhas = livro inteiro visto ⇒ demais ordenações puladas. `covered` no livro diz se há cauda além das páginas vistas. Nas fatias, `frontOnly` trava em 1 ordenação SEMPRE; o ciclo completo (testes/runtime local/`/api/refresh` legado) mantém o merge adaptativo.
- **Cauda com cadência própria**: com livro >1 página, a fatia VENDA posiciona pela frente fresca e funde a cauda conhecida (`tailRows` renovadas pela fatia COMPRA, TTL 10 min, ou o livro do tick anterior; linhas `mine` NUNCA são carregadas — vitrine sua fantasma enganaria o advice). Rank/undercut saem sempre da frente fresca; a cauda só dá profundidade (ladder/totalUnits).
- **`history` carrega o ÚLTIMO mercado conhecido** (≤4 min, da fatia MARKET) em vez de null quando o tick não coletou o agregado: mVol repetido entre linhas dá Δ=0 e o salto seguinte carrega o acumulado — Δ de vendas continua correto, com resolução de 4 min.
- **D1 em 3 idas por invocação (eram 9)**: `kvGetMany` lê todas as chaves num único SELECT…IN; a liberação do lock entrou no batch final (o `finally` só age em erro).
- **Lock 90 s → 45 s**: as fatias disparam a 1 min de distância; 90 s pulava a fatia seguinte, e um kill duro (sem `finally`) deixava o lock armado até o tick seguinte.
- **`/api/refresh` dispara a fatia VENDA** (um fetch cabe nos 10 ms da invocação HTTP; o ciclo completo era o que morria) — `collectSnapshot(env, {slice})`, sem opts = ciclo completo (testes/runtime local).
- **Cron budget free (5/conta): CHEIO** — collector 3 + brain 1 + watchdog 1 = 5. Um cron novo exige consolidar fatias (ou o plano pago, US$ 5/mês, que dá 30 s de CPU e dispensa o fatiamento inteiro).
- **`beatB`** (kv): heartbeat informativo das fatias secundárias (MARKET/COMPRA); o watchdog segue vigiando só `beat` (o insubstituível).
- **Janela dos dumps MEDIDA, não fixa**: os alertas de dump ("Janela curta: stacks assim sumiram em 8–20 min") citavam números da auditoria de 14/08 para sempre. Agora o brain mede a vida real de cada stack comprável (aparece no critério → some do livro; reprecificar para fora não conta como dreno; resolução ~2 min) em `state.dumpStats` (últimos 30 casos) e os textos usam o p25–p75 medido ("têm sumido em ~X–Y min por aqui, medido em N casos"). Sem amostra (n<4), o baseline da auditoria continua — rotulado como auditoria. `E.trackDumpLifetimes`/`E.dumpWindow`; `decideAction` ganhou `dumpWin` e `detectDumpOpportunity` um 4º parâmetro.
- Cron budget free (5/conta): collector 2 + brain 1 + watchdog 1 = 4.
- **Testes novos (8)**: um fetch por fatia (VENDA/MARKET/COMPRA-série/COMPRA-livro/COMPRA-cauda, com heartbeats e carregamento adiante certos); ordenações adaptativas (página incompleta ⇒ 1 parse por lado); fusão de cauda sem linhas `mine`; vida medida dos dumps (dreno mede, reprecificação não, janela evolui e entra no texto). Total: 35.
- Latência: livro VENDA (posição/undercut/vendas por Δqty) a cada 2 min, como sempre; agregado (ΔmVol), série, cauda e livro COMPRA a cada 4 min.

## [1.10.0] — 2026-08-16

### Mudado — ARQUITETURA DA NUVEM: 1 worker monolítico → 4 workers free (fim definitivo dos apagões de CPU)

**O problema de raiz.** Segundo apagão em 2 dias (16/08 15:18→16:40, ~82 min): o ciclo monolítico consumia **25-42 ms de CPU** por invocação num plano cujo teto é **10 ms** — sobrevivia só da tolerância de burst da Cloudflare ("built-in flexibility" para estouros *infrequentes*). Quando a tolerância do isolate drenava, TODO ciclo morria com `exceededCpu` (sem log, sem exceção, sem gravar). O gatilho do dia: o blob `intel` (236 KB, crescendo ~100 KB/dia até o equilíbrio de 30d) é parseado+serializado a cada ciclo — e o modo degradado da v1.8.4 **também** pagava esse custo, então a rede de segurança morria junto (tail: degradado com `exceededCpu` a cpu=10). Hotfix intermediário (mesmo dia): degradado passou a pular o intel por inteiro — coleta voltou às 16:40.

**A solução definitiva: separar o que NÃO PODE parar do que PODE atrasar.** Quatro workers free, mesma D1, mesmo repo (cron budget: 3 de 5 por conta):

| Worker | Cron | Papel | CPU |
|---|---|---|---|
| worker de coleta | `*/2` (pares) | fontes → posicionamento → `history` + `snap` + `beat`. Não lê state nem intel. | ~2-4 ms, **limitada por construção** (livro ≤ ~50 linhas, série ≤ 32d — nenhum termo cresce com a idade do tracker) |
| worker de análise | `1-59/2` (ímpares) | consome `snap`: deltas, vendas, undercut, intel, advice, Discord, `state` | pesada, mas **pode morrer sem parar a coleta**; degradado próprio + catch-up |
| worker vigia | `5,15,...` (10 min) | vigia `beat` (coleta, >12 min) e `brainBeat` (análise, >15 min) com mensagens DISTINTAS; alerta também se o próprio D1 falhar; avisa a normalização | ~1 ms, zero imports |
| worker do dashboard | — | só senha + dashboard + APIs; `/api/refresh` dispara coleta inline | — |

Por que também resolve o caso sutil: o crédito de burst é por isolate — antes, os ciclos pesados drenavam o crédito e até invocações baratas morriam a 10 ms cravados. Agora a análise nunca compete com a coleta.

- **Contrato `snap`** (kv): snapshot completo do tick (mercado sanitizado, série, livros com posicionamento, cooldowns, cache paramercado — que agora SOBREVIVE entre invocações, paridade com o local). Brain compara o snap com o `state` dele: se perdeu ticks, os deltas agregam a lacuna (semântica idêntica à de sempre em caso de morte).
- **Teto ESTRUTURAL do intel**: vendedores vistos ≤7d (nenhuma métrica exibida olha além de 7d — selos/sold7/led7 já eram janelas de 7d), máx. 150 por recência. O blob para de crescer com a idade do tracker. `state.newsFeed` 200→60 (dashboard mostra 40).
- **Dieta do intel (engine, DOIS runtimes)**: `priceObs` deduplicado (só mudança de preço ou amostra ≥10 min — um push por ciclo por vendedor presente era o maior termo de bytes; `avgPrice7`/tendência passam a ponderar por mudança) e caps 50→25; `ledObs`/`undercutObs` 100→50; `reactObs` 50→25; `soldEvents` mantém 100 (dado de receita). Blob converge de ~246 KB para ~100-120 KB ao longo de um dia. Cache do paramercado saiu do `snap` para chave própria (`paraCache`) — o brain não paga o parse dele.
- **Watchdog de verdade**: worker PRÓPRIO (sobrevive a deploy quebrado dos outros), heartbeats separados (`beat`/`brainBeat` — coletor morto não vira alerta falso de análise morta), alerta de D1 fora via Discord direto, aviso de normalização, throttle 1h por tipo.
- **Webhook Discord sem trânsito por HTTP**: o secret vive no worker principal e é sincronizado para o kv (`config:discordWebhook`) no `/api/refresh`; brain/watchdog leem env→kv (env vence). Recomendado: `wrangler secret put DISCORD_WEBHOOK` também no brain/watchdog (aí o alerta de "D1 fora" independe do banco).
- **Locks por estágio** (`lock` coletor, `lock:brain`): morte de invocação nunca trava o próximo tick além de 90s; coletor não tem espiral possível (não depende de `lastCycleOk`).
- **Dashboard honesto**: "Última coleta" agora é o heartbeat AO VIVO do coletor (`beatT` emendado no `/api/state`); análise no tooltip; fica vermelho com >6 min.
- Correções de tabela achadas no caminho: `/api/briefing` e `/api/sales/confirm` ainda liam/invalidavam `state._ratesCache`, morto desde a v1.8.4 — briefing caía SEMPRE no caminho caro; confirmação não invalidava o cache real (`rates:<server>`).
- **Testes novos (9)**: coletor com todas as fontes fora (completa, carrega snap, atualiza beat), coletor só com espelho (history+snap completos), brain consome snap e detecta venda, brain sem snap novo toca só o heartbeat, degradado NÃO lê intel (regressão do apagão 16/08), teto do intel, watchdog coleta×análise×D1 (com throttle e normalização). Total: 27.
- Custo free tier: 3 crons de 5; ~2,3k invocações/dia de 100k; D1 inalterado (~12% das leituras diárias).
- Latência: alertas/advice/vendas até ~3 min após o fato (antes ~2) — a coleta continua a cada 2 min.

## [1.9.4] — 2026-08-16 (hotfix, mesmo dia)

### Corrigido

- **Apagão 15:18→16:40 (82 min)**: modo degradado agora pula o `intel` POR INTEIRO (nem `kvGet`) — o parse+stringify de 236 KB dentro do "caminho barato" o fazia morrer de `exceededCpu` igual ao caminho normal, matando a rede de segurança da v1.8.4. Painel de concorrentes congela no último valor durante o degradado (está no `state`) e os contadores retomam no ciclo normal seguinte.

## [1.9.3] — 2026-08-16

### Corrigido

- **Spike no "Preço médio" (16/08 6h12: 25.708 → 37.514, +46%)**. Não era conta errada do tracker: ~50 un. negociadas a 9.999.999z (teto) num único dia levaram o dia corrente a médio 1,2M no site, e o agregado `avgItemPrice` com `period=ALL` (≈ média dos médios diários) engoliu o outlier — e, sendo "ALL", não voltaria sozinho. O tracker plotava o agregado cru e o usava como âncora das recomendações (Equilíbrio/Mais margem sugerindo ~46% acima do mercado real). Agora `sanitizeMarketAvg` (engine, nos dois runtimes): agregado que descola >25% da MEDIANA dos últimos 7 dias completos é substituído pela mediana; o cru fica em `avgRaw` (state) / `mAvgRaw` (history), a linha ganha `avgAdjusted`, o feed avisa 1× por transição (liga/desliga) e o KPI marca "ajustada". A blindagem cobre também o fallback sintético (amanhã o dia envenenado vira `series[1]` e o sintético o herdaria). Janela já gravada com o spike (09:12Z→deploy) corrigida no D1 com o cru preservado em `mAvgRaw`. Testes: 4 casos novos com os números reais do incidente.

### Corrigido

- **"Ação agora" mandava listar durante o modo repondo** (mesma classe do botão morto: o painel renderizava o `advice` do blob, que só atualiza no ciclo seguinte). O dashboard agora mascara a recomendação NA HORA quando o modo está ativo — fato controlado pelo dono vence o blob do ciclo em toda superfície.

### Adicionado

- **Suíte de regressão permanente** (`test/`, runner nativo `node --test`, zero deps): 14 testes onde cada bug de produção passado é um caso — venda engolida, botão morto (testado pelo handler REAL do Worker com D1 simulado — falharia no código antigo), relist fantasma, vendedor multi-vitrine, valuation ao preço anterior, medições × modo reposição, confirmação de desfecho, sanitização de markdown. Regras de processo gravadas no AGENTS.md ("Validação OBRIGATÓRIA"): bug corrigido sem teste novo é bug que volta; superfície real > endpoint; um fato, um dono; checklist de deploy.

## [1.9.1] — 2026-08-15

### Corrigido

- **Botão 📦 parecia morto** (defeito de integração do 1.9.0): o toggle GRAVAVA no servidor, mas o `/api/state` que o dashboard lê servia o blob de estado — que só atualiza no ciclo do cron (até 2 min) — e a tela reexibia o valor velho por cima do clique; cliques repetidos alternavam o modo às cegas. Agora o `/api/state` emenda o `restockMode` fresco da chave própria no JSON (duplicata posterior vence no parse; sem custo de parse do blob), o clique atualiza a UI imediatamente com a resposta do servidor, erro de rede vira feedback visível no botão (nunca mais falha silenciosa), o handler usa delegação no documento (sobrevive a HTML/JS de versões misturadas em cache) e os assets ganharam `?v=` para bust de cache em deploys.

## [1.9.0] — 2026-08-15

### Adicionado

- **Modo "repondo estoque"** (botão 📦 no dashboard + `POST /api/restock-mode {on}` nos dois runtimes): enquanto ativo, TUDO que é métrica SUA pausa — detecção de vendas (fechar a loja não vira venda pendente), deltas de posição, undercut, latência de reação, recomendações do motor de ação (`advice: pausado`) e medições (`measureRates` ignora ciclos marcados `restocking` no histórico) — enquanto a coleta de mercado segue integral: livro, série, agregado, concorrentes (presença/vendas/reposições), feed e oportunidades de dump. Na SAÍDA do modo, o 1º ciclo é linha de base nova: a diferença de estoque da reposição nunca vira venda/alerta fantasma. Estado visível no topo do dashboard e no briefing (com instrução explícita para LLMs não interpretarem o período), lembrete no feed a cada 2h enquanto ativo, entradas de liga/desliga no feed com duração. Na nuvem, a flag vive em chave kv própria (o toggle no meio de um ciclo em voo não é engolido pelo write de estado).

## [1.8.4] — 2026-08-15

### Corrigido

- **Apagão 15:28 (espiral de CPU do ciclo, plano free = 10 ms)**: o cache das medições lentas (`measureRates`/`volumeByHour`) morava no `state`, que só persiste no batch do FIM do ciclo — um estouro de CPU depois do recálculo e antes do batch descartava o trabalho, e todo ciclo seguinte repetia o caminho caro e morria igual (o watchdog alertou; um `/api/refresh` manual completou por pouco e quebrou a espiral). Três defesas estruturais no ciclo da nuvem: (1) cache em chave própria do kv (`rates:<server>`), **persistido imediatamente** após o recálculo; (2) no máximo **um** recálculo pesado por ciclo; (3) **modo degradado automático** — sem ciclo completo há >8 min (`lastCycleOk`), o próximo pula recálculos e usa cache vencido: barato por construção, completa e destrava sozinho, sem intervenção manual. Invalidação por venda/reprecificação marca `at=0` sem apagar valores (o degradado ainda tem o que usar).

## [1.8.3] — 2026-08-15

### Mudado — cores de concorrentes com alocação DINÂMICA (engine, DOIS runtimes)

Antes a cor era quase-fixa: uma vez atribuída, o slot só era reciclado após **14 dias** sem aparição — com 4 slots, um recém-chegado forte podia ficar semanas sem cor enquanto slots seguiam reféns de quem já tinha saído do mercado. Agora a cor significa "um dos até 4 rivais que mais importam AGORA":

- **Libera** quando o concorrente some do livro por **>12h** (ausência curta — renovação de loja, madrugada — mantém a cor) ou muda de lado/servidor.
- **Desloca**: com tudo ocupado, desafiante PRESENTE com score >1,5×(+20) o do detentor mais fraco toma o slot dele (detentor ausente cai primeiro; 1 troca por ciclo). Histerese evita flap entre rivais parelhos.
- **Candidato precisa estar ativo** (visto ≤12h): ninguém ganha cor por estoque velho.
- Continua estável no curto prazo (a cor segue a entidade enquanto ela importa — embaralhar a cada ciclo mataria o reconhecimento) e o pool segue distinto das cores das séries.
- Coberto por teste sintético (12 cenários: preencher/liberar/manter/deslocar/histerese/troca de lado/estabilidade entre ciclos).

## [1.8.2] — 2026-08-15

### Otimizado — orçamento de free tier para operação indefinida (sem perda de funcionalidade)

Auditoria de consumo contra os limites do plano free (CPU 10ms/invocação; D1 5M linhas lidas/dia e 100k escritas/dia; 100k requests/dia). No regime de 7d de histórico cheio, o ciclo leria ~7,3M linhas/dia e cada aba do dashboard ~4M/dia — colapso da cota em dias. Depois das mudanças: **~0,5M linhas/dia (~12% da cota)**, CPU e blobs com teto fixo (não crescem mais com o tempo).

- **Cache com TTL (30 min, `config.ratesRefreshMin`) para `measureRates`/`volumeByHour`** persistido em `state.servers[s]._ratesCache`: são médias de janelas de 48h/7d — recalcular a cada 2 min relia o `history` de 7d inteiro. Invalidação imediata quando: venda SUA detectada, reprecificação SUA (`youMoved`) ou confirmação de pendência via `/api/sales/confirm`. Efeito prático nas recomendações: nenhum.
- **`/api/history?since=<t>`** + dashboard incremental: o poll de 30s agora traz só as linhas novas (0–2) em vez da janela inteira; full fetch apenas no load, troca de servidor/lado ou ampliação de janela (encolher janela corta localmente, sem fetch). API retrocompatível (sem `since` = comportamento antigo).
- **`/api/state` repassa o blob cru** do kv (zero parse+stringify no endpoint mais chamado); `/api/news` idem por concatenação.
- **Poda do `intel`**: vendedor sem aparição há 30 dias sai do blob (parseado todo ciclo — sem teto, recriaria o crescimento de CPU do apagão de 15/08). Nenhuma métrica exibida olha além de 7d; quem voltar após 30d recomeça como novo.
- **Totais de vendas do briefing agregados no SQL** (`salesTotals`, novo param opcional de `buildBriefing`; runtime local segue calculando do array): `sales` nunca rotaciona e o parse da tabela inteira cresceria para sempre. Tabela do briefing segue com as últimas 20; totais de vida inteira ficam exatos (antes truncavam em 10.000).

## [1.8.1] — 2026-08-15

### Corrigido — APAGÃO SILENCIOSO de coleta na nuvem (12:53Z→14:45Z, ~1h52 sem dados)

- **Causa raiz**: o custo de CPU do ciclo do Worker crescia com o histórico (a cada ciclo: `JSON.parse` de ~600 blobs/lado do `history` de 7d + `Intl.DateTimeFormat.format` por linha no `volumeByHour`). Com ~20h de coleta acumulada, cruzou o teto de CPU do plano → **`exceededCpu` mata o isolate SEM log, SEM exceção e SEM gravar nada** — cron seguia "disparando", dashboard seguia no ar, e o `state` congelou às 09:53 locais. Agravante: cada ciclo morto rearmava o lock de 90s, fazendo o `/api/refresh` manual responder "ciclo pulado".
- **Fix de CPU (ordem de grandeza)**: `queryHistorySlim` — o D1 extrai via `json_extract` só os 4 campos que `measureRates`/`volumeByHour` usam (o SQLite paga a extração, não o isolate); `makeHourOf` — offset do fuso medido 1× por ciclo, hora local vira aritmética (zero `Intl` por linha); `/api/history` responde por concatenação dos `obj` (que já são JSON) sem parse/stringify; briefing usa os mesmos atalhos.
- **Watchdog (2º cron, `5,15,25,35,45,55 * * * *`)**: barato de propósito (1 SELECT com `json_extract`); se `state.updatedAt` parar >12 min, alerta Discord + feed (1×/h). Detecção de ciclo morto em ≤10 min, nunca mais horas.

### Notas

- Lacuna 09:53→11:45 locais: intradiário perdido (gnjoy é ao vivo, sem retroativo); totais diários preservados pela série do modal; guardas de gap >3h em `volumeByHour`/`measureRates` impedem que o buraco polua as métricas por hora.

## [1.8.0] — 2026-08-15

Melhorias derivadas da auditoria de mercado de 14/08/2026 (relatório em `reports/relatorio-2026-08-14.html`): o objetivo é transformar leitura em AÇÃO rápida.

### Adicionado

- **⚡ Motor de ação (`E.decideAction`, DOIS runtimes)**: uma recomendação acionável por ciclo (`manter`/`esperar`/`cortar p/ X`/`ajustar`/`listar`) por regras fixas auditáveis, calibradas na auditoria (stack ≤60 drena em 2–15 min ⇒ esperar; fila ≥120 na faixa de 1.000z OU 45 min sem venda em 16h–23h ⇒ cortar 1z abaixo do não-dump mais barato, piso 23.500; nunca cortar atrás de dump <22.500; empate ⇒ −1z). Painel "Ação agora" no topo do dashboard, bloco "Ação recomendada AGORA" no briefing (§3), categoria "ações" no feed. Transição para ação notifica toast/Discord 1× por mudança. Gatilhos em `config.advice`.
- **🟢 Alerta de dump comprável (`E.detectDumpOpportunity`)**: stack ≤22.000z e ≤130 un. aparecendo no livro dispara alerta imediato com custo total e lucro estimado de revenda (na auditoria, esses stacks sumiram em 8–20 min). Também aparece como sugestão de compra no painel de ação enquanto o stack existir.
- **Latência de reação por concorrente**: corte dele ≤30 min depois de VOCÊ reprecificar vira observação; selo "reage a você" com latência mediana (ex.: GG FRUTO ≤14 min na auditoria). `history` agora grava `youMovedAt` implícito via estado do lado.
- **Selo ⚑ multi-personagem**: mesma loja em personagens diferentes (ex.: LOUZADA ×2) é anotada como provável MESMO jogador no dashboard e no briefing — ameaça avaliada como UM concorrente.
- **`yourQty` no histórico** (local e D1): estoque total das suas vitrines por ciclo — habilita curva de estoque e medição futura do SEU dreno sem reconstruir por textos de venda.
- **`collectEnabled` no config**: `false` desliga a coleta do runtime local (só dashboard/APIs) — elimina o coletor duplicado local+nuvem batendo em dobro na gnjoy.

### Notas

- Defaults do motor em `DEFAULT_ADVICE` (engine); `config.advice` sobrepõe. Regras documentadas no README (§ *Motor de ação*) e resumidas no §9 do briefing.

## [1.7.0] — 2026-08-15

### Corrigido (revisão de consistência)

- **Direção do "corta seu preço" por LADO**: era hardcoded para VENDA — no lado COMPRA, cobrir seu lance (preço MAIOR) não contava. Agora `beatsMe` respeita o lado, e a notícia diz "cobriu seu lance" na COMPRA.
- **Listagem NOVA já melhor que seu preço** agora conta no perfil do vendedor (antes só reprecificação contava — o corte mais comum passava batido).
- Pendência de sumiço do lado COMPRA dizia "vendeu tudo"; agora "comprou tudo".
- Notificação do navegador para evento pendente dizia "venda detectada"; agora pergunta ("confirme: venda ou fechamento?").

### Adicionado

- **Alerta de undercut no Discord** (`E.detectUndercut`, DOIS runtimes): dispara na TRANSIÇÃO você-era-1º→deixou-de-ser (listagem nova, reprecificação ou relistagem; empate conta — é pessimista) com quem (`loja · personagem`), quantas unidades, quão mais barato e sua nova posição. Também vira notícia, insight e toast local.
- **Cores de identidade dos concorrentes**: os até 4 mais relevantes (vendas 7d + estoque) ganham uma cor estável — a cor segue a ENTIDADE, nunca o rank (slot reciclado só após 14 dias sem aparecer) — exibida no livro de ofertas e na tabela de concorrentes (pool distinto das cores das séries dos gráficos).

## [1.6.3] — 2026-08-15

### Corrigido

- **Identidade nas atribuições = PERSONAGEM** (é por ele que o tracker acompanha concorrentes; a loja é a vitrine do momento): o tooltip "quem mudou a fila" agora mostra o nome do personagem (loja só como fallback); alertas de entrada/saída/relistagem e notícias de concorrente (reposição, corte, reaparecimento, sumiço) mostram `"loja" · personagem`, no mesmo formato da tabela de concorrentes. Pendências de sumiço passam a carregar o nome do personagem. Pontos antigos do histórico mantêm o nome gravado na época.

## [1.6.2] — 2026-08-15

### Corrigido (inteligência de concorrentes)

- **Reaparecimento pós-sumiço**: voltar com a MESMA quantidade contava como "reposição" (inflava o selo de farmer) e as unidades que não voltavam eram perdidas. Agora compara total pendente × total atual do vendedor: mais = reposição; igual/menos = relistagem; a diferença é creditada como venda no intervalo (`kind: 'gap'`), com TETO pelo ΔV do volume do servidor. Funciona mesmo sem baseline de livro (saiu de trás do guard `prevRows`).
- **`cyclesSeen` por vendedor por ciclo** (antes: por vitrine — vendedor com 2 vitrines contava dobrado).
- **Veredito de 2h**: a medição de volume DOMINA quando existe (dv ≥ estoque ⇒ vendeu); o proxy por ritmo — de janela mal-especificada — só decide sem dado de volume. Antes, venda comprovável pelo volume podia virar "indeterminado".
- **Vendedor-fantasma**: leitura sem nome de personagem criava entrada `LOJA:<nome>` paralela à identidade real; agora funde automaticamente (contadores somados, pendências re-apontadas) quando o par loja+char aparece.
- `touchSeller` no ramo de sumiço não infla mais a frequência de nomes nem limpa estado de sumiço.

### Adicionado

- **Selos por janela de 7 dias** ("corta seu preço" ≥2 cortes/7d, "lidera a fila" ≥5 leituras/7d — comportamento atual, não ficha corrida; vida inteira fica nos tooltips) + selo novo **"baixando preço"** (queda ≥5% em 7d, via `priceObs`, que era peso morto).
- **`gross7`** (giro estimado do concorrente em 7d, un.×preço por venda observada) e **preço médio/tendência 7d** — no dashboard (coluna "Giro 7d" + tooltip) e no briefing (colunas "Giro 7d" e "Preço médio 7d").

## [1.6.1] — 2026-08-15

### Corrigido

- **Auditoria multi-vitrine — bug crítico no `detectSales`**: com ≥2 vitrines, o sumiço de UMA delas (a outra seguindo no livro) caía no ramo "relistagem total×total" e virava venda CONFIRMADA da diferença — sem pendência, sem confirmação, sem conciliação com o volume. Reescrito por certeza: queda de qty em listagem que sobrevive (mesmo ssi) = venda certa; vitrines que somem são compensadas com as que aparecem no ciclo (relistagem) e o EXCEDENTE vira UM evento pendente (preço médio ponderado das vitrines que sumiram) com confirmação + conciliação — inclusive no caso "fechei/reabri com menos", que antes também era confirmado de ofício. Sumiço total de N vitrines agora gera 1 pendência agregada (1 decisão) em vez de N.
- Painel Farm, "Faturamento ao zerar": estoque existente valorado ao preço listado de CADA vitrine (antes: tudo ao preço da melhor); só as unidades futuras do farm usam o preço atual.

## [1.6.0] — 2026-08-15

### Alterado

- **Overhaul de UI e performance do dashboard** (zero dependências mantido):
  - Design system próprio dark-native: paleta de séries VALIDADA (CVD + contraste, `validate_palette` da metodologia dataviz) contra a surface — s1 `#3987e5`, s2 `#d95926`, s3 `#199e70`, s4 `#c98500`; status (good/warn/serious/critical) reservado, nunca reusado como série; hierarquia por hairlines e tipografia (sans do sistema + `tabular-nums`) em vez de cards com barras coloridas de borda.
  - **Fim dos eixos duplos** (anti-pattern nº 1): histórico virou DOIS painéis empilhados — preço em cima, "fila à sua frente" embaixo com eixo próprio — mesmo X, crosshair e tooltip únicos; volume diário virou barras de um eixo só (preço do dia foi para o tooltip; a linha de média já existe no painel de preço).
  - Mobile-first: KPIs em fita com scroll-snap, tabelas com scroll horizontal, alvos de toque maiores (`pointer:coarse`), grid de 2 colunas só ≥1000px, `theme-color`/`viewport-fit`.
  - Performance: hover dos gráficos com rAF (1 redesenho/frame), `pointermove` passivo, `ResizeObserver` no painel (sai o resize global), DPR limitado a 2, `content-visibility:auto` nos painéis longos, polling pausado com a aba oculta (atualiza ao voltar).
  - Página de login do worker alinhada aos mesmos tokens.

## [1.5.6] — 2026-08-15

### Alterado

- **Sumiço de CONCORRENTE também é conciliado com o volume** (fim do "vendeu tudo ou fechou" ambíguo): a pendência de sumiço guarda o volume cumulativo do ciclo anterior (`volBefore`); ~10 min depois o ΔV do servidor é congelado — ΔV < estoque dele PROVA fechamento e resolve na hora (`pendingKind: 'fechou'`, sem somar em `estSold`, evento `gone_closed_proven`). O veredito de 2h "provavelmente vendeu" agora exige também ΔV ≥ estoque. O alerta imediato "Loja saiu da sua frente" dá o veredito PRELIMINAR pelo ΔV do próprio ciclo (nenhuma venda no intervalo ⇒ "quase certamente fechou"). Usa o agregado cumulativo coletado a cada ciclo (~2 min) — não depende da série diária de 30 min.

## [1.5.5] — 2026-08-15

### Alterado

- **"Dias p/ escoar" usa a SUA realidade medida** (`E.measureRates`, nos DOIS runtimes), não mais só o teto do mercado: fase 1 = fila à frente drena no ritmo REAL observado dela (Δ de `yourUnitsAhead` entre ciclos com o mesmo preço seu, janela 48h, mín. 6h de cobertura, só regime com fila); fase 2 = seu estoque vende no SEU ritmo real medido liderando (vendas confirmadas 7d ÷ horas liderando, mín. 4h). Sem cobertura mínima, fallback ROTULADO para o ritmo do mercado — KPI, insight e briefing dizem qual base está em uso (`you.rateInfo`); a precisão aumenta sozinha conforme a coleta acumula. Ladder: fila hipotética segue no ritmo do mercado (reposicionar invalida o dreno medido), venda das suas unidades usa o ritmo medido.

## [1.5.4] — 2026-08-15

### Adicionado

- **Conciliação de venda pendente com o volume do mercado** (ideia do dono): a pendência de sumiço total guarda o volume cumulativo do ciclo ANTERIOR (`mktVolBefore`); após a janela (`salesReconcileMin`, 10 min), ΔV do servidor limita quantas unidades PODEM ter sido suas — ΔV=0 prova fechamento e resolve sozinho (`outcome: 'fechada'`, fora dos totais); ΔV>0 vira teto anotado no dashboard/feed e no prompt do "✔ vendeu".
- **Log de acréscimos do volume vendido** (`mkt_vol_delta` em events, DOIS runtimes): cada aumento do volume cumulativo entre ciclos vira evento com ΔV e horário da detecção. **Horários de pico** já saem no briefing (seção 4): Δ por hora local dos últimos 7 dias, calculado retroativamente do histórico existente — melhora com mais dados.

## [1.5.3] — 2026-08-14

### Adicionado

- **Atribuição das mudanças na fila** (`E.aheadAttribution`, nos DOIS runtimes): cada ponto do histórico agora grava quem mudou a fila à sua frente e com quantas unidades (`aheadDelta`, por vendedor, top 6; `youMoved` quando o SEU preço mudou entre os ciclos e parte do efeito é seu). No gráfico, ▲ marca os pontos em que concorrentes aumentaram a fila; o tooltip lista os responsáveis ("CONC A: +150 un. · CONC B: −30 un."). Só vale de agora em diante (pontos antigos não têm o detalhamento).

## [1.5.2] — 2026-08-14

### Alterado

- **Gráfico de histórico sem série redundante**: "Frente da fila" (`best`) saiu — era sempre igual a "Você" (quando você lidera) ou à "Frente concorrente" (quando não). No lugar entrou **"Fila à sua frente"** (un., eixo direito, degraus + área): a curva que mostra se você está andando na fila ou se alguém despejou estoque na sua frente. "Frente concorrente" renomeada para "Frente do livro". Preferências de legenda salvas migram sozinhas (a série nova entra ligada).

## [1.5.1] — 2026-08-14

### Corrigido

- **Estoque total soma TODAS as vitrines** (fecha a melhoria aberta do AGENTS.md): com ≥2 lojas suas no mesmo lado, `you.qtyTotal`/`you.vitrines` agora somam tudo; "dias p/ escoar" conta até a ÚLTIMA unidade sua vender (concorrentes à frente da sua pior vitrine + estoque total — as vitrines melhores já estão no `unitsAhead` dela); a ladder simula reprecificar o estoque INTEIRO; KPI, painel Farm (estoque, zerar, faturamento — receita bruta soma cada vitrine no próprio preço), insight de escoamento e briefing usam o total. Antes, tudo considerava só a vitrine melhor-ranqueada.

## [1.5.0] — 2026-08-14

### Adicionado

- **Confirmação de desfecho no sumiço total das vitrines**: quando TODAS as suas vitrines somem do livro, venda real × loja recriada (mesmo estoque) × renovada (estoque somado) são indistinguíveis — o evento agora entra como **pendente** (`pending: true`, fora dos totais do briefing) e o dashboard mostra botões **✔ vendeu** (com quantidade opcional para venda parcial) / **＋ renovei** / **↻ recriei**. A confirmação (`POST /api/sales/confirm {id, outcome, units?}`, nos DOIS runtimes) corrige o registro (`E.resolveSaleOutcome`, engine compartilhado): local reescreve a linha do `sales.jsonl`; nuvem atualiza a linha na tabela `sales` + blob `state` (sem mudança de schema). Notificações de pendente saem como pergunta (❓ no Discord) em vez de venda celebrada.

## [1.4.0] — 2026-08-14

Preparação para deploy na Cloudflare, motor compartilhado, recuo fixo de 1 h no 429 da gnjoy, cadência adaptativa do espelho e notificação por Discord.

### Adicionado

- **`lib/engine.js` — motor compartilhado**: TODA a lógica de contrato/cálculo/narrativa (parsers RSC, coletores, posicionamento, insights, deltas, vendas, inteligência, briefing) extraída para um módulo puro com dependências injetadas, usado pelo runtime local (`server.js`) e pelo de nuvem (`cloud/`). Correção num lugar ⇒ os dois runtimes andam juntos, sem drift.
- **Runtime de nuvem completo (`cloud/` + `wrangler.jsonc`)**: Worker com cron de 2 min, D1 (schema em `cloud/schema.sql`; escrita transacional por ciclo), mesmas APIs (`/api/state|history|news|briefing|refresh`), mesmo dashboard (`public/` via assets), breaker persistido, lock anti-sobreposição, token opcional (`DASH_TOKEN`, comparação em tempo constante) e migração dos dados locais (`cloud/migrate.mjs`). Guia passo a passo em `cloud/DEPLOY.md` — inclui o teste do risco WAF (edge pode ser bloqueado pela gnjoy) e o aviso para não rodar os dois coletores em paralelo.
- **Notificação de venda por Discord** (`discordWebhook` local; secret `DISCORD_WEBHOOK` na nuvem) em paralelo ao toast — testada e funcionando.
- **Cadência adaptativa do Paramercado**: o coletor aprende o intervalo entre `last_scan`s (mediana dos últimos 8) e concentra as checagens perto do próximo snapshot esperado — pega o dado novo ~1 ciclo após publicado, com menos requisições que o TTL fixo. Estado do rastreio exposto em `state.paramercado` e persistido na nuvem.
- Dashboard envia `?token=` automaticamente quando `localStorage` do prefixo antigo existe (deploy protegido).

### Alterado

- **429 na gnjoy ⇒ recuo FIXO de 1 hora** (`gnjoyCooldownMin`, pedido do dono): sondagens a cada 10 min só renovavam o limite; 1 h sem tocar deixou o `/trading` normalizar sozinho (comprovado ao vivo). Outras fontes mantêm o backoff progressivo.
- **Deploy realizado** no runtime de nuvem (D1 próprio, cron de 2 min, secret DISCORD_WEBHOOK, histórico local migrado). **O teste do WAF passou: o edge coleta `source=oficial` normalmente** — a nuvem é o coletor primário; o local (`node server.js`) fica como reserva e NÃO deve rodar em paralelo.
- **Identidade visual**: favicon e marca do topo agora usam o sprite do item (baixado para `public/icon.webp` — servido localmente, sem dependência de host externo em runtime; MIME webp adicionado ao servidor local).
- **Senha na aplicação pública**: `run_worker_first` + página de login própria (tema do terminal), cookie HttpOnly/Secure de 30 dias derivado por HMAC do `DASH_TOKEN`, comparações em tempo constante, `/sair` para logout, Bearer/`?token=` para acesso programático de LLMs. Fluxo completo testado (login, senha errada, cookie, API 401/200).

## [1.3.1] — 2026-08-14

Auditoria de integridade: inconsistências que podiam perder registros ou criar hipóteses falsas.

### Corrigido

- **Durabilidade dos registros**: todos os appends de log (history/eventos/news) passaram a ser SÍNCRONOS — elimina a corrida append-assíncrono × rotação (que podia engolir a linha recém-escrita) e a perda por kill no meio do ciclo. `latest.json` e `competitors.json` agora são gravados de forma ATÔMICA (tmp+rename) — um kill durante a escrita não corrompe mais o snapshot (corrompê-lo descartava a linha de base e as vendas do intervalo seguinte).
- **Vendas têm arquivo durável próprio** (`data/sales.jsonl`, append síncrono, NUNCA rotacionado): o registro deixou de depender do `latest.json` de fim de ciclo e do cap de 100 do ring em memória. Migração automática das entradas antigas no boot; totais do briefing leem o arquivo completo.
- **Relistagem sua ≠ "vendeu tudo"**: se uma vitrine sua some mas você segue com vitrine ativa (fechou e reabriu, novo ssi), a detecção compara TOTAL×TOTAL e registra só a diferença líquida — antes gerava venda fantasma do estoque inteiro.
- **Vendedor com múltiplas vitrines**: fechar uma vitrine mantendo outra não gera mais falso "sumiu/provavelmente vendeu" (nem clobber de último preço/estoque); vira evento próprio (`listing_gone_seller_active`). Pendência de sumiço cujo vendedor reapareceu é descartada sem classificação.
- **Livro que esvazia de verdade preserva a linha de base**: um livro vazio FRESCO agora é baseline válido ("nada listado em T" é informação) — antes quebrava a continuidade e deixava um snapshot velho sobrescrever o vazio fresco, ressuscitando listagens.
- **Notificações só depois do estado avançar**: estado+histórico gravam antes de toast/news/salesLog — uma exceção tardia não pode mais causar re-detecção (toast/registro duplicado) no ciclo seguinte.
- Evento de venda provável por sumiço agora carrega o timestamp do SUMIÇO (não da resolução 2h depois) — janela "vendidos 7d" honesta.
- Tabelas do briefing sanitizam `|` e quebras de linha em nomes de loja (não quebram mais o markdown).
- Paginação do Paramercado usa o cursor da busca (não o mapa filtrado) — sem páginas extras inúteis quando a busca casa outros itens.
- Nota de interpretação no briefing: quedas de estoque de concorrentes podem incluir retirada manual (estimativas são pisos).
- **Relistagem de concorrente narrada como UM evento**: quando o mesmo vendedor sai e entra no mesmo ciclo (ssi novo — fechou e reabriu), o feed dizia o par contraditório "Loja nova à sua frente" + "Loja saiu (vendeu tudo ou fechou)". Agora vira "Δ relistou a loja", com o diff de preço/estoque se houver; novo contador `relists` por vendedor (≠ reposição, que exige estoque novo), visível no tooltip do painel. Caso real: Loujinha de Gran às 15:19 (14 un. @ 22.000 → mesmas 14 un.).
- Painel de concorrentes mostra TODOS os vendedores mapeados (teto de exibição `competitorsMax`, default 50; antes 12 fixo) com rolagem e contagem real no rótulo.
- **Timeout por requisição** (`fetchTimeoutMs`, default 20s): um socket pendurado congelava o ciclo para sempre — o coletor parava de registrar métricas em silêncio.
- **Clamp do relógio do espelho**: `last_scan` "do futuro" (relógio adiantado no Paramercado) poderia vencer uma leitura oficial genuinamente mais fresca; agora limitado a `Date.now()`.
- **Histórico em memória (7 dias)**: `/api/history` (consultado a cada 30s) e o fallback de velocidade reliam o arquivo inteiro a cada chamada (~2k linhas/dia); agora servem de um ring em memória espelhado do arquivo (2,5ms).
- `BRIEFING.md` gravado atomicamente — um LLM lendo durante a escrita via markdown truncado e analisava dados pela metade.
- `resolvePending()` movido para o INÍCIO do ciclo — a classificação "provavelmente vendeu" aparecia no sumário só um ciclo depois.
- **Valuation de venda ao preço anterior**: unidades vendidas entre duas leituras saem ao preço em que ESTAVAM listadas; reprecificação simultânea não contamina mais a receita estimada (sua e de concorrentes).
- Ladder do briefing sem velocidade calibrada mostrava "imediato" em vez de "—".

## [1.3.0] — 2026-08-14

Briefing completo para análise por LLM, feed de eventos persistente e foco exclusivo no FREYA.

### Adicionado

- **Briefing para LLMs** (`data/BRIEFING.md`, regenerado a cada ciclo; `GET /api/briefing` ao vivo): cenário completo — posição e ladder, livro inteiro, mercado com série diária e tendências 7d×7d, vendas registradas com totais, registro de concorrentes com regras dos perfis, modelo de farm/sustentabilidade, feed recente, seção "Como interpretar" (semântica invertida, empate pessimista, caveats de fontes) e mapa de todos os dados brutos/APIs. O AGENTS.md redireciona agentes de análise para ele — "aponte para a pasta e peça: me diga o que fazer".
- **Feed de eventos persistente** (`data/news.jsonl` + painel com filtros + `GET /api/news`): vendas, movimentos de concorrentes (reposição, corte abaixo do seu preço, sumiço classificado), deltas de mercado, fechamento de dia da série e transições de coleta (429 iniciado/normalizado, troca de fonte do livro). Ring de 200 em memória, arquivo completo rotacionado por `historyMaxDays`. Os insights são o retrato do agora; o feed é a memória.

### Alterado

- **Monitoramento exclusivo de um servidor só** (pedido do dono): o segundo servidor removido de `servers`; estado antigo é expurgado no boot e a carga de requisições cai pela metade.

## [1.2.0] — 2026-08-14

Farm & faturamento, gráficos interativos, memória de concorrentes e a correção da venda engolida na troca de fontes.

### Corrigido

- **Venda perdida na alternância de fontes** (reportada pelo usuário: 266→241 un., 600k z sem registro). A regra "só compara a mesma fonte" evitava falsos positivos mas engoliu um positivo real ocorrido entre o snapshot do espelho e a leitura oficial. Nova regra **monotônica por frescor**: compara sempre que o dado novo é mais recente que a linha de base (qualquer par de fontes); dado mais velho que o estado **nunca sobrescreve nem compara** (não "ressuscita" estoque nem ecoa vendas já vistas). A venda perdida foi reconstruída e registrada retroativamente no `salesLog`.
- Cooldowns de rate limit agora **sobrevivem a restart** (persistidos via `collector.cooldowns` no `latest.json`) — reiniciar não re-sonda uma fonte sabidamente limitada.

### Adicionado

- **Painel Farm & Faturamento** (interativo): taxa de farm (un./h, default `farmPerHour`) e horas/dia editáveis no dashboard (persistem no navegador). Calcula valor da hora farmada, entrada diária em un. e z, tempo para zerar **com o farm entrando** (vs sem), faturamento ao zerar e teto de faturamento/dia — comparando com a vazão real do mercado e avisando quando a produção supera a absorção. Modelo explicado no próprio painel.
- **Gráficos interativos e explicativos** (canvas puro, zero deps): tooltip com crosshair e valores exatos, séries ligáveis/desligáveis (inclui nova série "Frente concorrente"), seletor de período 6h/24h/3d/7d, eixos com passos redondos, rótulos adaptativos, fonte do ponto no tooltip; volume diário com faixa min–máx por dia, destaque de hover, giro do dia em z e barra "em andamento" diferenciada; captions explicando cada gráfico; preferências persistem no navegador.
- **Inteligência de concorrentes** (`updateCompetitorIntel` + painel "Concorrentes"): registro persistente por vendedor (`data/competitors.json`) com estimativa de vendas (quedas de estoque + sumiços prováveis de venda), reposições/retornos, cortes abaixo do seu preço, liderança da fila e classificação por selos ("farmer recorrente", "corta seu preço", "lidera a fila", "pontual"). Sumiço sem retorno em 2h é classificado: "provavelmente vendeu" se fila+estoque cabiam no ritmo do mercado, senão "indeterminado". Fluxo bruto de eventos em `data/market-events.jsonl` (append-only, rotacionado por `historyMaxDays`). Heurísticas explícitas e auditáveis.

## [1.1.0] — 2026-08-14

Volume diário real (série do modal do site), alertas por delta entre ciclos e revisão de correção geral.

### Adicionado

- **Série diária de preço/volume** via Server Action do Next.js (`fetchDailySeries`): POST na URL do market-price com header `Next-Action`, `limit=40` traz os ~32 dias em 1 requisição (a UI pagina de 10 em 10). `svrId` numérico (um número por servidor) lido dinamicamente da linha do market-price. Coleta a cada `dailySeriesRefreshMin` (default 30 min). Id do action pode rotacionar em deploys — override em `dailyActionId`, procedimento de recaptura no README.
- **"Dias para escoar" com volume real**: `estimateDailyRate` agora prioriza config > série do modal (média dos últimos 7 dias completos; o dia corrente é parcial e fica de fora) > Δvolume observado. Verificado contra o modal no navegador (FREYA ~2.283 un./dia).
- **Gráfico de volume diário** no dashboard (barras = un. vendidas/dia, linha = preço médio do dia; dia corrente em tom apagado). Série exposta em `/api/state` (`servers.<S>.series`).
- **Alertas por delta entre ciclos** (`buildDeltaAlerts`), prefixo Δ no topo dos insights: frente do livro moveu, seu preço/rank mudou, fila à frente cresceu/encolheu (≥ `alertMinUnitsDelta`), loja nova entrou à sua frente, loja saiu da sua frente (identidade por `ssi`; sobrevive a restart via `latest.json`).
- **Circuit breaker de coleta**: 429/503 além de 2 retries aborta o ciclo inteiro e pausa a coleta por 10 min (dobrando até 1 h). Guarda anti-overlap impede ciclos simultâneos (timer + `/api/refresh`).
- **Rotação do `history.jsonl`** (`historyMaxDays`, default 30, 1×/dia) — `/api/history` e o fallback de velocidade leem o arquivo inteiro.
- Validação de contrato: aviso no log se o site não honrar o `sortType` pedido; flag `truncated` + aviso no dashboard quando o merge bate o teto (~40 ofertas únicas); fallback de faixa sintetizada da série diária quando o agregado falha.
- **Notificação de venda em tempo real** (`detectSales` + `notifyToast`): queda de quantidade numa vitrine sua entre ciclos (ou vitrine que some do livro) dispara toast nativo do Windows (WinRT via PowerShell, zero deps; `notifySalesToast`), entra no `salesLog` persistente (cap 100, painel "Vendas detectadas" no dashboard) e vira insight Δ. Notificação opcional do navegador via botão 🔔. Latência ≈ 1 ciclo (~90s).
- `fetchedAt` por lado exposto no estado; o rodapé do livro mostra a hora da coleta.
- **Fonte alternativa do livro: paramercado.com.br** (`fetchTradingParamercado`) — API JSON aberta com schema idêntico ao oficial (inclusive `ssi`), usada como fallback quando o `/trading` oficial está em cooldown. Snapshot ~20–30 min (`last_scan`), cache local (`paramercadoRefreshMin`), rotulada no dashboard e no `history.jsonl` (`src`). Alertas Δ/vendas comparam só mesma fonte com dados mais novos (troca de fonte reinicia a linha de base — sem falso positivo por snapshot atrasado).
- **Indicador visual do estado 429**: circuit breaker agora é por fonte/rota (`limitKey`: o site oficial limita `/trading` sem afetar market-price/série) e o que está em cooldown aparece em `/api/state` (`collector.cooldowns`), num banner âmbar no topo do dashboard e no dot de status. O ciclo não aborta mais por inteiro: market/série/NIDHOGG seguem enquanto só o `/trading` está limitado.

### Corrigido

- **Retry storm sob rate limit** (observado ao vivo): cada requisição insistia até 7 tentativas × 8 endpoints por ciclo (~56 hits num endpoint já em 429). Agora: 3 tentativas e cooldown global — recuar, não martelar.
- **Empate de preço no rank era não-determinístico** (dependia da ordem do merge) e otimista para o usuário, inconsistente com `simulate()` (pessimista). Agora explícito: concorrente empatado vende ANTES de você, desempate por `ssi`; insight menciona lojas empatadas. Com empate a 24.000, a fila à frente passa a incluir as unidades do empatado.
- **Âncora "Comprar rápido" da COMPRA** usava `avg + (max−avg)/2` com `max` histórico de meses (ex.: lance sugerido ~43k com topo real do livro a ~24k — overbid de ~80%). Agora cobre o maior lance REAL do livro por 1z, simétrico à VENDA; insight avisa quando o topo da COMPRA é outlier acima da média.
- **Lado sem a ordenação da frente**: se `LOW_PRICE` (VENDA) / `HIGH_PRICE` (COMPRA) falhasse mas a outra viesse, o livro ficava sem a frente e o posicionamento saía errado silenciosamente. Agora o lado falha por inteiro no ciclo (estado anterior é mantido).
- **KPIs com agregado ausente** mostravam `0z`/`0` (`fmtZ(false)`) em vez de `—`; volume acumulado `null` idem no insight.
- **`/api/history?hours=<inválido>`** devolvia o arquivo inteiro (NaN desabilitava o filtro); agora cai no default 48h.
- **Threshold de "escoamento lento" hardcoded (7)** no dashboard; agora vem de `slowDaysThreshold` via `/api/state`.
- **Config restaurada por cima**: campos derivados do config (item, lojas, servidores) não são mais sobrescritos pelo `latest.json` antigo; servidores removidos do config são expurgados do estado.
- Insights agora passam por `escapeHtml` no dashboard (alertas Δ embutem nomes de lojas, que são texto de terceiros).
- Livro renderiza até 40 linhas (antes 20 — o fundo do livro reconstruído ficava invisível); contagem do rodapé usa as ofertas do item, não o `totalCount` da busca (que mistura os 3 itens "itens de nome parecido").
- **Livro vazio não acusa mais "sua loja não está no livro"**: sem linha nenhuma (coleta indisponível/limitada ou lado sem ofertas) a mensagem correta é "Livro vazio" — não dá para afirmar nada sobre a loja. (O matching por nome normaliza acentos, verificado.)

## [1.0.0] — 2026-08-14

Primeira versão. Tracker de mercado com dashboard estilo terminal financeiro e insights automáticos de posicionamento para o item monitorado, focado nas lojas "MINHA LOJA".

### Adicionado

- Coletor Node.js sem dependências: extração de JSON do payload RSC (`RSC: 1` → props do componente `$L2a`) sem parsing de HTML.
- Reconstrução do livro completo mesclando as ordenações `LOW_PRICE` + `HIGH_PRICE` por `ssi`, superando o limite de 20 linhas por resposta.
- Engine de posicionamento: rank, unidades à frente, preço para liderar, e trade-off em três estratégias (Vender rápido / Equilíbrio / Mais margem).
- Estimativa de velocidade de escoamento por `Δvolume/Δtempo` observado entre coletas, com override manual via `dailyVolume`.
- Dashboard: KPIs de mercado, livro de ofertas com suas lojas destacadas, insights automáticos, gráfico de histórico em canvas, alternância de servidor e lado.
- API local (`/api/state`, `/api/history`, `/api/refresh`) e persistência em `history.jsonl` / `latest.json`.
- Coleta educada: sequencial, com intervalo, jitter e backoff que respeita `Retry-After`.

### Corrigido (durante o desenvolvimento)

- **Semântica invertida do site.** `storeType=BUY` lista vendedores e `storeType=SELL` lista ordens de compra. A direção de competitividade foi corrigida: em VENDA o mais barato vende primeiro.
- **Contagem de "unidades à frente".** Passou a excluir o próprio estoque do usuário no cálculo de fila e nas simulações da ladder.
- **Âncoras do trade-off.** Trocadas da mediana das listagens (inflada por ofertas caras paradas) para o band da frente do livro ↔ média praticada.
- **Volume interpretado como acumulado**, não diário; os "dias para escoar" passaram a usar velocidade observada em vez de assumir uma janela.

### Limitações conhecidas

- Volume diário granular do modal de detalhe (paginado, 4 páginas) ainda não integrado — o endpoint é carregado client-side e precisa ser capturado no navegador.
- `min/max` do `period=ALL` são extremos históricos, usados como contexto e não como preço atual.
