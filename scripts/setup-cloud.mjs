// Sobe para a Cloudflare um projeto que já tem config.json.
//
//   npm run setup:cloud
//
// Quem está instalando do zero não precisa deste arquivo: `npm run setup`
// pergunta onde rodar e chama o mesmo fluxo.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { fileURLToPath } from 'node:url';
import { askWith } from './cli.mjs';
import { cloudSetup } from './cloud-deploy.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = path.join(ROOT, 'config.json');

if (!stdin.isTTY) { console.error('Assistente interativo. Veja cloud/DEPLOY.md para o passo a passo manual.'); process.exit(1); }
if (!fs.existsSync(CONFIG)) { console.error('Rode `npm run setup` primeiro: não existe config.json.'); process.exit(1); }

const rl = readline.createInterface({ input: stdin, output: stdout });
cloudSetup(JSON.parse(fs.readFileSync(CONFIG, 'utf8')), askWith(rl))
  .catch((e) => { console.error('\n' + e.message); process.exitCode = 1; })
  .finally(() => rl.close());
