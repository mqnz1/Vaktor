// =============================================================
// Provedores customizados cadastrados pela TUI (/provider).
//
// As credenciais ficam fora do repositório, em ~/.vaktor/providers.json
// (ou VAKTOR_PROVIDERS_FILE), com permissão restrita. O arquivo nunca é
// logado e a chave não entra em mensagens enviadas ao modelo.
// =============================================================
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { ChatMessage, RouterResponse } from '../types/index.js';
import type { ThinkingOptions } from '../thinking/index.js';
import { anthropicContent } from '../vision/multimodal.js';
import type { ProviderId } from '../thinking/types.js';
import {
  PROVIDER_ORDER,
  isCustomProviderId,
  registerCustomProviderCatalog,
  unregisterCustomProviderCatalog,
  type CatalogModel,
} from './registry.js';
import { OpenAiCompatError, sendOpenAiCompatible } from './openaiCompat.js';
import { formatProviderHttpError, redactSecrets } from './extract.js';
import { decryptProviderSecret, encryptProviderSecret } from './secretCipher.js';
import { withTimeout, type ProviderCallOpts } from './http.js';

export type CustomProviderType = 'openai' | 'anthropic';

export interface CustomProviderConfig {
  id: `custom:${string}`;
  externalId?: number;
  name: string;
  baseUrl: string;
  chatApi?: string;
  type: CustomProviderType;
  apiKey: string;
  apiKeys: string[];
  headers: Record<string, string>;
  models: string[];
  createdAt: number;
  updatedAt: number;
}

export interface CustomProviderDraft {
  name: string;
  baseUrl: string;
  type: CustomProviderType;
  apiKey: string;
  apiKeys?: string[];
  headers?: Record<string, string>;
  chatApi?: string;
}

export interface CustomProviderValidation {
  ok: boolean;
  baseUrl: string;
  models: string[];
  error?: string;
}

interface StoredProviders {
  version: 1;
  providers: Array<Record<string, unknown>>;
}

const DEFAULT_INPUT_COST = 0.002;
const DEFAULT_OUTPUT_COST = 0.008;
const VALIDATION_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 120_000;

export function customProviderTypeLabel(type: CustomProviderType): string {
  return type === 'anthropic' ? 'Anthropic Messages' : 'OpenAI-compatible';
}

export function customProvidersFile(): string {
  const override = process.env['VAKTOR_PROVIDERS_FILE']?.trim();
  if (override) return override;
  return join(homedir(), '.vaktor', 'providers.json');
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

function normalizeType(raw: unknown): CustomProviderType {
  return raw === 'anthropic' ? 'anthropic' : 'openai';
}

function normalizeModels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const models: string[] = [];
  for (const item of raw) {
    const id = typeof item === 'string'
      ? item
      : typeof asRecord(item)['id'] === 'string'
        ? String(asRecord(item)['id'])
        : '';
    const clean = id.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    models.push(clean);
  }
  return models;
}

function normalizeHeaders(raw: unknown): Record<string, string> {
  const record = asRecord(raw);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(record)) {
    const cleanName = name.trim().slice(0, 100);
    if (!cleanName) continue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      const cleanValue = String(value).trim().slice(0, 500);
      if (cleanValue) headers[cleanName] = cleanValue;
    }
  }
  return headers;
}

function normalizeApiKeys(raw: unknown): string[] {
  const values = Array.isArray(raw) ? raw : [raw];
  const keys: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    for (const part of value.split(/[,;\r\n]+/)) {
      const key = part.trim();
      if (key && !keys.includes(key)) keys.push(key);
    }
  }
  return keys;
}

function providerApiKeysFromRecord(record: Record<string, unknown>): string[] {
  const keys: string[] = [];
  for (const candidate of [record['apiKey'], record['apiKeys'], record['key']]) {
    for (const key of normalizeApiKeys(candidate)) {
      if (!keys.includes(key)) keys.push(key);
    }
  }
  return keys;
}

function numericExternalId(raw: unknown): number | undefined {
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN;
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

function nextExternalId(used: ReadonlySet<number>): number {
  let candidate = 1;
  while (used.has(candidate)) candidate += 1;
  return candidate;
}

function deriveBaseUrl(providerApi: string, chatApi: string): string {
  const api = normalizeBaseUrl(providerApi);
  if (api) return api;
  return normalizeBaseUrl(chatApi.replace(/\/(chat\/completions|responses)\/?$/i, ''));
}

function parseConfig(
  raw: unknown,
  usedExternalIds: Set<number>,
  usedInternalIds: Set<string>,
): CustomProviderConfig | null {
  const value = asRecord(raw);
  const name = typeof value['name'] === 'string' ? value['name'].trim() : '';
  const providerApi = typeof value['providerApi'] === 'string' ? value['providerApi'] : '';
  const baseUrlRaw = typeof value['baseUrl'] === 'string' ? value['baseUrl'] : providerApi;
  const chatApi = typeof value['chatApi'] === 'string' ? value['chatApi'].trim() : '';
  const baseUrl = deriveBaseUrl(baseUrlRaw, chatApi);
  const apiKeys = providerApiKeysFromRecord(value)
    .map(key => decryptProviderSecret(key));
  const apiKey = apiKeys[0] ?? '';
  if (!name || !baseUrl || !apiKey) return null;

  const explicitExternalId = numericExternalId(value['id']);
  let externalId = explicitExternalId;
  if (externalId === undefined || usedExternalIds.has(externalId)) {
    externalId = nextExternalId(usedExternalIds);
  }
  usedExternalIds.add(externalId);

  const storedInternalId = typeof value['_vaktorId'] === 'string' && isCustomProviderId(value['_vaktorId'])
    ? value['_vaktorId']
    : typeof value['id'] === 'string' && isCustomProviderId(value['id'])
      ? value['id']
      : undefined;
  let internalId: `custom:${string}` = (storedInternalId ?? `custom:p${externalId}`) as `custom:${string}`;
  if (usedInternalIds.has(internalId)) {
    internalId = `custom:p${externalId}` as `custom:${string}`;
    let suffix = 2;
    while (usedInternalIds.has(internalId)) {
      internalId = `custom:p${externalId}-${suffix}` as `custom:${string}`;
      suffix += 1;
    }
  }
  usedInternalIds.add(internalId);

  const createdAt = Number(value['createdAt']) || Date.now();
  return {
    id: internalId,
    externalId,
    name,
    baseUrl,
    ...(chatApi ? { chatApi } : {}),
    type: normalizeType(value['type']),
    apiKey,
    apiKeys,
    headers: normalizeHeaders(value['headers']),
    models: normalizeModels(value['models']),
    createdAt,
    updatedAt: Number(value['updatedAt']) || createdAt,
  };
}

export function readCustomProvidersFile(): { providers: CustomProviderConfig[]; error?: string } {
  const file = customProvidersFile();
  if (!existsSync(file)) return { providers: [] };
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return { providers: [], error: 'Não foi possível ler o providers.json.' };
  }
  if (!raw.trim()) return { providers: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { providers: [], error: 'providers.json inválido: corrija o JSON e salve novamente.' };
  }
  const candidate: unknown = Array.isArray(parsed) ? parsed : asRecord(parsed)['providers'];
  const list: unknown[] | null = Array.isArray(candidate) ? candidate : null;
  if (!list) {
    return { providers: [], error: 'providers.json inválido: esperado um array ou objeto com providers.' };
  }
  const usedExternalIds = new Set<number>();
  const usedInternalIds = new Set<string>();
  const providers = list
    .map(item => parseConfig(item, usedExternalIds, usedInternalIds))
    .filter((provider): provider is CustomProviderConfig => provider !== null);
  return { providers };
}

export function loadCustomProviders(): CustomProviderConfig[] {
  return readCustomProvidersFile().providers;
}

export function ensureCustomProvidersTemplate(): string {
  const file = customProvidersFile();
  ensurePrivateDir(file);
  let needsTemplate = false;
  try {
    needsTemplate = !existsSync(file) || statSync(file).size === 0 || readFileSync(file, 'utf8').trim().length === 0;
  } catch {
    needsTemplate = true;
  }
  if (needsTemplate) {
    const payload = {
      providers: [
        {
          id: 1,
          name: 'Echo Free',
          providerApi: 'https://echo.router.merit.systems',
          chatApi: 'https://echo.router.merit.systems/chat/completions',
          apiKey: '',
          headers: {},
        },
      ],
    };
    writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(file, 0o600);
    } catch {
      // Melhor esforço em sistemas sem chmod POSIX.
    }
  }
  return file;
}

function ensurePrivateDir(file: string): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Windows não aplica permissões POSIX; o arquivo continua fora do repo.
  }
}

function saveCustomProviders(providers: CustomProviderConfig[]): void {
  const file = customProvidersFile();
  ensurePrivateDir(file);
  const usedExternalIds = new Set<number>();
  const storedProviders = providers.map(provider => {
    let externalId = provider.externalId;
    if (externalId === undefined || usedExternalIds.has(externalId)) {
      externalId = nextExternalId(usedExternalIds);
    }
    usedExternalIds.add(externalId);
    const apiKeys = provider.apiKeys.length > 0 ? provider.apiKeys : [provider.apiKey].filter(Boolean);
    const storedKeys = apiKeys.map(key => encryptProviderSecret(key));
    return {
      id: externalId,
      _vaktorId: provider.id,
      name: provider.name,
      providerApi: provider.baseUrl,
      baseUrl: provider.baseUrl,
      ...(provider.chatApi ? { chatApi: provider.chatApi } : {}),
      apiKey: storedKeys.length > 1 ? storedKeys : storedKeys[0] ?? '',
      headers: provider.headers ?? {},
      type: provider.type,
      models: provider.models,
      createdAt: provider.createdAt,
      updatedAt: provider.updatedAt,
    };
  });
  const payload: StoredProviders = { version: 1, providers: storedProviders };
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  renameSync(temp, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    // Melhor esforço em sistemas sem chmod POSIX.
  }
}

function customCatalog(provider: CustomProviderConfig): CatalogModel[] {
  return provider.models.map(id => ({
    id,
    name: id,
    costPer1kTokensInput: DEFAULT_INPUT_COST,
    costPer1kTokensOutput: DEFAULT_OUTPUT_COST,
    tier: 'standard',
    description: `Modelo de ${provider.name}`,
  }));
}

/** Mantém o catálogo em memória em sincronia com o arquivo local. */
export function syncCustomProviderRegistry(): CustomProviderConfig[] {
  for (const id of [...PROVIDER_ORDER]) {
    if (isCustomProviderId(id)) unregisterCustomProviderCatalog(id);
  }
  const providers = loadCustomProviders();
  for (const provider of providers) {
    registerCustomProviderCatalog(provider.id, provider.name, customCatalog(provider));
  }
  return providers;
}

export function getCustomProvider(provider: ProviderId): CustomProviderConfig | undefined {
  if (!isCustomProviderId(provider)) return undefined;
  return loadCustomProviders().find(item => item.id === provider);
}

export function hasCustomProviderCredential(provider: ProviderId): boolean {
  return Boolean(getCustomProvider(provider)?.apiKey);
}

function makeProviderId(name: string, existing: readonly CustomProviderConfig[]): `custom:${string}` {
  const slug = name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'provider';
  let id = `custom:${slug}` as const;
  let suffix = 2;
  while (existing.some(item => item.id === id)) {
    id = `custom:${slug}-${suffix}` as const;
    suffix += 1;
  }
  return id;
}

export function saveCustomProvider(
  draft: CustomProviderDraft,
  validation: Pick<CustomProviderValidation, 'baseUrl' | 'models'>,
  existingId?: `custom:${string}`,
): CustomProviderConfig {
  const name = draft.name.trim();
  const baseUrl = normalizeBaseUrl(validation.baseUrl);
  const apiKeys = normalizeApiKeys(draft.apiKeys ?? draft.apiKey);
  const apiKey = apiKeys[0] ?? draft.apiKey.trim();
  const models = normalizeModels(validation.models);
  if (!name) throw new Error('Informe o nome do provider');
  if (!baseUrl) throw new Error('Informe a API Base URL');
  if (!apiKey) throw new Error('Informe a API Key');
  if (models.length === 0) throw new Error('Nenhum modelo encontrado no provider');

  const providers = loadCustomProviders();
  const now = Date.now();
  const existing = existingId ? providers.find(item => item.id === existingId) : undefined;
  const id = existing?.id ?? makeProviderId(name, providers);
  const config: CustomProviderConfig = {
    id,
    ...(existing?.externalId !== undefined ? { externalId: existing.externalId } : {}),
    name,
    baseUrl,
    ...(draft.chatApi?.trim() ? { chatApi: draft.chatApi.trim() } : existing?.chatApi ? { chatApi: existing.chatApi } : {}),
    type: draft.type,
    apiKey,
    apiKeys,
    headers: draft.headers ? normalizeHeaders(draft.headers) : existing?.headers ?? {},
    models,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  const next = existing
    ? providers.map(item => (item.id === id ? config : item))
    : [...providers, config];
  saveCustomProviders(next);
  syncCustomProviderRegistry();
  return config;
}

export function deleteCustomProvider(id: `custom:${string}`): void {
  const providers = loadCustomProviders().filter(item => item.id !== id);
  saveCustomProviders(providers);
  syncCustomProviderRegistry();
}

function findCustomProviderByRef(
  providers: readonly CustomProviderConfig[],
  ref: string,
): CustomProviderConfig | undefined {
  return providers.find(item => item.id === ref)
    ?? providers.find(item => item.externalId !== undefined && String(item.externalId) === ref);
}

/**
 * Atualiza somente a apiKey do provedor (ref = id `custom:...` ou id
 * externo numérico do providers.json). Preserva todos os demais campos
 * e grava pelo caminho atômico de saveCustomProviders (temp + rename).
 */
export function updateCustomProviderApiKey(ref: string, apiKey: string): CustomProviderConfig {
  const key = apiKey.trim();
  if (!key || /\s/.test(key) || key.length < 8) {
    throw new Error('Chave inválida: informe a nova API key do provedor.');
  }
  const providers = loadCustomProviders();
  const existing = findCustomProviderByRef(providers, ref);
  if (!existing) throw new Error('Provedor personalizado não encontrado.');
  const updated: CustomProviderConfig = {
    ...existing,
    apiKey: key,
    apiKeys: [key],
    updatedAt: Date.now(),
  };
  saveCustomProviders(providers.map(item => (item.id === existing.id ? updated : item)));
  syncCustomProviderRegistry();
  clearCustomProviderPoolCooldowns(existing.id);
  return updated;
}

/**
 * Salva o pool de chaves do provedor (uma por item): limpa vazias/duplicatas,
 * sincroniza `apiKey` com a primeira chave (compatibilidade legada) e
 * preserva todos os demais campos pela gravação atômica existente.
 */
export function updateCustomProviderPool(ref: string, apiKeys: string[]): CustomProviderConfig {
  const cleaned: string[] = [];
  for (const raw of apiKeys) {
    const key = typeof raw === 'string' ? raw.trim() : '';
    if (!key || cleaned.includes(key)) continue;
    if (/\s/.test(key) || key.length < 8) {
      throw new Error('Pool contém chave inválida: cada chave precisa ter ao menos 8 caracteres, sem espaços.');
    }
    cleaned.push(key);
  }
  if (cleaned.length === 0) {
    throw new Error('Informe ao menos uma chave no pool.');
  }
  const providers = loadCustomProviders();
  const existing = findCustomProviderByRef(providers, ref);
  if (!existing) throw new Error('Provedor personalizado não encontrado.');
  const updated: CustomProviderConfig = {
    ...existing,
    apiKey: cleaned[0]!,
    apiKeys: cleaned,
    updatedAt: Date.now(),
  };
  saveCustomProviders(providers.map(item => (item.id === existing.id ? updated : item)));
  syncCustomProviderRegistry();
  clearCustomProviderPoolCooldowns(existing.id);
  return updated;
}

export interface CustomProviderPoolTestResult {
  validIndexes: number[];
  invalid: Array<{ index: number; status: number }>;
}

export interface CustomProviderPoolTestOptions {
  /** Modelo de chat para testar crédito real (1 token por chave). */
  model?: string;
  /** Endpoint de chat; padrão: baseUrl/chat/completions. */
  chatUrl?: string;
}

async function runPoolKeyTest(
  keys: readonly string[],
  request: (key: string) => Promise<Response>,
): Promise<CustomProviderPoolTestResult> {
  const statuses = new Array<number>(keys.length).fill(0);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= keys.length) return;
      try {
        const response = await request(keys[index]!);
        statuses[index] = response.status;
        await response.body?.cancel().catch(() => undefined);
      } catch {
        statuses[index] = 0;
      }
    }
  };
  const workers = Array.from({ length: Math.min(5, keys.length) }, () => worker());
  await Promise.all(workers);
  const validIndexes: number[] = [];
  const invalid: Array<{ index: number; status: number }> = [];
  statuses.forEach((status, index) => {
    if (status === 200) validIndexes.push(index);
    else invalid.push({ index, status });
  });
  return { validIndexes, invalid };
}

/**
 * Valida cada chave do pool com `GET /models` (sem gastar créditos de chat),
 * concorrência 5 e timeout de 5s por chave. Quando `options.model` é informado,
 * faz um chat mínimo (`max_tokens: 1`) para detectar chaves sem crédito (402)
 * além de auth inválida. O retorno usa apenas índices e status HTTP — nenhuma
 * chave é incluída no resultado.
 */
export async function testCustomProviderPoolKeys(
  baseUrl: string,
  keys: readonly string[],
  options: CustomProviderPoolTestOptions = {},
): Promise<CustomProviderPoolTestResult> {
  const root = baseUrl.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  const model = options.model?.trim();
  if (model) {
    const chatUrl = options.chatUrl?.trim() || `${root}/chat/completions`;
    return runPoolKeyTest(keys, key => fetch(chatUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
      }),
      signal: AbortSignal.timeout(8_000),
    }));
  }
  const url = `${root}/models`;
  return runPoolKeyTest(keys, key => fetch(url, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(5_000),
  }));
}

export type ProviderModelTestStatus = 'ok' | 'error' | 'timeout' | 'canceled';
export type ProviderModelTestReason =
  | 'ok'
  | 'auth'
  | 'unavailable'
  | 'rate_limit'
  | 'timeout'
  | 'canceled'
  | 'error';

export interface ProviderModelTestResult {
  model: string;
  status: ProviderModelTestStatus;
  reason?: ProviderModelTestReason;
  detail?: string;
}

export interface ProviderModelTestProgress extends ProviderModelTestResult {
  providerId: string;
  index: number;
  total: number;
}

export interface ProviderModelTestOptions {
  /** Tempo máximo por modelo (5s a 120s). Padrão: 20s. */
  timeoutMs?: number;
  /** Cancelamento externo (fechar a UI, Ctrl+C). */
  signal?: AbortSignal;
  /** Progresso por modelo, sem chaves ou segredos. */
  onProgress?: (progress: ProviderModelTestProgress) => void;
  /** Mantém no providers.json apenas os modelos aprovados (com backup). */
  apply?: boolean;
}

export interface ProviderModelTestOutcome {
  provider: CustomProviderConfig;
  results: ProviderModelTestResult[];
  working: string[];
  failed: string[];
  canceled: boolean;
  backupPath?: string;
}

const MIN_MODEL_TEST_TIMEOUT_MS = 5_000;
const MAX_MODEL_TEST_TIMEOUT_MS = 120_000;
const DEFAULT_MODEL_TEST_TIMEOUT_MS = 20_000;
const MAX_PROVIDER_BACKUPS = 10;

function classifyModelTestError(
  error: unknown,
): { status: ProviderModelTestStatus; reason: ProviderModelTestReason; detail: string } {
  const detail = redactSecrets(error instanceof Error ? error.message : String(error))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
  const name = error instanceof Error ? error.name : '';
  if (name === 'TimeoutError' || /timeout|timed out|tempo esgotado/i.test(detail)) {
    return { status: 'timeout', reason: 'timeout', detail: detail || 'tempo esgotado' };
  }
  if (name === 'AbortError' || /abort/i.test(detail)) {
    return { status: 'canceled', reason: 'canceled', detail: detail || 'cancelado' };
  }
  const statuses: number[] = [];
  if (error instanceof OpenAiCompatError && error.status !== undefined) statuses.push(error.status);
  for (const match of detail.matchAll(/HTTP\s+(\d{3})/gi)) statuses.push(Number(match[1]));
  const hasStatus = (...codes: number[]): boolean => statuses.some(status => codes.includes(status));
  if (hasStatus(401, 403)) {
    return { status: 'error', reason: 'auth', detail: detail || 'falha de autenticação' };
  }
  if (hasStatus(429)) {
    return { status: 'error', reason: 'rate_limit', detail: detail || 'limite de requisições atingido' };
  }
  if (
    hasStatus(404)
    || (hasStatus(400, 422) && /model|modelo/i.test(detail))
    || /model[^.:]{0,60}(not found|does not exist|unavailable|unsupported|not supported)|modelo[^.:]{0,60}(não encontrado|indisponível|inexistente)|unknown model|no such model/i.test(detail)
  ) {
    return { status: 'error', reason: 'unavailable', detail: detail || 'modelo indisponível' };
  }
  return { status: 'error', reason: 'error', detail: detail || 'falha no provedor' };
}

function rawEntryMatchesRef(entry: unknown, ref: string): boolean {
  const record = asRecord(entry);
  const storedId = typeof record['_vaktorId'] === 'string' ? record['_vaktorId'].trim() : '';
  if (storedId && storedId === ref) return true;
  const rawId = record['id'];
  if (typeof rawId === 'string' || typeof rawId === 'number') {
    const idText = String(rawId).trim();
    if (!idText) return false;
    if (idText === ref) return true;
    const match = /^custom:p(\d+)(?:-\d+)?$/.exec(ref);
    if (match && idText === match[1]) return true;
  }
  return false;
}

/**
 * Lê o providers.json real e devolve apenas o provedor cadastrado nele, com
 * baseUrl/providerApi e apiKey preenchidas. Nunca usa outra fonte de chave.
 */
export function resolveCustomProviderForModelTest(ref: string): CustomProviderConfig {
  const cleanRef = ref.trim();
  if (!cleanRef) throw new Error('Informe um provedor cadastrado no providers.json.');
  const file = customProvidersFile();
  if (!existsSync(file)) {
    throw new Error('providers.json não encontrado. Cadastre o provedor antes de testar.');
  }
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    throw new Error('Não foi possível ler o providers.json.');
  }
  if (!raw.trim()) throw new Error('providers.json está vazio. Cadastre o provedor antes de testar.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('providers.json inválido: corrija o JSON e salve novamente.');
  }
  const entries = Array.isArray(parsed) ? parsed : asRecord(parsed)['providers'];
  if (!Array.isArray(entries)) {
    throw new Error('providers.json inválido: esperado um array ou objeto com providers.');
  }
  const rawEntry = entries.find(entry => rawEntryMatchesRef(entry, cleanRef));
  if (!rawEntry) {
    throw new Error('Provedor não encontrado no providers.json. Cadastre o provedor antes de testar.');
  }
  const record = asRecord(rawEntry);
  const providerApi = typeof record['providerApi'] === 'string' ? record['providerApi'].trim() : '';
  const baseUrl = typeof record['baseUrl'] === 'string' ? record['baseUrl'].trim() : '';
  if (!providerApi && !baseUrl) {
    throw new Error('Provedor sem baseUrl/providerApi preenchido no providers.json.');
  }
  const rawKeys = providerApiKeysFromRecord(record);
  if (rawKeys.length === 0) {
    throw new Error('Provedor sem apiKey preenchida no providers.json. Adicione uma chave antes de testar.');
  }
  const providers = loadCustomProviders();
  const provider = findCustomProviderByRef(providers, cleanRef)
    ?? (typeof record['_vaktorId'] === 'string' ? findCustomProviderByRef(providers, record['_vaktorId']) : undefined)
    ?? (record['id'] !== undefined ? findCustomProviderByRef(providers, String(record['id'])) : undefined);
  if (!provider) {
    throw new Error('Provedor inválido no providers.json: confira nome, baseUrl/providerApi e apiKey.');
  }
  if (provider.apiKeys.length === 0 && !provider.apiKey) {
    throw new Error('Provedor sem apiKey válida no providers.json.');
  }
  return provider;
}

/**
 * Testa cada modelo configurado no provedor cadastrado, via `/chat/completions`,
 * usando exclusivamente a apiKey/headers/rotação daquele provedor no
 * providers.json. Respeita timeout, cancelamento e nunca expõe chaves.
 */
export async function testCustomProviderModels(
  ref: string,
  options: ProviderModelTestOptions = {},
): Promise<ProviderModelTestOutcome> {
  const provider = resolveCustomProviderForModelTest(ref);
  const models = normalizeModels(provider.models);
  if (models.length === 0) throw new Error('Nenhum modelo configurado em models para este provedor.');
  const chatApi = provider.chatApi && /\/chat\/completions\/?$/i.test(provider.chatApi)
    ? provider.chatApi
    : `${provider.baseUrl}/chat/completions`;
  const probeProvider: CustomProviderConfig = {
    ...provider,
    type: 'openai',
    chatApi,
  };
  const timeoutMs = Math.max(
    MIN_MODEL_TEST_TIMEOUT_MS,
    Math.min(MAX_MODEL_TEST_TIMEOUT_MS, Math.round(options.timeoutMs ?? DEFAULT_MODEL_TEST_TIMEOUT_MS)),
  );

  const results: ProviderModelTestResult[] = [];
  const working: string[] = [];
  const failed: string[] = [];
  let canceled = false;

  for (let index = 0; index < models.length; index += 1) {
    if (options.signal?.aborted) {
      canceled = true;
      break;
    }
    const model = models[index]!;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? withTimeout(timeoutMs, options.signal) : timeoutSignal;
    let result: ProviderModelTestResult;
    try {
      const response = await sendToCustomProvider(
        [{ role: 'user', content: 'Responda apenas OK.', timestamp: Date.now() }],
        model,
        8,
        undefined,
        0,
        { signal },
        probeProvider,
      );
      result = typeof response.text === 'string'
        ? { model, status: 'ok', reason: 'ok' }
        : { model, status: 'error', reason: 'error', detail: 'payload inválido' };
    } catch (error) {
      if (options.signal?.aborted) {
        canceled = true;
        break;
      }
      const classified = classifyModelTestError(error);
      if (timeoutSignal.aborted) {
        classified.status = 'timeout';
        classified.reason = 'timeout';
      }
      result = {
        model,
        status: classified.status,
        reason: classified.reason,
        ...(classified.detail ? { detail: classified.detail } : {}),
      };
    }
    results.push(result);
    if (result.status === 'ok') working.push(model);
    else failed.push(model);
    options.onProgress?.({
      providerId: provider.id,
      index: index + 1,
      total: models.length,
      ...result,
    });
  }

  let backupPath: string | undefined;
  if (options.apply && working.length > 0 && !canceled) {
    backupPath = updateCustomProviderModels(provider.id, working).backupPath;
  }

  return {
    provider,
    results,
    working,
    failed,
    canceled,
    ...(backupPath ? { backupPath } : {}),
  };
}

export interface ProviderModelsUpdateResult {
  provider: CustomProviderConfig;
  models: string[];
  backupPath: string;
}

/** Lista os backups locais do providers.json (mais recente primeiro). */
export function listCustomProviderBackups(): Array<{ name: string; path: string; createdAt: number }> {
  const file = customProvidersFile();
  const dir = dirname(file);
  const prefix = `${basename(file)}.bak-`;
  try {
    return readdirSync(dir)
      .filter(name => name.startsWith(prefix))
      .map(name => {
        const path = join(dir, name);
        let createdAt = Number(name.slice(prefix.length)) || 0;
        try {
          createdAt = statSync(path).mtimeMs;
        } catch {
          // mantém o timestamp do nome
        }
        return { name, path, createdAt };
      })
      .sort((a, b) => b.createdAt - a.createdAt);
  } catch {
    return [];
  }
}

function backupProvidersFile(file: string): string {
  const backupPath = `${file}.bak-${Date.now()}`;
  copyFileSync(file, backupPath);
  try {
    chmodSync(backupPath, 0o600);
  } catch {
    // melhor esforço em sistemas sem chmod POSIX
  }
  for (const old of listCustomProviderBackups().slice(MAX_PROVIDER_BACKUPS)) {
    try {
      unlinkSync(old.path);
    } catch {
      // backup antigo pode estar em uso; mantém
    }
  }
  return backupPath;
}

function writeProvidersDocument(file: string, document: unknown): void {
  const temp = `${file}.${process.pid}.${Date.now()}.models.tmp`;
  writeFileSync(temp, `${JSON.stringify(document, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(temp, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    // melhor esforço em sistemas sem chmod POSIX
  }
}

/**
 * Atualiza somente `models` do provedor no providers.json bruto: a estrutura
 * original (array/objeto, campos extras e entradas de outros provedores) é
 * preservada e um backup é criado antes da gravação atômica.
 */
export function updateCustomProviderModels(
  ref: string,
  models: readonly string[],
): ProviderModelsUpdateResult {
  const provider = findCustomProviderByRef(loadCustomProviders(), ref);
  if (!provider) throw new Error('Provedor personalizado não encontrado.');
  const normalized = normalizeModels([...models]);
  const file = customProvidersFile();
  const raw = readFileSync(file, 'utf8');
  const parsed = JSON.parse(raw) as unknown;
  const entries = Array.isArray(parsed) ? parsed : asRecord(parsed)['providers'];
  if (!Array.isArray(entries)) {
    throw new Error('providers.json inválido: esperado um array ou objeto com providers.');
  }
  const entry = entries
    .map(item => asRecord(item))
    .find(item => rawEntryMatchesRef(item, provider.id)
      || (provider.externalId !== undefined && String(item['id']) === String(provider.externalId)));
  if (!entry) throw new Error('Provedor não encontrado no providers.json.');
  entry['models'] = normalized;

  const backupPath = backupProvidersFile(file);
  writeProvidersDocument(file, parsed);
  syncCustomProviderRegistry();
  clearCustomProviderPoolCooldowns(provider.id);
  const updated = findCustomProviderByRef(loadCustomProviders(), provider.id) ?? provider;
  return { provider: updated, models: normalized, backupPath };
}

/** Restaura um backup do providers.json (o mais recente quando `name` é omitido). */
export function restoreCustomProviderBackup(name?: string): { path: string; backup: string } {
  const backups = listCustomProviderBackups();
  const chosen = name?.trim() ? backups.find(backup => backup.name === name.trim()) : backups[0];
  if (!chosen) throw new Error('Nenhum backup do providers.json encontrado.');
  const file = customProvidersFile();
  const temp = `${file}.${process.pid}.${Date.now()}.restore.tmp`;
  copyFileSync(chosen.path, temp);
  renameSync(temp, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    // melhor esforço em sistemas sem chmod POSIX
  }
  syncCustomProviderRegistry();
  return { path: file, backup: chosen.path };
}

/** Remove o provedor pela ref (id `custom:...` ou id externo numérico). */
export function deleteCustomProviderByRef(ref: string): boolean {
  const providers = loadCustomProviders();
  const existing = findCustomProviderByRef(providers, ref);
  if (!existing) return false;
  saveCustomProviders(providers.filter(item => item.id !== existing.id));
  syncCustomProviderRegistry();
  return true;
}

async function fetchModelIds(
  url: string,
  headers: Record<string, string>,
): Promise<{ ok: boolean; status: number; models: string[] }> {
  const response = await fetch(url, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(VALIDATION_TIMEOUT_MS),
  });
  if (!response.ok) {
    return { ok: false, status: response.status, models: [] };
  }
  const data = await response.json().catch(() => ({}));
  const record = asRecord(data);
  const list = Array.isArray(record['data'])
    ? record['data']
    : Array.isArray(data)
      ? data
      : [];
  return { ok: true, status: response.status, models: normalizeModels(list) };
}

/**
 * Descobre a base correta e os modelos usando a própria credencial.
 * A chave só aparece no header; nunca é incluída na mensagem de erro.
 */
export async function validateCustomProvider(
  draft: CustomProviderDraft,
): Promise<CustomProviderValidation> {
  const base = normalizeBaseUrl(draft.baseUrl || deriveBaseUrl('', draft.chatApi ?? ''));
  const apiKeys = normalizeApiKeys(draft.apiKeys ?? draft.apiKey);
  const customHeaders = normalizeHeaders(draft.headers);
  if (!base) return { ok: false, baseUrl: base, models: [], error: 'Informe a API Base URL' };
  if (apiKeys.length === 0) return { ok: false, baseUrl: base, models: [], error: 'Informe a API Key' };

  if (draft.type === 'anthropic') {
    const normalized = /\/v1$/i.test(base) ? base : `${base}/v1`;
    let lastStatus = 0;
    for (const key of apiKeys) {
      try {
        const result = await fetchModelIds(`${normalized}/models`, {
          ...customHeaders,
          'x-api-key': key,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        });
        if (result.ok && result.models.length > 0) {
          return { ok: true, baseUrl: normalized, models: result.models };
        }
        lastStatus = result.status || lastStatus;
        if (result.status === 401 || result.status === 403) continue;
      } catch (error) {
        return {
          ok: false,
          baseUrl: normalized,
          models: [],
          error: redactSecrets(error instanceof Error ? error.message : String(error)),
        };
      }
    }
    return {
      ok: false,
      baseUrl: normalized,
      models: [],
      error: lastStatus === 401 || lastStatus === 403
        ? 'API Key recusada pelo provider'
        : lastStatus > 0
          ? `Provider respondeu HTTP ${lastStatus} ao listar modelos`
          : 'Provider não retornou modelos',
    };
  }

  const candidates = /\/v\d+$/i.test(base) ? [base] : [base, `${base}/v1`];
  let lastStatus = 0;
  for (const candidate of candidates) {
    for (const key of apiKeys) {
      try {
        const result = await fetchModelIds(`${candidate}/models`, {
          ...customHeaders,
          Authorization: `Bearer ${key}`,
          'content-type': 'application/json',
        });
        if (result.ok && result.models.length > 0) {
          return { ok: true, baseUrl: candidate, models: result.models };
        }
        lastStatus = result.status || lastStatus;
        if (result.status === 401 || result.status === 403) continue;
      } catch (error) {
        return {
          ok: false,
          baseUrl: candidate,
          models: [],
          error: redactSecrets(error instanceof Error ? error.message : String(error)),
        };
      }
    }
    if (lastStatus === 401 || lastStatus === 403) break;
  }
  return {
    ok: false,
    baseUrl: base,
    models: [],
    error: lastStatus > 0
      ? `Provider respondeu HTTP ${lastStatus} ao listar modelos`
      : 'Provider não retornou modelos',
  };
}

function modelUrlCandidates(provider: CustomProviderConfig): string[] {
  const urls = new Set<string>();
  if (provider.chatApi) {
    try {
      const url = new URL(provider.chatApi);
      const basePath = url.pathname.replace(/\/(chat\/completions|responses)\/?$/i, '');
      urls.add(`${url.origin}${basePath}/models`);
    } catch {
      // chatApi inválida; cai para a base configurada.
    }
  }
  urls.add(`${provider.baseUrl.replace(/\/+$/, '')}/models`);
  if (provider.type === 'anthropic' && !/\/v1$/i.test(provider.baseUrl)) {
    urls.add(`${provider.baseUrl.replace(/\/+$/, '')}/v1/models`);
  }
  return [...urls];
}

async function fetchProviderModelIds(provider: CustomProviderConfig): Promise<string[]> {
  const keys = provider.apiKeys.length > 0 ? provider.apiKeys : [provider.apiKey].filter(Boolean);
  for (const url of modelUrlCandidates(provider)) {
    for (const key of keys) {
      const headers: Record<string, string> = {
        ...provider.headers,
        'content-type': 'application/json',
      };
      if (provider.type === 'anthropic') {
        headers['x-api-key'] = key;
        headers['anthropic-version'] = '2023-06-01';
      } else {
        headers.Authorization = `Bearer ${key}`;
      }
      try {
        const result = await fetchModelIds(url, headers);
        if (result.ok && result.models.length > 0) return result.models;
      } catch {
        // Tenta a próxima URL/chave; o caller mantém a lista anterior se todas falharem.
      }
    }
  }
  return [];
}

export async function refreshCustomProviderModels(
  options: { force?: boolean } = {},
): Promise<{ changed: boolean; providers: CustomProviderConfig[] }> {
  const providers = loadCustomProviders();
  if (providers.length === 0) return { changed: false, providers };
  let changed = false;
  const next: CustomProviderConfig[] = [];
  for (const provider of providers) {
    if (!options.force && provider.models.length > 0) {
      next.push(provider);
      continue;
    }
    const models = await fetchProviderModelIds(provider);
    if (models.length > 0 && models.join('\n') !== provider.models.join('\n')) {
      changed = true;
      next.push({ ...provider, models, updatedAt: Date.now() });
    } else {
      next.push(provider);
    }
  }
  if (changed) {
    saveCustomProviders(next);
    syncCustomProviderRegistry();
  }
  return { changed, providers: changed ? loadCustomProviders() : providers };
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

async function readAnthropicStream(
  response: Response,
  onToken: ((chunk: string) => void) | undefined,
): Promise<{ text: string; inputTokens: number; outputTokens: number }> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Streaming sem corpo (body ausente)');
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let inputTokens = 0;
  let outputTokens = 0;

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
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const event = asRecord(JSON.parse(payload));
        if (event['type'] === 'content_block_delta') {
          const delta = asRecord(event['delta']);
          if (delta['type'] === 'text_delta' && typeof delta['text'] === 'string') {
            text += delta['text'];
            onToken?.(delta['text']);
          }
        }
        const usage = asRecord(event['usage']);
        if (event['type'] === 'message_start') {
          const message = asRecord(event['message']);
          const startUsage = asRecord(message['usage']);
          inputTokens = Number(startUsage['input_tokens']) || inputTokens;
        }
        if (event['type'] === 'message_delta') {
          outputTokens = Number(usage['output_tokens']) || outputTokens;
        }
      } catch {
        // Fragmento incompleto: continua no próximo read.
      }
    }
    if (finished) break;
  }
  return { text, inputTokens, outputTokens };
}

async function sendToAnthropic(
  messages: ChatMessage[],
  modelId: string,
  maxTokens: number,
  provider: CustomProviderConfig,
  temperature: number | undefined,
  opts: ProviderCallOpts | undefined,
): Promise<RouterResponse> {
  const systemPrompt = messages
    .filter(message => message.role === 'system')
    .map(message => message.content)
    .join('\n\n');
  const conversation = messages
    .filter(message => message.role === 'user' || message.role === 'assistant')
    .map(message => ({ role: message.role, content: anthropicContent(message) }));
  const wantsStream = typeof opts?.onToken === 'function';
  const body: Record<string, unknown> = {
    model: modelId,
    max_tokens: maxTokens,
    messages: conversation,
    ...(systemPrompt ? { system: systemPrompt } : {}),
    ...(typeof temperature === 'number' ? { temperature } : {}),
    ...(wantsStream ? { stream: true } : {}),
  };

  try {
    const response = await fetch(`${provider.baseUrl}/messages`, {
      method: 'POST',
      headers: {
        ...provider.headers,
        'content-type': 'application/json',
        'x-api-key': provider.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
      signal: withTimeout(REQUEST_TIMEOUT_MS, opts?.signal),
    });
    if (!response.ok) {
      const error = await response.text().catch(() => '');
      throw new Error(formatProviderHttpError(provider.name, response.status, error));
    }

    let text = '';
    let inputTokens = 0;
    let outputTokens = 0;
    if (wantsStream) {
      const streamed = await readAnthropicStream(response, opts?.onToken);
      text = streamed.text;
      inputTokens = streamed.inputTokens;
      outputTokens = streamed.outputTokens;
    } else {
      const data = asRecord(await response.json());
      const content = Array.isArray(data['content']) ? data['content'] : [];
      text = content
        .map(block => {
          const item = asRecord(block);
          return item['type'] === 'text' && typeof item['text'] === 'string' ? item['text'] : '';
        })
        .join('');
      const usage = asRecord(data['usage']);
      inputTokens = Number(usage['input_tokens']) || 0;
      outputTokens = Number(usage['output_tokens']) || 0;
    }

    const finalInput = inputTokens || estimateTokens(systemPrompt + JSON.stringify(conversation));
    const finalOutput = outputTokens || estimateTokens(text);
    return {
      text,
      model: modelId,
      inputTokens: finalInput,
      outputTokens: finalOutput,
      fromCache: false,
      estimatedCostUsd: 0,
    };
  } catch (error) {
    throw new Error(
      `Failed to send to ${provider.name}: ${redactSecrets(
        error instanceof Error ? error.message : String(error),
      )}`,
    );
  }
}

const customPoolRotation = new Map<string, number>();
const customKeyCooldowns = new Map<string, number>();
const POOL_SWEEP_MAX_KEYS = 8;
const POOL_SWEEP_BUDGET_MS = 20_000;

function cooldownMapKey(providerId: string, apiKey: string): string {
  return `${providerId}\u0000${apiKey}`;
}

function applyKeyCooldown(
  providerId: string,
  apiKey: string,
  status: number | undefined,
  retryAfterMs: number | undefined,
): void {
  let durationMs = 0;
  if (status === 401 || status === 403) durationMs = 30 * 60_000;
  else if (status === 402) durationMs = 15 * 60_000;
  else if (status === 429) durationMs = Math.max(60_000, retryAfterMs ?? 0);
  if (durationMs > 0) {
    customKeyCooldowns.set(cooldownMapKey(providerId, apiKey), Date.now() + durationMs);
  }
}

/** Limpa o cooldown das chaves do provedor (chamado ao salvar pool/chave). */
export function clearCustomProviderPoolCooldowns(providerId: string): void {
  const prefix = `${providerId}\u0000`;
  for (const mapKey of [...customKeyCooldowns.keys()]) {
    if (mapKey.startsWith(prefix)) customKeyCooldowns.delete(mapKey);
  }
  customPoolRotation.delete(providerId);
}

export async function sendToCustomProvider(
  messages: ChatMessage[],
  modelId: string,
  maxTokens: number,
  thinking: ThinkingOptions | undefined,
  temperature: number | undefined,
  opts: ProviderCallOpts | undefined,
  provider: CustomProviderConfig,
): Promise<RouterResponse> {
  if (provider.type === 'anthropic') {
    return sendToAnthropic(messages, modelId, maxTokens, provider, temperature, opts);
  }
  const poolKeys = provider.apiKeys && provider.apiKeys.length > 0
    ? provider.apiKeys
    : [provider.apiKey].filter(Boolean);
  const now = Date.now();
  const totalKeys = poolKeys.length;
  const rotation = totalKeys > 1
    ? (customPoolRotation.get(provider.id) ?? 0) % totalKeys
    : 0;
  const orderedByRotation = poolKeys.map((_, index) => poolKeys[(rotation + index) % totalKeys]!);
  const available = orderedByRotation.filter(
    key => (customKeyCooldowns.get(cooldownMapKey(provider.id, key)) ?? 0) <= now,
  );
  const cooled = orderedByRotation
    .filter(key => !available.includes(key))
    .sort((a, b) =>
      (customKeyCooldowns.get(cooldownMapKey(provider.id, a)) ?? 0)
      - (customKeyCooldowns.get(cooldownMapKey(provider.id, b)) ?? 0));
  // Disponíveis primeiro; chaves em cooldown ficam como último recurso.
  const ordered = [...available, ...cooled];
  const nextRotation = (key: string): number => totalKeys > 1
    ? (poolKeys.indexOf(key) + 1) % totalKeys
    : 0;
  const failureStatuses: number[] = [];
  let lastError: unknown;
  let effectiveMaxTokens = maxTokens;
  let testedKeys = 0;
  const maxKeysToTest = totalKeys > 1 ? Math.min(totalKeys, POOL_SWEEP_MAX_KEYS) : totalKeys;
  const sweepStartedAt = Date.now();
  for (let attempt = 0; attempt < ordered.length && testedKeys < maxKeysToTest; attempt += 1) {
    if (totalKeys > 1 && Date.now() - sweepStartedAt >= POOL_SWEEP_BUDGET_MS) break;
    const key = ordered[attempt]!;
    let attemptMaxTokens = effectiveMaxTokens;
    let advance = false;
    let keyFailureReason = '';
    while (!advance) {
      try {
        const response = await sendOpenAiCompatible(
          messages,
          {
            id: modelId,
            name: modelId,
            costPer1kTokensInput: DEFAULT_INPUT_COST,
            costPer1kTokensOutput: DEFAULT_OUTPUT_COST,
          },
          attemptMaxTokens,
          key,
          thinking,
          temperature,
          opts,
          {
            baseUrl: provider.baseUrl,
            timeoutMs: REQUEST_TIMEOUT_MS,
            providerName: provider.name,
            auth: 'bearer',
            extraHeaders: provider.headers,
            ...(provider.chatApi ? { chatUrl: provider.chatApi } : {}),
            ...(provider.baseUrl.includes('genmagic.co') ? { maxTokensCap: 2048 } : {}),
          },
        );
        const emptyLength = response.text.trim().length === 0 && response.finishReason === 'length';
        if (emptyLength && attempt < ordered.length - 1 && poolKeys.length > 1) {
          keyFailureReason = '200 sem content (length)';
          advance = true;
          break;
        }
        if (totalKeys > 1) {
          customPoolRotation.set(provider.id, nextRotation(key));
        }
        return response;
      } catch (error) {
        const status = error instanceof OpenAiCompatError ? error.status : undefined;
        const committed = error instanceof OpenAiCompatError && error.streamCommitted;
        const accountQuotaBlocked = /free starter credit|one per person|did not receive one/i.test(
          error instanceof Error ? error.message : '',
        );
        if (status === 402 && !committed && !accountQuotaBlocked && attemptMaxTokens > 512) {
          attemptMaxTokens = Math.max(512, Math.floor(attemptMaxTokens / 2));
          effectiveMaxTokens = attemptMaxTokens;
          opts?.onKeyRotation?.({
            provider: provider.name,
            reason: 'HTTP 402 (reduzindo max_tokens)',
            position: testedKeys + 1,
            total: totalKeys,
          });
          continue;
        }
        lastError = error;
        const rotate = status === 401 || status === 402 || status === 403 || status === 429;
        if (!rotate || committed) throw error;
        if (status !== undefined) failureStatuses.push(status);
        applyKeyCooldown(
          provider.id,
          key,
          status,
          error instanceof OpenAiCompatError ? error.retryAfterMs : undefined,
        );
        keyFailureReason = `HTTP ${status}`;
        advance = true;
      }
    }
    testedKeys += 1;
    if (totalKeys > 1) {
      customPoolRotation.set(provider.id, nextRotation(key));
      opts?.onKeyRotation?.({
        provider: provider.name,
        reason: keyFailureReason,
        position: testedKeys,
        total: totalKeys,
      });
    }
    if (Date.now() - sweepStartedAt >= POOL_SWEEP_BUDGET_MS) break;
  }
  if (poolKeys.length > 1 && failureStatuses.length > 0) {
    const summary = [...new Set(failureStatuses)].sort().join('/');
    const capped = testedKeys < totalKeys ? ` (${testedKeys} de ${totalKeys} chaves testadas)` : '';
    const detail = lastError instanceof Error
      ? redactSecrets(lastError.message).replace(/\s+/g, ' ').trim().slice(0, 240)
      : '';
    const suffix = detail ? ` Último erro: ${detail}` : '';
    throw new Error(`Todas as chaves testadas no pool falharam (HTTP ${summary}).${capped}${suffix}`);
  }
  if (lastError !== undefined) throw lastError;
  throw new Error(
    poolKeys.length === 0
      ? 'Nenhuma chave configurada no provedor personalizado.'
      : 'Todas as chaves testadas no pool retornaram resposta vazia.',
  );
}
