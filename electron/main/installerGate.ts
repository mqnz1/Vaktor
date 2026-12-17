// =============================================================
// Gate de primeira execução: decide entre abrir o app direto ou
// rodar o Vaktor Installer visível uma única vez. Fora do smoke,
// comandos do agente seguem ocultos (windowsHide: true).
// =============================================================
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactSecretText } from '../../src/text/sanitize.js';

export function runtimeReady(dataDir: string): boolean {
  try {
    const manifestPath = join(dataDir, 'runtime-manifest.json');
    if (!existsSync(manifestPath)) return false;
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { components?: Record<string, string> };
    const components = parsed.components ?? {};
    const required = ['python', 'ffmpeg', 'yt-dlp', 'visualEngine'];
    if (!required.every(key => Boolean(components[key]))) return false;
    return existsSync(join(dataDir, 'runtime', 'ffmpeg', 'ffmpeg.exe'))
      && existsSync(join(dataDir, 'runtime', 'tools', 'yt-dlp.exe'))
      && existsSync(join(dataDir, 'runtime', 'python', 'python.exe'));
  } catch {
    return false;
  }
}

export function ensureRuntimeInstalled(dataDir: string, installerScript: string): Promise<boolean> {
  if (process.env['VAKTOR_ELECTRON_SMOKE'] === '1') return Promise.resolve(true);
  if (runtimeReady(dataDir)) return Promise.resolve(true);
  if (!existsSync(installerScript)) return Promise.resolve(false);
  return new Promise(resolve => {
    const child = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', installerScript,
    ], { windowsHide: true, cwd: dataDir, timeout: 600_000 });
    child.on('error', () => resolve(false));
    child.on('close', code => {
      if (code !== 0) {
        console.error(redactSecretText(`Vaktor Installer falhou (codigo ${code}).`));
      }
      resolve(code === 0);
    });
  });
}
