// Caminho da nuvem, do zero ao ar: conta, base de dados, arquivos de deploy,
// publicação, senha do dashboard e notificações. Cada passo diz o que fazer se
// falhar, em vez de morrer com stack trace.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bold, dim, ok, warn, err, wrangler, openBrowser, senhaAleatoria } from './cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SIGNUP = 'https://dash.cloudflare.com/sign-up';
const WORKERS = [
  { file: 'wrangler.jsonc', example: 'wrangler.example.jsonc', suffix: '' },
  { file: 'wrangler.collector.jsonc', example: 'wrangler.collector.example.jsonc', suffix: '-collector' },
  { file: 'wrangler.brain.jsonc', example: 'wrangler.brain.example.jsonc', suffix: '-brain' },
  { file: 'wrangler.watchdog.jsonc', example: 'wrangler.watchdog.example.jsonc', suffix: '-watchdog' },
];
const slug = (s) => String(s || 'market-tracker').toLowerCase().normalize('NFD')
  .replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'market-tracker';

async function conta(ask) {
  try { wrangler(['whoami']); return true; } catch { /* segue para o login */ }
  console.log(`\n  Você precisa de uma conta na Cloudflare. É gratuita e o plano free cobre este projeto`);
  console.log(`  com folga (usamos cerca de 16% do limite diário de escrita).\n`);
  const tem = await ask('  Já tem conta? (S/n)', 'S');
  if (!/^s/i.test(tem)) {
    console.log(`\n  Abrindo ${SIGNUP} para você criar. Confirme o e-mail e volte aqui.`);
    openBrowser(SIGNUP);
    await ask('  Enter quando a conta estiver pronta', ' ');
  }
  console.log(`\n  Vou abrir o navegador para autorizar o acesso ${dim('(wrangler login)')}.`);
  try { wrangler(['login'], { inherit: true }); } catch { console.log(err('  login não concluído.')); return false; }
  try { wrangler(['whoami']); return true; } catch { console.log(err('  ainda sem sessão; rode `npx wrangler login` e tente de novo.')); return false; }
}

function baseDeDados(nome) {
  try {
    const saida = wrangler(['d1', 'list', '--json']);
    const lista = JSON.parse(saida.slice(saida.indexOf('[')));
    const achou = lista.find((d) => d.name === nome);
    if (achou) { console.log(dim(`      base "${nome}" já existe`)); return achou.uuid; }
  } catch { /* sem lista: tenta criar */ }
  const out = wrangler(['d1', 'create', nome]);
  const id = (out.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/) || [])[0];
  if (!id) throw new Error('não consegui ler o database_id da saída do wrangler');
  return id;
}

// Nome de worker publicado é endereço: mudar cria um worker novo e deixa o
// antigo rodando, com dois coletores na mesma base. Por isso, num projeto que
// já tem os arquivos, o nome só muda se você pedir.
const nomePublicado = () => {
  try { return /"name"\s*:\s*"([^"]+)"/.exec(fs.readFileSync(path.join(ROOT, 'wrangler.jsonc'), 'utf8'))[1]; }
  catch { return null; }
};

function escreveWranglers(base, dbNome, dbId, renomear) {
  for (const w of WORKERS) {
    const dest = path.join(ROOT, w.file), modelo = path.join(ROOT, w.example);
    if (!fs.existsSync(dest)) {
      if (!fs.existsSync(modelo)) throw new Error(`falta ${w.example}; baixe o projeto de novo`);
      fs.copyFileSync(modelo, dest);
    }
    let src = fs.readFileSync(dest, 'utf8')
      .replace(/("database_name"\s*:\s*)"[^"]*"/, `$1"${dbNome}"`)
      .replace(/("database_id"\s*:\s*)"[^"]*"/, `$1"${dbId}"`);
    if (renomear) src = src.replace(/("name"\s*:\s*)"[^"]*"/, `$1"${base}${w.suffix}"`);
    fs.writeFileSync(dest, src);
  }
}

// O dashboard vai primeiro para receber a senha antes de existir tráfego; os
// outros três sobem depois. `aposPrimeiro` roda entre um e outro.
function publica(aposPrimeiro) {
  let url = '';
  for (const [i, w] of WORKERS.entries()) {
    const out = wrangler(['deploy', ...(w.file === 'wrangler.jsonc' ? [] : ['-c', w.file])]);
    const m = out.match(/https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/);
    if (m && !url) url = m[0];
    console.log(ok(`      ${w.file.replace('wrangler.', '').replace('.jsonc', '') || 'dashboard'} publicado`));
    if (i === 0 && aposPrimeiro) aposPrimeiro();
  }
  return url;
}

const gravaSegredo = (nome, valor, arquivo) =>
  wrangler(['secret', 'put', nome, ...(arquivo ? ['-c', arquivo] : [])], { input: valor + '\n' });

export async function cloudSetup(cfg, ask) {
  console.log(`\n${bold('Deploy na Cloudflare')}\n`);
  if (!(await conta(ask))) return null;

  const publicado = nomePublicado();
  const base = await ask(`${bold('1/6')} Prefixo dos workers`, publicado || slug(cfg.appName));
  const renomear = !publicado || base !== publicado;
  if (publicado && renomear) {
    console.log(warn(`      atenção: os workers atuais ("${publicado}"...) continuam publicados e coletando.`));
    if (!/^s/i.test(await ask('      Criar um conjunto novo mesmo assim? (s/N)', 'N'))) return null;
  }
  const dbNome = await ask(`${bold('2/6')} Nome da base de dados`, base);

  console.log(dim('      preparando a base...'));
  let dbId;
  try { dbId = baseDeDados(dbNome); } catch (e) { console.log(err('      ' + e.message)); return null; }
  escreveWranglers(base, dbNome, dbId, renomear);
  console.log(ok(`      base e arquivos de deploy prontos`));

  console.log(`${bold('3/6')} Criando as tabelas...`);
  try { wrangler(['d1', 'execute', dbNome, '--remote', '--file', 'cloud/schema.sql']); console.log(ok('      esquema aplicado')); }
  catch { console.log(warn('      falhou; rode depois: npx wrangler d1 execute ' + dbNome + ' --remote --file cloud/schema.sql')); }

  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'sync-config.mjs')], { stdio: 'ignore' });
  console.log(ok('      configuração sincronizada nos quatro workers'));

  const senha = await ask(`${bold('4/6')} Senha do dashboard`, senhaAleatoria());

  console.log(`${bold('5/6')} Publicando ${dim('(demora ~1 min)')}...`);
  let url = '';
  const poeSenha = () => {
    try { gravaSegredo('DASH_TOKEN', senha); console.log(ok('      senha gravada')); }
    catch { console.log(warn('      senha não gravada; rode: npx wrangler secret put DASH_TOKEN')); }
  };
  try { url = publica(poeSenha); } catch (e) {
    console.log(err('      deploy falhou: ' + String(e.message).split('\n')[0]));
    console.log('      Se for a primeira vez nesta conta, o wrangler pede para registrar um subdomínio workers.dev.');
    console.log('      Rode `npm run deploy` uma vez para responder e depois `npm run deploy:all`.');
    return null;
  }

  const quer = await ask(`${bold('6/6')} Receber vendas e alertas no Discord? (S/n)`, 'S');
  if (/^s/i.test(quer)) {
    console.log(dim('      No Discord: Configurações do servidor > Integrações > Webhooks > Novo webhook > Copiar URL.'));
    const hook = await ask('      Cole a URL do webhook (Enter para pular)', '');
    if (hook && !/^https:\/\/discord(app)?\.com\/api\/webhooks\//.test(hook)) {
      console.log(warn('      isso não parece a URL de um webhook do Discord; pulando.'));
      console.log(dim('      Depois: npx wrangler secret put DISCORD_WEBHOOK -c wrangler.brain.jsonc'));
    } else if (hook) {
      for (const f of ['wrangler.brain.jsonc', 'wrangler.watchdog.jsonc']) {
        try { gravaSegredo('DISCORD_WEBHOOK', hook, f); } catch { console.log(warn(`      falhou em ${f}`)); }
      }
      console.log(ok('      webhook gravado na análise e no vigia'));
    }
  }

  console.log(`\n${ok('No ar.')} A coleta começa no próximo minuto par.\n`);
  if (url) console.log(`  ${bold(url)}`);
  console.log(`  ${dim('senha:')} ${senha}\n`);
  console.log(dim('  Para republicar depois de mudar o config: npm run deploy:all'));
  console.log(dim('  Problemas e detalhes: cloud/DEPLOY.md\n'));
  return url;
}
