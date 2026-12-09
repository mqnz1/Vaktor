// Utilitarios de pool de chaves compartilhados pelo adapter e pelos
// provedores que fazem rotacao interna (Echo Free, NightRouter e Vyce AI).
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export interface KeyRotationNotice {
  provider: string;
  reason: string;
  position: number;
  total: number;
}

export const KEY_POOL_TOTAL_TIMEOUT_MS = 120_000;
export const KEY_POOL_PROVIDER_FAILURE_LIMIT = 3;
export const KEY_COOLDOWN_PAYMENT_MS = 60 * 60 * 1000;
export const KEY_COOLDOWN_RATE_LIMIT_MS = 10 * 60 * 1000;
export const KEY_COOLDOWN_AUTH_MS = 60 * 60 * 1000;
export const KEY_COOLDOWN_TRANSIENT_MS = 15 * 1000;

export type KeyFailureKind = 'key' | 'provider' | 'request';

export interface KeyFailurePolicy {
  kind: KeyFailureKind;
  reason: string;
  cooldownMs?: number;
}

const PAYMENT_TEXT = /\b(?:payment required|payment|billing|quota|credit|balance)\b/i;
const RATE_TEXT = /\b(?:rate limit|rate-limit|too many requests|resource exhausted)\b/i;
const AUTH_TEXT = /\b(?:unauthorized|forbidden)\b/i;
const INVALID_TEXT = /\binvalid[_ -]?(?:api[_ -]?)?(?:key|credential|token|auth)\b|\bincorrect\b[^.\n]{0,30}\b(?:api\s*)?key\b/i;
const NETWORK_TEXT = /fetch failed|network|econn|enotfound|eai_again|socket hang up|timed? ?out|timeout|offline/i;
const REQUEST_STATUS = new Set([400, 404, 413, 422, 426]);

interface KeyCooldown {
  until: number;
  reason: string;
}

const keyCooldowns = new Map<string, KeyCooldown>();
let cooldownsLoaded = false;

function cooldownId(provider: string, key: string): string {
  const hash = createHash('sha256').update(key).digest('hex');
  return `${provider}\u0000${hash}`;
}

function persistenceEnabled(): boolean {
  const flag = process.env['VAKTOR_DISABLE_KEY_COOLDOWN_PERSIST'];
  return flag !== '1' && flag !== 'true';
}

function cooldownFilePath(): string {
  const explicit = process.env['VAKTOR_KEY_COOLDOWN_FILE']?.trim();
  if (explicit) return resolve(explicit);
  const dataDir = process.env['VAKTOR_DATA_DIR']?.trim();
  if (dataDir) return join(resolve(dataDir), 'key-cooldowns.json');
  return join(homedir(), '.vaktor', 'key-cooldowns.json');
}

function loadCooldowns(): void {
  if (cooldownsLoaded) return;
  cooldownsLoaded = true;
  if (!persistenceEnabled()) return;
  try {
    const file = cooldownFilePath();
    if (!existsSync(file)) return;
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object') return;
    const now = Date.now();
    for (const [provider, entries] of Object.entries(parsed as Record<string, unknown>)) {
      if (!entries || typeof entries !== 'object') continue;
      for (const [hash, value] of Object.entries(entries as Record<string, unknown>)) {
        if (!/^[a-f0-9]{64}$/.test(hash)) continue;
        const entry = value as { until?: unknown; reason?: unknown };
        if (typeof entry.until !== 'number' || entry.until <= now) continue;
        keyCooldowns.set(`${provider}\u0000${hash}`, {
          until: entry.until,
          reason: typeof entry.reason === 'string' ? entry.reason : 'cooldown',
        });
      }
    }
  } catch {
    // Persistencia best-effort: sem disco, o cooldown continua em memoria.
  }
}

function saveCooldowns(): void {
  if (!persistenceEnabled()) return;
  try {
    const now = Date.now();
    const grouped: Record<string, Record<string, KeyCooldown>> = {};
    for (const [id, entry] of keyCooldowns) {
      if (entry.until <= now) continue;
      const separator = id.indexOf('\u0000');
      if (separator < 0) continue;
      const provider = id.slice(0, separator);
      const hash = id.slice(separator + 1);
      (grouped[provider] ??= {})[hash] = entry;
    }
    const file = cooldownFilePath();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(grouped, null, 2)}\n`, 'utf8');
  } catch {
    // Persistencia best-effort: falha de disco nao interrompe a rotacao.
  }
}

export function normalizeKeyPool(values: readonly (string | null | undefined)[]): string[] {
  const keys: string[] = [];
  for (const value of values) {
    for (const part of String(value ?? '').split(/[,;\s]+/)) {
      const key = part.trim();
      if (key && !keys.includes(key)) keys.push(key);
    }
  }
  return keys;
}

export function readProviderKeyPool(prefix: string, primary?: string | null): string[] {
  return normalizeKeyPool([
    primary,
    process.env[`${prefix}_API_KEY`],
    process.env[`${prefix}_API_KEYS`],
    process.env[`${prefix}_API_KEY_POOL`],
  ]);
}

export function stripHtml(value: string): string {
  return value
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isStreamCommitted(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === 'object'
    && (error as { streamCommitted?: unknown }).streamCommitted === true,
  );
}

function statusFromError(error: unknown, text: string): number | null {
  if (error && typeof error === 'object') {
    const raw = (error as { status?: unknown }).status;
    const direct = typeof raw === 'number' ? raw : Number(raw);
    if (Number.isInteger(direct) && direct >= 400 && direct <= 599) return direct;
  }

  const labeled = text.match(/\b(?:http|status(?:\s*code)?)\s*[:=]?\s*([1-5]\d{2})\b/i);
  if (labeled?.[1]) return Number(labeled[1]);

  const known = text.match(/\b(400|401|402|403|404|408|413|422|425|426|429|500|502|503|504)\b/);
  return known?.[1] ? Number(known[1]) : null;
}

/**
 * Classifica uma falha de chamada de provedor.
 * `key` pode rotacionar imediatamente (com cooldown por chave);
 * `provider` permite tentar outras chaves, mas com limite de circuit breaker;
 * `request` nunca rotaciona (payload/modelo inválido).
 */
export function keyFailurePolicy(error: unknown, signal?: AbortSignal): KeyFailurePolicy | null {
  if (signal?.aborted || isStreamCommitted(error)) return null;

  const name = error instanceof Error ? error.name : '';
  if (name === 'AbortError') return null;

  const raw = error instanceof Error ? `${name} ${error.message}` : String(error);
  const text = stripHtml(raw);
  const status = statusFromError(error, text);

  if (/lane_version_unsupported|vers[aã]o\/lane n[aã]o suportada/i.test(text)) {
    return { kind: 'request', reason: '426 lane version' };
  }
  if (/FreeUsageLimitError|free usage limit/i.test(text)) {
    return { kind: 'request', reason: 'free-usage-limit' };
  }

  if (status !== null) {
    if (REQUEST_STATUS.has(status)) return { kind: 'request', reason: String(status) };
    if (status === 402) {
      return { kind: 'key', reason: '402', cooldownMs: KEY_COOLDOWN_PAYMENT_MS };
    }
    if (status === 401 || status === 403) {
      return { kind: 'key', reason: String(status), cooldownMs: KEY_COOLDOWN_AUTH_MS };
    }
    if (status === 429) {
      return { kind: 'key', reason: '429', cooldownMs: KEY_COOLDOWN_RATE_LIMIT_MS };
    }
    if (status === 408 || status === 425 || status >= 500) {
      return { kind: 'key', reason: String(status), cooldownMs: KEY_COOLDOWN_TRANSIENT_MS };
    }
  }

  if (PAYMENT_TEXT.test(text)) {
    return { kind: 'key', reason: 'payment', cooldownMs: KEY_COOLDOWN_PAYMENT_MS };
  }
  if (RATE_TEXT.test(text)) {
    return { kind: 'key', reason: 'rate limit', cooldownMs: KEY_COOLDOWN_RATE_LIMIT_MS };
  }
  if (AUTH_TEXT.test(text)) {
    return { kind: 'key', reason: 'auth', cooldownMs: KEY_COOLDOWN_AUTH_MS };
  }
  if (INVALID_TEXT.test(text)) {
    return { kind: 'key', reason: 'invalid', cooldownMs: KEY_COOLDOWN_AUTH_MS };
  }
  if (name === 'TimeoutError' || NETWORK_TEXT.test(text)) {
    return { kind: 'key', reason: 'network', cooldownMs: KEY_COOLDOWN_TRANSIENT_MS };
  }
  return null;
}

export function keyRotationReason(error: unknown, signal?: AbortSignal): string | null {
  const policy = keyFailurePolicy(error, signal);
  return policy && policy.kind !== 'request' ? policy.reason : null;
}

export function isKeyCooling(provider: string, key: string, now = Date.now()): boolean {
  if (!key) return false;
  loadCooldowns();
  const id = cooldownId(provider, key);
  const entry = keyCooldowns.get(id);
  if (!entry) return false;
  if (entry.until > now) return true;
  keyCooldowns.delete(id);
  return false;
}

export function markKeyCooldown(
  provider: string,
  key: string,
  policy: KeyFailurePolicy,
  now = Date.now(),
): void {
  if (!key || policy.kind !== 'key' || !policy.cooldownMs) return;
  loadCooldowns();
  keyCooldowns.set(cooldownId(provider, key), {
    until: now + policy.cooldownMs,
    reason: policy.reason,
  });
  saveCooldowns();
}

export function resetKeyCooldowns(provider?: string): void {
  loadCooldowns();
  if (!provider) {
    keyCooldowns.clear();
    saveCooldowns();
    return;
  }
  const prefix = `${provider}\u0000`;
  for (const id of keyCooldowns.keys()) {
    if (id.startsWith(prefix)) keyCooldowns.delete(id);
  }
  saveCooldowns();
}

export function formatKeyRotationNotice(notice: KeyRotationNotice): string {
  return `Trocando de key... ${notice.position}/${notice.total}`;
}
