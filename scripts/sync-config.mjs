// Gera o `vars.CONFIG_JSON` dos workers a partir do config.json — UMA fonte de
// verdade.
//
// Por que existe: o CONFIG_JSON vivia copiado à mão em quatro arquivos
// wrangler, com um comentário pedindo "manter em sincronia". Config duplicada
// é config divergente: basta um deploy esquecer uma cópia para o coletor
// posicionar com um `shopNameMatch` e a análise com outro — e o sintoma
// aparece dias depois, como dado errado, não como erro.
//
//   node scripts/sync-config.mjs [--check]
//
// `--check` não escreve nada e sai com código 1 se algum worker estiver
// dessincronizado (use no CI ou antes do deploy).
//
// O que NÃO vai para a nuvem: segredos (webhook, cookie) e o que só faz
// sentido no runtime local (porta, cadência do loop, toast do Windows). O
// worker ignora o que sobra, mas mandar segredo em `vars` seria gravá-lo em
// texto puro na configuração do Worker — eles vão por `wrangler secret put`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = path.join(ROOT, 'config.json');
const TARGETS = ['wrangler.jsonc', 'wrangler.collector.jsonc', 'wrangler.brain.jsonc', 'wrangler.watchdog.jsonc'];

// segredo NUNCA sai daqui; local-only o Worker não usa
const SECRET = ['discordWebhook', 'cookie'];
const LOCAL_ONLY = ['collectEnabled', 'port', 'host', 'pollIntervalSec', 'jitterSec', 'notifySalesToast'];

const check = process.argv.includes('--check');
if (!fs.existsSync(CONFIG)) {
  console.error('config.json não existe. Comece com:  cp config.example.json config.json');
  process.exit(1);
}
const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
for (const k of [...SECRET, ...LOCAL_ONLY]) delete cfg[k];
const payload = JSON.stringify(cfg);
// embutido dentro de uma string JSON no jsonc: aspas e barras escapadas
const embedded = JSON.stringify(payload);

let changed = 0, missing = 0;
for (const file of TARGETS) {
  const p = path.join(ROOT, file);
  if (!fs.existsSync(p)) {
    console.warn(`· ${file} não existe (copie do .example.jsonc) — pulando`);
    missing++;
    continue;
  }
  const src = fs.readFileSync(p, 'utf8');
  // troca só o VALOR de CONFIG_JSON, preservando comentários e formatação
  const re = /("CONFIG_JSON"\s*:\s*)("(?:[^"\\]|\\.)*")/;
  if (!re.test(src)) {
    console.warn(`· ${file} não declara CONFIG_JSON — pulando`);
    continue;
  }
  const next = src.replace(re, (_, head) => head + embedded);
  if (next === src) { console.log(`= ${file} já em dia`); continue; }
  changed++;
  if (check) { console.error(`✗ ${file} DESSINCRONIZADO`); continue; }
  fs.writeFileSync(p, next);
  console.log(`✓ ${file} atualizado`);
}
if (check && changed) {
  console.error(`\n${changed} worker(s) fora de sincronia. Rode: npm run config:sync`);
  process.exit(1);
}
if (!check) console.log(`\nCONFIG_JSON (${payload.length} bytes) sincronizado em ${TARGETS.length - missing} worker(s).`);
