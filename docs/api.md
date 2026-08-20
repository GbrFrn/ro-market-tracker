# APIs e feed de eventos

## API local

- `GET /api/state`: estado computado mais recente (todos os servidores/lados, feed, concorrentes).
- `GET /api/history?server=<servidor>&side=VENDA&hours=72`: série para o gráfico.
- `GET /api/news?category=venda&limit=100`: feed de eventos (categorias: venda, concorrente, mercado, coleta).
- `GET /api/briefing`: briefing markdown completo para análise (LLMs/humanos).
- `GET /api/refresh`: dispara uma coleta imediata.

Na nuvem as mesmas rotas exigem autenticação: `?token=<senha>` ou o header
`Authorization: Bearer <senha>`.

## Feed de eventos

Log cronológico persistente (`data/news.jsonl` + painel no dashboard, com filtros por categoria): vendas suas, movimentos de concorrentes (reposição, corte abaixo do seu preço, sumiço classificado), mudanças de mercado (deltas de fila/frente/rank, fechamento do dia da série), e transições da coleta (429/cooldown, troca de fonte, normalização). Os insights mostram o retrato de agora; o feed é a memória do que aconteceu.

## Briefing para LLM

`GET /api/briefing` (ou `data/BRIEFING.md` no runtime local) devolve um markdown
com posição, livro, série diária, vendas, concorrentes, feed, modelo de farm e as
regras de interpretação. Um prompt pronto está em [prompt-analise.md](prompt-analise.md).
