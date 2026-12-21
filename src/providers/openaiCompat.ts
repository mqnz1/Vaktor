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
import { stripHtml } from './keyPool.js';

type ThinkingArg = boolean | ThinkingOptions | undefined;

export class OpenAiCompatError extends Error {
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly streamCommitted: boolean;

  constructor(
    message: string,
    options: { status?: number; retryAfterMs?: number; streamCommitted?: boolean } = {},
  ) {
    super(message);
    this.name = 'OpenAiCompatError';
    if (options.status !== undefined) this.status = options.status;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
    this.streamCommitted = options.streamCommitted === true;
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
}

type CompatModel = Pick<
  ModelInfo,
  'id' | 'name' | 'costPer1kTokensInput' | 'costPer1kTokensOutput'
>;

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

export async function readStream(
  res: Response,
  onToken: ((chunk: string) => void) | undefined,
  onReasoningToken: ((chunk: string) => void) | undefined,
): Promise<{
  content: string;
  reasoning: string;
  usage: Record<string, unknown> | undefined;
  finishReason: string | undefined;
}> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error('Streaming sem corpo (body ausente)');

  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let reasoning = '';
  let usage: Record<string, unknown> | undefined;
  let finishReason: string | undefined;

  for (;;) {
    const { done, value } = await reader.read();
    if (done && buffer.trim().length === 0) break;
    const finished = done;
    if (done) buffer += '\n';
    if (!done) buffer += decoder.decode(value, { stream: true });

    let newlineAt = buffer.indexOf('\n');
    while (newlineAt >= 0) {
      const line = buffer.slice(0, newlineAt).trim();
      buffer = buffer.slice(newlineAt + 1);
      newlineAt = buffer.indexOf('\n');

      if (!line.startsWith('data:')) {
        const detail = stripHtml(line);
        if (/payment required|insufficient_quota|insufficient credits|credit balance/i.test(detail)) {
          throw new OpenAiCompatError(`Stream retornou erro de cobrança: ${redactSecrets(detail)}`, {
            status: 402,
            streamCommitted: content.length > 0,
          });
        }
        continue;
      }
      const payload = line.slice(5).trim();
      if (payload.length === 0 || payload === '[DONE]') continue;

      try {
        const chunk = asRecord(JSON.parse(payload));
        const errorValue = chunk['error'];
        if (errorValue) {
          const errorRecord = asRecord(errorValue);
          const detail = typeof errorValue === 'string'
            ? errorValue
            : String(
                errorRecord['message']
                ?? errorRecord['detail']
                ?? errorRecord['type']
                ?? JSON.stringify(errorValue),
              );
          const rawStatus = Number(errorRecord['status'] ?? errorRecord['code']);
          const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599
            ? rawStatus
            : undefined;
          throw new OpenAiCompatError(`Stream retornou erro${status ? ` (${status})` : ''}: ${redactSecrets(detail)}`, {
            ...(status !== undefined ? { status } : {}),
            streamCommitted: content.length > 0,
          });
        }

        if (chunk['usage'] && typeof chunk['usage'] === 'object') {
          usage = chunk['usage'] as Record<string, unknown>;
        }
        const choices = chunk['choices'];
        if (!Array.isArray(choices) || choices.length === 0) continue;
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
      } catch (error) {
        if (error instanceof OpenAiCompatError) throw error;
        // Fragmento incompleto: o buffer continua no próximo read.
      }
    }
    if (finished) break;
  }

  return { content, reasoning, usage, finishReason };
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

  try {
    const response = await fetchWithTimeouts(config.chatUrl ?? `${config.baseUrl}/chat/completions`, {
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

    let content = '';
    let reasoning: string | undefined;
    let usage: Record<string, unknown> = {};
    let finishReason: string | undefined;

    if (wantsStream) {
      const contentType = response.headers?.get('content-type') ?? '';
      if (/text\/html/i.test(contentType)) {
        const raw = await response.text().catch(() => '');
        const detail = redactSecrets(stripHtml(raw)).slice(0, 400);
        const payment = /payment required|insufficient_quota|credit balance|insufficient credits/i.test(detail);
        throw new OpenAiCompatError(
          `${config.providerName} retornou HTML em vez de stream${detail ? `: ${detail}` : ''}`,
          { status: payment ? 402 : 502 },
        );
      }
      const streamed = await readStream(response, onToken, onReasoningToken);
      content = streamed.content;
      reasoning = streamed.reasoning.trim().length > 0 ? streamed.reasoning : undefined;
      usage = streamed.usage ?? {};
      finishReason = streamed.finishReason;
    } else {
      const raw = await response.text();
      let data: Record<string, unknown>;
      try {
        data = asRecord(JSON.parse(raw) as unknown);
      } catch {
        const detail = redactSecrets(stripHtml(raw)).slice(0, 400);
        const payment = /payment required|insufficient_quota|credit balance|insufficient credits/i.test(detail);
        throw new OpenAiCompatError(
          `${config.providerName} retornou resposta ilegível${detail ? `: ${detail}` : ''}`,
          { status: payment ? 402 : 502 },
        );
      }
      const errorValue = data['error'];
      if (errorValue) {
        const errorRecord = asRecord(errorValue);
        const detail = redactSecrets(String(
          errorRecord['message'] ?? errorRecord['detail'] ?? JSON.stringify(errorValue),
        )).slice(0, 400);
        const rawStatus = Number(errorRecord['status'] ?? errorRecord['code']);
        const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599
          ? rawStatus
          : undefined;
        throw new OpenAiCompatError(
          `${config.providerName} retornou erro${status ? ` (${status})` : ''}: ${detail}`,
          { ...(status !== undefined ? { status } : {}) },
        );
      }
      const choices = Array.isArray(data['choices']) ? data['choices'] : [];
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
  } catch (error) {
    if (error instanceof OpenAiCompatError) throw error;
    throw new OpenAiCompatError(
      `Failed to send to ${config.providerName}: ${redactSecrets(
        error instanceof Error ? error.message : String(error),
      )}`,
      { streamCommitted: emitted || (error as { streamCommitted?: unknown } | null)?.streamCommitted === true },
    );
  }
}
