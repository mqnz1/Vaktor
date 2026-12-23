// =============================================================
// Transcricao de audio usando o provedor ativo.
//
// Tenta primeiro /audio/transcriptions (multipart). Se o provedor
// nao expuser essa rota (404/405), usa /chat/completions com o audio
// em base64 no formato input_audio. A mesma lista de chaves do pool
// e percorrida em ambos os caminhos.
// =============================================================
import { getCustomProvider, loadCustomProviders } from '../providers/custom.js';
import { redactSecrets } from '../providers/extract.js';
import { withTimeout } from '../providers/http.js';
import { PROVIDER_ENV_KEYS, isCustomProviderId, ownerOf, parseModelRef } from '../providers/registry.js';

const REQUEST_TIMEOUT_MS = 120_000;
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const MIN_AUDIO_BYTES = 1_200;
const MIN_DURATION_MS = 500;

const PROVIDER_BASE_URLS: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  agentrouter: 'https://co.agentrouter.org/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  numes: 'https://api.numes.ai/api/v1',
  nightrouter: 'https://api.nightrouter.ai/v1',
  requesty: 'https://router.requesty.ai/v1',
  kilo: 'https://ai-gateway.kilo.ai/api/v1',
  fta: 'https://api.freetheai.org/v1',
  proxygatellm: 'https://api.groq.com/openai/v1',
  nvidia: 'https://integrate.api.nvidia.com/v1',
  opencode: 'https://opencode.ai/zen/v1',
  harbor: 'https://tokenharbor.ai/v1',
  iteracompute: 'https://api.iteracompute.com/v1',
  qoder: 'https://api2-v2.qoder.sh/model/v1',
  qronos: 'https://api.qronos.me/v1',
  zro: 'https://zro.moonmath.ai/v1',
  unorouter: 'https://api.unorouter.com/v1',
  apinex: 'https://api.apinex.bond/v1',
  vyceai: 'https://vyceai.com/v1',
  llmsrelay: 'https://api.llmsrelay.com/v1',
};

const PROVIDER_TRANSCRIPTION_MODELS: Record<string, string> = {
  proxygatellm: 'whisper-large-v3-turbo',
  openai: 'gpt-4o-mini-transcribe',
};

const AUDIO_MODEL_PATTERN = /(?:whisper|transcri|speech[-_ ]?to[-_ ]?text|\bstt\b|\baudio\b)/i;
const UNSUPPORTED_STT_PROVIDER = /nvidia|integrate\.api\.nvidia|nim\b/i;
const DEDICATED_STT_SIGNATURE = /whisper|transcri|\bstt\b|speech|audio|groq/i;
const AUDIO_MODEL_CHOICES = [
  'openai/gpt-audio-mini',
  'openai/gpt-audio',
  'gpt-4o-mini-transcribe',
  'gpt-4o-transcribe',
];

export interface TranscriptionInput {
  activeModel: string;
  model: string;
  language: string;
  mimeType: string;
  audio: Uint8Array;
  durationMs?: number;
}

export interface TranscriptionResult {
  ok: boolean;
  text: string;
  error?: string;
  provider?: string;
}

export interface TranscriptionTarget {
  provider: string;
  baseUrl: string;
  keys: string[];
  modelId: string;
}

const FALLBACK_PROVIDERS = [
  'proxygatellm',
  'openai',
  'agentrouter',
  'openrouter',
  'apinex',
  'unorouter',
  'qronos',
  'llmsrelay',
  'vyceai',
  'fta',
  'kilo',
  'opencode',
  'iteracompute',
] as const;

type Attempt =
  | { ok: true; text: string }
  | { ok: false; retry: boolean; unsupported: boolean; error: string };

function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

function selectedModel(value: string): string {
  const model = value.trim();
  return model.toLowerCase() === 'auto' ? '' : model;
}

function envKeyPool(prefix: string): string[] {
  const names = [`${prefix}_API_KEY`, `${prefix}_API_KEYS`, `${prefix}_API_KEY_POOL`];
  const keys: string[] = [];
  for (const name of names) {
    const raw = process.env[name]?.trim();
    if (!raw) continue;
    for (const part of raw.split(/[,;\r\n]+/)) {
      const key = part.trim();
      if (key && !keys.includes(key)) keys.push(key);
    }
  }
  return keys;
}

function resolveProviderTarget(provider: string, modelId: string): TranscriptionTarget | null {
  const baseUrl = PROVIDER_BASE_URLS[provider];
  if (!baseUrl) return null;
  const prefix = (PROVIDER_ENV_KEYS as Record<string, string | undefined>)[provider];
  const keys = provider === 'openai'
    ? envKeyPool('OPENAI')
    : provider === 'proxygatellm'
      ? envKeyPool('GROQ')
      : prefix
        ? envKeyPool(prefix)
        : [];
  if (keys.length === 0) return null;
  return { provider, baseUrl: normalizeBaseUrl(baseUrl), keys, modelId };
}

function activeModelParts(activeModel: string): { provider: string; modelId: string } {
  const ref = parseModelRef(activeModel);
  const separator = activeModel.indexOf('::');
  const provider = ref.provider ?? ownerOf(activeModel);
  const modelId = (
    ref.provider
      ? ref.id
      : separator >= 0
        ? activeModel.slice(separator + 2)
        : activeModel
  ).trim();
  return { provider, modelId };
}

function resolveProviderTargetOrError(
  provider: string,
  modelId: string,
): TranscriptionTarget | { error: string } {
  if (!modelId) {
    return { error: 'Nenhum modelo ativo para transcrever o audio.' };
  }

  if (isCustomProviderId(provider)) {
    const custom = getCustomProvider(provider);
    if (!custom) return { error: `Provedor customizado ausente: ${provider}` };
    if (custom.type !== 'openai') {
      return { error: `O provedor ${custom.name} nao e OpenAI-compatible para transcricao.` };
    }
    return {
      provider,
      baseUrl: normalizeBaseUrl(custom.baseUrl),
      keys: [custom.apiKey].filter(Boolean),
      modelId,
    };
  }

  const target = resolveProviderTarget(provider, modelId);
  if (target) return target;
  if (!PROVIDER_BASE_URLS[provider]) {
    return {
      error: `O provedor ativo (${provider}) nao possui rota de transcricao configurada.`,
    };
  }
  return { error: `Nenhuma API key configurada para o provedor ${provider}.` };
}

function isAudioModel(modelId: string): boolean {
  return AUDIO_MODEL_PATTERN.test(modelId);
}

function customProviderTargets(dedicatedOnly: boolean): TranscriptionTarget[] {
  const targets: TranscriptionTarget[] = [];
  for (const provider of loadCustomProviders()) {
    if (provider.type !== 'openai' || provider.apiKeys.length === 0) continue;
    const signature = `${provider.name} ${provider.baseUrl} ${provider.chatApi ?? ''}`;
    if (UNSUPPORTED_STT_PROVIDER.test(signature)) continue;
    const model = AUDIO_MODEL_CHOICES.find(item => provider.models.includes(item))
      ?? provider.models.find(item => isAudioModel(item))
      ?? (!dedicatedOnly && /groq/i.test(signature) ? 'whisper-large-v3-turbo' : '');
    if (!model) continue;
    if (dedicatedOnly && !DEDICATED_STT_SIGNATURE.test(`${signature} ${model}`)) continue;
    targets.push({
      provider: provider.id,
      baseUrl: normalizeBaseUrl(provider.baseUrl),
      keys: provider.apiKeys,
      modelId: model,
    });
  }
  return targets;
}

/**
 * Monta a fila de provedores para transcricao.
 *
 * O modo automatico nao pode reutilizar o modelo de chat: ele costuma ser
 * text-only e o endpoint de audio responde "unknown model". Nesse modo, cada
 * provedor usa um modelo de transcricao proprio; o provedor ativo so entra
 * com o modelo ativo quando ele realmente parece ser de audio.
 */
export function planTranscriptionTargets(
  activeModel: string,
  requestedModel: string,
): { targets: TranscriptionTarget[]; error: string } {
  const explicitModel = selectedModel(requestedModel);
  const { provider: activeProvider, modelId: activeModelId } = activeModelParts(activeModel);
  if (!explicitModel && !activeModelId) {
    return { targets: [], error: 'Nenhum modelo ativo para transcrever o audio.' };
  }

  const targets: TranscriptionTarget[] = [];
  let lastError = '';

  const add = (provider: string, modelId: string): void => {
    if (!modelId || targets.some(target => target.provider === provider)) return;
    const resolved = resolveProviderTargetOrError(provider, modelId);
    if ('error' in resolved) {
      lastError = resolved.error;
      return;
    }
    targets.push(resolved);
  };

  if (explicitModel) {
    add(activeProvider, explicitModel);
    for (const provider of FALLBACK_PROVIDERS) {
      if (provider !== activeProvider) add(provider, explicitModel);
    }
  } else {
    const custom = isCustomProviderId(activeProvider) ? getCustomProvider(activeProvider) : undefined;
    const activeSignature = `${custom?.name ?? ''} ${custom?.baseUrl ?? ''} ${activeModelId}`;
    const activeIsAudio = isAudioModel(activeModelId) && !UNSUPPORTED_STT_PROVIDER.test(activeSignature);

    for (const target of customProviderTargets(true)) {
      if (!targets.some(item => item.provider === target.provider)) targets.push(target);
    }
    for (const target of customProviderTargets(false)) {
      if (!targets.some(item => item.provider === target.provider)) targets.push(target);
    }

    const activeDefault = PROVIDER_TRANSCRIPTION_MODELS[activeProvider];
    if (activeIsAudio) {
      add(activeProvider, activeModelId);
    } else if (activeDefault) {
      add(activeProvider, activeDefault);
    }

    for (const provider of FALLBACK_PROVIDERS) {
      const preferred = PROVIDER_TRANSCRIPTION_MODELS[provider];
      if (preferred) add(provider, preferred);
    }
  }

  if (targets.length === 0) {
    return {
      targets,
      error: explicitModel
        ? lastError || 'Nenhum provedor de transcrição disponível.'
        : 'Nenhum provedor de áudio/STT disponível. Configure um provedor de transcrição ou uma chave da Groq ou OpenAI.',
    };
  }

  return { targets, error: '' };
}

function audioExtension(mimeType: string): string {
  const value = mimeType.toLowerCase();
  if (value.includes('ogg')) return 'ogg';
  if (value.includes('wav')) return 'wav';
  if (value.includes('mp3') || value.includes('mpeg')) return 'mp3';
  if (value.includes('mp4') || value.includes('m4a')) return 'm4a';
  return 'webm';
}

function audioFormat(mimeType: string): string {
  const value = mimeType.toLowerCase();
  if (value.includes('ogg')) return 'ogg';
  if (value.includes('wav')) return 'wav';
  if (value.includes('mp3') || value.includes('mpeg')) return 'mp3';
  return 'webm';
}

function classify(status: number, detail: string): Attempt {
  const clean = redactSecrets(detail).slice(0, 500);
  const error = `HTTP ${status}: ${clean || 'sem detalhe do provedor'}`;
  if (status === 404 || status === 405) {
    return { ok: false, retry: false, unsupported: true, error };
  }
  if (
    status === 400
    && /unknown model|model_not_found|invalid_request_error|unsupported model|model.*(?:not|não).*support/i.test(detail)
  ) {
    return { ok: false, retry: false, unsupported: true, error };
  }
  if (status === 401 || status === 402 || status === 403 || status === 408 || status === 429 || status >= 500) {
    return { ok: false, retry: true, unsupported: false, error };
  }
  return { ok: false, retry: false, unsupported: false, error };
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const raw = await response.text().catch(() => '');
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return { text: raw };
  }
}

function textFromTranscription(data: Record<string, unknown>): string {
  for (const key of ['text', 'transcription', 'result']) {
    const value = data[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function textFromChat(data: Record<string, unknown>): string {
  const choices = data['choices'];
  if (!Array.isArray(choices) || choices.length === 0) return '';
  const choice = choices[0];
  if (!choice || typeof choice !== 'object') return '';
  const message = (choice as Record<string, unknown>)['message'];
  if (!message || typeof message !== 'object') return '';
  const content = (message as Record<string, unknown>)['content'];
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const text = (part as Record<string, unknown>)['text'];
    if (typeof text === 'string' && text.trim()) parts.push(text.trim());
  }
  return parts.join(' ').trim();
}

function isMissingAudioReply(text: string): boolean {
  if (text.length > 320) return false;
  return /(?:n[aã]o recebi|nenhum (?:arquivo|audio|áudio)|anex(?:e|ar|ado)|upload|envie (?:o )?(?:arquivo|audio|áudio)|didn'?t receive|no audio (?:file|was)|please (?:attach|upload|provide)|cannot (?:access|transcribe).*(?:audio|file))/i.test(text);
}

async function tryMultipart(
  target: TranscriptionTarget,
  key: string,
  input: TranscriptionInput,
): Promise<Attempt> {
  const form = new FormData();
  const blob = new Blob([input.audio], { type: input.mimeType || 'audio/webm' });
  form.append('file', blob, `audio.${audioExtension(input.mimeType)}`);
  form.append('model', target.modelId);
  form.append('language', input.language || 'pt');
  form.append('response_format', 'json');

  let response: Response;
  try {
    response = await fetch(`${target.baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: form,
      signal: withTimeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    return {
      ok: false,
      retry: true,
      unsupported: false,
      error: `Falha de rede: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
    };
  }

  if (!response.ok) return classify(response.status, await response.text().catch(() => ''));
  const data = await readJson(response);
  const text = textFromTranscription(data);
  if (!text) return { ok: false, retry: false, unsupported: false, error: 'O provedor retornou uma transcricao vazia.' };
  return { ok: true, text };
}

async function tryChatFallback(
  target: TranscriptionTarget,
  key: string,
  input: TranscriptionInput,
): Promise<Attempt> {
  const base64 = Buffer.from(input.audio).toString('base64');
  const body = {
    model: target.modelId,
    messages: [
      {
        role: 'system',
        content: 'Voce e um motor de transcricao. O audio esta anexado nesta mensagem como input_audio. Transcreva literalmente em portugues e retorne apenas o texto falado. Nunca diga que nao recebeu arquivo, nunca peca upload e nunca responda como assistente.',
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Transcreva literalmente este audio em portugues.' },
          {
            type: 'input_audio',
            input_audio: { data: base64, format: audioFormat(input.mimeType) },
          },
        ],
      },
    ],
    max_tokens: 4096,
    temperature: 0,
  };

  let response: Response;
  try {
    response = await fetch(`${target.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: withTimeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    return {
      ok: false,
      retry: true,
      unsupported: false,
      error: `Falha de rede: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
    };
  }

  if (!response.ok) return classify(response.status, await response.text().catch(() => ''));
  const data = await readJson(response);
  const text = textFromChat(data);
  if (!text) return { ok: false, retry: false, unsupported: false, error: 'O provedor retornou uma transcricao vazia.' };
  if (isMissingAudioReply(text)) {
    return { ok: false, retry: false, unsupported: false, error: 'O provedor nao processou o audio enviado.' };
  }
  return { ok: true, text };
}

function friendlyError(raw: string): string {
  const value = raw.trim();
  if (!value) return 'Não foi possível transcrever o áudio.';
  if (/HTTP 404|HTTP 405/i.test(value)) return 'Este provedor não oferece transcrição de áudio.';
  if (/HTTP 422/i.test(value)) return 'Áudio rejeitado. Fale por mais de 0,5s e tente novamente.';
  if (/HTTP 401|HTTP 403/i.test(value)) return 'Chave de transcrição inválida.';
  if (/HTTP 429/i.test(value)) return 'Limite do provedor atingido. Tente novamente em instantes.';
  if (/Falha de rede/i.test(value)) return 'Sem conexão com o serviço de transcrição.';
  if (/HTTP \d{3}/i.test(value)) return 'O serviço de transcrição falhou. Tente novamente.';
  return value.replace(/HTTP \d+:[^\n]*/gi, 'Falha ao transcrever o áudio.').slice(0, 160);
}

export async function transcribeAudio(input: TranscriptionInput): Promise<TranscriptionResult> {
  if (input.audio.length === 0) {
    return { ok: false, text: '', error: 'O áudio gravado está vazio.' };
  }
  if (input.durationMs !== undefined && input.durationMs < MIN_DURATION_MS) {
    return { ok: false, text: '', error: 'Gravação muito curta. Fale por mais de 0,5s.' };
  }
  if (input.audio.length < MIN_AUDIO_BYTES) {
    return { ok: false, text: '', error: 'Áudio vazio ou silencioso. Verifique o microfone.' };
  }
  if (input.audio.length > MAX_AUDIO_BYTES) {
    return { ok: false, text: '', error: 'O áudio excede o limite de 25 MB.' };
  }

  const { targets, error: planError } = planTranscriptionTargets(input.activeModel, input.model);
  if (targets.length === 0) {
    return { ok: false, text: '', error: friendlyError(planError) };
  }

  let lastError = planError;
  let lastProvider = targets[0]?.provider ?? '';
  for (const target of targets) {
    lastProvider = target.provider;
    for (const key of target.keys) {
      const primary = await tryMultipart(target, key, input);
      if (primary.ok) return { ok: true, text: primary.text, provider: target.provider };
      lastError = primary.error;

      if (!primary.unsupported) {
        if (!primary.retry) break;
        continue;
      }

      const fallback = await tryChatFallback(target, key, input);
      if (fallback.ok) return { ok: true, text: fallback.text, provider: target.provider };
      lastError = fallback.error;
      if (!fallback.retry) break;
    }
  }

  return {
    ok: false,
    text: '',
    error: friendlyError(lastError || 'Falha ao transcrever o áudio.'),
    provider: lastProvider,
  };
}
