# Configuração (`config.json`)

O arquivo é criado por `npm run setup` e fica fora do git, porque guarda o nome
das suas lojas, o webhook do Discord e, se precisar, o cookie. Para começar do
zero à mão, copie `config.example.json`.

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
