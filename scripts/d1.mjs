// Ponte mínima com o D1 pela CLI do wrangler, compartilhada pelos scripts de
// manutenção. O nome do banco NÃO é hardcoded: sai do env `D1_DATABASE` ou do
// próprio wrangler.jsonc — o mesmo lugar que o deploy usa, então não há como
// um script apontar para um banco e o worker para outro.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function databaseName() {
  if (process.env.D1_DATABASE) return process.env.D1_DATABASE;
  for (const f of ['wrangler.jsonc', 'wrangler.example.jsonc']) {
    const p = path.join(ROOT, f);
    if (!fs.existsSync(p)) continue;
    const m = /"database_name"\s*:\s*"([^"]+)"/.exec(fs.readFileSync(p, 'utf8'));
    if (m) return m[1];
  }
  throw new Error('nome do banco não encontrado: crie wrangler.jsonc ou defina D1_DATABASE');
}

// Executa um comando SQL no banco REMOTO e devolve as linhas já parseadas.
// Sem shell: argv em array (nada de citar aspas em três sistemas operacionais).
export function d1(command, { remote = true } = {}) {
  const args = ['wrangler', 'd1', 'execute', databaseName(), remote ? '--remote' : '--local', '--json', '--command', command];
  const [bin, argv] = process.platform === 'win32' ? ['cmd.exe', ['/c', 'npx', ...args]] : ['npx', args];
  const out = execFileSync(bin, argv, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return JSON.parse(out.slice(out.indexOf('[')))[0].results;
}

export const sqlQuote = (s) => "'" + String(s).replace(/'/g, "''") + "'";
