// Prepara o deploy na Cloudflare: cria os wrangler*.jsonc a partir dos
// exemplos, cria (ou reaproveita) a base D1, aplica o esquema e sincroniza a
// config. Nada é criado sem confirmação, e o deploy fica por sua conta no fim.
//
//   npm run setup:cloud
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bold = (s) => `\x1b[1m${s}\x1b[0m`;
const dim = (s) => `\x1b[2m${s}\x1b[0m`;
const ok = (s) => `\x1b[32m${s}\x1b[0m`;
const warn = (s) => `\x1b[33m${s}\x1b[0m`;

const WORKERS = [
  { file: 'wrangler.jsonc', example: 'wrangler.example.jsonc', suffix: '' },
  { file: 'wrangler.collector.jsonc', example: 'wrangler.collector.example.jsonc', suffix: '-collector' },
  { file: 'wrangler.brain.jsonc', example: 'wrangler.brain.example.jsonc', suffix: '-brain' },
  { file: 'wrangler.watchdog.jsonc', example: 'wrangler.watchdog.example.jsonc', suffix: '-watchdog' },
];

function wrangler(args, { quiet = false } = {}) {
  const argv = process.platform === 'win32' ? ['/c', 'npx', 'wrangler', ...args] : ['wrangler', ...args];
  const bin = process.platform === 'win32' ? 'cmd.exe' : 'npx';
  return execFileSync(bin, argv, { encoding: 'utf8', stdio: quiet ? 'pipe' : ['ignore', 'pipe', 'pipe'] });
}

async function main() {
  if (!stdin.isTTY) { console.error('Assistente interativo. Veja cloud/DEPLOY.md para o passo a passo manual.'); process.exit(1); }
  const cfgPath = path.join(ROOT, 'config.json');
  if (!fs.existsSync(cfgPath)) { console.error('Rode `npm run setup` primeiro: não existe config.json.'); process.exit(1); }
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const rl = readline.createInterface({ input: stdin, output: stdout });
  const ask = async (q, def) => ((await rl.question(`${q}${def ? dim(` [${def}]`) : ''}: `)).trim() || def || '');

  console.log(`\n${bold('Market Tracker')} ${dim('· deploy na Cloudflare')}\n`);

  try { wrangler(['whoami'], { quiet: true }); } catch {
    console.log(warn('Você não está autenticado. Rode `npx wrangler login` e volte aqui.\n'));
    rl.close(); return;
  }

  const slug = String(cfg.appName || 'market-tracker').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const base = await ask(`${bold('1/4')} Prefixo dos workers`, slug || 'market-tracker');
  const dbName = await ask(`${bold('2/4')} Nome da base D1`, base);

  // 3. base D1: reaproveita se já existir, senão cria (com confirmação)
  let dbId = '';
  try {
    const list = JSON.parse(wrangler(['d1', 'list', '--json'], { quiet: true }).slice(wrangler(['d1', 'list', '--json'], { quiet: true }).indexOf('[')));
    const found = list.find((d) => d.name === dbName);
    if (found) { dbId = found.uuid; console.log(dim(`      base "${dbName}" já existe (${dbId})`)); }
  } catch { /* lista indisponível: segue para criação */ }
  if (!dbId) {
    const go = await ask(`${bold('3/4')} Criar a base D1 "${dbName}" agora? (S/n)`, 'S');
    if (!/^s/i.test(go)) { console.log('\nSem base, sem deploy. Crie com `npx wrangler d1 create <nome>` e rode de novo.\n'); rl.close(); return; }
    const out = wrangler(['d1', 'create', dbName], { quiet: true });
    dbId = (out.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/) || [])[0] || '';
    if (!dbId) { console.log(warn('Não consegui ler o database_id da saída do wrangler. Cole manualmente nos wrangler*.jsonc.')); }
    else console.log(ok(`      base criada (${dbId})`));
  }

  // 4. arquivos de deploy a partir dos exemplos
  let escritos = 0;
  for (const w of WORKERS) {
    const dest = path.join(ROOT, w.file);
    if (!fs.existsSync(dest)) fs.copyFileSync(path.join(ROOT, w.example), dest);
    let src = fs.readFileSync(dest, 'utf8');
    src = src.replace(/("name"\s*:\s*)"[^"]*"/, `$1"${base}${w.suffix}"`)
      .replace(/("database_name"\s*:\s*)"[^"]*"/, `$1"${dbName}"`)
      .replace(/("database_id"\s*:\s*)"[^"]*"/, `$1"${dbId}"`);
    fs.writeFileSync(dest, src);
    escritos++;
  }
  console.log(ok(`      ${escritos} arquivos wrangler prontos`));

  if (dbId) {
    const schema = await ask(`${bold('4/4')} Aplicar o esquema na base agora? (S/n)`, 'S');
    if (/^s/i.test(schema)) {
      try { wrangler(['d1', 'execute', dbName, '--remote', '--file', 'cloud/schema.sql'], { quiet: true }); console.log(ok('      esquema aplicado')); }
      catch (e) { console.log(warn('      falhou: ' + String(e.message).split('\n')[0])); }
    }
  }
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'sync-config.mjs')], { stdio: 'inherit' });

  const senha = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2, 6);
  console.log(`\n${bold('Falta você:')}\n`);
  console.log(`  1. senha do dashboard ${dim('(guarde a sua; esta é uma sugestão)')}`);
  console.log(`     ${dim('$')} npx wrangler secret put DASH_TOKEN            ${dim('# ex.: ' + senha)}`);
  console.log(`  2. notificações no Discord ${dim('(opcional, mas é como você fica sabendo das vendas)')}`);
  console.log(`     ${dim('$')} npx wrangler secret put DISCORD_WEBHOOK -c wrangler.brain.jsonc`);
  console.log(`     ${dim('$')} npx wrangler secret put DISCORD_WEBHOOK -c wrangler.watchdog.jsonc`);
  console.log(`  3. subir tudo`);
  console.log(`     ${dim('$')} npm run deploy:all\n`);
  console.log(dim(`  Detalhes e solução de problemas: cloud/DEPLOY.md\n`));
  rl.close();
}

main().catch((e) => { console.error('\n' + e.message); process.exit(1); });
