// =============================================================
// Log local e sanitizado de erros embutidos em respostas HTTP 200.
// =============================================================
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { redactSecrets } from './extract.js';

export const HTTP200_LOG_MAX_BYTES = 512 * 1024;
export const HTTP200_LOG_RAW_LIMIT = 4096;

export interface Http200LogEntry {
  timestamp: string;
  provider: string;
  model: string;
  endpointUrl: string;
  status: number;
  contentType: string;
  reason: string;
  rawPayload: string;
}

export function resolveHttp200LogPath(): string {
  const explicit = process.env['VAKTOR_HTTP200_LOG_PATH']?.trim();
  if (explicit) return resolve(explicit);
  const configuredDir = process.env['VAKTOR_DATA_DIR']?.trim()
    || process.env['VAKTOR_USER_DATA']?.trim();
  if (configuredDir) return join(resolve(configuredDir), 'logs', 'http200-errors.log');
  const local = process.env['LOCALAPPDATA']?.trim();
  if (process.platform === 'win32' && local) {
    return join(local, 'Vaktor', 'logs', 'http200-errors.log');
  }
  return join(homedir(), '.local', 'share', 'vaktor', 'logs', 'http200-errors.log');
}

export function sanitizeEndpointUrl(value: string): string {
  const raw = value.trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    url.search = '';
    url.hash = '';
    url.username = '';
    url.password = '';
    return url.toString().replace(/\/$/, '');
  } catch {
    return raw.split(/[?#]/, 1)[0] ?? raw;
  }
}

function replaceExactSecrets(text: string, secrets: readonly string[] | undefined): string {
  if (!secrets || secrets.length === 0) return text;
  let output = text;
  for (const secret of secrets) {
    const value = secret.trim();
    if (value.length < 4) continue;
    output = output.split(value).join('***');
  }
  return output;
}

/** Sanitiza segredos e credenciais de qualquer texto que vá para disco ou UI. */
export function sanitizeHttp200Text(text: string, secrets?: readonly string[]): string {
  return redactSecrets(replaceExactSecrets(String(text ?? ''), secrets))
    .replace(
      /((?:api[_-]?key|x-api-key|authorization|access[_-]?token|refresh[_-]?token|id[_-]?token|secret|password)\s*["']?\s*[:=]\s*["']?)([^"'\s,;}]+)/gi,
      '$1***',
    );
}

export function sanitizeHttp200Raw(raw: string, secrets?: readonly string[]): string {
  const clean = sanitizeHttp200Text(raw, secrets).trim();
  if (clean.length <= HTTP200_LOG_RAW_LIMIT) return clean;
  return `${clean.slice(0, HTTP200_LOG_RAW_LIMIT)}…`;
}

function rotateLog(file: string, incomingBytes: number): void {
  if (!existsSync(file)) return;
  try {
    if (statSync(file).size + incomingBytes <= HTTP200_LOG_MAX_BYTES) return;
    const backup = `${file}.1`;
    if (existsSync(backup)) rmSync(backup, { force: true });
    renameSync(file, backup);
  } catch {
    // Rotação best-effort: nunca derruba a chamada do provedor.
  }
}

export function logHttp200Error(
  input: Omit<Http200LogEntry, 'timestamp' | 'endpointUrl' | 'reason' | 'rawPayload'> & {
    endpointUrl: string;
    reason: string;
    rawPayload: string;
    secrets?: readonly string[];
  },
): Http200LogEntry | undefined {
  try {
    const entry: Http200LogEntry & { secrets?: readonly string[] } = {
      timestamp: new Date().toISOString(),
      provider: sanitizeHttp200Text(input.provider, input.secrets).slice(0, 160),
      model: sanitizeHttp200Text(input.model, input.secrets).slice(0, 160),
      endpointUrl: sanitizeEndpointUrl(input.endpointUrl),
      status: input.status,
      contentType: sanitizeHttp200Text(input.contentType || 'desconhecido', input.secrets).slice(0, 160),
      reason: sanitizeHttp200Text(input.reason, input.secrets).replace(/\s+/g, ' ').trim().slice(0, 600),
      rawPayload: sanitizeHttp200Raw(input.rawPayload, input.secrets),
    };
    delete entry.secrets;
    const line = `${JSON.stringify(entry)}\n`;
    const file = resolveHttp200LogPath();
    mkdirSync(dirname(file), { recursive: true });
    rotateLog(file, Buffer.byteLength(line, 'utf8'));
    appendFileSync(file, line, 'utf8');
    return entry;
  } catch {
    // Log é diagnóstico: falha de disco nunca interrompe o tratamento do erro.
    return undefined;
  }
}
