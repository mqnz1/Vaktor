// =============================================================
// Base compartilhada para provedores OpenAI-compatible.
//
// Concentra autenticação, histórico multi-turn, raciocínio nativo,
// parsing de usage/reasoning e cálculo de custo. Cada provedor só
// declara endpoint, cabeçalhos e catálogo.
// =============================================================
import type { ChatMessage, ModelInfo, RouterResponse } from '../types/index.js';
import type { ThinkingOptions } from '../thinking/index.js';
import { openAiContent } from '../vision/multimodal.js';
import { formatProviderHttpError, parseRetryAfter, redactSecrets } from './extract.js';
import { fetchWithTimeouts, type ProviderCallOpts } from './http.js';
import { logHttp200Error } from './http200Log.js';
import { stripHtml } from './keyPool.js';

type ThinkingArg = boolean | ThinkingOptions | undefined;

export interface OpenAiCompatErrorOptions {
  status?: number;
  retryAfterMs?: number;
  streamCommitted?: boolean;
  httpStatus?: number;
  embeddedHttp200?: boolean;
  retryable?: boolean;
  rawPayload?: string;
  contentType?: string;
  detail?: string;
  invalidResponse?: boolean;
  providerStatus?: number;
}

export class OpenAiCompatError extends Error {
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly streamCommitted: boolean;
  readonly httpStatus?: number;
  readonly embeddedHttp200: boolean;
  readonly retryable: boolean;
  readonly rawPayload?: string;
  readonly contentType?: string;
  readonly detail?: string;
  readonly invalidResponse: boolean;
  readonly providerStatus?: number;

  constructor(message: string, options: OpenAiCompatErrorOptions = {}) {
    super(message);
    this.name = 'OpenAiCompatError';
    if (options.status !== undefined) this.status = options.status;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
    this.streamCommitted = options.streamCommitted === true;
    if (options.httpStatus !== undefined) this.httpStatus = options.httpStatus;
    this.embeddedHttp200 = options.embeddedHttp200 === true;
    this.retryable = options.retryable === true;
    if (options.rawPayload !== undefined) this.rawPayload = options.rawPayload;
    if (options.contentType !== undefined) this.contentType = options.contentType;
    if (options.detail !== undefined) this.detail = options.detail;
    this.invalidResponse = options.invalidResponse === true;
    if (options.providerStatus !== undefined) this.providerStatus = options.providerStatus;
  }
}

export interface OpenAiCompatConfig {
  baseUrl: string;
  timeoutMs: number;
  providerName: string;
  auth: 'bearer' | 'x-api-key';
  extraHeaders?: Record<string, string>;
  chatUrl?: string;
  extraBody?: Record<string, unknown>;
  maxTokensCap?: number;
  reasoningParam?: 'reasoning_effort' | 'reasoning';
  retryDelaysMs?: number[];
}

type CompatModel = Pick<
  ModelInfo,
  'id' | 'name' | 'costPer1kTokensInput' | 'costPer1kTokensOutput'
>;

interface EmbeddedFailure {
  detail: string;
  status?: number;
  retryable: boolean;
}

interface StreamReadContext {
  contentType?: string;
  providerName?: string;
  model?: string;
  secret?: string;
}

const DEFAULT_RETRY_DELAYS_MS = [350, 800];
const RAW_SAMPLE_LIMIT = 8192;
const DETAIL_LIMIT = 400;
const SNIPPET_LIMIT = 200;
const PAYMENT_RE = /payment required|insufficient[_ -]?(?:quota|credits?|balance)|credit balance|saldo ou cr[eé]ditos insuficientes|billing|exceeded.{0,40}spending cap/i;
const RATE_RE = /\b(?:rate[\s_-]?limit|too many requests|resource[_ -]?exhausted)\b/i;
const AUTH_RE = /\b(?:unauthori[sz]ed|invalid[_ -]?(?:api[_ -]?)?key|incorrect (?:api )?key|authentication failed)\b/i;
const TIMEOUT_RE = /\b(?:timeout|timed out|tempo esgotado)\b/i;
const OVERLOAD_RE = /\b(?:overloaded|server error|service unavailable|temporarily unavailable|bad gateway|gateway timeout)\b/i;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Converte o histórico para o formato OpenAI, preservando resultados de
 * ferramentas (`role: "tool"` com `tool_call_id`/`name`) — sem isso o
 * provedor nunca recebe a saída das tools executadas pelo loop.
 */
export function toOpenAiMessages(messages: ChatMessage[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    if (message.role === 'tool') {
      out.push({
        role: 'tool',
        content: message.content,
        ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}),
        ...(message.name ? { name: message.name } : {}),
      });
    } else if (message.role === 'user' || message.role === 'assistant') {
      out.push({ role: message.role, content: openAiContent(message) });
    }
  }
  return out;
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  const parts: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      parts.push(item);
      continue;
    }
    const block = asRecord(item);
    const text = block['text'] ?? block['content'];
    if (typeof text === 'string' && text.length > 0) parts.push(text);
  }
  return parts.join('');
}

function extractReasoning(data: Record<string, unknown>): string | undefined {
  const choices = data['choices'];
  if (!Array.isArray(choices) || choices.length === 0) return undefined;
  const message = asRecord(asRecord(choices[0])['message']);

  for (const key of ['reasoning_content', 'reasoning']) {
    const direct = message[key];
    if (typeof direct === 'string' && direct.trim().length > 0) return direct;
  }

  const details = message['reasoning_details'];
  if (Array.isArray(details)) {
    const parts: string[] = [];
    for (const item of details) {
      const detail = asRecord(item);
      const text = detail['text'] ?? detail['summary'] ?? detail['content'];
      if (typeof text === 'string' && text.trim().length > 0) parts.push(text);
    }
    if (parts.length > 0) return parts.join('\n');
  }

  return undefined;
}

function deltaReasoningText(delta: Record<string, unknown>): string {
  const direct = delta['reasoning_content'] ?? delta['reasoning'];
  if (typeof direct === 'string' && direct.length > 0) return direct;

  const details = delta['reasoning_details'];
  if (!Array.isArray(details)) return '';
  const parts: string[] = [];
  for (const item of details) {
    const detail = asRecord(item);
    const text = detail['text'] ?? detail['summary'] ?? detail['content'];
    if (typeof text === 'string' && text.length > 0) parts.push(text);
  }
  return parts.join('');
}

function statusFromValue(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 400 && value <= 599 ? value : undefined;
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (/^\d{3}$/.test(trimmed)) {
    const numeric = Number(trimmed);
    return numeric >= 400 && numeric <= 599 ? numeric : undefined;
  }
  const lower = trimmed.toLowerCase();
  if (!lower || /^(?:ok|success|200)$/.test(lower)) return undefined;
  if (/rate.?limit|too.?many|resource.?exhausted/.test(lower)) return 429;
  if (/unauthor|invalid.*key|incorrect.*key|authentication/.test(lower)) return 401;
  if (/forbidden/.test(lower)) return 403;
  if (/quota|credit|payment|billing|balance/.test(lower)) return 402;
  if (/timeout/.test(lower)) return 408;
  if (/overload|server|unavailable|gateway/.test(lower)) return 503;
  if (/error|failed|failure/.test(lower)) return 502;
  return undefined;
}

function inferStatus(detail: string): number | undefined {
  if (PAYMENT_RE.test(detail)) return 402;
  if (RATE_RE.test(detail)) return 429;
  if (AUTH_RE.test(detail)) return 401;
  if (/\bforbidden\b/i.test(detail)) return 403;
  if (TIMEOUT_RE.test(detail)) return 408;
  if (OVERLOAD_RE.test(detail)) return 503;
  return undefined;
}

function isRetryableStatus(status: number | undefined): boolean {
  return status === 408 || status === 425 || status === 429 || (status !== undefined && status >= 500 && status <= 599);
}

function detailFromErrorValue(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value.trim() || fallback;
  if (value && typeof value === 'object') {
    const record = asRecord(value);
    for (const key of ['message', 'msg', 'detail', 'error_description', 'description', 'type', 'code']) {
      const nested = record[key];
      if (typeof nested === 'string' && nested.trim().length > 0) return nested.trim();
    }
    if (record['error'] && typeof record['error'] !== 'object') {
      const nested = detailFromErrorValue(record['error']);
      if (nested) return nested;
    }
    try {
      const serialized = JSON.stringify(value);
      if (serialized && serialized !== '{}') return serialized;
    } catch {
      // cai no fallback
    }
  } else if (value !== undefined && value !== null) {
    return String(value);
  }
  return fallback;
}

function detectEmbeddedFailure(
  data: Record<string, unknown>,
  mode: 'json' | 'stream',
  committed: boolean,
): EmbeddedFailure | undefined {
  const choices = Array.isArray(data['choices']) ? data['choices'] : [];
  const hasChoices = choices.length > 0;
  let detail = '';
  let status: number | undefined;

  const errorValue = data['error'];
  if (errorValue !== undefined && errorValue !== null && errorValue !== false && errorValue !== '') {
    const errorRecord = asRecord(errorValue);
    detail = detailFromErrorValue(errorValue);
    status = statusFromValue(
      errorRecord['status']
      ?? errorRecord['status_code']
      ?? errorRecord['statusCode']
      ?? errorRecord['http_status']
      ?? errorRecord['code']
      ?? errorRecord['type'],
    );
  }

  if (!detail) {
    const code = data['code'];
    const statusCode = data['status_code'] ?? data['statusCode'] ?? data['status'];
    if (data['success'] === false) {
      status = statusFromValue(code) ?? statusFromValue(statusCode);
      detail = detailFromErrorValue(
        data['message'] ?? data['msg'] ?? data['detail'] ?? data['error'],
        'success=false',
      );
    } else {
      const codeStatus = statusFromValue(code) ?? statusFromValue(statusCode);
      const stringStatus = typeof code === 'string' && /^(?:error|failed|failure)$/i.test(code.trim());
      if (codeStatus !== undefined || stringStatus) {
        status = codeStatus ?? 502;
        detail = detailFromErrorValue(
          data['message'] ?? data['msg'] ?? data['detail'] ?? data['error'],
          typeof code === 'string' ? code : 'erro do provedor',
        );
      }
    }
  }

  if (!detail && mode === 'json' && !hasChoices && data['choices'] === undefined) {
    const message = detailFromErrorValue(data['message'] ?? data['msg'] ?? data['detail']);
    if (message) detail = message;
  }

  if (!detail && mode === 'stream' && !hasChoices && !data['usage']) {
    const message = detailFromErrorValue(data['message'] ?? data['msg'] ?? data['detail']);
    if (message) detail = message;
  }

  if (!detail) return undefined;

  const inferred = status ?? inferStatus(detail);
  const retryable = !committed
    && (isRetryableStatus(inferred)
      || RATE_RE.test(detail)
      || TIMEOUT_RE.test(detail)
      || OVERLOAD_RE.test(detail));
  return {
    detail: detail.replace(/\s+/g, ' ').trim().slice(0, DETAIL_LIMIT),
    ...(inferred !== undefined ? { status: inferred } : {}),
    retryable,
  };
}

function replaceExactSecret(text: string, secret: string | undefined): string {
  const value = secret?.trim() ?? '';
  return value.length >= 4 ? text.split(value).join('***') : text;
}

function sanitizeSnippet(detail: string, secret?: string): string {
  return redactSecrets(replaceExactSecret(stripHtml(detail), secret))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SNIPPET_LIMIT);
}

function contentTypeKind(contentType: string): 'json' | 'sse' | 'empty' | 'other' {
  const lower = contentType.toLowerCase().split(';', 1)[0]?.trim() ?? '';
  if (!lower) return 'empty';
  if (lower === 'application/json' || lower === 'text/json' || lower.endsWith('+json')) return 'json';
  if (lower === 'text/event-stream') return 'sse';
  return 'other';
}

async function readPrefixText(res: Response, maxChars = RAW_SAMPLE_LIMIT): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) {
    try {
      return (await res.text()).slice(0, maxChars);
    } catch {
      return '';
    }
  }
  const decoder = new TextDecoder();
  let output = '';
  try {
    while (output.length < maxChars) {
      const { done, value } = await reader.read();
      if (done) break;
      output += decoder.decode(value, { stream: true });
    }
    output += decoder.decode();
    if (output.length >= maxChars) await reader.cancel().catch(() => undefined);
  } catch {
    // O trecho já lido ainda serve para diagnóstico.
  }
  return output.slice(0, maxChars);
}

function preliminaryHttp200Error(
  detail: string,
  options: Omit<OpenAiCompatErrorOptions, 'embeddedHttp200' | 'httpStatus' | 'detail'>,
): OpenAiCompatError {
  return new OpenAiCompatError(`HTTP 200: ${detail}`, {
    ...options,
    embeddedHttp200: true,
    httpStatus: 200,
    detail,
    streamCommitted: options.streamCommitted === true,
  });
}

export async function readStream(
  res: Response,
  onToken: ((chunk: string) => void) | undefined,
  onReasoningToken: ((chunk: string) => void) | undefined,
  context: StreamReadContext = {},
): Promise<{
  content: string;
  reasoning: string;
  usage: Record<string, unknown> | undefined;
  finishReason: string | undefined;
  rawSample: string;
  sawDone: boolean;
  sawData: boolean;
}> {
  const reader = res.body?.getReader();
  if (!reader) {
    throw preliminaryHttp200Error('streaming sem corpo (body ausente)', {
      ...(context.contentType !== undefined ? { contentType: context.contentType } : {}),
      invalidResponse: true,
      retryable: false,
    });
  }

  const decoder = new TextDecoder();
  let buffer = '';
  let rawSample = '';
  let content = '';
  let reasoning = '';
  let usage: Record<string, unknown> | undefined;
  let finishReason: string | undefined;
  let sawDone = false;
  let sawData = false;
  let eventError = false;

  const appendRaw = (text: string): void => {
    if (rawSample.length < RAW_SAMPLE_LIMIT) {
      rawSample += text.slice(0, RAW_SAMPLE_LIMIT - rawSample.length);
    }
  };

  const streamError = (
    detail: string,
    options: Omit<OpenAiCompatErrorOptions, 'embeddedHttp200' | 'httpStatus' | 'rawPayload' | 'contentType' | 'streamCommitted' | 'detail'> = {},
  ): OpenAiCompatError => preliminaryHttp200Error(sanitizeSnippet(detail, context.secret).slice(0, DETAIL_LIMIT), {
    ...options,
    rawPayload: rawSample,
    ...(context.contentType !== undefined ? { contentType: context.contentType } : {}),
    streamCommitted: content.length > 0 || reasoning.length > 0,
  });

  for (;;) {
    let chunkRead: Awaited<ReturnType<typeof reader.read>>;
    try {
      chunkRead = await reader.read();
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      const detail = sanitizeSnippet(
        error instanceof Error ? error.message : String(error),
        context.secret,
      );
      throw streamError(detail ? `stream interrompido: ${detail}` : 'stream interrompido', {
        status: 503,
        retryable: content.length === 0 && reasoning.length === 0,
        providerStatus: 503,
      });
    }
    const { done, value } = chunkRead;
    let finished = false;
    if (done) {
      const tail = decoder.decode();
      if (tail) {
        buffer += tail;
        appendRaw(tail);
      }
      if (buffer.trim().length > 0 && !buffer.endsWith('\n')) buffer += '\n';
      finished = true;
    } else {
      const text = decoder.decode(value, { stream: true });
      buffer += text;
      appendRaw(text);
    }

    let newlineAt = buffer.indexOf('\n');
    while (newlineAt >= 0) {
      const line = buffer.slice(0, newlineAt).trim();
      buffer = buffer.slice(newlineAt + 1);
      newlineAt = buffer.indexOf('\n');

      if (!line || line.startsWith(':')) continue;
      if (/^event\s*:/i.test(line)) {
        eventError = /error|fail/i.test(line.slice(line.indexOf(':') + 1));
        continue;
      }
      if (/^(?:id|retry)\s*:/i.test(line)) continue;

      if (!line.startsWith('data:')) {
        const detail = stripHtml(line);
        if (PAYMENT_RE.test(detail)) {
          throw streamError(`erro de cobrança: ${detail}`, {
            status: 402,
            retryable: false,
          });
        }
        if (eventError) {
          throw streamError(detail || 'evento de erro sem detalhes', {
            retryable: false,
          });
        }
        continue;
      }

      const payload = line.slice(5).trim();
      if (!payload) continue;
      if (payload === '[DONE]') {
        sawDone = true;
        eventError = false;
        continue;
      }

      let chunk: Record<string, unknown>;
      try {
        chunk = asRecord(JSON.parse(payload) as unknown);
      } catch {
        const plain = stripHtml(payload);
        if (eventError || PAYMENT_RE.test(plain) || RATE_RE.test(plain)) {
          const inferred = inferStatus(plain);
          throw streamError(plain || 'evento de erro sem detalhes', {
            ...(inferred !== undefined ? { status: inferred } : {}),
            retryable: !isRetryableStatus(inferred) ? false : content.length === 0 && reasoning.length === 0,
          });
        }
        eventError = false;
        continue;
      }

      sawData = true;
      const failure = detectEmbeddedFailure(
        chunk,
        'stream',
        content.length > 0 || reasoning.length > 0,
      );
      if (failure) {
        throw streamError(failure.detail, {
          ...(failure.status !== undefined ? { status: failure.status } : {}),
          retryable: failure.retryable,
        });
      }

      if (chunk['usage'] && typeof chunk['usage'] === 'object') {
        usage = chunk['usage'] as Record<string, unknown>;
      }
      const choices = chunk['choices'];
      if (Array.isArray(choices) && choices.length > 0) {
        const choiceFinish = asRecord(choices[0])['finish_reason'];
        if (typeof choiceFinish === 'string' && choiceFinish.length > 0) finishReason = choiceFinish;
        const delta = asRecord(asRecord(choices[0])['delta']);

        const text = contentText(delta['content']);
        if (text.length > 0) {
          content += text;
          onToken?.(text);
        }
        const think = deltaReasoningText(delta);
        if (think.length > 0) {
          reasoning += think;
          onReasoningToken?.(think);
        }
      }
      eventError = false;
    }

    if (finished) break;
  }

  if (eventError && !sawData && !sawDone) {
    throw streamError('evento de erro SSE sem detalhes', { retryable: false });
  }

  return { content, reasoning, usage, finishReason, rawSample, sawDone, sawData };
}

function formatHttp200Message(config: OpenAiCompatConfig, model: CompatModel, error: OpenAiCompatError): string {
  const prefix = `${config.providerName} / ${model.id} — HTTP 200`;
  if (error.invalidResponse) {
    const contentType = error.contentType ? ` [${error.contentType}]` : '';
    const detail = error.detail ? `: ${error.detail}` : '';
    return `${prefix} com resposta inválida (não-JSON/SSE)${contentType}${detail}`;
  }
  return `${prefix}: ${error.detail || 'erro retornado pelo provedor'}`;
}

function waitBeforeRetry(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const error = new Error('Requisição cancelada');
      error.name = 'AbortError';
      reject(error);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const error = new Error('Requisição cancelada');
      error.name = 'AbortError';
      reject(error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function sendOpenAiCompatible(
  messages: ChatMessage[],
  model: CompatModel,
  maxTokens: number,
  apiKey: string,
  thinking: ThinkingArg,
  temperature: number | undefined,
  callOpts: ProviderCallOpts | undefined,
  config: OpenAiCompatConfig,
): Promise<RouterResponse> {
  const opts = typeof thinking === 'object' ? thinking : undefined;
  const systemPrompt = messages
    .filter(message => message.role === 'system')
    .map(message => message.content)
    .join('\n\n');
  const conversation = toOpenAiMessages(messages);

  const requestedMax = config.maxTokensCap
    ? Math.min(maxTokens, config.maxTokensCap)
    : maxTokens;

  const wantsStream =
    typeof callOpts?.onToken === 'function' || typeof callOpts?.onReasoningToken === 'function';
  let emitted = false;
  const onToken = callOpts?.onToken
    ? (chunk: string): void => {
        emitted = true;
        callOpts.onToken?.(chunk);
      }
    : undefined;
  const onReasoningToken = callOpts?.onReasoningToken
    ? (chunk: string): void => {
        emitted = true;
        callOpts.onReasoningToken?.(chunk);
      }
    : undefined;

  const body: Record<string, unknown> = {
    model: model.id,
    messages: [
      ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
      ...conversation,
    ],
    max_tokens: requestedMax,
    temperature: typeof temperature === 'number' ? temperature : 0.7,
    ...(opts?.strategy === 'native'
      ? config.reasoningParam === 'reasoning'
        ? { reasoning: { effort: opts.variant ?? opts.effort } }
        : { reasoning_effort: opts.variant ?? opts.effort }
      : {}),
    ...(config.extraBody ?? {}),
    ...(wantsStream ? { stream: true, stream_options: { include_usage: true } } : {}),
  };

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(config.extraHeaders ?? {}),
  };
  if (config.auth === 'x-api-key') {
    headers['x-api-key'] = apiKey;
  } else {
    headers['Authorization'] = `Bearer ${apiKey}`;
  }

  const endpointUrl = config.chatUrl ?? `${config.baseUrl}/chat/completions`;
  const retryDelays = config.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;

  const attempt = async (): Promise<RouterResponse> => {
    const response = await fetchWithTimeouts(endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }, { totalTimeoutMs: config.timeoutMs, signal: callOpts?.signal });

    if (!response.ok) {
      const error = await response.text().catch(() => '');
      const retryAfterMs = parseRetryAfter(response.headers?.get('retry-after') ?? null) ?? undefined;
      throw new OpenAiCompatError(
        formatProviderHttpError(config.providerName, response.status, error),
        {
          status: response.status,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        },
      );
    }

    const contentType = response.headers?.get('content-type') ?? '';
    const kind = contentTypeKind(contentType);
    let content = '';
    let reasoning: string | undefined;
    let usage: Record<string, unknown> = {};
    let finishReason: string | undefined;

    const invalidResponse = (raw: string, status?: number): OpenAiCompatError => {
      const snippet = sanitizeSnippet(raw, apiKey);
      const detail = snippet || 'corpo vazio';
      const payment = PAYMENT_RE.test(detail);
      const internalStatus = status ?? (payment ? 402 : undefined);
      return preliminaryHttp200Error(detail, {
        ...(internalStatus !== undefined ? { status: internalStatus } : {}),
        contentType,
        rawPayload: raw,
        invalidResponse: true,
        retryable: false,
      });
    };

    if (kind === 'other') {
      const raw = await readPrefixText(response);
      throw invalidResponse(raw);
    }

    if (wantsStream && (kind === 'sse' || kind === 'empty')) {
      let streamed: Awaited<ReturnType<typeof readStream>>;
      try {
        streamed = await readStream(response, onToken, onReasoningToken, {
          contentType,
          providerName: config.providerName,
          model: model.id,
          secret: apiKey,
        });
      } catch (error) {
        if (error instanceof OpenAiCompatError && error.embeddedHttp200) {
          throw new OpenAiCompatError(error.message, {
            ...(error.status !== undefined ? { status: error.status } : {}),
            httpStatus: 200,
            embeddedHttp200: true,
            retryable: error.retryable,
            ...(error.rawPayload !== undefined ? { rawPayload: error.rawPayload } : {}),
            contentType: error.contentType ?? contentType,
            ...(error.detail !== undefined ? { detail: error.detail } : {}),
            invalidResponse: error.invalidResponse,
            streamCommitted: error.streamCommitted || emitted,
            ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
          });
        }
        throw error;
      }
      const completed = streamed.sawDone || streamed.finishReason !== undefined;
      const committed = streamed.content.length > 0 || streamed.reasoning.length > 0 || emitted;
      if (!completed) {
        const rawTrim = streamed.rawSample.trim();
        const looksInvalid = rawTrim.length > 0
          && !streamed.sawData
          && !streamed.sawDone
          && !/^\s*(?:data:|event:|id:|retry:|:)/im.test(streamed.rawSample);
        if (looksInvalid) {
          const snippet = sanitizeSnippet(streamed.rawSample, apiKey);
          throw preliminaryHttp200Error(
            snippet ? `stream sem eventos SSE válidos: ${snippet}` : 'stream sem eventos SSE válidos',
            {
              contentType,
              rawPayload: streamed.rawSample,
              invalidResponse: true,
              retryable: false,
              streamCommitted: committed,
            },
          );
        }
        throw preliminaryHttp200Error('stream interrompido antes de [DONE]/finish_reason', {
          status: 503,
          contentType,
          rawPayload: streamed.rawSample,
          retryable: !committed,
          streamCommitted: committed,
          providerStatus: 503,
        });
      }
      content = streamed.content;
      reasoning = streamed.reasoning.trim().length > 0 ? streamed.reasoning : undefined;
      usage = streamed.usage ?? {};
      finishReason = streamed.finishReason;
    } else {
      const raw = await response.text().catch(() => '');
      let data: Record<string, unknown>;
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('não é objeto JSON');
        data = asRecord(parsed);
      } catch {
        throw invalidResponse(raw);
      }
      const failure = detectEmbeddedFailure(data, 'json', false);
      if (failure) {
        throw preliminaryHttp200Error(sanitizeSnippet(failure.detail, apiKey) || failure.detail, {
          ...(failure.status !== undefined ? { status: failure.status } : {}),
          contentType,
          rawPayload: raw,
          retryable: failure.retryable,
        });
      }
      const choices = Array.isArray(data['choices']) ? data['choices'] : [];
      if (choices.length === 0) throw invalidResponse(raw);
      const message = asRecord(asRecord(choices[0])['message']);
      content = contentText(message['content']);
      usage = asRecord(data['usage']);
      reasoning = extractReasoning(data);
      const choiceFinish = asRecord(choices[0])['finish_reason'];
      if (typeof choiceFinish === 'string' && choiceFinish.length > 0) finishReason = choiceFinish;
    }

    const inputTokens =
      Number(usage['prompt_tokens']) ||
      estimateTokens(systemPrompt + JSON.stringify(conversation));
    const outputTokens = Number(usage['completion_tokens']) || estimateTokens(content);
    const details = usage['completion_tokens_details'];
    const reasoningTokens =
      Number(asRecord(details)['reasoning_tokens']) ||
      Number(usage['reasoning_tokens']) ||
      undefined;

    return {
      text: content,
      model: model.id,
      inputTokens,
      outputTokens,
      fromCache: false,
      estimatedCostUsd: 0,
      ...(reasoning ? { reasoning } : {}),
      ...(reasoningTokens ? { reasoningTokens } : {}),
      ...(finishReason ? { finishReason } : {}),
    };
  };

  let lastHttp200Error: OpenAiCompatError | undefined;
  for (let attemptIndex = 0; attemptIndex <= retryDelays.length; attemptIndex += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (error instanceof OpenAiCompatError && error.embeddedHttp200) {
        const formatted = formatHttp200Message(config, model, error);
        const finalError = new OpenAiCompatError(formatted, {
          ...(error.status !== undefined ? { status: error.status } : {}),
          httpStatus: 200,
          embeddedHttp200: true,
          retryable: error.retryable,
          ...(error.rawPayload !== undefined ? { rawPayload: error.rawPayload } : {}),
          ...(error.contentType !== undefined ? { contentType: error.contentType } : {}),
          ...(error.detail !== undefined ? { detail: error.detail } : {}),
          invalidResponse: error.invalidResponse,
          streamCommitted: error.streamCommitted || emitted,
          ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
          ...(error.providerStatus !== undefined ? { providerStatus: error.providerStatus } : {}),
        });
        logHttp200Error({
          provider: config.providerName,
          model: model.id,
          endpointUrl,
          status: 200,
          contentType: error.contentType ?? '',
          reason: error.invalidResponse
            ? `resposta inválida${error.detail ? `: ${error.detail}` : ''}`
            : (error.detail || error.message),
          rawPayload: error.rawPayload ?? '',
          secrets: [apiKey],
        });
        lastHttp200Error = finalError;
        const canRetry = finalError.retryable
          && !finalError.streamCommitted
          && !emitted
          && !callOpts?.signal?.aborted
          && attemptIndex < retryDelays.length;
        if (canRetry) {
          try {
            await waitBeforeRetry(retryDelays[attemptIndex] ?? 0, callOpts?.signal);
          } catch (waitError) {
            throw new OpenAiCompatError(
              `Failed to send to ${config.providerName}: ${redactSecrets(
                waitError instanceof Error ? waitError.message : String(waitError),
              )}`,
              { streamCommitted: emitted },
            );
          }
          continue;
        }
        throw finalError;
      }

      if (error instanceof OpenAiCompatError) throw error;
      if (error instanceof Error && error.name === 'AbortError') throw error;
      throw new OpenAiCompatError(
        `Failed to send to ${config.providerName}: ${redactSecrets(
          error instanceof Error ? error.message : String(error),
        )}`,
        { streamCommitted: emitted },
      );
    }
  }

  throw lastHttp200Error ?? new OpenAiCompatError(
    `Failed to send to ${config.providerName}: falha desconhecida`,
  );
}
