# Velocidade de escoamento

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
