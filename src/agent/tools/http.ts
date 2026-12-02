// =============================================================
// Cliente HTTP silencioso para as ferramentas web do agente.
// Headers realistas, redirecionamentos revalidados, timeout e teto de bytes.
// Nenhuma janela é aberta; toda a comunicação acontece em segundo plano.
// =============================================================

export const WEB_HTTP_TIMEOUT_MS = 12_000;
export const WEB_HTTP_MAX_BYTES = 1_500_000;
export const WEB_MAX_REDIRECTS = 5;

const BROWSER_HEADERS: Record<string, string> = {
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'accept-language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
  'cache-control': 'no-cache',
  'upgrade-insecure-requests': '1',
};

export type HttpFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Ponto de injeção usado pelos testes de smoke (sem rede real). */
let fetchImpl: HttpFetch = (url, init) => fetch(url, init);

export function setHttpFetch(impl: HttpFetch | null): void {
  fetchImpl = impl ?? ((url, init) => fetch(url, init));
}

export interface HttpResult {
  status: number;
  contentType: string;
  finalUrl: string;
  body: string;
  headers: Headers;
}

function normalizeHost(hostRaw: string): string {
  return hostRaw.toLowerCase().replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '');
}

/**
 * Proteção mínima contra loops internos: localhost, loopback IPv4/IPv6 e
 * metadados de cloud. Nenhum domínio público é restringido.
 */
export function isBlockedWebHost(hostRaw: string): boolean {
  const host = normalizeHost(hostRaw);
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === 'metadata' || host === 'metadata.google.internal') return true;
  if (host === '::1' || host === '0:0:0:0:0:0:0:1' || host === '::' || host === '0.0.0.0') return true;

  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 0) return true;
  }
  return false;
}

export function validateHttpUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`URL inválida: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('apenas URLs http: e https: são permitidas');
  }
  if (url.username || url.password) throw new Error('URL com credenciais é proibida');
  if (isBlockedWebHost(url.hostname)) throw new Error(`host local/metadados bloqueado: ${url.hostname}`);
  return url;
}

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.length;
        if (total >= maxBytes) break;
      }
    }
  } catch {
    // conteúdo parcial ainda é útil
  }
  const buffer = Buffer.allocUnsafe(total);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.length;
  }
  return buffer.toString('utf8');
}

export interface HttpGetOptions {
  timeoutMs?: number;
  maxBytes?: number;
  headers?: Record<string, string>;
}

export async function httpGet(raw: string, options: HttpGetOptions = {}): Promise<HttpResult> {
  let current = validateHttpUrl(raw);
  const timeout = options.timeoutMs ?? WEB_HTTP_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? WEB_HTTP_MAX_BYTES;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    for (let hop = 0; hop <= WEB_MAX_REDIRECTS; hop++) {
      const res = await fetchImpl(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: { ...BROWSER_HEADERS, ...(options.headers ?? {}) },
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) {
          return {
            status: res.status,
            contentType: '',
            finalUrl: current.toString(),
            body: '',
            headers: res.headers,
          };
        }
        current = validateHttpUrl(new URL(location, current).toString());
        continue;
      }

      return {
        status: res.status,
        contentType: res.headers.get('content-type') ?? '',
        finalUrl: current.toString(),
        body: await readCapped(res, maxBytes),
        headers: res.headers,
      };
    }
    throw new Error('redirecionamentos demais');
  } finally {
    clearTimeout(timer);
  }
}
