'use strict';
const { percentile } = require('./util');

// Blindagem da "média praticada": o avgItemPrice do site (period=ALL) se
// comporta como média dos médios DIÁRIOS, então UM dia distorcido contamina o
// agregado por semanas (16/08/2026: ~50 un. a 9.999.999z ⇒ dia médio 1,2M ⇒
// agregado saltou 25,7k→37,5k às 6h12 e não volta sozinho). Como market.avg é
// âncora das recomendações (Equilíbrio/Mais margem) e do gráfico, o outlier
// viraria conselho de preço. Referência robusta: MEDIANA dos médios dos
// últimos dias COMPLETOS (o dia corrente é parcial — e é onde o outlier mora;
// mediana resiste a um dia ruim já fechado dentro da janela).
const AVG_OUTLIER_FACTOR = 1.25;
function robustDailyAvg(series, days = 7) {
  if (!Array.isArray(series)) return null;
  const t = series.slice(1, 1 + days).map((d) => d && d.avg).filter((v) => Number.isFinite(v) && v > 0);
  if (t.length < 3) return null; // pouca série: sem base para julgar o agregado
  return percentile(t.sort((a, b) => a - b), 0.5);
}
// Muta market: avg descolado da referência (fator) ⇒ avg vira a mediana, o
// cru fica em avgRaw e avgAdjusted marca a linha (nada se perde). Cobre também
// o fallback sintético (series[1].avg pode SER o dia envenenado).
function sanitizeMarketAvg(market, series, factor = AVG_OUTLIER_FACTOR) {
  if (!market || market.avg == null) return market;
  const ref = robustDailyAvg(series);
  if (!ref) return market;
  const r = market.avg / ref;
  if (r > factor || r < 1 / factor) {
    market.avgRaw = market.avg;
    market.avg = Math.round(ref);
    market.avgAdjusted = true;
  }
  return market;
}

module.exports = { robustDailyAvg, sanitizeMarketAvg };
