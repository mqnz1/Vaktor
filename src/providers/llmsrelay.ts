// =============================================================
// LLMsRelay — gateway OpenAI-compatible dedicado ao Claude Opus 5.5.
// Base: https://api.llmsrelay.com/v1
//
// Catálogo intencionalmente fechado: apenas `claude-opus-5-5`.
// Nenhuma sincronização dinâmica de /v1/models é aplicada aqui, para
// que o provedor nunca receba modelos adicionais automaticamente.
// =============================================================
import type { ChatMessage, ModelInfo, RouterResponse } from '../types/index.js';
import type { ThinkingOptions } from '../thinking/index.js';
import { sendOpenAiCompatible } from './openaiCompat.js';
import type { ProviderCallOpts } from './http.js';

type ThinkingArg = boolean | ThinkingOptions | undefined;

export const LLMSRELAY_BASE_URL = 'https://api.llmsrelay.com/v1';
const LLMSRELAY_TIMEOUT_MS = 120_000;

/** Valor inicial editável; usado somente quando não há chave salva. */
export const LLMSRELAY_DEFAULT_API_KEY =
  'sk-cs4-5827ba700873add789ad91af686dc09d84f0a9378ce8493b';

/** Chave efetiva: ambiente/configuração primeiro, padrão editável depois. */
export function llmsRelayKey(): string {
  const fromEnv = (process.env['LLMSRELAY_API_KEY'] || '').trim();
  return fromEnv || LLMSRELAY_DEFAULT_API_KEY;
}

export const LLMSRELAY_MODELS: ModelInfo[] = [
  {
    id: 'claude-opus-5-5',
    name: 'Claude Opus 5.5 (LLMsRelay)',
    provider: 'llmsrelay',
    costPer1kTokensInput: 0.005,
    costPer1kTokensOutput: 0.025,
    contextWindow: 1000000,
    status: 'available',
    tier: 'premium',
    description: 'Claude Opus 5.5 via LLMsRelay, para tarefas complexas',
  },
];

export function getLlmsRelayModelById(id: string): ModelInfo | undefined {
  return LLMSRELAY_MODELS.find(item => item.id === id);
}

export async function sendToLlmsRelay(
  messages: ChatMessage[],
  modelId: string,
  maxTokens: number,
  apiKey: string,
  thinking: ThinkingArg = false,
  temperature?: number,
  callOpts?: ProviderCallOpts,
): Promise<RouterResponse> {
  const modelInfo = getLlmsRelayModelById(modelId);
  if (!modelInfo) {
    throw new Error(`Model ${modelId} not found in LLMsRelay catalog (only claude-opus-5-5)`);
  }

  return sendOpenAiCompatible(
    messages,
    modelInfo,
    maxTokens,
    apiKey.trim() || llmsRelayKey(),
    thinking,
    temperature,
    callOpts,
    {
      baseUrl: LLMSRELAY_BASE_URL,
      timeoutMs: LLMSRELAY_TIMEOUT_MS,
      providerName: 'LLMsRelay',
      auth: 'bearer',
      reasoningParam: 'reasoning_effort',
    },
  );
}
