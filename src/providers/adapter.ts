// =============================================================
// Camada unificada de despacho aos provedores.
//
// Apenas Echo Free é suportado.
// =============================================================
import type { ChatMessage, RouterResponse } from '../types/index.js';
import type { ThinkingOptions } from '../thinking/index.js';
import { sendToEcho } from './echo.js';
import {
  echoPoolSize,
  nextEchoRotation,
  readEchoCredential,
  resetEchoBoot,
  resetEchoGuard,
} from './extract.js';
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

const INTERNAL_KEY_POOLS = new Set(['echo']);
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
    // Apenas Echo Free é suportado agora
    if (owner === 'echo') {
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

    throw new Error(`Provedor '${owner}' não suportado. Apenas Echo Free está disponível.`);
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
