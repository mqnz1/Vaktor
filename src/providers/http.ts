// =============================================================
// Utilitários HTTP compartilhados entre provedores: timeout por
// requisição combinado com o cancelamento vindo da UI.
// =============================================================

/** Evento emitido quando uma chave falha e o pool avança para a próxima. */
export interface KeyRotationEvent {
  provider: string;
  reason: string;
  position: number;
  total: number;
}

/** Opções opcionais repassadas por toda a camada de despacho. */
export interface ProviderCallOpts {
  /** Cancelamento externo (Ctrl+C na TUI). */
  signal?: AbortSignal | undefined;
  /** Chunks parciais durante streaming (quando o provedor suporta). */
  onToken?: ((chunk: string) => void) | undefined;
  /** Chunks parciais de raciocínio (reasoning-delta do provedor). */
  onReasoningToken?: ((chunk: string) => void) | undefined;
  /** Aviso de rotação para a UI, sem entrar no histórico da conversa. */
  onKeyRotation?: ((event: KeyRotationEvent) => void) | undefined;
}

export const FIRST_BYTE_TIMEOUT_MS = 30_000;

function anySignal(signals: AbortSignal[]): AbortSignal {
  const statics = AbortSignal as unknown as { any?: (items: AbortSignal[]) => AbortSignal };
  return statics.any ? statics.any(signals) : signals[0] as AbortSignal;
}

/**
 * Sinal de uma requisição: timeout fixo + eventual cancelamento externo.
 * `AbortSignal.any` existe desde o Node 20 (exigido: >= 26.4); o cast é
 * necessário porque o `lib` ES2022 do projeto não declara `any`.
 */
export function withTimeout(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? anySignal([timeout, signal]) : timeout;
}

/**
 * Fetch com orçamento total e limite para o primeiro byte (headers).
 * O timer do primeiro byte é encerrado assim que o `fetch` resolve; o
 * timeout total continua ativo durante a leitura do corpo.
 */
export async function fetchWithTimeouts(
  input: Parameters<typeof fetch>[0],
  init: RequestInit,
  options: {
    totalTimeoutMs: number;
    firstByteTimeoutMs?: number | undefined;
    signal?: AbortSignal | undefined;
  },
): Promise<Response> {
  const total = AbortSignal.timeout(options.totalTimeoutMs);
  const firstByte = new AbortController();
  const firstByteTimeoutMs = Math.max(
    1,
    options.firstByteTimeoutMs ?? FIRST_BYTE_TIMEOUT_MS,
  );
  const signals = [total, firstByte.signal, ...(options.signal ? [options.signal] : [])];
  let firstByteTimedOut = false;
  const timer = setTimeout(() => {
    firstByteTimedOut = true;
    firstByte.abort();
  }, firstByteTimeoutMs);

  try {
    return await fetch(input, { ...init, signal: anySignal(signals) });
  } catch (error) {
    if (firstByteTimedOut) {
      const timeout = new Error(`Timeout no primeiro byte após ${firstByteTimeoutMs}ms`);
      timeout.name = 'TimeoutError';
      throw timeout;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === 'AbortError' || err.name === 'TimeoutError';
}
