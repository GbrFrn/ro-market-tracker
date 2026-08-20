// Assistente de instalação: escolhe onde rodar, descobre o item no site e
// deixa tudo pronto.
//
//   npm run setup
//   node scripts/setup.mjs --server FREYA --item Elunium --shop "MINHA LOJA"
//
// Com --server, --item e --shop roda sem perguntar nada, o que serve para
// reinstalar sem repetir o assistente. Acrescente --cloud para seguir direto
// para o deploy na Cloudflare.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import E from '../lib/engine.js';
import { bold, dim, ok, warn, askWith } from './cli.mjs';
import { cloudSetup } from './cloud-deploy.mjs';

if (Number(process.versions.node.split('.')[0]) < 18) {
  console.error(`Este projeto precisa do Node 18 ou superior (o seu é ${process.version}). https://nodejs.org`);
  process.exit(1);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = path.join(ROOT, 'config.json');
const EXAMPLE = path.join(ROOT, 'config.example.json');
const BASE = 'https://ro.gnjoylatam.com/pt/intro/shop-search';
const SERVERS = ['FREYA', 'NIDHOGG'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';
const nf = (n) => Number(n).toLocaleString('pt-BR');

function flags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const k = argv[i].slice(2);
    out[k] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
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
const buscaItens = (server, termo) =>
  rsc(`${BASE}/market-price?${new URLSearchParams({ serverType: server, period: 'ALL', searchWord: termo })}`).then((p) => p.list || []);
const buscaLivro = (server, termo) =>
  rsc(`${BASE}/trading?${new URLSearchParams({ storeType: 'BUY', serverType: server, searchWord: termo, sortType: 'LOW_PRICE', view: 'list' })}`).then((p) => p.list || []);

async function porFlags(f) {
  for (const k of ['server', 'item', 'shop']) {
    if (f[k] === 'true') throw new Error(`--${k} precisa de um valor: --${k} "..."`);
  }
  const server = String(f.server).toUpperCase();
  const cfg = JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));
  let item;
  if (/^\d+$/.test(f.item)) {
    item = { itemId: Number(f.item), itemName: f['item-name'] || `item ${f.item}` };
    console.log(warn(`  id ${item.itemId} usado sem validação (o site só busca por nome)`));
  } else {
    const rows = await buscaItens(server, f.item);
    item = rows.find((r) => E.norm(r.itemName) === E.norm(f.item)) || rows[0];
    if (!item) throw new Error(`item "${f.item}" não está sendo negociado em ${server} agora`);
  }
  cfg.servers = [server];
  cfg.itemId = item.itemId;
  cfg.itemName = item.itemName;
  cfg.searchWord = f['search-word'] || item.itemName;
  cfg.shopNameMatch = String(f.shop).toUpperCase();
  if (cfg.shopNameMatch.length < 3) throw new Error('--shop precisa de ao menos 3 letras: trecho curto casa com a loja de estranhos');
  cfg.appName = f.name || `${item.itemName} Tracker`;
  cfg.timeZone = f.tz || Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Sao_Paulo';
  cfg.farmPerHour = Number(f.farm) || 0;
  return cfg;
}

async function perguntas(ask) {
  const cfg = JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));

  console.log(`  ${bold('1)')} No meu PC        ${dim('roda enquanto o terminal estiver aberto')}`);
  console.log(`  ${bold('2)')} Na Cloudflare    ${dim('24/7, de graça, dashboard com senha')}\n`);
  let nuvem = null;
  while (nuvem === null) {
    const r = (await ask('Onde você quer rodar?', '1')).toLowerCase();
    if (/^(1|pc|local)/.test(r)) nuvem = false;
    else if (/^(2|nuvem|cloud)/.test(r)) nuvem = true;
    else console.log(warn('      responda 1 ou 2.'));
  }

  let server = '';
  while (!SERVERS.includes(server)) {
    server = (await ask(`\n${bold('1/5')} Servidor ${dim('(' + SERVERS.join(', ') + ')')}`, SERVERS[0])).toUpperCase();
    if (!SERVERS.includes(server)) console.log(warn(`      servidor desconhecido; use ${SERVERS.join(' ou ')}.`));
  }
  cfg.servers = [server];

  let item = null;
  while (!item) {
    const termo = await ask(`${bold('2/5')} Item que você vende ${dim('(parte do nome basta)')}`, cfg.itemName);
    let rows = [];
    try { rows = await buscaItens(server, termo); } catch (e) { console.log(warn(`      ${e.message}`)); continue; }
    if (!rows.length) { console.log(warn('      nada com esse nome sendo negociado agora; tente outro termo.')); continue; }
    console.log('');
    rows.slice(0, 9).forEach((r, i) => console.log(
      `      ${bold(String(i + 1))}) ${r.itemName.padEnd(30)} ${dim('id ' + String(r.itemId).padEnd(7))} ${nf(r.totalItemCnt).padStart(9)} un.  ${dim('médio ' + nf(r.avgItemPrice) + 'z')}`));
    // a lista já custou uma requisição: número inválido re-pergunta o número,
    // não recomeça a busca
    const ate = Math.min(rows.length, 9);
    let voltar = false;
    while (!item && !voltar) {
      const r = await ask(`      Escolha o número ${dim('(v = buscar outro termo)')}`, '1');
      if (/^v/i.test(r)) { voltar = true; break; }
      const i = Number(r) - 1;
      if (rows[i] && i < ate) item = rows[i];
      else console.log(warn(`      escolha entre 1 e ${ate}.`));
    }
    if (voltar) console.log('');
  }
  cfg.itemId = item.itemId;
  cfg.itemName = item.itemName;
  cfg.searchWord = item.itemName;
  console.log(ok(`      ${item.itemName} (id ${item.itemId})\n`));

  let loja = '';
  while (!loja) {
    loja = (await ask(`${bold('3/5')} Trecho do nome das SUAS lojas ${dim('(sem acento, maiúsculas)')}`, '')).toUpperCase();
    if (!loja) { console.log(warn('      obrigatório: é assim que o tracker separa as suas vitrines das outras.')); continue; }
    // trecho curto casa com vitrine de estranho, e aí o tracker passa a
    // "acompanhar" o estoque dos outros como se fosse seu
    if (loja.length < 3) { console.log(warn('      curto demais: use ao menos 3 letras do nome da sua loja.')); loja = ''; continue; }
    try {
      const minhas = (await buscaLivro(server, item.itemName)).filter((r) => E.norm(r.storeName).includes(E.norm(loja)));
      if (minhas.length) { console.log(ok(`      achei ${minhas.length}: ${minhas.map((r) => `"${r.storeName}"`).join(', ')}\n`)); break; }
      console.log(warn(`      nenhuma vitrine com "${loja}" no livro agora.`));
      if (!/^s/i.test(await ask('      Usar assim mesmo? (S/n)', 'S'))) loja = '';
      else console.log('');
    } catch { console.log(dim('      livro indisponível agora; seguindo sem conferir\n')); break; }
  }
  cfg.shopNameMatch = loja;

  cfg.appName = await ask(`${bold('4/5')} Nome do app na interface`, `${item.itemName} Tracker`);
  cfg.timeZone = await ask(`${bold('5/5')} Fuso horário`, Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Sao_Paulo');
  cfg.farmPerHour = Number(await ask(`${dim('Extra')} Unidades que você produz por hora de jogo ${dim('(0 se não produz)')}`, '0')) || 0;
  return { cfg, nuvem };
}

async function main() {
  const f = flags(process.argv.slice(2));
  const direto = f.server && f.item && f.shop;
  console.log(`\n${bold('Market Tracker')} ${dim('· instalação')}\n`);

  const rl = readline.createInterface({ input: stdin, output: stdout });
  const ask = askWith(rl);
  try {
    if (fs.existsSync(CONFIG) && !f.force) {
      if (direto) { console.error('config.json já existe. Use --force para sobrescrever.'); process.exit(1); }
      if (!stdin.isTTY) { console.error('config.json já existe.'); process.exit(1); }
      if (!/^s/i.test(await ask('config.json já existe. Sobrescrever? (s/N)', 'N'))) { console.log('Nada alterado.'); return; }
    }
    if (!direto && !stdin.isTTY) {
      console.error('Sem terminal interativo. Informe --server, --item e --shop.');
      process.exit(1);
    }

    const r = direto ? { cfg: await porFlags(f), nuvem: !!f.cloud } : await perguntas(ask);
    fs.writeFileSync(CONFIG, JSON.stringify(r.cfg, null, 2) + '\n');
    const ident = E.appIdentity(r.cfg);
    console.log(ok('config.json escrito ') + dim(`${ident.name} · ${ident.ticker} · ${r.cfg.itemName} (id ${r.cfg.itemId}) · ${r.cfg.servers[0]}`));

    if (r.nuvem) {
      if (!(await cloudSetup(r.cfg, ask))) {
        console.log(`
${warn('Deploy não concluído.')} O config.json ficou salvo; retome com: npm run setup:cloud
`);
        process.exitCode = 1;
      }
      return;
    }

    console.log(`\n  ${bold('node server.js')}  sobe a coleta e o dashboard em http://127.0.0.1:${r.cfg.port}`);
    console.log(`  ${dim('Quiser 24/7 na nuvem depois:')} npm run setup:cloud\n`);
    if (stdin.isTTY && /^s/i.test(await ask('Iniciar agora? (S/n)', 'S'))) {
      rl.close();
      spawn(process.execPath, [path.join(ROOT, 'server.js')], { stdio: 'inherit' });
      return;
    }
  } finally { rl.close(); }
}

main().catch((e) => { console.error('\n' + e.message); process.exit(1); });
