import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { buildElectron } from './build-electron.mjs';

const require = createRequire(import.meta.url);
const electronPath = require('electron');
const smokeData = join(process.cwd(), 'output', 'smoke-user-data');

await buildElectron();

rmSync(smokeData, { recursive: true, force: true });
mkdirSync(join(smokeData, 'runs'), { recursive: true });
mkdirSync(join(smokeData, 'logs'), { recursive: true });
writeFileSync(
  join(smokeData, 'settings.ini'),
  [
    'OPENROUTER_API_KEY=sk-or-v1-smoke-placeholder',
    'DEFAULT_MODEL=auto',
    'CREDIT_BUDGET_USD=1.00',
    'ENABLE_AGENT=true',
    '',
  ].join('\n'),
  'utf8',
);

console.log('Iniciando smoke test do Electron...');
const child = spawn(String(electronPath), ['.'], {
  cwd: process.cwd(),
  stdio: 'inherit',
  env: {
    ...process.env,
    VAKTOR_ELECTRON_SMOKE: '1',
    VAKTOR_USER_DATA: smokeData,
    VAKTOR_DATA_DIR: smokeData,
  },
});

const timeout = setTimeout(() => {
  console.error('Smoke test excedeu 150s; encerrando.');
  child.kill();
  process.exitCode = 1;
}, 150_000);

child.on('error', error => {
  clearTimeout(timeout);
  console.error(error);
  process.exitCode = 1;
});

child.on('exit', code => {
  clearTimeout(timeout);
  process.exitCode = code ?? 1;
});
