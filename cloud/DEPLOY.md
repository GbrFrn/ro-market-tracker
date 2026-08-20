# Deploy na Cloudflare (4 workers + D1)

> Troque `<app>` pelo nome que você deu aos workers nos `wrangler*.jsonc` e
> `<seu-banco>` pelo nome do seu D1. O `CONFIG_JSON` dos quatro é gerado por
> `npm run config:sync`, nunca editado à mão.

O runtime de nuvem espelha o local (mesmo `lib/engine.js`, mesmo dashboard `public/`), mas desde a v1.10.0 é dividido em **4 workers free** sobre a MESMA D1: a defesa definitiva contra o teto de 10 ms de CPU do plano free (apagões de 15-16/08/2026: o ciclo monolítico gastava 25-42 ms e vivia da tolerância de burst):

| Worker | Config | Cron | Papel |
|---|---|---|---|
| `<app>` | `wrangler.jsonc` | sem cron | senha + dashboard + APIs; `/api/refresh` dispara coleta inline |
| `<app>-collector` | `wrangler.collector.jsonc` | `*/2`, `1-59/4` **e** `3-59/4` | coleta em FATIAS com UM fetch por invocação (v1.11.0): pares = VENDA (frente do livro + `beat`); 1,5,9,… = MARKET (agregado/ΔmVol + `beatB`); 3,7,11,… = AUX (série OU cauda do livro + `beatB`). Cada fetch custa ~4-5 ms; uma invocação-fatia fica em ~7-8 ms e cabe nos 10 ms sem burst. Cron budget da conta: 5/5 (cheio) |
| `<app>-brain` | `wrangler.brain.jsonc` | `1-59/2` (ímpares) | consome `snap`: deltas, vendas, intel, advice, Discord, `state` |
| `<app>-watchdog` | `wrangler.watchdog.jsonc` | `5,15,…` (10 min) | vigia `beat`/`brainBeat`/D1; alerta Discord com mensagens distintas |

Regra de ouro: **a análise pode morrer; a coleta não**, e agora uma não derruba a outra (isolates e orçamentos de CPU separados). Cron budget do plano free: 3 de 5 por conta.

## Caminho curto

```bash
npx wrangler login      # autentica (ou exporte CLOUDFLARE_API_TOKEN)
npm run setup:cloud     # cria a base D1, prepara os wrangler*.jsonc e aplica o esquema
```

O assistente termina imprimindo os comandos de segredo que faltam e o `npm run deploy:all`. O passo a passo abaixo é o mesmo caminho na mão, para quando algo falhar.

## Passo a passo (instalação nova)

```bash
# 1. autenticar (abre o navegador; alternativa: exportar CLOUDFLARE_API_TOKEN)
npx wrangler login

# 2. criar o banco e colar o database_id devolvido NOS QUATRO wrangler*.jsonc
npx wrangler d1 create <seu-banco>

# 3. aplicar o schema
npx wrangler d1 execute <seu-banco> --remote --file cloud/schema.sql

# 4. (opcional) migrar histórico local do runtime local para a nuvem
node scripts/migrate-local-to-d1.mjs > scripts/.migrate.sql
npx wrangler d1 execute <seu-banco> --remote --file scripts/.migrate.sql

# 5. segredos no worker PRINCIPAL
npx wrangler secret put DISCORD_WEBHOOK    # notificações/alertas
npx wrangler secret put DASH_TOKEN         # senha do dashboard/APIs (recomendado)

# 5b. (recomendado) o MESMO webhook também no brain e no watchdog, com ele lá,
# o alerta de "D1 fora" do watchdog independe do banco. Sem este passo, ambos
# leem o kv `config:discordWebhook`, sincronizado pelo principal no /api/refresh.
npx wrangler secret put DISCORD_WEBHOOK -c wrangler.brain.jsonc
npx wrangler secret put DISCORD_WEBHOOK -c wrangler.watchdog.jsonc

# 6. deploy dos QUATRO (ordem: principal → collector → brain → watchdog)
npm run deploy:all

# 7. primeiro ciclo + verificação
curl "https://<app>.<sua-conta>.workers.dev/api/refresh?token=<DASH_TOKEN>"
# ~1 min depois, o dashboard na mesma URL deve mostrar "Última coleta" fresca
```

## Verificações de saúde

```bash
# a coleta está gravando? (linhas novas a cada 2 min)
npx wrangler d1 execute <seu-banco> --remote --json \
  --command "SELECT datetime(t/1000,'unixepoch') u, side FROM history ORDER BY t DESC LIMIT 4"

# CPU de cada worker (o dado que importa no plano free: cpuTime ≪ 10ms típico)
npx wrangler tail <app>-collector --format json   # "outcome":"ok", cpu de poucos ms
npx wrangler tail <app>-brain --format json
```

- `exceededCpu` no tail = invocação morta pelo teto (sem log de aplicação, sem exceção, é assim que o plano free mata). No coletor não deve acontecer NUNCA; no brain, esporádico é tolerável (ele se recupera sozinho e a coleta não sente).
- O watchdog manda no Discord: 🚨 COLETA parada (>12 min sem `beat`) / ⚠️ ANÁLISE parada (>15 min sem `brainBeat`) / D1 inacessível, e ✅ quando normaliza.
- WAF da gnjoy vs edge: conferir `"source":"oficial"` no `/api/state` (fallback = só `paramercado`).

## Config compartilhada

`CONFIG_JSON` está duplicado em `wrangler.jsonc`, `wrangler.collector.jsonc` e `wrangler.brain.jsonc`, **manter os três idênticos** ao editar (o watchdog não precisa). Trocar o webhook: `secret put` no principal (e nos outros dois se fez o 5b) + um `/api/refresh` para ressincronizar o kv.

## Local × nuvem, não rode os DOIS coletores juntos

Rodar `node server.js` local em paralelo com a nuvem dobra as requisições à gnjoy. Nuvem assumiu ⇒ deixe `collectEnabled: false` no config local (estado atual desde 14/08/2026).

## Segurança

- **Senha ativa** (`DASH_TOKEN` + `assets.run_worker_first`): tudo atrás do login; cookie HttpOnly de 30 dias (HMAC do segredo). `/sair` encerra. Programático: `Authorization: Bearer <senha>` ou `?token=`.
- Trocar senha: `npx wrangler secret put DASH_TOKEN` (invalida sessões). Workers `<app>-collector`/`<app>-brain`/`<app>-watchdog` respondem só texto de status no fetch, nada sensível.
- Segredos NUNCA nos `wrangler*.jsonc`, só `wrangler secret put`. O webhook sincronizado vive no kv da D1 privada (mesmo perímetro dos dados).

## Limites e custo (free, por conta)

- Requests: ~2,3k/dia de 100k (720 collector + 720 brain + 144 watchdog + dashboard).
- **CPU: 10 ms/invocação** com tolerância a estouros infrequentes: a arquitetura existe para que o estouro seja raro e inofensivo.
- Cron triggers: 3 de 5. Workers: 4 de 100. D1: ~12% das 5M leituras/dia no regime cheio.
- Se um dia migrar para Workers Paid (US$5/mês, 30 s de CPU): a topologia continua válida, só sobra margem.

## O que muda vs. o local

| | Local (`node server.js`) | Nuvem (4 workers) |
|---|---|---|
| Cadência | ~90 s | coleta 2 min; análise ~1 min depois |
| Persistência | `data/*.jsonl` + JSON atômico | D1 (batch transacional por estágio) |
| Notificação | Toast Windows + Discord | Discord (via brain) |
| Vigia |, | <app>-watchdog independente |
| Briefing | `data/BRIEFING.md` + `/api/briefing` | `/api/briefing` sob demanda |
