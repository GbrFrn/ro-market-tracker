// Configuração guiada: pergunta o essencial, descobre o resto sozinho e
// escreve o config.json.
//
//   npm run setup
//   node scripts/setup.mjs --server FREYA --item Elunium --shop "MINHA LOJA"
//
// O item é buscado no próprio site, então ninguém precisa caçar `itemId` no
// DevTools. As suas lojas são conferidas no livro antes de salvar. Com todas as
// flags obrigatórias (--server, --item, --shop) roda sem perguntar nada, o que
// serve para instalar de novo sem repetir o assistente.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { fileURLToPath } from 'node:url';
import E from '../lib/engine.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = path.join(ROOT, 'config.json');
const EXAMPLE = path.join(ROOT, 'config.example.json');
const BASE = 'https://ro.gnjoylatam.com/pt/intro/shop-search';
const SERVERS = ['FREYA', 'NIDHOGG'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';

const nf = (n) => Number(n).toLocaleString('pt-BR');
const bold = (s) => `\x1b[1m${s}\x1b[0m`;
const dim = (s) => `\x1b[2m${s}\x1b[0m`;
const ok = (s) => `\x1b[32m${s}\x1b[0m`;
const warn = (s) => `\x1b[33m${s}\x1b[0m`;

function flags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const k = argv[i].slice(2);
    const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
    out[k] = v;
  }
  return out;
}

async function rsc(url) {
  const res = await fetch(url, {
    headers: { RSC: '1', Accept: 'text/x-component', 'User-Agent': UA, 'Accept-Language': 'pt-BR,pt;q=0.9' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const props = E.extractProps(await res.text());
  if (!props) throw new Error('resposta em formato inesperado; o site pode ter mudado (veja docs/como-funciona.md)');
  return props;
}

const searchItems = (server, term) =>
  rsc(`${BASE}/market-price?${new URLSearchParams({ serverType: server, period: 'ALL', searchWord: term })}`)
    .then((p) => p.list || []);

const fetchBook = (server, term) =>
  rsc(`${BASE}/trading?${new URLSearchParams({ storeType: 'BUY', serverType: server, searchWord: term, sortType: 'LOW_PRICE', view: 'list' })}`)
    .then((p) => p.list || []);

const showItem = (r, i) =>
  `      ${bold(String(i + 1))}) ${r.itemName.padEnd(32)} ${dim('id ' + String(r.itemId).padEnd(7))} ${nf(r.totalItemCnt).padStart(9)} un. negociadas  ${dim('médio ' + nf(r.avgItemPrice) + 'z')}`;

// Modo direto: tudo por flag, sem prompt. Usado em reinstalação e nos testes.
async function fromFlags(f) {
  const server = String(f.server).toUpperCase();
  const cfg = JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));
  // a busca do site é por NOME; um id solto não dá para validar, então ele
  // entra como está, com aviso, e o nome vem de --item-name
  let item;
  if (/^\d+$/.test(f.item)) {
    item = { itemId: Number(f.item), itemName: f['item-name'] || `item ${f.item}` };
    console.log(warn(`      id ${item.itemId} usado sem validação (o site só busca por nome)`));
  } else {
    const rows = await searchItems(server, f.item);
    item = rows.find((r) => E.norm(r.itemName) === E.norm(f.item)) || rows[0];
    if (!item) throw new Error(`item "${f.item}" não está sendo negociado em ${server} agora`);
  }
  cfg.servers = [server];
  cfg.itemId = item.itemId;
  cfg.itemName = item.itemName;
  cfg.searchWord = f['search-word'] || item.itemName;
  cfg.shopNameMatch = String(f.shop).toUpperCase();
  cfg.appName = f.name || `${item.itemName} Tracker`;
  cfg.ticker = f.ticker || '';
  cfg.timeZone = f.tz || Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Sao_Paulo';
  cfg.farmPerHour = Number(f.farm) || 0;
  return cfg;
}

async function interactive() {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  const ask = async (q, def) => ((await rl.question(`${q}${def ? dim(` [${def}]`) : ''}: `)).trim() || def || '');
  try {
    const cfg = JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));

    const server = (await ask(`${bold('1/5')} Servidor ${dim('(' + SERVERS.join(', ') + ')')}`, SERVERS[0])).toUpperCase();
    cfg.servers = [server];

    let item = null;
    while (!item) {
      const term = await ask(`${bold('2/5')} Item que você vende ${dim('(parte do nome basta)')}`, cfg.itemName);
      let rows = [];
      try { rows = await searchItems(server, term); } catch (e) { console.log(warn(`      falha ao buscar: ${e.message}`)); continue; }
      if (!rows.length) { console.log(warn('      nenhum item com esse nome negociado agora; tente outro termo.')); continue; }
      console.log('');
      rows.slice(0, 9).forEach((r, i) => console.log(showItem(r, i)));
      const idx = Number(await ask('      Escolha o número', '1')) - 1;
      if (Number.isInteger(idx) && rows[idx]) item = rows[idx];
    }
    cfg.itemId = item.itemId;
    cfg.itemName = item.itemName;
    cfg.searchWord = item.itemName;
    console.log(ok(`      ${item.itemName} (id ${item.itemId})\n`));

    let shop = '';
    while (!shop) {
      shop = (await ask(`${bold('3/5')} Trecho do nome das SUAS lojas ${dim('(sem acento, maiúsculas)')}`, '')).toUpperCase();
      if (!shop) { console.log(warn('      obrigatório: é assim que o tracker sabe quais vitrines são suas.')); continue; }
      try {
        const mine = (await fetchBook(server, item.itemName)).filter((r) => E.norm(r.storeName).includes(E.norm(shop)));
        if (mine.length) { console.log(ok(`      ${mine.length} vitrine(s) sua(s) no livro: ${mine.map((r) => `"${r.storeName}"`).join(', ')}\n`)); break; }
        console.log(warn(`      nenhuma vitrine com "${shop}" no livro agora.`));
        if (!/^s/i.test(await ask('      Usar assim mesmo? (S/n)', 'S'))) shop = '';
        else console.log('');
      } catch { console.log(dim('      livro indisponível agora; seguindo sem conferir\n')); break; }
    }
    cfg.shopNameMatch = shop;

    cfg.appName = await ask(`${bold('4/5')} Nome do app na interface`, `${item.itemName} Tracker`);
    cfg.ticker = '';
    cfg.timeZone = await ask(`${bold('5/5')} Fuso horário`, Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Sao_Paulo');
    cfg.farmPerHour = Number(await ask(`${dim('Extra')} Unidades que você produz por hora de jogo ${dim('(0 se não produz)')}`, '0')) || 0;
    return cfg;
  } finally { rl.close(); }
}

async function main() {
  const f = flags(process.argv.slice(2));
  const direto = f.server && f.item && f.shop;
  console.log(`\n${bold('Market Tracker')} ${dim('· configuração')}\n`);

  if (fs.existsSync(CONFIG) && !f.force) {
    if (direto) { console.error('config.json já existe. Use --force para sobrescrever.'); process.exit(1); }
    if (!stdin.isTTY) { console.error('config.json já existe.'); process.exit(1); }
    const rl = readline.createInterface({ input: stdin, output: stdout });
    const r = (await rl.question('config.json já existe. Sobrescrever? (s/N): ')).trim();
    rl.close();
    if (!/^s/i.test(r)) { console.log('Nada alterado.'); return; }
  }
  if (!direto && !stdin.isTTY) {
    console.error('Sem terminal interativo. Informe --server, --item e --shop, ou copie config.example.json à mão.');
    process.exit(1);
  }

  const cfg = direto ? await fromFlags(f) : await interactive();
  fs.writeFileSync(CONFIG, JSON.stringify(cfg, null, 2) + '\n');
  const ident = E.appIdentity(cfg);
  console.log(`\n${ok('config.json escrito')} ${dim(`${ident.name} · ${ident.ticker} · ${cfg.itemName} (id ${cfg.itemId}) · ${cfg.servers[0]}`)}\n`);
  console.log(`  ${bold('node server.js')}       coleta e dashboard em http://127.0.0.1:${cfg.port}`);
  console.log(`  ${bold('npm run setup:cloud')}  prepara o deploy 24/7 na Cloudflare\n`);
}

main().catch((e) => { console.error('\n' + e.message); process.exit(1); });
