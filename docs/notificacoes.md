# O que vira notificação (e o que não vira)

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
