// Utilitarios de pool de chaves compartilhados pelo adapter e pelos
// provedores que fazem rotacao interna (Echo Free, NightRouter e Vyce AI).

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
const REQUEST_STATUS = new Set([400, 404, 413, 422]);

interface KeyCooldown {
  until: number;
  reason: string;
}

const keyCooldowns = new Map<string, KeyCooldown>();

function cooldownId(provider: string, key: string): string {
  return `${provider}\u0000${key}`;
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

  const known = text.match(/\b(400|401|402|403|404|408|413|422|425|429|500|502|503|504)\b/);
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
      return { kind: 'provider', reason: String(status) };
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
    return { kind: 'provider', reason: 'network' };
  }
  return null;
}

export function keyRotationReason(error: unknown, signal?: AbortSignal): string | null {
  const policy = keyFailurePolicy(error, signal);
  return policy && policy.kind !== 'request' ? policy.reason : null;
}

export function isKeyCooling(provider: string, key: string, now = Date.now()): boolean {
  if (!key) return false;
  const entry = keyCooldowns.get(cooldownId(provider, key));
  if (!entry) return false;
  if (entry.until > now) return true;
  keyCooldowns.delete(cooldownId(provider, key));
  return false;
}

export function markKeyCooldown(
  provider: string,
  key: string,
  policy: KeyFailurePolicy,
  now = Date.now(),
): void {
  if (!key || policy.kind !== 'key' || !policy.cooldownMs) return;
  keyCooldowns.set(cooldownId(provider, key), {
    until: now + policy.cooldownMs,
    reason: policy.reason,
  });
}

export function resetKeyCooldowns(provider?: string): void {
  if (!provider) {
    keyCooldowns.clear();
    return;
  }
  const prefix = `${provider}\u0000`;
  for (const id of keyCooldowns.keys()) {
    if (id.startsWith(prefix)) keyCooldowns.delete(id);
  }
}

export function formatKeyRotationNotice(notice: KeyRotationNotice): string {
  return `Trocando de key... ${notice.position}/${notice.total}`;
}
