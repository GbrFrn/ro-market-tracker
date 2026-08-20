# Como funciona

De onde vêm os dados, como o livro é reconstruído e por que a coleta não toma 429.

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
