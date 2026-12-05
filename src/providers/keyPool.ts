// Utilitarios de pool de chaves compartilhados pelo adapter e pelos
// provedores que fazem rotacao interna (Echo Free, NightRouter e Vyce AI).

export interface KeyRotationNotice {
  provider: string;
  reason: string;
  position: number;
  total: number;
}

const ROTATION_STATUS = /\b(401|402|403|408|429|500|502|503|504)\b/;
const PAYMENT_TEXT = /\b(?:payment required|payment|billing|quota|credit|balance)\b/i;
const RATE_TEXT = /\b(?:rate limit|rate-limit|too many requests|resource exhausted)\b/i;
const AUTH_TEXT = /\b(?:unauthorized|forbidden)\b/i;
const INVALID_TEXT = /\binvalid[_ -]?(?:api[_ -]?)?(?:key|credential|token|auth)\b|\bincorrect\b[^.\n]{0,30}\b(?:api\s*)?key\b/i;
const NETWORK_TEXT = /fetch failed|network|econn|enotfound|eai_again|socket hang up|timed? ?out|timeout|offline/i;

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

export function keyRotationReason(error: unknown, signal?: AbortSignal): string | null {
  if (signal?.aborted) return null;

  const name = error instanceof Error ? error.name : '';
  if (name === 'AbortError') return null;

  const raw = error instanceof Error ? `${name} ${error.message}` : String(error);
  const text = stripHtml(raw);
  const status = text.match(ROTATION_STATUS);
  if (status) return status[1] as string;

  if (PAYMENT_TEXT.test(text)) return 'payment';
  if (RATE_TEXT.test(text)) return 'rate limit';
  if (AUTH_TEXT.test(text)) return 'auth';
  if (INVALID_TEXT.test(text)) return 'invalid';
  if (name === 'TimeoutError' || NETWORK_TEXT.test(text)) return 'network';
  return null;
}

export function formatKeyRotationNotice(notice: KeyRotationNotice): string {
  return `Key esgotada (${notice.reason}) — alternando para a próxima key do pool (${notice.position}/${notice.total})...`;
}
