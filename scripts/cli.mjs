// Peças compartilhadas pelos assistentes: cores, perguntas, execução de
// comandos e abertura de link no navegador.
import { execFileSync, spawnSync } from 'node:child_process';

export const bold = (s) => `\x1b[1m${s}\x1b[0m`;
export const dim = (s) => `\x1b[2m${s}\x1b[0m`;
export const ok = (s) => `\x1b[32m${s}\x1b[0m`;
export const warn = (s) => `\x1b[33m${s}\x1b[0m`;
export const err = (s) => `\x1b[31m${s}\x1b[0m`;

export const askWith = (rl) => async (q, def) =>
  ((await rl.question(`${q}${def ? dim(` [${def}]`) : ''}: `)).trim() || def || '');

export const sim = (r) => /^(s|y|sim|yes)?$/i.test(String(r).trim()) === false ? /^(s|y|sim|yes)/i.test(r) : true;

// wrangler sem shell: argv em array, então aspas e espaços não viram problema
// em três sistemas operacionais. `input` alimenta o stdin (segredos).
export function wrangler(args, { input, inherit } = {}) {
  const win = process.platform === 'win32';
  const bin = win ? 'cmd.exe' : 'npx';
  const argv = win ? ['/c', 'npx', 'wrangler', ...args] : ['wrangler', ...args];
  if (inherit) {
    const r = spawnSync(bin, argv, { stdio: 'inherit' });
    if (r.status !== 0) throw new Error('wrangler ' + args[0] + ' falhou');
    return '';
  }
  return execFileSync(bin, argv, { encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024 });
}

export function openBrowser(url) {
  const [bin, args] = process.platform === 'win32' ? ['cmd.exe', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { spawnSync(bin, args, { stdio: 'ignore' }); return true; } catch { return false; }
}

export const senhaAleatoria = () =>
  [...Array(3)].map(() => Math.random().toString(36).slice(2, 8)).join('-');
