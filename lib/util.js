'use strict';

const meanOf = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const sellerKey = (r) => norm(r.seller || '') || ('LOJA:' + norm(r.store));

// ---------- utilidades puras ----------
const COMBINING = new RegExp('[' + String.fromCharCode(0x0300) + '-' + String.fromCharCode(0x036f) + ']', 'g');
function norm(s) {
  return (s || '').normalize('NFD').replace(COMBINING, '').toUpperCase().trim();
}
const nf = (n) => Number(n).toLocaleString('pt-BR');
const z = (n) => (n == null ? '—' : Number(n).toLocaleString('pt-BR') + 'z');
const pct = (a, b) => Math.round(Math.abs(1 - a / b) * 100);
function fmtDur(d) {
  if (d == null) return null;
  if (d < 1 / 24) return '<1h';
  if (d < 1) return `${Math.round(d * 24)}h`;
  if (d < 10) return `${d.toFixed(1)} dias`;
  return `${Math.round(d)} dias`;
}
const RATE_BASIS_TXT = {
  config: 'fixado no config',
  modal: 'média real dos últimos 7 dias',
  observado: 'observado por Δvolume entre coletas',
};

// ---------- identidade (o tracker não sabe o que você vende) ----------
// Item, lojas, servidores e marca vêm do config — nenhum nome próprio no
// código. Trocar de item é editar UM arquivo, e a interface se renomeia
// sozinha. `ticker` é o símbolo curto do cabeçalho: sem ele, as iniciais do
// nome do item (como um papel na bolsa).
function appIdentity(cfg) {
  const c = cfg || {};
  const name = String(c.appName || 'Market Tracker').trim();
  const item = String(c.itemName || 'item').trim();
  const words = item.split(/\s+/).filter((w) => w.length > 2);
  const auto = (words.length > 1 ? words.map((w) => w[0]).join('') : item.slice(0, 4)).toUpperCase();
  return {
    name,
    item,
    itemId: c.itemId != null ? c.itemId : null,
    ticker: String(c.ticker || auto || 'ITEM').toUpperCase().slice(0, 8),
    title: `${name} · ${item}`,
  };
}

function percentile(sortedAsc, q) {
  if (!sortedAsc.length) return null;
  const i = Math.min(sortedAsc.length - 1, Math.max(0, Math.round(q * (sortedAsc.length - 1))));
  return sortedAsc[i];
}

module.exports = { norm, nf, z, pct, fmtDur, RATE_BASIS_TXT, appIdentity, percentile, meanOf, sellerKey };
