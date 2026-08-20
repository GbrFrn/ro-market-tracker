# Market Tracker

[![CI](https://github.com/GbrFrn/ro-market-tracker/actions/workflows/ci.yml/badge.svg)](https://github.com/GbrFrn/ro-market-tracker/actions/workflows/ci.yml)
![Node 18+](https://img.shields.io/badge/node-%E2%89%A518-informational)
![sem dependências](https://img.shields.io/badge/depend%C3%AAncias-0-informational)
[![MIT](https://img.shields.io/badge/licen%C3%A7a-MIT-informational)](LICENSE)

Monitora um item do *shop search* do Ragnarok Online LATAM (`ro.gnjoylatam.com`) e diz se você está precificado para vender rápido ou para vender caro. A conta que ele faz não é a do mercado, é a sua: quanto você escoa por dia em cada profundidade de fila, quantas lojas entram na sua frente por hora e quantas horas faltam para o seu estoque acabar.


![Painel do tracker em modo demo](docs/img/dashboard.png)

<sub>Modo demo (`npm run demo`): mercado fictício, sem rede e sem tocar na sua configuração.</sub>

## Requisitos

| | |
|---|---|
| **Node.js 18 ou superior** | única dependência; este projeto não usa `npm install` |
| Sistema | Windows, macOS ou Linux (o toast de venda só existe no Windows) |
| Disco | cerca de 10 MB por mês de histórico |
| Rede | saída para `ro.gnjoylatam.com` e `paramercado.com.br` |
| Conta Cloudflare | só para rodar 24/7 na nuvem; o plano gratuito cobre com folga |
| Webhook do Discord | opcional, para receber vendas e alertas |

## Instalação

```bash
npm run setup
```

O assistente pergunta se você quer rodar no seu PC ou 24/7 na Cloudflare, busca o item no site (você escolhe pelo nome, sem procurar id nenhum), confere se as suas lojas aparecem no livro e faz o resto sozinho. No caminho da nuvem ele cria a base de dados, grava as chaves e publica.

Rodando no PC, o dashboard sobe com:

```bash
node server.js     # http://127.0.0.1:5607
```

## O que ele faz

- Reconstrói o livro de ofertas inteiro, além do limite de 20 linhas do site.
- Mede a sua vazão real por profundidade de fila e projeta quando o estoque acaba.
- Recomenda uma ação por ciclo: manter, esperar, cortar para X, ajustar ou listar.
- Guarda memória dos concorrentes por personagem: reposições, cortes, sumiços.
- Detecta as suas vendas e concilia com o volume do servidor.
- Avisa no Discord só o que muda decisão.
- Gera um briefing em markdown para jogar num LLM e pedir estratégia.

## Documentação

| Assunto | Onde |
|---|---|
| Todos os campos de configuração | [docs/configuracao.md](docs/configuracao.md) |
| De onde vêm os dados e como o livro é reconstruído | [docs/como-funciona.md](docs/como-funciona.md) |
| Como a sua vazão é medida | [docs/escoamento.md](docs/escoamento.md) |
| O que vira notificação | [docs/notificacoes.md](docs/notificacoes.md) |
| As regras da recomendação | [docs/motor-de-acao.md](docs/motor-de-acao.md) |
| APIs e feed de eventos | [docs/api.md](docs/api.md) |
| Deploy na Cloudflare passo a passo | [cloud/DEPLOY.md](cloud/DEPLOY.md) |
| Prompt de análise para LLM | [docs/prompt-analise.md](docs/prompt-analise.md) |
| Invariantes do projeto, para quem for editar | [AGENTS.md](AGENTS.md) |

## Ética de coleta

Os dados são públicos e sem login, e a coleta é leitura: sequencial, espaçada, com backoff que respeita `Retry-After` e recuo de uma hora em caso de 429. Não existe rotação de IP, disfarce de cliente ou tentativa de contornar limite. Se o site pedir para esperar, o tracker espera.

MIT.
