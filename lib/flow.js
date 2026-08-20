'use strict';
const { percentile, meanOf } = require('./util');

// ---------- fluxo do livro ----------
// Quem entra na sua frente, com quantas unidades, e quanto tempo dura. No jogo
// o preço de uma vitrine é imutável (reprecificar = fechar e reabrir com outro
// ssi), então ssi novo = CHEGADA e ssi que some = MORTE, sem heurística.
//
// Duas armadilhas que o código evita de propósito:
//  1. CAUDA VELHA: nos ticks curtos o coletor busca só a página da frente e
//     remonta o resto do merge anterior. Só a região até `freshEdge` tem
//     veredito; fora dela nada nasce e nada morre.
//  2. PRIMEIRA VISTA: no 1º tick o livro inteiro parece novo. Semear sem
//     registrar chegada evita um pico fantasma de λ.
const FLOW_MAX_DONE = 150;            // ~24h de chegadas neste mercado
const FLOW_WINDOW_MS = 36 * 3600e3;
const FLOW_MAX_LIFE_MS = 6 * 3600e3;  // vida acima disso = lacuna de coleta, não vida
function trackFlow(flow, rows, opts) {
  const o = opts || {};
  const now = o.now || Date.now();
  const f = flow && typeof flow === 'object' ? flow : {};
  f.open = f.open || {};
  f.done = Array.isArray(f.done) ? f.done : [];
  if (!Array.isArray(rows) || !rows.length) return f;   // livro vazio/falho não mata ninguém
  if (f.upd && now <= f.upd) return f;                  // livro não avançou: nada a medir
  const edge = o.freshEdge;
  const fresh = (p) => edge == null || (o.betterIsLower === false ? p >= edge : p <= edge);
  const present = new Map();
  for (const r of rows) if (r && r.ssi && !r.mine && fresh(r.price)) present.set(String(r.ssi), r);
  const seeding = !f.upd || !Object.keys(f.open).length;
  for (const [ssi, rec] of Object.entries(f.open)) {
    if (present.has(ssi)) continue;
    if (!fresh(rec.p)) continue;                        // saiu da região com veredito
    delete f.open[ssi];
    f.seq = (f.seq || 0) + 1;
    const life = now - rec.t;
    if (rec.s || life <= 0 || life > FLOW_MAX_LIFE_MS) continue; // semeada ou lacuna: sem vida medida
    f.done.push({ t: rec.t, p: rec.p, q: rec.q, l: Math.max(1, Math.round(life / 60000)) });
  }
  for (const [ssi, r] of present) {
    const cur = f.open[ssi];
    if (cur) { if (r.qty > cur.q) cur.q = r.qty; continue; } // reposição na mesma vitrine
    f.open[ssi] = seeding ? { t: now, p: r.price, q: r.qty, s: 1 } : { t: now, p: r.price, q: r.qty };
    f.seq = (f.seq || 0) + 1;
  }
  const cut = now - (o.windowMs || FLOW_WINDOW_MS);
  if (f.done.length) {
    const kept = f.done.filter((d) => d.t >= cut);
    const max = o.maxDone || FLOW_MAX_DONE;
    const trimmed = kept.length > max ? kept.slice(kept.length - max) : kept;
    if (trimmed.length !== f.done.length) { f.done = trimmed; f.seq = (f.seq || 0) + 1; }
  }
  f.upd = now;
  return f;
}

// Resumo SERIALIZÁVEL do fluxo, do tamanho de um punhado de números: é ele que
// viaja no `rates:` para o coletor usar no posicionamento (o coletor não pode
// pagar o parse dos registros crus). A distribuição de preço vira DECIS — a
// resolução se concentra onde as chegadas realmente acontecem, que é o que a
// ladder precisa para responder "e se eu cortar 300z?".
function flowCurve(flow, opts) {
  const o = opts || {};
  const now = o.now || Date.now();
  const cut = now - (o.windowMs || FLOW_WINDOW_MS);
  const f = flow || {};
  const done = (f.done || []).filter((d) => d.t >= cut);
  const open = Object.values(f.open || {}).filter((r) => r.t >= cut && !r.s);
  const arr = [...done.map((d) => ({ t: d.t, p: d.p, q: d.q, l: d.l })), ...open.map((r) => ({ t: r.t, p: r.p, q: r.q, l: null }))];
  if (arr.length < 4) return null;
  // cobertura = do registro mais antigo até agora (o teto de registros encurta
  // a janela sozinho em mercado agitado; usar a janela nominal inflaria λ)
  const t0 = Math.min(...arr.map((a) => a.t));
  const h = Math.max(0.25, (now - t0) / 3600e3);
  const byPrice = [...arr].sort((a, b) => a.p - b.p);
  const NB = 10;
  const q = [], bn = [], bu = [], bl = [];
  for (let i = 0; i <= NB; i++) q.push(byPrice[Math.min(byPrice.length - 1, Math.round((i / NB) * (byPrice.length - 1)))].p);
  for (let i = 0; i < NB; i++) {
    const lo = Math.floor((i / NB) * byPrice.length), hi = Math.max(lo + 1, Math.floor(((i + 1) / NB) * byPrice.length));
    const part = byPrice.slice(lo, hi);
    const lifes = part.filter((x) => x.l != null).map((x) => x.l);
    bn.push(part.length);
    bu.push(Math.round(meanOf(part.map((x) => x.q)) || 0));
    bl.push(lifes.length ? Math.round(meanOf(lifes)) : 0);
  }
  const lifes = arr.filter((a) => a.l != null).map((a) => a.l).sort((a, b) => a - b);
  return {
    h: Math.round(h * 10) / 10, n: arr.length, cens: arr.length - lifes.length,
    perHour: Math.round((arr.length / h) * 100) / 100,
    meanUnits: Math.round(meanOf(arr.map((a) => a.q)) || 0),
    lifeP25: lifes.length ? percentile(lifes, 0.25) : null,
    lifeP50: lifes.length ? percentile(lifes, 0.5) : null,
    lifeP75: lifes.length ? percentile(lifes, 0.75) : null,
    lifeMean: lifes.length ? Math.round(meanOf(lifes)) : null,
    q, bn, bu, bl,
  };
}

// λ(preço) e L(preço) a partir da curva: com que frequência aparece alguém
// MELHOR que este preço, com quantas unidades, e quanto tempo essa oferta dura.
// `duty` = fração do tempo em que você lideraria ali, por M/G/∞ (cada listagem
// vive um tempo independente ⇒ o nº de ofertas melhores que você é Poisson(λ·L)
// e P(nenhuma) = e^(−λ·L)). Calibrado neste mercado em 20/08/2026: λ=4,97/h e
// L=1,05h previam 0,6% do tempo liderando — o medido foi 0,6%.
function flowProject(curve, price, betterIsLower) {
  if (!curve || !curve.n || !curve.h || price == null) return null;
  let n = 0, uSum = 0, lSum = 0, lN = 0;
  for (let i = 0; i < curve.bn.length; i++) {
    const lo = curve.q[i], hi = curve.q[i + 1];
    const span = hi - lo;
    let frac;
    if (betterIsLower === false) frac = price <= lo ? 1 : price >= hi ? 0 : (span > 0 ? (hi - price) / span : 1);
    else frac = price >= hi ? 1 : price <= lo ? 0 : (span > 0 ? (price - lo) / span : 1);
    if (frac <= 0) continue;
    const part = curve.bn[i] * frac;
    n += part; uSum += part * (curve.bu[i] || 0);
    if (curve.bl[i]) { lSum += part * curve.bl[i]; lN += part; }
  }
  const perHour = n / curve.h;
  const lifeMin = lN > 0 ? lSum / lN : curve.lifeMean;
  const unitsPerHour = uSum / curve.h;
  // λ do duty leva +1 chegada (Laplace): "nenhuma chegada abaixo deste preço
  // na janela" não é prova de que nunca aparece ninguém, e sem isso um preço
  // no fundo do livro prometeria 100% de liderança em cima de amostra zero.
  // A correção some sozinha conforme as chegadas se acumulam.
  const lamDuty = (n + 1) / curve.h;
  return {
    perHour, unitsPerHour, n: Math.round(n), lifeMin,
    meanUnits: n > 0 ? Math.round(uSum / n) : 0,
    // fila típica pela lei de Little (chegadas × vida) e liderança por Poisson
    steadyQueue: lifeMin != null ? Math.round(unitsPerHour * (lifeMin / 60)) : null,
    duty: lifeMin != null ? Math.exp(-lamDuty * (lifeMin / 60)) : null,
  };
}

module.exports = { trackFlow, flowCurve, flowProject };
