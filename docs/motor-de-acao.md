# Motor de ação ("Ação agora")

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
