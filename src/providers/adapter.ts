// =============================================================
// Camada unificada de despacho aos provedores.
//
// Ponto único de extensão: todo o switch de roteamento (chave por
// owner, normalização de roles, adaptações de resposta, deflexões)
// vive aqui — o router só chama `dispatchToProvider`.
// =============================================================
import type { ChatMessage, RouterResponse } from '../types/index.js';
import type { ThinkingOptions } from '../thinking/index.js';
import { sendToPuter } from './puter.js';
import { sendToProxyGateLLM } from './proxygatellm.js';
import { sendToAgentRouter } from './agentrouter.js';
import { sendToOpenRouter, type OpenRouterResponse } from './openrouter.js';
import { sendToNumes } from './numes.js';
import { sendToNightRouter } from './nightrouter.js';
import { sendToRequesty } from './requesty.js';
import { sendToKilo } from './kilo.js';
import { sendToFta } from './fta.js';
import { sendToEcho, getEchoModelById } from './echo.js';
import {
  echoPoolSize,
  nextEchoRotation,
  readEchoCredential,
  resetEchoBoot,
  resetEchoGuard,
} from './extract.js';
import { sendToNvidia } from './nvidia.js';
import { sendToOpenCode } from './opencode.js';
import { sendToHarbor } from './harbor.js';
import { sendToGemini } from './gemini.js';
import { sendToIteraCompute } from './iteracompute.js';
import { sendToQoder } from './qoder.js';
import { sendToApinex } from './apinex.js';
import { sendToDeepAI } from './deepai.js';
import { sendToVyceAI } from './vyceai.js';
import { sendToQronos } from './qronos.js';
import { sendToZro } from './zro.js';
import { sendToUnoRouter } from './unorouter.js';
import { sendToLlmsRelay } from './llmsrelay.js';
import {
  PROVIDER_ENV_KEYS,
  isCustomProviderId,
  ownerOf,
  parseModelRef,
  providerLabel,
} from './registry.js';
import { getCustomProvider, sendToCustomProvider } from './custom.js';
import type { ProviderCallOpts } from './http.js';
import type { ProviderId } from '../thinking/types.js';
import {
  KEY_POOL_PROVIDER_FAILURE_LIMIT,
  KEY_POOL_TOTAL_TIMEOUT_MS,
  formatKeyRotationNotice,
  isKeyCooling,
  keyFailurePolicy,
  markKeyCooldown,
  readProviderKeyPool,
} from './keyPool.js';

const INTERNAL_KEY_POOLS = new Set(['echo', 'nightrouter', 'vyceai', 'puter']);
const keyPoolCursors = new Map<string, { signature: string; index: number }>();

function keyPoolDeadline(now = Date.now()): number {
  const raw = Number(process.env['KEY_POOL_TIMEOUT_MS']);
  const budget = Number.isFinite(raw) && raw > 0 ? raw : KEY_POOL_TOTAL_TIMEOUT_MS;
  return now + budget;
}

export interface DispatchParams {
  model: string;
  messages: ChatMessage[];
  thinking: ThinkingOptions | undefined;
  maxTokens: number;
  temperature?: number | undefined;
  providerOverride?: ProviderId | undefined;
  opts?: ProviderCallOpts | undefined;
  /** Aviso não-fatal (ex.: bootstrap do Echo) para a UI. */
  onNotice?: ((notice: string) => void) | undefined;
}

// Adapter para converter resposta OpenRouter
function adaptOpenRouterResponse(response: OpenRouterResponse, model: string): RouterResponse {
  return {
    text: response.content,
    model: model,
    inputTokens: response.inputTokens,
    outputTokens: response.outputTokens,
    estimatedCostUsd: response.estimatedCostUsd,
    fromCache: response.fromCache,
    ...(response.reasoning ? { reasoning: response.reasoning } : {}),
  };
}

export async function dispatchToProvider(params: DispatchParams): Promise<RouterResponse> {
  const {
    model,
    messages,
    thinking,
    maxTokens,
    temperature,
    providerOverride,
    opts: baseOpts,
    onNotice,
  } = params;
  const opts: ProviderCallOpts | undefined = onNotice
    ? {
        ...(baseOpts ?? {}),
        onKeyRotation: event => onNotice(formatKeyRotationNotice(event)),
      }
    : baseOpts;

  // O protocolo do agente usa role "tool"; os provedores só entendem
  // user/assistant/system, então normalizamos antes de qualquer chamada.
  const normalized = messages.map(message =>
    message.role === 'tool'
      ? { ...message, role: 'user' as const }
      : message,
  );

  const systemPrompt = normalized
    .filter(m => m.role === 'system')
    .map(m => m.content)
    .join('\n\n');
  const ref = parseModelRef(model);
  const owner = ref.provider ?? providerOverride ?? ownerOf(model);
  const modelId = ref.id;
  const customProvider = isCustomProviderId(owner) ? getCustomProvider(owner) : undefined;
  const envPrefix = PROVIDER_ENV_KEYS[owner];
  const apiKey = customProvider?.apiKey
    || (envPrefix ? process.env[`${envPrefix}_API_KEY`] || '' : '');

  if (customProvider) {
    return sendToCustomProvider(
      normalized,
      modelId,
      maxTokens,
      thinking,
      temperature,
      opts,
      customProvider,
    );
  }

  const keyPool = envPrefix && !INTERNAL_KEY_POOLS.has(owner)
    ? readProviderKeyPool(envPrefix, apiKey)
    : [apiKey];
  const dispatchWithKey = async (key: string): Promise<RouterResponse> => {
    // `ownerOf` define o provedor E a chave na mesma ordem �?" os dois nunca
    // divergem, mesmo quando o ID existe em mais de um catǭlogo. Quando o ID
    // vem qualificado (`puter::gpt-5`), o provedor expl��cito vence.
    switch (owner) {
    case 'proxygatellm':
      return sendToProxyGateLLM(normalized, modelId, maxTokens, thinking, temperature, opts, key);

    case 'agentrouter':
      return sendToAgentRouter(
        normalized, modelId, maxTokens, key, thinking, temperature, opts,
      );

    case 'numes':
      return sendToNumes(
        normalized, modelId, maxTokens, key, thinking, temperature, opts,
      );

    case 'nightrouter':
      return sendToNightRouter(
        normalized, modelId, maxTokens, key, thinking, temperature, opts,
      );

    case 'requesty':
      return sendToRequesty(
        normalized, modelId, maxTokens, key, thinking, temperature, opts,
      );

    case 'kilo':
      return sendToKilo(
        normalized, modelId, maxTokens, key, thinking, temperature, opts,
      );

    case 'fta':
      return sendToFta(
        normalized, modelId, maxTokens, key, thinking, temperature, opts,
      );

    case 'openrouter': {
      const response = await sendToOpenRouter(
        normalized, modelId, maxTokens, key, thinking,
        systemPrompt.length > 0 ? systemPrompt : undefined,
        temperature,
        opts,
      );
      return adaptOpenRouterResponse(response, modelId);
    }

    case 'gemini':
      if (key.length > 0) {
        return sendToGemini(normalized, modelId, maxTokens, key, thinking, temperature, opts);
      }
      // Sem GEMINI_API_KEY: deflexão para o Echo Free, que opera os
      // mesmos IDs gemini-2.5-*; se o ID for exclusivo da API nativa,
      // falha com a instrução de configuração.
      if (getEchoModelById(modelId)) {
        return sendToEcho(
          normalized, modelId, maxTokens, process.env.ECHO_API_KEY || '', thinking, temperature,
          onNotice,
          opts,
        );
      }
      throw new Error(
        `GEMINI_API_KEY não configurada no .env — o modelo ${modelId} exige a API nativa do Gemini.`,
      );

    case 'echo': {
      // O Echo Free entende multi-turn com roles; recebe as mensagens
      // normalizadas. O bootstrap de credencial avisa a UI uma única vez.
      const poolSize = echoPoolSize();
      const maxAttempts = poolSize > 0 ? poolSize : 1;
      const deadline = keyPoolDeadline();
      let echoKey = poolSize > 0 ? (readEchoCredential()?.token || key) : key;
      let lastError: unknown;
      let attempts = 0;
      let providerFailures = 0;
      const usedKeys = new Set<string>();

      const advanceEchoKey = (): string | null => {
        if (poolSize <= 0) return null;
        for (let step = 0; step < poolSize; step++) {
          nextEchoRotation();
          const candidate = readEchoCredential()?.token || '';
          if (!candidate) return null;
          if (!usedKeys.has(candidate) && !isKeyCooling('echo', candidate)) return candidate;
        }
        return null;
      };

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (Date.now() >= deadline) break;
        if (poolSize > 0 && (usedKeys.has(echoKey) || isKeyCooling('echo', echoKey))) {
          const candidate = advanceEchoKey();
          if (!candidate) break;
          echoKey = candidate;
        }

        usedKeys.add(echoKey);
        attempts += 1;
        try {
          const response = await sendToEcho(
            normalized,
            modelId,
            maxTokens,
            echoKey,
            thinking,
            temperature,
            attempt === 0 ? onNotice : undefined,
            opts,
          );
          if (poolSize > 0) nextEchoRotation();
          return response;
        } catch (error) {
          lastError = error;
          const policy = keyFailurePolicy(error, opts?.signal);
          if (!policy || policy.kind === 'request') throw error;

          if (policy.kind === 'key') markKeyCooldown('echo', echoKey, policy);
          if (policy.kind === 'provider') {
            providerFailures += 1;
            if (providerFailures >= KEY_POOL_PROVIDER_FAILURE_LIMIT) break;
          }

          resetEchoBoot();
          // O cooldown de auth é global; ao trocar de chave ele não vale mais.
          resetEchoGuard();
          if (attempts >= maxAttempts) break;

          const nextKey = advanceEchoKey();
          if (!nextKey) break;
          echoKey = nextKey;
          opts?.onKeyRotation?.({
            provider: 'Echo Free',
            reason: policy.reason,
            position: attempts,
            total: poolSize,
          });
        }
      }

      if (lastError) throw lastError;
      throw new Error('Echo Free: todas as keys do pool estão em cooldown ou o tempo limite foi atingido.');
    }

    case 'deepai':
      return sendToDeepAI(normalized, modelId, maxTokens, key, thinking, temperature, opts);

    case 'vyceai':
      return sendToVyceAI(normalized, modelId, maxTokens, key, thinking, temperature, opts);

    case 'nvidia':
      return sendToNvidia(normalized, modelId, maxTokens, key, thinking, temperature, opts);

    case 'opencode':
      return sendToOpenCode(normalized, modelId, maxTokens, key, thinking, temperature, opts);

    case 'harbor':
      return sendToHarbor(normalized, modelId, maxTokens, key, thinking, temperature, opts);

    case 'iteracompute':
      return sendToIteraCompute(normalized, modelId, maxTokens, key, thinking, temperature, opts);

    case 'qoder':
      return sendToQoder(normalized, modelId, maxTokens, key, thinking, temperature, opts);

    case 'qronos':
      return sendToQronos(normalized, modelId, maxTokens, key, thinking, temperature, opts);

    case 'zro':
      return sendToZro(normalized, modelId, maxTokens, key, thinking, temperature, opts);

    case 'unorouter':
      return sendToUnoRouter(normalized, modelId, maxTokens, key, thinking, temperature, opts);

    case 'apinex':
      return sendToApinex(normalized, modelId, maxTokens, key, thinking, temperature, opts);

    case 'llmsrelay':
      return sendToLlmsRelay(normalized, modelId, maxTokens, key, thinking, temperature, opts);

    case 'puter':
    default:
      return sendToPuter(normalized, modelId, maxTokens, thinking, temperature, opts);
    }
  };

  if (keyPool.length <= 1) return dispatchWithKey(keyPool[0] ?? apiKey);

  const poolId = `${owner}:${envPrefix ?? ''}`;
  const signature = keyPool.join('\u0000');
  const savedCursor = keyPoolCursors.get(poolId);
  const start = savedCursor?.signature === signature ? savedCursor.index : 0;
  const deadline = keyPoolDeadline();
  let lastError: unknown;
  let attempts = 0;
  let providerFailures = 0;

  keyPoolCursors.set(poolId, { signature, index: (start + 1) % keyPool.length });

  for (let offset = 0; offset < keyPool.length; offset++) {
    if (Date.now() >= deadline) break;
    const index = (start + offset) % keyPool.length;
    const poolKey = keyPool[index] as string;
    if (isKeyCooling(poolId, poolKey)) continue;

    try {
      const response = await dispatchWithKey(poolKey);
      keyPoolCursors.set(poolId, { signature, index: (index + 1) % keyPool.length });
      return response;
    } catch (error) {
      lastError = error;
      const policy = keyFailurePolicy(error, opts?.signal);
      if (!policy || policy.kind === 'request') throw error;

      if (policy.kind === 'key') markKeyCooldown(poolId, poolKey, policy);
      if (policy.kind === 'provider') {
        providerFailures += 1;
        if (providerFailures >= KEY_POOL_PROVIDER_FAILURE_LIMIT) break;
      }

      attempts += 1;
      opts?.onKeyRotation?.({
        provider: providerLabel(owner),
        reason: policy.reason,
        position: attempts,
        total: keyPool.length,
      });
    }
  }

  if (lastError) throw lastError;
  throw new Error(`${providerLabel(owner)}: todas as keys do pool estão em cooldown ou o tempo limite foi atingido.`);
}
