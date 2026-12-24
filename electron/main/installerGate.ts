// =============================================================
// Gate de primeira execução: decide entre abrir o app direto ou
// rodar o Vaktor Installer visível uma única vez. Fora do smoke,
// comandos do agente seguem ocultos (windowsHide: true).
// =============================================================
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sanitizeHttp200Text } from '../../src/providers/http200Log.js';

const MAX_OUTPUT_BYTES = 16_384;

function readManifest(dataDir: string): { components?: Record<string, string> } | null {
  try {
    const manifestPath = join(dataDir, 'runtime-manifest.json');
    if (!existsSync(manifestPath)) return null;
    const raw = readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw) as { components?: Record<string, string> };
  } catch {
    return null;
  }
}

export function runtimeReady(dataDir: string): boolean {
  try {
    const parsed = readManifest(dataDir);
    if (!parsed) return false;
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

function summarizeOutput(raw: string): string {
  const clean = sanitizeHttp200Text(raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, ''))
    .replace(/\r/g, '\n')
    .split('\n')
    .map(line => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' | ');
  return clean.slice(-800);
}

function sanitizeInstallerMessage(text: string): string {
  return sanitizeHttp200Text(text).replace(/\s+/g, ' ').trim().slice(0, 1200);
}

export function ensureRuntimeInstalled(
  dataDir: string,
  installerScript: string,
  onError?: (message: string) => void,
): Promise<boolean> {
  if (process.env['VAKTOR_ELECTRON_SMOKE'] === '1') return Promise.resolve(true);
  if (runtimeReady(dataDir)) return Promise.resolve(true);
  if (!existsSync(installerScript)) {
    const message = sanitizeInstallerMessage(`Vaktor Installer não encontrado: ${installerScript}`);
    console.error(message);
    onError?.(message);
    return Promise.resolve(false);
  }
  return new Promise(resolve => {
    let output = '';
    let settled = false;
    const append = (chunk: Buffer): void => {
      if (output.length >= MAX_OUTPUT_BYTES) return;
      output += chunk.toString('utf8').slice(0, MAX_OUTPUT_BYTES - output.length);
    };
    const finish = (ok: boolean, message?: string): void => {
      if (settled) return;
      settled = true;
      if (message) {
        const clean = sanitizeInstallerMessage(message);
        console.error(clean);
        onError?.(clean);
      }
      resolve(ok);
    };
    const child = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', installerScript,
    ], { windowsHide: true, cwd: dataDir, timeout: 600_000 });
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.on('error', error => {
      finish(false, `Vaktor Installer não pôde ser iniciado: ${error.message}`);
    });
    child.on('close', (code, signal) => {
      if (code === 0 && runtimeReady(dataDir)) {
        finish(true);
        return;
      }
      const detail = summarizeOutput(output);
      const missingManifest = !existsSync(join(dataDir, 'runtime-manifest.json'))
        ? ' (runtime-manifest.json ausente)'
        : '';
      const status = code !== null
        ? `codigo ${code}`
        : signal
          ? `sinal ${signal}`
          : 'encerrado sem codigo';
      finish(
        false,
        `Vaktor Installer falhou (${status})${missingManifest}${detail ? `: ${detail}` : '.'}`,
      );
    });
  });
}
