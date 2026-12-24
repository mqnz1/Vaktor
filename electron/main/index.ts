import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, ClipboardItem, clipboard, dialog, ipcMain, nativeImage, safeStorage, shell } from 'electron';
import {
  appendConversationMessage,
  createConversation,
  deleteConversation,
  getConversationMessages,
  initializeDatabase,
  listConversations,
  truncateConversationFromMessage,
} from '../../src/database/local.js';
import type { TerminalExec } from '../../src/tools/types.js';
import { closeBrowser } from '../../src/browser/index.js';
import {
  checkForUpdate,
  dismissUpdate,
  installVaktorUpdate,
  isUpdateDismissed,
  updateCheckEnabled,
  updateCheckIntervalMs,
  type UpdateInfo,
} from '../../src/update/index.js';
import {
  customProvidersFile,
  deleteCustomProviderByRef,
  ensureCustomProvidersTemplate,
  listCustomProviderBackups,
  loadCustomProviders,
  readCustomProvidersFile,
  refreshCustomProviderModels,
  resolveCustomProviderForModelTest,
  restoreCustomProviderBackup,
  syncCustomProviderRegistry,
  testCustomProviderModels,
  testCustomProviderPoolKeys,
  updateCustomProviderApiKey,
  updateCustomProviderPool,
  type CustomProviderConfig,
  type ProviderModelTestResult,
} from '../../src/providers/custom.js';
import { ECHO_BASE_URL } from '../../src/providers/echo.js';
import { setProviderSecretCipher } from '../../src/providers/secretCipher.js';
import { sanitizeMarkdownText } from '../../src/text/sanitize.js';
import { preloadPromptTemplates } from '../../src/agent/prompt.js';
import { redactSecrets } from '../../src/mcp/security.js';
import { CmdRunner } from '../services/cmd.js';
import { SettingsStore, decryptSafeStorageString, safeStorageEncryptionAvailable } from '../services/settings.js';
import { McpManager, type McpServerInput } from '../services/mcp-manager.js';
import {
  detectAdminStatus,
  requiresElevation,
  restartAsAdmin,
  runElevatedCommand,
  type AdminStatus,
} from '../services/admin.js';
import { IPC } from '../shared/contract.js';
import type {
  ApiKeyEntry,
  AppInfo,
  ApprovalRequest,
  ChatDone,
  ChatRevertResult,
  CommandResult,
  CmdResult,
  CustomProviderView,
  HistoryConversation,
  ImageAttachment,
  ModelOption,
  OrchestrationEvent,
  OrchestrationPlan,
  OrchestratorRunRequest,
  PermissionState,
  SpeechResult,
  TranscriptionResult,
  UiMessage,
} from '../shared/contract.js';
import { VaktorEngine, type EngineEvent, type EngineSnapshot } from './engine.js';
import { analyzeVideoFile, analyzeYouTubeVideo, cleanupStaleVideoTempDirs, youtubeVideoId } from './video.js';
import { ensureRuntimeInstalled } from './installerGate.js';
import { MemoryStore, type MemoryStoreData } from './memoryStore.js';
import { importSkillZip } from './skillZip.js';
import { extractDocumentFile } from './documentExtract.js';
import { SKILLS, refreshDynamicSkills } from '../../src/skills/index.js';
import { globalSkillsDir, loadSkillPackages, projectSkillsDir, writeSkillPackage, type SkillScope } from '../../src/skills/dynamic.js';

const LOCAL_MODEL_CATALOG: Array<{ id: string; name: string; sizeMb: number; highlight: string; kind: 'best' | 'fast' }> = [
  { id: 'qwen2.5-coder:32b', name: 'Qwen2.5 Coder 32B', sizeMb: 19000, highlight: 'Código', kind: 'best' },
  { id: 'llama3.3:70b', name: 'Llama 3.3 70B', sizeMb: 43000, highlight: 'Raciocínio', kind: 'best' },
  { id: 'deepseek-r1:32b', name: 'DeepSeek R1 32B', sizeMb: 19000, highlight: 'Roteiros', kind: 'best' },
  { id: 'gemma3:27b', name: 'Gemma 3 27B', sizeMb: 17000, highlight: 'Multimodal', kind: 'best' },
  { id: 'qwen2.5-coder:7b', name: 'Qwen2.5 Coder 7B', sizeMb: 4700, highlight: 'Código rápido', kind: 'fast' },
  { id: 'llama3.1:8b', name: 'Llama 3.1 8B', sizeMb: 4900, highlight: 'Rápido', kind: 'fast' },
  { id: 'phi3:mini', name: 'Phi-3 Mini', sizeMb: 2300, highlight: 'Leve', kind: 'fast' },
  { id: 'gemma3:4b', name: 'Gemma 3 4B', sizeMb: 3300, highlight: 'Rápido', kind: 'fast' },
];

async function listOllamaModels() {
  let installed = new Set<string>();
  try {
    const response = await fetch('http://localhost:11434/api/tags');
    if (response.ok) {
      const parsed = await response.json() as { models?: Array<{ name?: string }> };
      installed = new Set((parsed.models ?? []).map(model => model.name ?? ''));
    }
  } catch {
    // Ollama indisponível: catálogo continua visível para download.
  }
  return LOCAL_MODEL_CATALOG.map(model => ({
    ...model,
    installed: installed.has(model.id),
  }));
}
import { synthesizeSpeech } from './tts.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const isSmoke = process.env.VAKTOR_ELECTRON_SMOKE === '1';
const isDev = !app.isPackaged;

function safeUserDataPath(): string {
  try {
    return app.getPath('userData');
  } catch {
    return dataDir;
  }
}
function defaultDataDir(): string {
  const local = process.env.LOCALAPPDATA?.trim();
  if (process.platform === 'win32' && local) return join(local, 'Vaktor');
  return app.getPath('userData');
}

const dataDir = process.env.VAKTOR_USER_DATA?.trim() || defaultDataDir();
const learnedMemoryStore = new MemoryStore(join(dataDir, 'memory-store.json'));
const settings = new SettingsStore(dataDir);

const PROVIDER_SECRET_PREFIX = 'safe:v2:';
const PROVIDER_SECRET_KEY_FILE = 'provider-secrets.key';

function encryptProviderSecretV2(key: Buffer, value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Uint8Array.from(key), Uint8Array.from(iv));
  const encrypted = Buffer.concat([
    Uint8Array.from(cipher.update(value, 'utf8')),
    Uint8Array.from(cipher.final()),
  ]);
  const tag = cipher.getAuthTag();
  return `${PROVIDER_SECRET_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

function decryptProviderSecretV2(key: Buffer, value: string): string {
  if (!value.startsWith(PROVIDER_SECRET_PREFIX)) throw new Error('Formato de segredo inválido.');
  const parts = value.slice(PROVIDER_SECRET_PREFIX.length).split(':');
  if (parts.length !== 3) throw new Error('Segredo criptografado incompleto.');
  const [ivB64, tagB64, dataB64] = parts;
  if (!ivB64 || !tagB64 || !dataB64) throw new Error('Segredo criptografado incompleto.');
  const decipher = createDecipheriv(
    'aes-256-gcm',
    Uint8Array.from(key),
    Uint8Array.from(Buffer.from(ivB64, 'base64')),
  );
  decipher.setAuthTag(Uint8Array.from(Buffer.from(tagB64, 'base64')));
  const decrypted = Buffer.concat([
    Uint8Array.from(decipher.update(Uint8Array.from(Buffer.from(dataB64, 'base64')))),
    Uint8Array.from(decipher.final()),
  ]);
  return decrypted.toString('utf8');
}

function writeAtomicPrivate(path: string, data: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, data, { mode: 0o600 });
  try {
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  try { chmodSync(path, 0o600); } catch { /* Windows não aplica chmod POSIX */ }
}

async function decryptLegacyProviderSecret(value: string, cache: Map<string, string>): Promise<string> {
  const cached = cache.get(value);
  if (cached !== undefined) return cached;
  const payload = value.slice('safe:'.length);
  if (!payload || payload.includes(':')) throw new Error('Segredo legado inválido.');
  const decrypted = await decryptSafeStorageString(Buffer.from(payload, 'base64'));
  cache.set(value, decrypted);
  return decrypted;
}

async function migrateLegacyProviderSecrets(
  filePath: string,
  key: Buffer,
  legacyCache: Map<string, string>,
): Promise<void> {
  if (!existsSync(filePath)) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return;
  }
  const document = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : null;
  const records = Array.isArray(parsed)
    ? parsed
    : Array.isArray(document?.['providers'])
      ? document['providers'] as unknown[]
      : null;
  if (!records) return;
  let changed = false;
  const migrateString = async (value: string): Promise<string> => {
    if (!value.includes('safe:')) return value;
    const pieces = value.split(',');
    let pieceChanged = false;
    const output: string[] = [];
    for (const rawPiece of pieces) {
      const piece = rawPiece.trim();
      if (piece.startsWith('safe:') && !piece.startsWith(PROVIDER_SECRET_PREFIX)) {
        try {
          const plain = await decryptLegacyProviderSecret(piece, legacyCache);
          output.push(encryptProviderSecretV2(key, plain));
          pieceChanged = true;
        } catch {
          output.push(rawPiece);
        }
      } else {
        output.push(rawPiece);
      }
    }
    if (pieceChanged) changed = true;
    return pieceChanged ? output.join(',') : value;
  };
  const migrateField = async (value: unknown): Promise<unknown> => {
    if (typeof value === 'string') return migrateString(value);
    if (!Array.isArray(value)) return value;
    const output: unknown[] = [];
    for (const item of value) {
      output.push(typeof item === 'string' ? await migrateString(item) : item);
    }
    return output;
  };
  for (const item of records) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    for (const field of ['apiKey', 'apiKeys', 'key']) {
      if (field in record) record[field] = await migrateField(record[field]);
    }
  }
  if (changed) writeAtomicPrivate(filePath, `${JSON.stringify(parsed, null, 2)}\n`);
}

async function initializeProviderSecretCipher(dataDir: string): Promise<void> {
  if (!(await safeStorageEncryptionAvailable())) {
    setProviderSecretCipher(null);
    return;
  }
  const keyPath = join(dataDir, PROVIDER_SECRET_KEY_FILE);
  let key: Buffer;
  if (existsSync(keyPath)) {
    const keyHex = (await decryptSafeStorageString(readFileSync(keyPath))).trim();
    key = Buffer.from(keyHex, 'hex');
    if (key.length !== 32) throw new Error('Chave de segredos de providers inválida.');
  } else {
    key = randomBytes(32);
    const encrypted = await safeStorage.encryptStringAsync(key.toString('hex'));
    writeAtomicPrivate(keyPath, Uint8Array.from(encrypted));
  }
  const legacyCache = new Map<string, string>();
  const providersPath = process.env['VAKTOR_PROVIDERS_FILE']?.trim() || join(dataDir, 'providers.json');
  await migrateLegacyProviderSecrets(providersPath, key, legacyCache);
  setProviderSecretCipher({
    encrypt: value => encryptProviderSecretV2(key, value),
    decrypt: value => {
      if (value.startsWith(PROVIDER_SECRET_PREFIX)) return decryptProviderSecretV2(key, value);
      const cached = legacyCache.get(value);
      if (cached !== undefined) return cached;
      throw new Error('Segredo legado indisponível.');
    },
  });
}

// Frames temporários de análises interrompidas por fechamento do app.
cleanupStaleVideoTempDirs();
const configPath = settings.settingsPath;

try {
  app.setPath('userData', dataDir);
} catch {
  // alguns ambientes de teste não permitem alterar o caminho
}

let win: BrowserWindow | null = null;
let engine: VaktorEngine | null = null;
let mcpManager: McpManager | null = null;
let cmd: CmdRunner | null = null;
let currentConversationId: string | null = null;
let quitting = false;
let adminStatus: AdminStatus = {
  elevated: false,
  platform: process.platform,
  label: 'Modo Padrão',
};
let updateInfo: UpdateInfo | null = null;
let updateTimer: ReturnType<typeof setInterval> | null = null;
let lastUpdateCheckAt = 0;
let approvalWaiters = new Map<
  string,
  { resolve: (approved: boolean) => void; timer: ReturnType<typeof setTimeout> }
>();

function desktopDir(): string {
  const desktop = join(homedir(), 'Desktop');
  try {
    if (statSync(desktop).isDirectory()) return desktop;
  } catch {
    // cai no home
  }
  return homedir();
}

function isValidDirectory(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function resolveWorkdir(candidate?: string): string {
  for (const value of [candidate, process.env.VAKTOR_WORKDIR]) {
    if (value && isValidDirectory(value)) return resolve(value);
  }
  return desktopDir();
}

async function configHasKey(): Promise<boolean> {
  for (const value of Object.values(await settings.readSecrets())) {
    if (value.trim()) return true;
  }
  for (const entry of settings.readSettings()) {
    if (/(?:_API_KEY|_API_KEYS|_API_KEY_POOL|_TOKEN|_COOKIE)$/.test(entry.key) && entry.value.trim()) {
      return true;
    }
  }
  return false;
}

function send(channel: string, payload: unknown): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function sendInfo(): AppInfo | null {
  const info = currentInfo();
  if (info) send(IPC.eventInfo, info);
  return info;
}

function currentInfo(): AppInfo | null {
  if (!engine) return null;
  const snapshot: EngineSnapshot = engine.snapshot();
  return {
    version: app.getVersion(),
    platform: process.platform,
    dataDir,
    ...snapshot,
    voiceModel: settings.getSetting('VOICE_TRANSCRIPTION_MODEL')?.trim() || '',
    permissions: settings.getPermissions(),
    admin: adminStatus,
    ...(currentConversationId ? { historyId: currentConversationId } : {}),
    ...(updateInfo && !isUpdateDismissed(updateInfo.latestVersion) ? { update: updateInfo } : {}),
  };
}

function skillsView() {
  const workdir = engine?.getWorkdir() ?? resolveWorkdir(settings.getSetting('WORKDIR'));
  const refreshed = engine ? engine.refreshSkillsView(workdir) : SKILLS;
  const disabled = new Set(engine?.getDisabledSkillIds() ?? []);
  const toView = (skill: (typeof refreshed)[number], scope: 'builtin' | SkillScope, path?: string) => ({
    id: skill.id,
    name: skill.name,
    description: skill.description,
    category: skill.category,
    scope,
    enabled: !disabled.has(skill.id),
    ...(path ? { path } : {}),
  });
  const builtinIds = new Set(['core', 'codegen', 'debug', 'review', 'refactor', 'tests', 'architecture', 'git', 'daily', 'writing']);
  const builtin = refreshed.filter(skill => builtinIds.has(skill.id)).map(skill => toView(skill, 'builtin'));
  const globalSkills = loadSkillPackages(globalSkillsDir(dataDir)).map(skill => toView(skill, 'global', globalSkillsDir(dataDir)));
  const projectSkills = loadSkillPackages(projectSkillsDir(workdir)).map(skill => toView(skill, 'project', projectSkillsDir(workdir)));
  const enabled = engine ? engine.snapshot().agentEnabled : true;
  return { enabled, builtin, global: globalSkills, project: projectSkills };
}
function learnedMemoryView() {
  const data: MemoryStoreData = learnedMemoryStore.snapshot();
  const workdir = engine?.getWorkdir() ?? resolveWorkdir(settings.getSetting('WORKDIR'));
  const profile = data.projects[MemoryStore.normalizeWorkdir(workdir)];
  return {
    autoLearn: data.autoLearn,
    globalRules: data.globalRules.map(item => ({ id: item.id, text: item.text })),
    lessons: data.lessons.map(item => ({ id: item.id, text: item.text })),
    project: {
      commands: profile?.commands ?? [],
      conventions: profile?.conventions ?? [],
      resolvedIssues: profile?.resolvedIssues ?? [],
      ...(profile?.stack ? { stack: profile.stack } : {}),
    },
  };
}

function permissionState(): PermissionState {
  return {
    settings: settings.getPermissions(),
    admin: adminStatus,
    workdir: engine?.getWorkdir() ?? resolveWorkdir(settings.getSetting('WORKDIR')),
  };
}

async function refreshUpdateInfo(force = false): Promise<UpdateInfo | null> {
  if (!updateCheckEnabled(true)) return updateInfo;
  if (!force && Date.now() - lastUpdateCheckAt < 5 * 60_000) return updateInfo;
  lastUpdateCheckAt = Date.now();
  try {
    const next = await checkForUpdate(app.getVersion());
    if (next) updateInfo = next;
  } catch {
    // Mantém o último aviso conhecido em caso de falha transitória de rede.
  }
  sendInfo();
  return updateInfo;
}

function scheduleUpdateChecks(): void {
  if (isSmoke || !updateCheckEnabled(true)) return;
  const initial = setTimeout(() => {
    void refreshUpdateInfo();
  }, 4_000);
  initial.unref?.();
  const interval = setInterval(() => {
    void refreshUpdateInfo();
  }, updateCheckIntervalMs());
  interval.unref?.();
  updateTimer = interval;
}

function finishApproval(id: string, approved: boolean): void {
  const waiter = approvalWaiters.get(id);
  if (!waiter) return;
  approvalWaiters.delete(id);
  clearTimeout(waiter.timer);
  waiter.resolve(approved);
}

function requestApproval(request: ApprovalRequest): Promise<boolean> {
  return new Promise<boolean>(resolveApproval => {
    if (!win || win.isDestroyed()) {
      resolveApproval(false);
      return;
    }
    const timer = setTimeout(() => {
      approvalWaiters.delete(request.id);
      resolveApproval(false);
    }, 180_000);
    approvalWaiters.set(request.id, { resolve: resolveApproval, timer });
    send(IPC.eventApproval, request);
  });
}

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

function sanitizeImages(input: unknown): ImageAttachment[] {
  if (!Array.isArray(input)) return [];
  const images: ImageAttachment[] = [];
  for (const item of input.slice(0, 6)) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const dataUrl = typeof record['dataUrl'] === 'string' ? record['dataUrl'] : '';
    const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
    if (!match || dataUrl.length > 12_000_000) continue;
    images.push({
      id: typeof record['id'] === 'string' && record['id'].trim()
        ? record['id'].trim()
        : randomUUID(),
      name: typeof record['name'] === 'string' && record['name'].trim()
        ? record['name'].trim().slice(0, 160)
        : 'imagem',
      mediaType: match[1] as ImageAttachment['mediaType'],
      dataUrl,
      ...(typeof record['size'] === 'number' ? { size: record['size'] } : {}),
    });
  }
  return images;
}

function mapStoredImages(images: ReturnType<typeof getConversationMessages>[number]['images']): ImageAttachment[] {
  return images
    .filter(image => IMAGE_TYPES.has(image.mediaType) && image.dataUrl.startsWith('data:image/'))
    .map(image => ({
      id: image.id,
      name: image.name,
      mediaType: image.mediaType as ImageAttachment['mediaType'],
      dataUrl: image.dataUrl,
      ...(image.size !== undefined ? { size: image.size } : {}),
    }));
}

function mapStoredMessage(message: ReturnType<typeof getConversationMessages>[number]): UiMessage {
  return {
    id: message.id,
    role: message.role,
    content: message.content,
    createdAt: message.createdAt,
    ...(message.model ? { model: message.model } : {}),
    ...(message.reasoning ? { reasoning: message.reasoning } : {}),
    ...(message.error ? { error: true } : {}),
    ...(message.images.length > 0 ? { images: mapStoredImages(message.images) } : {}),
    ...(message.kind === 'command'
      ? {
          kind: 'command' as const,
          ...(message.command ? { command: message.command } : {}),
          ...(message.exitCode !== null ? { exitCode: message.exitCode } : {}),
          ...(message.durationMs !== null ? { durationMs: message.durationMs } : {}),
        }
      : {}),
  };
}

function currentMessages(): UiMessage[] {
  if (!currentConversationId) return [];
  return getConversationMessages(currentConversationId).map(mapStoredMessage);
}

function ensureConversation(title: string, model?: string): string {
  if (currentConversationId) return currentConversationId;
  const conversation = createConversation(title, model ?? null);
  currentConversationId = conversation.id;
  settings.setActiveConversation(conversation.id);
  return conversation.id;
}

function appendMessage(input: Omit<Parameters<typeof appendConversationMessage>[0], 'conversationId'> & {
  conversationId?: string;
}): void {
  const conversationId = input.conversationId ?? ensureConversation(input.content.slice(0, 60) || 'Conversa');
  appendConversationMessage({ ...input, conversationId });
}

function recordCommand(command: string, result: CmdResult): void {
  const conversationId = currentConversationId ?? ensureConversation(command.slice(0, 60) || 'Comando');
  appendMessage({
    conversationId,
    role: 'system',
    content: result.output,
    createdAt: Date.now(),
    error: !result.ok,
    kind: 'command',
    command,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
  });
}

const cmdExec: TerminalExec = async request => {
  const permissions = settings.getPermissions();
  if (permissions.scope !== 'all' && !permissions.terminal) {
    return { ok: false, output: 'permissão de execução de terminal desativada (Ctrl+O)' };
  }

  const needsAdmin = requiresElevation(request.command);
  if (needsAdmin && permissions.scope !== 'all' && !permissions.admin) {
    return {
      ok: false,
      output:
        'este comando exige privilégios de administrador. Ative "Modo Administrador" em Ctrl+O '
        + 'ou reinicie o Vaktor como administrador.',
    };
  }

  const elevated = needsAdmin && !adminStatus.elevated;
  const approved = permissions.scope === 'all'
    ? true
    : await requestApproval({
        id: randomUUID(),
        kind: 'command',
        title: elevated ? 'Executar como Administrador' : 'Executar no CMD',
        detail: request.reason?.trim()
          || (elevated
            ? 'O agente deseja executar este comando com elevação UAC (Administrador).'
            : 'O agente deseja executar este comando no diretório de trabalho.'),
        command: request.command,
      });
  if (!approved) return { ok: false, output: 'comando recusado pelo usuário' };
  if (!cmd) return { ok: false, output: 'CMD indisponível' };

  const result = elevated
    ? await runElevatedCommand(request.command, request.workdir || cmd.getCwd())
    : await cmd.run(request.command);

  recordCommand(request.command, result);
  return {
    ok: result.ok,
    output: result.output,
    ...(typeof result.exitCode === 'number' ? { meta: { exitCode: result.exitCode } } : {}),
  };
};

function sanitizeOrchestrationEvent(event: OrchestrationEvent): OrchestrationEvent {
  const sanitizeTask = (item: NonNullable<OrchestrationEvent['task']>) => {
    const { error, diff, ...rest } = item;
    return {
      ...rest,
      text: redactSecrets(item.text),
      ...(error ? { error: redactSecrets(error) } : {}),
      ...(diff ? { diff: redactSecrets(diff) } : {}),
    };
  };
  const task = event.task ? sanitizeTask(event.task) : undefined;
  const tasks = event.tasks ? event.tasks.map(sanitizeTask) : undefined;
  const {
    finalText,
    summaryText,
    checks,
    findings,
    task: _task,
    tasks: _tasks,
    ...rest
  } = event;
  return {
    ...rest,
    message: redactSecrets(event.message),
    ...(finalText ? { finalText: redactSecrets(finalText) } : {}),
    ...(summaryText ? { summaryText: redactSecrets(summaryText) } : {}),
    ...(checks ? { checks: checks.map(check => redactSecrets(check)) } : {}),
    ...(findings
      ? {
          findings: findings.map(finding => ({
            severity: finding.severity,
            title: finding.title,
            detail: redactSecrets(finding.detail),
            ...(finding.file ? { file: finding.file } : {}),
          })),
        }
      : {}),
    ...(task ? { task } : {}),
    ...(tasks ? { tasks } : {}),
  };
}

function sanitizeOrchestrationResult<T extends { events: OrchestrationEvent[]; finalText?: string; summaryText?: string; error?: string }>(result: T): T {
  const { finalText, summaryText, error, events, ...rest } = result;
  return {
    ...rest,
    ...(finalText ? { finalText: redactSecrets(finalText) } : {}),
    ...(summaryText ? { summaryText: redactSecrets(summaryText) } : {}),
    ...(error ? { error: redactSecrets(error) } : {}),
    events: events.map(sanitizeOrchestrationEvent),
  } as T;
}

function customProviderView(provider: CustomProviderConfig): CustomProviderView {
  return {
    id: provider.id,
    ...(provider.externalId !== undefined ? { externalId: provider.externalId } : {}),
    name: provider.name,
    providerApi: provider.baseUrl,
    ...(provider.chatApi ? { chatApi: provider.chatApi } : {}),
    models: provider.models,
    modelCount: provider.models.length,
    hasApiKey: Boolean(provider.apiKey),
    keyCount: provider.apiKeys.length > 0 ? provider.apiKeys.length : provider.apiKey ? 1 : 0,
    apiKeys: provider.apiKeys.length > 0 ? [...provider.apiKeys] : provider.apiKey ? [provider.apiKey] : [],
    headerNames: Object.keys(provider.headers ?? {}),
  };
}

let providersWatcher: FSWatcher | null = null;
let providersWatchTimer: ReturnType<typeof setTimeout> | null = null;
let providersReloading = false;
const activeModelTests = new Map<string, AbortController>();

async function reloadCustomProviders(): Promise<void> {
  if (providersReloading) return;
  providersReloading = true;
  try {
    const read = readCustomProvidersFile();
    if (read.error) {
      const message = redactSecrets(read.error);
      settings.appendLog('error', `providers.json: ${message}`);
      send(IPC.eventProvidersChanged, { path: customProvidersFile(), count: read.providers.length, error: message });
      return;
    }
    const refreshed = await refreshCustomProviderModels({ force: true });
    syncCustomProviderRegistry();
    send(IPC.eventProvidersChanged, { path: customProvidersFile(), count: refreshed.providers.length });
    sendInfo();
  } catch (error) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    settings.appendLog('error', `providers.json: ${message}`);
    send(IPC.eventProvidersChanged, { path: customProvidersFile(), count: 0, error: message });
  } finally {
    providersReloading = false;
  }
}

function scheduleProvidersReload(): void {
  if (providersWatchTimer) clearTimeout(providersWatchTimer);
  providersWatchTimer = setTimeout(() => {
    providersWatchTimer = null;
    void reloadCustomProviders();
  }, 300);
}

function startProvidersWatcher(): void {
  if (providersWatcher) return;
  try {
    ensureCustomProvidersTemplate();
  } catch {
    // A criação é tentada novamente ao abrir o arquivo pela UI.
  }
  try {
    providersWatcher = watch(settings.providersPath, { persistent: false }, () => scheduleProvidersReload());
    providersWatcher.on('error', () => {
      providersWatcher = null;
    });
  } catch {
    try {
      providersWatcher = watch(dataDir, { persistent: false }, (_event, filename) => {
        if (!filename || filename.toString() === 'providers.json') scheduleProvidersReload();
      });
      providersWatcher.on('error', () => {
        providersWatcher = null;
      });
    } catch {
      providersWatcher = null;
    }
  }
}

function handleEngineEvent(event: EngineEvent): void {
  switch (event.type) {
    case 'token':
      send(IPC.eventToken, { runId: event.runId, kind: event.kind, chunk: event.chunk });
      break;
    case 'agent':
      if (event.event.type === 'tool_end') {
        const args = Object.keys(event.event.args).sort().join(',') || 'nenhum';
        settings.appendLog(
          'vaktor',
          `tool ${event.event.name} ok=${event.event.ok} args=${args} preview=${redactSecrets(event.event.preview).slice(0, 300)}`,
        );
      }
      send(IPC.eventAgent, { runId: event.runId, event: event.event });
      break;
    case 'done': {
      const text = sanitizeMarkdownText(event.result.text);
      if (text.trim()) {
        appendMessage({
          role: 'assistant',
          content: text,
          createdAt: Date.now(),
          model: event.result.model,
          ...(event.result.reasoning ? { reasoning: event.result.reasoning } : {}),
        });
      }
      send(IPC.eventDone, { ...event.result, text } satisfies ChatDone);
      break;
    }
    case 'error': {
      settings.appendLog(
        event.aborted ? 'vaktor' : 'error',
        `engine ${event.aborted ? 'cancelado' : 'erro'}: ${event.message}`,
      );
      send(IPC.eventError, {
        runId: event.runId,
        message: event.message,
        aborted: event.aborted,
      });
      break;
    }
    case 'orchestration': {
      const safe = sanitizeOrchestrationEvent(event.event);
      if (safe.type === 'error') {
        settings.appendLog('error', `orquestração: ${redactSecrets(safe.message).slice(0, 300)}`);
      }
      send(IPC.eventOrchestrator, safe);
      break;
    }
    case 'notice':
      send(IPC.eventNotice, { message: event.message, level: event.level });
      break;
    case 'snapshot':
      sendInfo();
      break;
    default:
      break;
  }
}

async function initEngine(): Promise<void> {
  const workdir = cmd?.getCwd() ?? resolveWorkdir(settings.getSetting('WORKDIR'));
  await mcpManager?.setWorkdir(workdir);
  if (engine) engine.dispose();
  engine = new VaktorEngine(handleEngineEvent, requestApproval, cmdExec, next => {
    settings.setSetting('WORKDIR', next);
    cmd?.setCwd(next);
    sendInfo();
  }, model => {
    try {
      settings.setSetting('DEFAULT_MODEL', model);
    } catch (error) {
      settings.appendLog('error', `salvar modelo: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  engine.setPermissions(settings.getPermissions());
  engine.setMemoryStore(learnedMemoryStore);
  engine.setSkillsDataDir(dataDir);
  engine.setMcpClient(mcpManager?.getClient());
  const snapshot = await engine.init(configPath, workdir, await configHasKey());
  // Restaura exatamente o último modelo salvo (o snapshot pós-init pode
  // divergir se a sincronização de catálogos resetou a escolha).
  const savedModel = settings.getSetting('DEFAULT_MODEL')?.trim();
  if (savedModel && savedModel !== 'auto' && snapshot.model !== savedModel) {
    try {
      engine.selectModel(savedModel);
    } catch (error) {
      settings.appendLog('error', `restaurar modelo salvo: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  engine.hydrate(currentMessages());
  cmd?.setCwd(snapshot.workdir);
  if (snapshot.engineError) settings.appendLog('error', `engine init: ${snapshot.engineError}`);
  sendInfo();
}

async function createWindow(): Promise<void> {
  win = new BrowserWindow({
    width: 1080,
    height: 760,
    minWidth: 760,
    minHeight: 520,
    show: false,
    backgroundColor: '#080808',
    title: 'Vaktor',
    autoHideMenuBar: true,
    icon: join(__dirname, 'renderer', 'logo.png'),
    roundedCorners: true,
    ...(process.platform === 'darwin'
      ? {
          frame: false,
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: { x: 16, y: 12 },
        }
      : process.platform === 'win32'
        ? {
            titleBarStyle: 'hidden' as const,
            titleBarOverlay: {
              color: '#080808',
              symbolColor: '#e4e4e7',
              height: 34,
            },
          }
        : { frame: false }),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: isDev || isSmoke,
      spellcheck: false,
    },
  });

  const ses = win.webContents.session;
  const allowedPermissions = new Set([
    'media',
    'microphone',
    'audioCapture',
    'mediaKeySystem',
    'speaker-selection',
  ]);
  ses.setPermissionRequestHandler((_contents, permission, callback) => {
    callback(allowedPermissions.has(permission));
  });
  ses.setPermissionCheckHandler((_contents, permission) => allowedPermissions.has(permission));
  ses.setDevicePermissionHandler(() => true);

  win.removeMenu();
  win.on('closed', () => {
    win = null;
  });
  win.on('maximize', () => sendInfo());
  win.on('unmaximize', () => sendInfo());
  win.on('focus', () => {
    void refreshUpdateInfo();
  });

  win.webContents.on('before-input-event', (event, input) => {
    if (
      input.type === 'keyDown'
      && input.control
      && !input.alt
      && !input.meta
      && !input.shift
      && input.key.toLowerCase() === 'o'
    ) {
      // Bloqueia o diálogo nativo de abrir arquivo (Chromium/Electron).
      event.preventDefault();
      send(IPC.eventPermissionsToggle, null);
    }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.on('did-fail-load', (_event, code, description, url) => {
    settings.appendLog('error', `falha ao carregar ${url}: ${code} ${description}`);
  });

  win.once('ready-to-show', () => {
    if (!isSmoke) win?.show();
  });

  await win.loadFile(join(__dirname, 'renderer', 'index.html'));
}

async function runSmoke(target: BrowserWindow): Promise<void> {
  const outputDir = join(process.cwd(), 'output');
  const checks: Record<string, unknown> = {};
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(outputDir, { recursive: true });

  try {
    await new Promise(resolveSmoke => setTimeout(resolveSmoke, 1600));
    const image = await target.webContents.capturePage();
    writeFileSync(join(outputDir, 'electron-smoke.png'), Uint8Array.from(image.toPNG()));

    checks.dom = await target.webContents.executeJavaScript(`(() => {
      const titlebar = document.getElementById('titlebar');
      const text = document.body.innerText;
      return {
        hasApp: Boolean(document.querySelector('.app')),
        hasDiamond: text.includes('\\u25c6'),
        title: document.title,
        topbarV: Boolean(document.querySelector('.brand-mark')),
        hasMode: text.includes('CHAT') || text.includes('CODE'),
        hasFree: /\\/free\\b/i.test(text),
        hasTerminal: /\\bTerminal\\b/i.test(text),
        hasCmdSlash: /\\/cmd\\b/i.test(text),
        hasCmdApi: 'runCmd' in window.vaktor || 'cancelCmd' in window.vaktor,
        hasRawTerminal: Boolean(document.querySelector('.xterm')),
        shortcutsAbsent: !document.querySelector('.shortcut-grid')
          && Boolean(document.getElementById('intro-title')?.textContent.trim()),
        placeholder: document.getElementById('composer')?.getAttribute('placeholder') ?? '',
        version: document.getElementById('settings-version')?.textContent ?? '',
        titlebarText: titlebar?.textContent ?? ''
      };
    })()`);

    checks.modeSwitch = await target.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const intro = document.getElementById('intro');
      const composer = document.getElementById('composer');
      const toggle = document.getElementById('mode-toggle');
      const countMessages = () => document.querySelectorAll('#messages .msg').length;
      const introVisible = () => Boolean(intro) && !intro.classList.contains('hidden');
      const snapshot = () => ({
        mode: toggle?.textContent ?? '',
        placeholder: composer?.getAttribute('placeholder') ?? '',
        draft: composer?.value ?? '',
        introVisible: introVisible(),
        title: document.getElementById('intro-title')?.textContent ?? '',
        messages: countMessages()
      });
      const beforeMode = toggle?.textContent ?? '';
      const beforeVisible = introVisible();
      if (composer) composer.value = 'rascunho de teste';
      toggle?.click();
      await sleep(300);
      const code = snapshot();
      toggle?.click();
      await sleep(300);
      const chat = snapshot();
      if (composer) composer.value = '';
      return { beforeMode, beforeVisible, code, chat };
    })()`);

    checks.palette = await target.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const palette = document.getElementById('command-palette');
      const list = document.getElementById('command-palette-list');
      const composer = document.getElementById('composer');
      const press = (key, options = {}) =>
        composer.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }));
      const closedInitially = palette?.hidden === true;
      press('u', { ctrlKey: true });
      await sleep(80);
      const open = palette?.hidden === false;
      press('u', { ctrlKey: true });
      await sleep(50);
      const closedByToggle = palette?.hidden === true;
      press('u', { ctrlKey: true });
      await sleep(50);
      const reopened = palette?.hidden === false;
      const names = [...(list?.querySelectorAll('.command-name') ?? [])]
        .map(node => node.textContent ?? '');
      const descriptions = [...(list?.querySelectorAll('.command-desc') ?? [])];
      const fullTexts = descriptions.length > 0 && descriptions.every(node =>
        node.scrollWidth <= node.clientWidth + 1 && node.scrollHeight <= node.clientHeight + 1);
      const header = document.querySelector('.command-palette-head')?.textContent ?? '';
      const footer = document.querySelector('.command-palette-foot')?.textContent ?? '';
      const firstSelected = list?.querySelector('.command-item.selected .command-name')?.textContent ?? '';
      press('ArrowDown');
      await sleep(30);
      const afterDown = list?.querySelector('.command-item.selected .command-name')?.textContent ?? '';
      press('ArrowUp');
      await sleep(30);
      const afterUp = list?.querySelector('.command-item.selected .command-name')?.textContent ?? '';
      press('Escape');
      await sleep(50);
      const closed = palette?.hidden === true;
      const messagesText = () => document.getElementById('messages')?.innerText ?? '';
      const messagesBeforeEnter = messagesText();
      press('u', { ctrlKey: true });
      await sleep(60);
      press('Enter');
      await sleep(220);
      const modelsOpened = document.getElementById('models-overlay')?.hidden === false;
      const enterExecuted = palette?.hidden === true
        && modelsOpened
        && messagesText() === messagesBeforeEnter;
      press('Escape');
      await sleep(60);
      press('u', { ctrlKey: true });
      await sleep(60);
      const creditItem = [...(list?.querySelectorAll('.command-item') ?? [])]
        .find(item => item.querySelector('.command-name')?.textContent === '/credits');
      creditItem?.click();
      await sleep(220);
      const clickExecuted = palette?.hidden === true && /Créditos/.test(messagesText());
      const toggle = document.getElementById('command-toggle');
      toggle?.click();
      await sleep(50);
      const openedByClick = palette?.hidden === false;
      toggle?.click();
      await sleep(50);
      const closedByClick = palette?.hidden === true;
      return {
        closedInitially,
        open,
        closedByToggle,
        reopened,
        count: names.length,
        names,
        fullTexts,
        header,
        footer,
        firstSelected,
        afterDown,
        afterUp,
        closed,
        enterExecuted,
        clickExecuted,
        openedByClick,
        closedByClick
      };
    })()`);

    checks.models = await target.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const badge = document.getElementById('model-badge');
      const palette = document.getElementById('model-palette');
      const overlay = document.getElementById('models-overlay');
      const list = document.getElementById('model-list');
      const closedInitially = overlay?.hidden === true;
      badge?.click();
      await sleep(500);
      const open = overlay?.hidden === false && palette?.getAttribute('role') === 'dialog';
      const centered = (() => {
        const rect = palette?.getBoundingClientRect();
        return Boolean(rect) && Math.abs(rect.left + rect.width / 2 - window.innerWidth / 2) <= 4;
      })();
      const backdrop = overlay ? getComputedStyle(overlay).backdropFilter : '';
      const count = list?.querySelectorAll('.model-item').length ?? 0;
      document.querySelector('.model-filter[data-filter="free"]')?.click();
      await sleep(60);
      const freeItems = [...(list?.querySelectorAll('.model-item') ?? [])];
      const tags = freeItems.map(item => item.querySelector('.model-tag')?.textContent ?? '');
      const freeOnly = freeItems.length > 0 && tags.every(tag => tag === 'grátis');
      document.querySelector('.model-filter[data-filter="all"]')?.click();
      await sleep(60);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await sleep(180);
      const closed = overlay?.hidden === true;
      return { closedInitially, open, count, freeOnly, centered, backdrop, closed };
    })()`);

    checks.mcp = await target.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const overlay = document.getElementById('mcp-overlay');
      const modal = overlay?.querySelector('.mcp-modal');
      const composer = document.getElementById('composer');
      const styles = overlay ? getComputedStyle(overlay) : null;
      if (composer) {
        composer.value = '/mcp';
        composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      }
      await sleep(180);
      const opened = overlay?.hidden === false && modal?.getAttribute('role') === 'dialog';
      const rect = modal?.getBoundingClientRect();
      const centered = Boolean(rect) && Math.abs(rect.left + rect.width / 2 - window.innerWidth / 2) <= 4;
      const backdrop = styles?.backdropFilter ?? styles?.webkitBackdropFilter ?? '';
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await sleep(180);
      return { opened, centered, backdrop, closedByEscape: overlay?.hidden === true };
    })()`);

    await target.webContents.executeJavaScript(
      "document.getElementById('config-button')?.click(); true",
    );
    await new Promise(resolveSmoke => setTimeout(resolveSmoke, 250));
    checks.settings = await target.webContents.executeJavaScript(`(() => {
      const panel = document.getElementById('settings-panel');
      const overlay = document.getElementById('settings-overlay');
      const rect = panel?.getBoundingClientRect();
      const styles = overlay ? getComputedStyle(overlay) : null;
      const firstActionRow = document.querySelector('.settings-action-row:first-child');
      const actionRowStyle = firstActionRow ? getComputedStyle(firstActionRow) : null;
      return {
        open: panel?.hidden === false && overlay?.hidden === false,
        version: document.getElementById('settings-version')?.textContent ?? '',
        budget: document.getElementById('settings-budget')?.value ?? '',
        hasApiEditorButton: Boolean(document.getElementById('open-api-keys')),
        settingsActionsPaired: Boolean(firstActionRow?.querySelector('#open-api-keys')
          && firstActionRow.querySelector('#settings-discord')
          && !document.getElementById('settings-reload')
          && !document.querySelector('.settings-action-row-secondary')
          && actionRowStyle?.display === 'flex'
          && actionRowStyle.flexWrap === 'wrap'
          && actionRowStyle.alignItems === 'center'),
        externalApiFileButtons: ['api-open-file', 'api-reload-file']
          .filter(id => document.getElementById(id)).length,
        centered: Boolean(rect)
          && Math.abs(rect.left + rect.width / 2 - window.innerWidth / 2) <= 4
          && Math.abs(rect.top + rect.height / 2 - window.innerHeight / 2) <= 4,
        backdrop: styles?.backdropFilter ?? styles?.webkitBackdropFilter ?? '',
        background: styles?.backgroundColor ?? ''
      };
    })()`);

    checks.budgetSave = await target.webContents.executeJavaScript(`(async () => {
      const input = document.getElementById('settings-budget');
      const info = await window.vaktor.info();
      const percentUsed = info.credits?.percentUsed;
      return {
        ok: input === null && typeof percentUsed === 'number',
        percentUsed: typeof percentUsed === 'number' ? percentUsed : -1,
      };
    })()`);

    const settingsImage = await target.webContents.capturePage();
    writeFileSync(
      join(outputDir, 'electron-smoke-settings.png'),
      Uint8Array.from(settingsImage.toPNG()),
    );

    await target.webContents.executeJavaScript(`(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return true;
    })()`);
    await new Promise(resolveSmoke => setTimeout(resolveSmoke, 180));
    checks.escapeClose = await target.webContents.executeJavaScript(`(() => ({
      closed: document.getElementById('settings-panel')?.hidden === true
        && document.getElementById('settings-overlay')?.hidden === true
    }))()`);

    await target.webContents.executeJavaScript(
      "document.getElementById('config-button')?.click(); true",
    );
    await new Promise(resolveSmoke => setTimeout(resolveSmoke, 180));
    await target.webContents.executeJavaScript(
      "document.getElementById('settings-overlay')?.click(); true",
    );
    await new Promise(resolveSmoke => setTimeout(resolveSmoke, 180));
    checks.outsideClose = await target.webContents.executeJavaScript(`(() => ({
      closed: document.getElementById('settings-panel')?.hidden === true
        && document.getElementById('settings-overlay')?.hidden === true
    }))()`);

    checks.orchestrator = await target.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const overlay = document.getElementById('orchestrator-overlay');
      const panel = document.getElementById('orchestrator-panel');
      const composer = document.getElementById('composer');
      const openWithCommand = async command => {
        if (!composer) return false;
        composer.value = command;
        composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await sleep(250);
        return overlay?.hidden === false && panel?.hidden === false;
      };
      const opened = await openWithCommand('/orchestrator revisar a tela de login');
      const stages = [...document.querySelectorAll('[data-stage="planner"],[data-stage="execution"],[data-stage="validation"],[data-stage="security"],[data-stage="summary"]')];
      const titles = stages.map(stage => stage.querySelector('.orch-stage-title')?.textContent ?? '');
      const styles = overlay ? getComputedStyle(overlay) : null;
      const taskValue = document.getElementById('orchestrator-task')?.value ?? '';
      panel?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await sleep(120);
      const closedByEscape = overlay?.hidden === true && panel?.hidden === true;
      const reopened = await openWithCommand('/orquestrator');
      overlay?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await sleep(120);
      const closedByBackdrop = overlay?.hidden === true && panel?.hidden === true;
      return {
        opened,
        stageCount: stages.length,
        titles,
        taskValue,
        backdrop: styles?.backdropFilter ?? '',
        closedByEscape,
        reopened,
        closedByBackdrop,
      };
    })()`);

    checks.permissionsOpen = await target.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const overlay = document.getElementById('permissions-overlay');
      const panel = document.getElementById('permissions-panel');
      const input = document.getElementById('image-input');
      const closedInitially = overlay?.hidden === true;
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'o', ctrlKey: true, bubbles: true, cancelable: true
      }));
      await sleep(320);
      const open = overlay?.hidden === false && panel?.hidden === false;
      const title = document.getElementById('permissions-title')?.textContent ?? '';
      const toggles = document.querySelectorAll('[data-permission]').length;
      const admin = document.getElementById('admin-badge')?.textContent ?? '';
      return {
        closedInitially,
        open,
        title,
        toggles,
        admin,
        attach: Boolean(document.getElementById('attach-button')),
        accept: input?.getAttribute('accept') ?? '',
        multiple: input?.hasAttribute('multiple') === true,
        drop: Boolean(document.getElementById('drop-overlay')),
        updateBadge: Boolean(document.getElementById('update-badge')),
        updateToast: Boolean(document.getElementById('update-toast'))
      };
    })()`);

    const permissionsImage = await target.webContents.capturePage();
    writeFileSync(
      join(outputDir, 'electron-smoke-permissions.png'),
      Uint8Array.from(permissionsImage.toPNG()),
    );

    checks.permissionsAlertOpen = await target.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const all = document.querySelector('[data-scope="all"]');
      all?.click();
      await sleep(80);
      const overlay = document.getElementById('permissions-alert-overlay');
      const title = document.getElementById('permissions-alert-title');
      return {
        visible: overlay?.hidden === false,
        title: (title?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        backdrop: overlay ? getComputedStyle(overlay).backdropFilter : '',
        color: title ? getComputedStyle(title).color : ''
      };
    })()`);

    const permissionsAlertImage = await target.webContents.capturePage();
    writeFileSync(
      join(outputDir, 'electron-smoke-permissions-alert.png'),
      Uint8Array.from(permissionsAlertImage.toPNG()),
    );

    checks.permissionsAlertActions = await target.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const overlay = document.getElementById('permissions-alert-overlay');
      const all = document.querySelector('[data-scope="all"]');
      document.getElementById('permissions-alert-cancel')?.click();
      await sleep(40);
      const canceled = overlay?.hidden === true;
      all?.click();
      await sleep(40);
      const reopened = overlay?.hidden === false;
      document.getElementById('permissions-alert-confirm')?.click();
      await sleep(40);
      return {
        canceled,
        reopened,
        confirmed: overlay?.hidden === true && all?.classList.contains('active') === true
      };
    })()`);

    checks.permissionsClose = await target.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      document.getElementById('permissions-close')?.click();
      await sleep(120);
      return {
        closed: document.getElementById('permissions-overlay')?.hidden === true
          && document.getElementById('permissions-panel')?.hidden === true
      };
    })()`);

    checks.images = await target.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
      const binary = atob(dataUrl.split(',')[1] || '');
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
      const file = new File([bytes], 'pixel.png', { type: 'image/png' });
      const transfer = new DataTransfer();
      transfer.items.add(file);
      window.dispatchEvent(new DragEvent('drop', {
        dataTransfer: transfer, bubbles: true, cancelable: true
      }));
      await sleep(320);
      const strip = document.getElementById('composer-attachments');
      const thumbs = strip?.querySelectorAll('.attachment-thumb').length ?? 0;
      const hidden = strip?.hidden !== false;
      const src = strip?.querySelector('img')?.getAttribute('src') ?? '';
      const srcOk = src.startsWith('data:image/png;base64,');
      strip?.querySelector('.attachment-remove')?.click();
      await sleep(100);
      const afterRemove = strip?.querySelectorAll('.attachment-thumb').length ?? 0;
      return { thumbs, hidden, srcOk, afterRemove };
    })()`);

    await target.webContents.executeJavaScript(`(() => {
      const badge = document.getElementById('update-badge');
      const badgeVersion = document.getElementById('update-badge-version');
      const toast = document.getElementById('update-toast');
      const toastVersion = document.getElementById('update-toast-version');
      if (badge) badge.hidden = false;
      if (badgeVersion) badgeVersion.textContent = '9.9.9';
      if (toast) toast.hidden = false;
      if (toastVersion) toastVersion.textContent = '9.9.9';
      return true;
    })()`);
    await new Promise(resolveSmoke => setTimeout(resolveSmoke, 220));
    const updateImage = await target.webContents.capturePage();
    writeFileSync(
      join(outputDir, 'electron-smoke-update.png'),
      Uint8Array.from(updateImage.toPNG()),
    );
    checks.updateUi = await target.webContents.executeJavaScript(`(() => {
      const toast = document.getElementById('update-toast');
      const badge = document.getElementById('update-badge');
      const composer = document.querySelector('.composer');
      const hint = document.querySelector('.composer-hint');
      const toastRect = toast?.getBoundingClientRect();
      const composerRect = composer?.getBoundingClientRect();
      const hintRect = hint?.getBoundingClientRect();
      const visible = Boolean(toast && toast.hidden === false && toastRect && toastRect.width > 0);
      const aboveComposer = Boolean(toastRect && composerRect && toastRect.bottom <= composerRect.top + 2);
      const aboveHint = Boolean(toastRect && hintRect && toastRect.bottom <= hintRect.top + 2);
      const badgeVisible = Boolean(badge && badge.hidden === false);
      if (toast) toast.hidden = true;
      if (badge) badge.hidden = true;
      return { visible, aboveComposer, aboveHint, badgeVisible };
    })()`);

    await target.webContents.executeJavaScript(
      "document.getElementById('config-button')?.click(); true",
    );
    await new Promise(resolveSmoke => setTimeout(resolveSmoke, 150));
    await target.webContents.executeJavaScript(
      "document.getElementById('open-api-keys')?.click(); true",
    );
    await new Promise(resolveSmoke => setTimeout(resolveSmoke, 250));
    checks.apiEditor = await target.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const open = document.getElementById('api-editor')?.hidden === false;
      const rows = document.querySelectorAll('.api-key-row').length;
      document.querySelectorAll('.api-key-row').forEach(row => row.remove());
      document.getElementById('api-save')?.click();
      await sleep(900);
      document.getElementById('open-api-keys')?.click();
      await sleep(3000);
      return {
        open,
        rows,
        clearedRows: document.querySelectorAll('.api-key-row').length,
        emptyVisible: Boolean(document.querySelector('.api-key-empty')),
        listText: document.getElementById('api-key-list')?.textContent ?? '',
        toastText: document.getElementById('toast')?.textContent ?? ''
      };
    })()`);

    await target.webContents.executeJavaScript(
      "document.getElementById('settings-close')?.click(); true",
    );
    await new Promise(resolveSmoke => setTimeout(resolveSmoke, 150));

    checks.commands = await target.webContents.executeJavaScript(`(async () => {
      const commands = [
        '/models',
        '/provider',
        '/combo', '/combo',
        '/orquestrator',
        '/new',
        '/sessions',
        '/directory',
        '/credits',
        '/skills',
        '/thinking',
        '/agent', '/agent',
        '/context',
        '/memory'
      ];
      const results = [];
      for (const command of commands) {
        try {
          const result = await window.vaktor.runCommand(command);
          results.push({
            command,
            error: result?.error === true,
            action: result?.action ?? null,
            text: String(result?.text ?? '').slice(0, 140)
          });
        } catch (error) {
          results.push({ command, error: true, action: null, text: String(error) });
        }
      }
      return results;
    })()`);

    const cmdResult = cmd
      ? await cmd.run('echo VAKTOR_CMD_OK')
      : { ok: false, output: 'CMD ausente', exitCode: null, cwd: '', durationMs: 0, command: '' };
    checks.agentCmd = cmdResult;

    const menuConversation = createConversation('Smoke menu de mensagem');
    appendConversationMessage({
      id: 'smoke-user-1',
      conversationId: menuConversation.id,
      role: 'user',
      content: 'primeira pergunta',
      createdAt: Date.now() - 4000,
    });
    appendConversationMessage({
      id: 'smoke-assistant-1',
      conversationId: menuConversation.id,
      role: 'assistant',
      content: 'primeira resposta',
      createdAt: Date.now() - 3000,
    });
    appendConversationMessage({
      id: 'smoke-user-2',
      conversationId: menuConversation.id,
      role: 'user',
      content: 'segunda pergunta',
      createdAt: Date.now() - 2000,
    });
    appendConversationMessage({
      id: 'smoke-assistant-2',
      conversationId: menuConversation.id,
      role: 'assistant',
      content: 'segunda resposta',
      createdAt: Date.now() - 1000,
    });

    const menuUi = await target.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const menu = document.getElementById('message-menu');
      const historyPanel = document.getElementById('history-panel');
      if (historyPanel && !historyPanel.hidden) {
        document.getElementById('history-close')?.click();
        await sleep(40);
      }
      document.getElementById('history-button')?.click();
      await sleep(180);
      const item = document.querySelector('.history-item[data-id="${menuConversation.id}"] .history-open');
      if (!item) {
        return { open: false, labels: false, revertedUi: false, inputText: '', menuHidden: true, error: 'history item ausente' };
      }
      item.click();
      await sleep(220);
      const article = document.querySelector('.msg.user[data-id="smoke-user-2"]');
      if (!article) {
        return { open: false, labels: false, revertedUi: false, inputText: '', menuHidden: true, error: 'mensagem ausente' };
      }
      article.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: 140,
        clientY: 140
      }));
      await sleep(80);
      const open = menu?.hidden === false;
      const labels = Boolean(menu?.textContent?.includes('Reverter') && menu?.textContent?.includes('Copiar'));
      const assistant = document.querySelector('.msg.assistant[data-id="smoke-assistant-2"]');
      const actionButtons = Array.from(assistant?.querySelectorAll('.msg-actions button') ?? []);
      const actions = actionButtons.map(button => button.dataset.action ?? '');
      const noTitles = actionButtons.every(button => !button.hasAttribute('title'));
      assistant?.querySelector('button[data-action="like"]')?.click();
      await sleep(30);
      const likePressed = assistant?.querySelector('button[data-action="like"]')
        ?.getAttribute('aria-pressed') === 'true';
      assistant?.querySelector('button[data-action="dislike"]')?.click();
      await sleep(30);
      const likeAfterDislike = assistant?.querySelector('button[data-action="like"]')
        ?.getAttribute('aria-pressed');
      const dislikePressed = assistant?.querySelector('button[data-action="dislike"]')
        ?.getAttribute('aria-pressed') === 'true';
      document.getElementById('message-revert')?.click();
      await sleep(260);
      return {
        open,
        labels,
        actions,
        noTitles,
        likePressed,
        likeAfterDislike,
        dislikePressed,
        revertedUi: document.querySelectorAll('.msg').length === 2
          && !document.querySelector('.msg.user[data-id="smoke-user-2"]'),
        inputText: document.getElementById('composer')?.value ?? '',
        menuHidden: menu?.hidden === true
      };
    })()`);

    const remainingAfterRevert = getConversationMessages(menuConversation.id).map(message => message.id);
    checks.messageMenu = { ...menuUi, remaining: remainingAfterRevert };

    const dom = checks.dom as Record<string, boolean | string>;
    const modeSwitchCheck = checks.modeSwitch as {
      beforeMode: string;
      beforeVisible: boolean;
      code: {
        mode: string;
        placeholder: string;
        draft: string;
        introVisible: boolean;
        title: string;
        messages: number;
      };
      chat: {
        mode: string;
        placeholder: string;
        draft: string;
        introVisible: boolean;
        title: string;
        messages: number;
      };
    };
    const settingsCheck = checks.settings as Record<string, boolean | string>;
    const budgetCheck = checks.budgetSave as {
      ok: boolean;
      percentUsed: number;
    };
    const escapeCheck = checks.escapeClose as Record<string, boolean>;
    const outsideCheck = checks.outsideClose as Record<string, boolean>;
    const permissionsCheck = checks.permissionsOpen as {
      closedInitially: boolean;
      open: boolean;
      title: string;
      toggles: number;
      admin: string;
      attach: boolean;
      accept: string;
      multiple: boolean;
      drop: boolean;
      updateBadge: boolean;
      updateToast: boolean;
    };
    const permissionsAlertOpenCheck = checks.permissionsAlertOpen as {
      visible: boolean;
      title: string;
      backdrop: string;
      color: string;
    };
    const permissionsAlertActionsCheck = checks.permissionsAlertActions as {
      canceled: boolean;
      reopened: boolean;
      confirmed: boolean;
    };
    const permissionsCloseCheck = checks.permissionsClose as { closed: boolean };
    const imagesCheck = checks.images as {
      thumbs: number;
      hidden: boolean;
      srcOk: boolean;
      afterRemove: number;
    };
    const updateUiCheck = checks.updateUi as {
      visible: boolean;
      aboveComposer: boolean;
      aboveHint: boolean;
      badgeVisible: boolean;
    };
    const apiCheck = checks.apiEditor as Record<string, boolean | number>;
    const menuCheck = checks.messageMenu as {
      open: boolean;
      labels: boolean;
      actions: string[];
      noTitles: boolean;
      likePressed: boolean;
      likeAfterDislike: string | null;
      dislikePressed: boolean;
      revertedUi: boolean;
      inputText: string;
      menuHidden: boolean;
      remaining: string[];
    };
    const paletteCheck = checks.palette as {
      closedInitially: boolean;
      open: boolean;
      closedByToggle: boolean;
      reopened: boolean;
      count: number;
      names: string[];
      fullTexts: boolean;
      header: string;
      footer: string;
      firstSelected: string;
      afterDown: string;
      afterUp: string;
      closed: boolean;
      enterExecuted: boolean;
      clickExecuted: boolean;
      openedByClick: boolean;
      closedByClick: boolean;
    };
    const commandChecks = checks.commands as Array<{
      command: string;
      error: boolean;
      action: string | null;
      text: string;
    }>;
    const modelCheck = checks.models as {
      closedInitially: boolean;
      open: boolean;
      count: number;
      freeOnly: boolean;
      closed: boolean;
    };
    const orchestratorCheck = checks.orchestrator as {
      opened: boolean;
      stageCount: number;
      titles: string[];
      taskValue: string;
      backdrop: string;
      closedByEscape: boolean;
      reopened: boolean;
      closedByBackdrop: boolean;
    };
    const mcpCheck = checks.mcp as {
      opened: boolean;
      centered: boolean;
      backdrop: string;
      closedByEscape: boolean;
    };
    const expectedCommands = [
      '/models',
      '/mcp',
      '/provider',
      '/combo',
      '/orquestrator',
      '/new',
      '/clear',
      '/sessions',
      '/directory',
      '/credits',
      '/skills',
      '/thinking',
      '/brain',
      '/ship',
      '/ultrareview',
      '/loop',
      '/agent',
      '/context',
      '/memory',
      '/remember',
    ];
    const listedCommands = new Set(paletteCheck.names);
    const allCommandsListed = paletteCheck.names.length === expectedCommands.length
      && expectedCommands.every(command => listedCommands.has(command));
    const commandsOk = commandChecks.length === 15
      && commandChecks.every(check => !check.error)
      && commandChecks.some(check => check.command === '/sessions' && check.action === 'open-history');

    const passed =
      Boolean(dom.hasApp)
      && !dom.hasDiamond
      && !dom.topbarV
      && !dom.hasMode
      && !dom.hasFree
      && !dom.hasTerminal
      && !dom.hasCmdSlash
      && !dom.hasCmdApi
      && !dom.hasRawTerminal
      && Boolean(dom.shortcutsAbsent)
      && /tarefa técnica/.test(String(dom.placeholder))
      && modeSwitchCheck.beforeMode === ''
      && modeSwitchCheck.beforeVisible
      && modeSwitchCheck.code.mode === ''
      && /tarefa técnica/.test(modeSwitchCheck.code.placeholder)
      && modeSwitchCheck.code.draft === 'rascunho de teste'
      && modeSwitchCheck.code.introVisible
      && /construir hoje|plano de hoje|resolver algo|bug ou feature|tirar algo|codar|projeto ou ideia/.test(String(modeSwitchCheck.code.title ?? '').replace(/\u00a0/g, ' '))
      && modeSwitchCheck.code.messages === 0
      && modeSwitchCheck.chat.mode === ''
      && /tarefa técnica/.test(modeSwitchCheck.chat.placeholder)
      && modeSwitchCheck.chat.draft === 'rascunho de teste'
      && modeSwitchCheck.chat.introVisible
      && modeSwitchCheck.chat.messages === 0
      && Boolean(paletteCheck.closedInitially)
      && Boolean(paletteCheck.open)
      && Boolean(paletteCheck.closedByToggle)
      && Boolean(paletteCheck.reopened)
      && Number(paletteCheck.count) === expectedCommands.length
      && Boolean(paletteCheck.fullTexts)
      && paletteCheck.header === 'Comandos (Ctrl+U fecha)'
      && paletteCheck.footer === '↑↓ navega · Enter executa'
      && paletteCheck.firstSelected === '/models'
      && paletteCheck.afterDown === '/mcp'
      && paletteCheck.afterUp === '/models'
      && Boolean(paletteCheck.closed)
      && Boolean(paletteCheck.enterExecuted)
      && Boolean(paletteCheck.clickExecuted)
      && Boolean(paletteCheck.openedByClick)
      && Boolean(paletteCheck.closedByClick)
      && Boolean(modelCheck.closedInitially)
      && Boolean(modelCheck.open)
      && Number(modelCheck.count) > 0
      && Boolean(modelCheck.freeOnly)
      && Boolean(modelCheck.closed)
      && Boolean(mcpCheck.opened)
      && Boolean(mcpCheck.centered)
      && String(mcpCheck.backdrop).includes('blur(10px)')
      && Boolean(mcpCheck.closedByEscape)
      && allCommandsListed
      && commandsOk
      && String(settingsCheck.version).includes(app.getVersion())
      && Boolean(settingsCheck.open)
      && Boolean(settingsCheck.centered)
      && String(settingsCheck.backdrop).includes('blur(10px)')
      && String(settingsCheck.background).includes('rgba(9, 9, 11, 0.65)')
      && Boolean(settingsCheck.hasApiEditorButton)
      && Boolean(settingsCheck.settingsActionsPaired)
      && Number(settingsCheck.externalApiFileButtons) === 0
      && String(settingsCheck.budget) === ''
      && Boolean(budgetCheck.ok)
      && budgetCheck.percentUsed === 0
      && Boolean(escapeCheck.closed)
      && Boolean(outsideCheck.closed)
      && Boolean(orchestratorCheck.opened)
      && Number(orchestratorCheck.stageCount) === 5
      && orchestratorCheck.titles.includes('Planner')
      && orchestratorCheck.titles.includes('Execução')
      && orchestratorCheck.titles.includes('Validação')
      && orchestratorCheck.titles.includes('Vulnerabilidades e bugs')
      && orchestratorCheck.titles.includes('Resumo completo')
      && String(orchestratorCheck.taskValue).includes('revisar a tela de login')
      && String(orchestratorCheck.backdrop).includes('blur(10px)')
      && Boolean(orchestratorCheck.closedByEscape)
      && Boolean(orchestratorCheck.reopened)
      && Boolean(orchestratorCheck.closedByBackdrop)
      && Boolean(permissionsCheck.closedInitially)
      && Boolean(permissionsCheck.open)
      && permissionsCheck.title === 'Como deseja conceder permissões ao agente?'
      && Number(permissionsCheck.toggles) === 5
      && (permissionsCheck.admin === 'Admin Ativo' || permissionsCheck.admin === 'Modo Padrão')
      && Boolean(permissionsAlertOpenCheck.visible)
      && permissionsAlertOpenCheck.title === '⚠️ Atenção! Você quer fazer mesmo isso?'
      && String(permissionsAlertOpenCheck.backdrop).includes('blur(8px)')
      && String(permissionsAlertOpenCheck.color).includes('250, 204, 21')
      && Boolean(permissionsAlertActionsCheck.canceled)
      && Boolean(permissionsAlertActionsCheck.reopened)
      && Boolean(permissionsAlertActionsCheck.confirmed)
      && Boolean(permissionsCloseCheck.closed)
      && Number(imagesCheck.thumbs) === 1
      && !Boolean(imagesCheck.hidden)
      && Boolean(imagesCheck.srcOk)
      && Number(imagesCheck.afterRemove) === 0
      && Boolean(permissionsCheck.attach)
      && permissionsCheck.accept.includes('image/png')
      && permissionsCheck.accept.includes('image/jpeg')
      && permissionsCheck.accept.includes('image/webp')
      && permissionsCheck.accept.includes('image/gif')
      && Boolean(permissionsCheck.multiple)
      && Boolean(permissionsCheck.drop)
      && Boolean(permissionsCheck.updateBadge)
      && Boolean(permissionsCheck.updateToast)
      && Boolean(updateUiCheck.visible)
      && Boolean(updateUiCheck.aboveComposer)
      && Boolean(updateUiCheck.aboveHint)
      && Boolean(updateUiCheck.badgeVisible)
      && Boolean(apiCheck.open)
      && Number(apiCheck.rows) > 0
      && Number(apiCheck.clearedRows) === 0
      && Boolean(apiCheck.emptyVisible)
      && Boolean(menuCheck.open)
      && Boolean(menuCheck.labels)
      && menuCheck.actions.join(',') === 'copiar,ouvir,like,dislike,regenerar'
      && Boolean(menuCheck.noTitles)
      && Boolean(menuCheck.likePressed)
      && menuCheck.likeAfterDislike === 'false'
      && Boolean(menuCheck.dislikePressed)
      && Boolean(menuCheck.revertedUi)
      && menuCheck.inputText === 'segunda pergunta'
      && Boolean(menuCheck.menuHidden)
      && menuCheck.remaining.join(',') === 'smoke-user-1,smoke-assistant-1'
      && Boolean((cmdResult as { ok?: boolean }).ok)
      && String((cmdResult as { output?: string }).output).includes('VAKTOR_CMD_OK');

    writeFileSync(
      join(outputDir, 'electron-smoke.json'),
      JSON.stringify({ passed, checks }, null, 2),
      'utf8',
    );
    app.exit(passed ? 0 : 1);
  } catch (error) {
    checks.error = error instanceof Error ? error.stack ?? error.message : String(error);
    writeFileSync(
      join(outputDir, 'electron-smoke.json'),
      JSON.stringify({ passed: false, checks }, null, 2),
      'utf8',
    );
    app.exit(1);
  }
}

async function openDiscord(): Promise<{ ok: boolean; error?: string }> {
  const url = 'https://discord.gg/2wm2zJWECV';
  if (process.platform === 'win32') {
    const candidates = [
      process.env['PROGRAMFILES(X86)'] ? join(process.env['PROGRAMFILES(X86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
      process.env.PROGRAMFILES ? join(process.env.PROGRAMFILES, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
      process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
    ].filter(Boolean);
    const edge = candidates.find(candidate => existsSync(candidate));
    if (edge) {
      try {
        const child = spawn(edge, [url], { detached: true, stdio: 'ignore', windowsHide: true, cwd: process.cwd() });
        child.unref();
        return { ok: true };
      } catch {
        // fallback abaixo
      }
    }
  }
  try {
    await shell.openExternal(url);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function registerIpc(): void {
  ipcMain.handle(IPC.info, () => currentInfo());

  ipcMain.handle(IPC.reloadEngine, async () => {
    await initEngine();
    return currentInfo();
  });

  ipcMain.handle(IPC.chooseWorkdir, async () => {
    if (!win) return null;
    const result = await dialog.showOpenDialog(win, {
      title: 'Escolher diretório de trabalho',
      defaultPath: cmd?.getCwd() ?? desktopDir(),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return null;
    const selected = result.filePaths[0];
    settings.setSetting('WORKDIR', selected);
    engine?.setWorkdir(selected);
    await mcpManager?.setWorkdir(selected);
    engine?.setMcpClient(mcpManager?.getClient());
    cmd?.setCwd(selected);
    sendInfo();
    return currentInfo();
  });

  ipcMain.on(IPC.windowMinimize, () => win?.minimize());
  ipcMain.on(IPC.windowMaximize, () => {
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  ipcMain.on(IPC.windowClose, () => win?.close());

  ipcMain.handle(IPC.chatSend, (_event, text: unknown, messageId: unknown, images: unknown) => {
    if (typeof text !== 'string') throw new Error('mensagem inválida');
    if (!engine) throw new Error('Núcleo do Vaktor não inicializado');
    if (engine.isBusy) throw new Error('Aguarde a resposta atual terminar');
    const trimmed = text.trim();
    const attachments = sanitizeImages(images);
    if (!trimmed && attachments.length === 0) throw new Error('mensagem vazia');
    ensureConversation(trimmed || 'Imagem enviada');
    appendMessage({
      ...(typeof messageId === 'string' && messageId.trim() ? { id: messageId.trim() } : {}),
      role: 'user',
      content: trimmed,
      createdAt: Date.now(),
      ...(attachments.length > 0 ? { images: attachments } : {}),
    });
    return engine.send(trimmed, attachments);
  });

  ipcMain.handle(IPC.chatCancel, () => {
    engine?.cancel();
    cmd?.cancel();
  });

  ipcMain.handle(IPC.chatUndoTurn, (_event, runId: unknown) => {
    if (typeof runId !== 'string' || !runId.trim()) {
      return { ok: false, restored: 0, error: 'Turno inválido.' };
    }
    if (!engine) return { ok: false, restored: 0, error: 'Núcleo do Vaktor não inicializado.' };
    if (engine.isBusy) return { ok: false, restored: 0, error: 'Aguarde a resposta atual terminar.' };
    const outcome = engine.undoTurn(runId.trim());
    return outcome.ok
      ? outcome
      : { ...outcome, error: outcome.error ? redactSecrets(outcome.error) : outcome.error };
  });

  ipcMain.handle(IPC.chatNew, () => {
    engine?.newSession();
    currentConversationId = null;
    settings.setActiveConversation(null);
  });

  ipcMain.handle(IPC.chatHydrate, () => currentMessages());

  ipcMain.handle(IPC.chatRevert, (_event, messageId: unknown): ChatRevertResult => {
    if (typeof messageId !== 'string' || !messageId.trim()) {
      throw new Error('mensagem inválida');
    }
    if (!engine) throw new Error('Núcleo do Vaktor não inicializado');
    if (engine.isBusy) throw new Error('Aguarde ou pare a resposta atual para reverter');
    if (!currentConversationId) throw new Error('Nenhuma conversa ativa');

    const target = getConversationMessages(currentConversationId)
      .find(message => message.id === messageId.trim());
    if (!target) throw new Error('Mensagem não encontrada no histórico atual');
    if (target.role !== 'user') throw new Error('Só é possível reverter mensagens do usuário');
    if (!truncateConversationFromMessage(currentConversationId, target.id)) {
      throw new Error('Não foi possível reverter a mensagem');
    }

    const remaining = currentMessages();
    engine.hydrate(remaining);
    sendInfo();
    return { messages: remaining, text: target.content };
  });

  ipcMain.handle(IPC.imageRead, async (_event, rawPath: unknown): Promise<string | null> => {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
    const workdir = resolve(engine?.getWorkdir() ?? process.cwd());
    const target = resolve(workdir, rawPath.trim());
    const allowed = target === workdir
      || target.startsWith(`${workdir}\\`)
      || target.startsWith(`${workdir}/`);
    if (!allowed) return null;
    try {
      const stat = statSync(target);
      if (!stat.isFile() || stat.size > 20 * 1024 * 1024) return null;
      const ext = target.split('.').pop()?.toLowerCase() ?? '';
      const media = ext === 'jpg' || ext === 'jpeg'
        ? 'image/jpeg'
        : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/png';
      return `data:${media};base64,${readFileSync(target).toString('base64')}`;
    } catch {
      return null;
    }
  });


  ipcMain.handle(IPC.mediaSaveAs, async (_event, sourcePath: unknown, defaultName: unknown) => {
    if (typeof sourcePath !== 'string' || !sourcePath.trim()) return { saved: false };
    const result = await dialog.showSaveDialog({
      defaultPath: typeof defaultName === 'string' && defaultName.trim() ? defaultName.trim() : 'vaktor-media',
    });
    if (result.canceled || !result.filePath) return { saved: false };
    try {
      copyFileSync(sourcePath, result.filePath);
      return { saved: true };
    } catch {
      return { saved: false };
    }
  });

  ipcMain.handle(IPC.mediaCopyImage, async (_event, sourcePath: unknown) => {
    if (typeof sourcePath !== 'string' || !sourcePath.trim()) return { copied: false };
    try {
      const image = nativeImage.createFromPath(sourcePath);
      if (image.isEmpty()) return { copied: false };
      const png = image.toPNG();
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([png.buffer as ArrayBuffer], { type: 'image/png' }) })]);
      return { copied: true };
    } catch {
      return { copied: false };
    }
  });

  ipcMain.handle(IPC.localModelsList, () => listOllamaModels());

  ipcMain.handle(IPC.localModelPull, async (event, modelId: unknown) => {
    if (typeof modelId !== 'string' || !modelId.trim()) return listOllamaModels();
    const id = modelId.trim();
    try {
      const response = await fetch('http://localhost:11434/api/pull', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: id, stream: true }),
      });
      if (!response.ok || !response.body) throw new Error(`Ollama ${response.status}`);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const catalog = LOCAL_MODEL_CATALOG.find(model => model.id === id);
      const send = (status: string, downloaded = 0, total = 0): void => {
        const bytes = total > 0 ? total : (catalog ? catalog.sizeMb * 1024 * 1024 : 0);
        const percent = bytes > 0 ? Math.min(100, Math.round((downloaded / bytes) * 100)) : 0;
        event.sender.send(IPC.localModelPull, { id, percent, downloadedBytes: downloaded, totalBytes: bytes, status });
      };
      send('pulling');
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line) as { status?: string; completed?: number; total?: number };
            send(parsed.status ?? 'pulling', parsed.completed ?? 0, parsed.total ?? 0);
          } catch {
            // Linha parcial de progresso é ignorada.
          }
        }
      }
      send('success');
    } catch {
      event.sender.send(IPC.localModelPull, {
        id,
        percent: 0,
        downloadedBytes: 0,
        totalBytes: 0,
        status: 'Ollama indisponível (localhost:11434).',
      });
    }
    return listOllamaModels();
  });

  ipcMain.handle(IPC.commandRun, async (_event, text: unknown): Promise<CommandResult> => {
    if (typeof text !== 'string') return { text: 'comando inválido', error: true };
    if (!engine) return { text: 'Núcleo do Vaktor não inicializado', error: true };
    const result = await engine.runCommand(text);
    if (result.clear) currentConversationId = null;
    return result;
  });

  ipcMain.handle(IPC.orchestratorPlan, async (_event, taskPrompt: unknown) => {
    if (typeof taskPrompt !== 'string' || !taskPrompt.trim()) throw new Error('Informe a tarefa do orquestrador.');
    if (!engine) throw new Error('Núcleo do Vaktor não inicializado');
    const result = await engine.generateOrchestrationPlan(taskPrompt.trim().slice(0, 20_000));
    return {
      ...result,
      error: result.error ? redactSecrets(result.error) : result.error,
    };
  });

  ipcMain.handle(IPC.orchestratorRun, async (_event, request: unknown) => {
    if (!request || typeof request !== 'object') throw new Error('Pedido de orquestração inválido.');
    const input = request as OrchestratorRunRequest;
    if (typeof input.taskPrompt !== 'string' || !input.taskPrompt.trim()) {
      throw new Error('Informe a tarefa do orquestrador.');
    }
    if (!engine) throw new Error('Núcleo do Vaktor não inicializado');
    const plan = input.plan && typeof input.plan === 'object'
      ? (input.plan as OrchestrationPlan)
      : undefined;
    const result = await engine.runOrchestration({
      taskPrompt: input.taskPrompt.trim().slice(0, 20_000),
      ...(plan ? { plan } : {}),
    });
    return sanitizeOrchestrationResult(result);
  });

  ipcMain.handle(IPC.chatAppendAssistant, (_event, text: unknown, model: unknown): UiMessage => {
    if (typeof text !== 'string' || !text.trim()) throw new Error('Resumo vazio.');
    if (!engine) throw new Error('Núcleo do Vaktor não inicializado');
    const content = sanitizeMarkdownText(redactSecrets(text)).slice(0, 80_000);
    appendMessage({
      role: 'assistant',
      content,
      createdAt: Date.now(),
      ...(typeof model === 'string' && model.trim() ? { model: model.trim().slice(0, 200) } : {}),
    });
    const messages = currentMessages();
    const last = messages[messages.length - 1];
    if (!last) throw new Error('Não foi possível inserir o resumo na conversa.');
    return last;
  });

  ipcMain.handle(IPC.modelsList, (): ModelOption[] => engine?.listModels() ?? []);

  ipcMain.handle(IPC.modelsSelect, (_event, id: unknown) => {
    if (typeof id !== 'string' || !id.trim()) throw new Error('modelo inválido');
    if (!engine) throw new Error('Núcleo do Vaktor não inicializado');
    engine.selectModel(id.trim());
    return currentInfo();
  });

  ipcMain.handle(IPC.mcpList, () => mcpManager?.list() ?? []);
  ipcMain.handle(IPC.mcpSave, async (_event, raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('Configuração MCP inválida.');
    const input = raw as McpServerInput;
    const secrets = (raw as Record<string, unknown>)['secrets'];
    if (secrets !== undefined && (!secrets || typeof secrets !== 'object' || Array.isArray(secrets))) throw new Error('Segredos MCP inválidos.');
    await mcpManager?.save(input, (secrets ?? {}) as Record<string, string>);
    engine?.setMcpClient(mcpManager?.getClient());
  });
  ipcMain.handle(IPC.mcpConnect, async (_event, name: unknown) => {
    if (typeof name !== 'string') throw new Error('Servidor MCP inválido.');
    try { await mcpManager?.connect(name); } catch (error) { throw new Error(redactSecrets(error instanceof Error ? error.message : String(error))); }
    return mcpManager?.list() ?? [];
  });
  ipcMain.handle(IPC.mcpDisconnect, async (_event, name: unknown) => {
    if (typeof name !== 'string') throw new Error('Servidor MCP inválido.');
    await mcpManager?.disconnect(name);
    return mcpManager?.list() ?? [];
  });
  ipcMain.handle(IPC.mcpRemove, async (_event, name: unknown) => {
    if (typeof name !== 'string') throw new Error('Servidor MCP inválido.');
    await mcpManager?.remove(name);
    return mcpManager?.list() ?? [];
  });
  ipcMain.handle(IPC.mcpReload, async () => {
    await mcpManager?.reload();
    engine?.setMcpClient(mcpManager?.getClient());
    return mcpManager?.list() ?? [];
  });
  ipcMain.handle(IPC.mcpOpenConfig, async () => {
    const path = join(dataDir, 'mcp.json');
    if (!existsSync(path)) writeFileSync(path, '[]\n', 'utf8');
    const error = await shell.openPath(path);
    if (error) throw new Error('Não foi possível abrir o arquivo de configuração MCP.');
    return { path };
  });

  ipcMain.on(IPC.approvalRespond, (_event, id: unknown, approved: unknown) => {
    if (typeof id !== 'string') return;
    finishApproval(id, approved === true);
  });

  ipcMain.handle(IPC.historyList, (): HistoryConversation[] => listConversations());

  ipcMain.handle(IPC.historyOpen, (_event, id: unknown): UiMessage[] => {
    if (typeof id !== 'string') return [];
    const messages = getConversationMessages(id).map(mapStoredMessage);
    currentConversationId = id;
    settings.setActiveConversation(id);
    engine?.newSession();
    engine?.hydrate(messages);
    sendInfo();
    return messages;
  });

  ipcMain.handle(IPC.historyDelete, (_event, id: unknown): HistoryConversation[] => {
    if (typeof id === 'string') {
      deleteConversation(id);
      if (currentConversationId === id) {
        currentConversationId = null;
        settings.setActiveConversation(null);
        engine?.newSession();
      }
    }
    return listConversations();
  });

  ipcMain.handle(IPC.apiKeysList, async (): Promise<ApiKeyEntry[]> => settings.listApiKeys());

  ipcMain.handle(IPC.apiKeysSave, async (_event, entries: unknown) => {
    if (!Array.isArray(entries)) throw new Error('lista de chaves inválida');
    const sanitized: ApiKeyEntry[] = entries
      .filter((entry): entry is ApiKeyEntry =>
        Boolean(entry && typeof entry === 'object' && typeof entry.key === 'string' && typeof entry.value === 'string'))
      .map(entry => ({
        key: entry.key,
        label: typeof entry.label === 'string' ? entry.label : entry.key,
        value: entry.value,
        ...(typeof entry.group === 'string' ? { group: entry.group } : {}),
        ...(entry.custom ? { custom: true } : {}),
        ...(typeof entry.pool === 'string' ? { pool: entry.pool } : {}),
      }));
    await settings.saveApiKeys(sanitized);
    process.env.VAKTOR_ENV_OVERRIDE = '1';
    await initEngine();
    return currentInfo();
  });

  ipcMain.handle(IPC.apiKeysRestoreDefault, async () => {
    if (!engine) throw new Error('Núcleo do Vaktor não inicializado');
    await settings.restoreDefaultApiKeys();
    process.env.VAKTOR_ENV_OVERRIDE = '1';
    await initEngine();
    return currentInfo();
  });

  ipcMain.handle(IPC.providersOpen, async (): Promise<{ ok: boolean; path: string; error?: string }> => {
    // Canal exato: vaktor:providers-open (IPC.providersOpen).
    // Caminho gravável fora do asar, derivado de dataDir/userData.
    const filePath = settings.providersPath;
    const parentDir = dirname(filePath);
    const diagnostic = (message: string): void => {
      try {
        appendFileSync(join(dataDir, 'logs', 'providers-open.log'), `[${new Date().toISOString()}] ${message}\n`, 'utf8');
      } catch {
        // Diagnóstico é best-effort; o erro inline no modal é o canal principal.
      }
    };
    diagnostic(`providersOpen path=${filePath} dataDir=${dataDir} userData=${safeUserDataPath()}`);
    try {
      mkdirSync(parentDir, { recursive: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      diagnostic(`mkdir falhou parent=${parentDir}: ${message}`);
      return { ok: false, path: filePath, error: `Não foi possível criar a pasta do providers.json (${parentDir}): ${message}` };
    }
    try {
      ensureCustomProvidersTemplate();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      diagnostic(`ensureCustomProvidersTemplate falhou: ${message}`);
      return { ok: false, path: filePath, error: `Não foi possível criar o providers.json: ${message}` };
    }
    if (!existsSync(filePath)) {
      try {
        writeFileSync(filePath, `${JSON.stringify({ providers: [] }, null, 2)}\n`, 'utf8');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        diagnostic(`writeFileSync falhou: ${message}`);
        return { ok: false, path: filePath, error: `Não foi possível gravar o providers.json: ${message}` };
      }
    }
    diagnostic(`providers.json pronto: ${filePath}`);

    const tryNotepad = (): Promise<boolean> => new Promise(resolveAttempt => {
      if (process.platform !== 'win32') {
        resolveAttempt(false);
        return;
      }
      const notepadPath = 'C:\\Windows\\System32\\notepad.exe';
      let settled = false;
      const finish = (value: boolean): void => {
        if (settled) return;
        settled = true;
        resolveAttempt(value);
      };
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(notepadPath, [filePath], {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
          cwd: parentDir,
        });
      } catch (error) {
        diagnostic(`spawn notepad lancou: ${error instanceof Error ? error.message : String(error)}`);
        finish(false);
        return;
      }
      child.on('error', error => {
        diagnostic(`spawn notepad error: ${error instanceof Error ? error.message : String(error)}`);
        finish(false);
      });
      child.on('spawn', () => {
        diagnostic(`notepad spawned pid=${child.pid ?? '?'} path=${filePath}`);
        try { child.unref(); } catch { /* ignore */ }
        finish(true);
      });
      setTimeout(() => finish(false), 1500).unref?.();
    });

    let opened = false;
    if (process.platform === 'win32') {
      opened = await tryNotepad();
      if (!opened) diagnostic('notepad falhou; tentando shell.openPath');
    }
    if (!opened) {
      const openError = await shell.openPath(filePath).catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
      if (!openError) {
        opened = true;
        diagnostic(`shell.openPath abriu: ${filePath}`);
      } else {
        diagnostic(`shell.openPath falhou: ${openError}`);
      }
    }
    if (!opened) {
      try {
        shell.showItemInFolder(filePath);
        opened = true;
        diagnostic(`showItemInFolder: ${filePath}`);
      } catch (error) {
        diagnostic(`showItemInFolder falhou: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    scheduleProvidersReload();
    if (!opened) {
      return { ok: false, path: filePath, error: `Não foi possível abrir o arquivo. Caminho completo: ${filePath}` };
    }
    return { ok: true, path: filePath };
  });
  ipcMain.handle(IPC.providersList, (): CustomProviderView[] =>
    loadCustomProviders().map(customProviderView));

  ipcMain.handle(IPC.providerKeyUpdate, (_event, ref: unknown, apiKey: unknown) => {
    if (typeof ref !== 'string' || typeof apiKey !== 'string') {
      return { ok: false, error: 'Requisição inválida.' };
    }
    try {
      updateCustomProviderApiKey(ref, apiKey);
      sendInfo();
      return { ok: true };
    } catch (error) {
      return { ok: false, error: redactSecrets(error instanceof Error ? error.message : String(error)) };
    }
  });

  ipcMain.handle(IPC.providerPoolUpdate, (_event, ref: unknown, apiKeys: unknown) => {
    const refText = typeof ref === 'string' || typeof ref === 'number' ? String(ref) : '';
    if (
      !refText
      || !Array.isArray(apiKeys)
      || apiKeys.length > 1000
      || !apiKeys.every(item => typeof item === 'string' && item.length <= 512)
    ) {
      return { ok: false, error: 'Requisição inválida.' };
    }
    try {
      updateCustomProviderPool(refText, apiKeys as string[]);
      sendInfo();
      return { ok: true };
    } catch (error) {
      return { ok: false, error: redactSecrets(error instanceof Error ? error.message : String(error)) };
    }
  });

  ipcMain.handle(IPC.providerPoolTest, async (_event, ref: unknown, apiKeys: unknown, options: unknown) => {
    const refText = typeof ref === 'string' || typeof ref === 'number' ? String(ref) : '';
    if (
      !refText
      || !Array.isArray(apiKeys)
      || apiKeys.length > 1000
      || !apiKeys.every(item => typeof item === 'string' && item.length <= 512)
    ) {
      return { ok: false, validIndexes: [], invalid: [], error: 'Requisição inválida.' };
    }
    const provider = loadCustomProviders().find(item =>
      item.id === refText || (item.externalId !== undefined && String(item.externalId) === refText));
    if (!provider) {
      return { ok: false, validIndexes: [], invalid: [], error: 'Provedor personalizado não encontrado.' };
    }
    try {
      const model = options && typeof options === 'object'
        && typeof (options as { model?: unknown }).model === 'string'
        ? (options as { model: string }).model.trim().slice(0, 200)
        : '';
      const result = await testCustomProviderPoolKeys(provider.baseUrl, apiKeys as string[], {
        ...(model ? { model } : {}),
        ...(provider.chatApi ? { chatUrl: provider.chatApi } : {}),
      });
      return { ok: true, validIndexes: result.validIndexes, invalid: result.invalid };
    } catch (error) {
      return {
        ok: false,
        validIndexes: [],
        invalid: [],
        error: redactSecrets(error instanceof Error ? error.message : String(error)),
      };
    }
  });

  ipcMain.handle(IPC.echoModelsTest, async (_event, keys: unknown) => {
    const list = Array.isArray(keys) ? keys : [];
    if (
      list.length > 1000
      || !list.every(item => typeof item === 'string' && item.length <= 512)
    ) {
      return { ok: false, results: [], working: [], failed: [], error: 'Requisição inválida.' };
    }
    const candidates = [...new Set(list.map(item => item.trim()).filter(Boolean))];
    if (candidates.length === 0) {
      return { ok: false, results: [], working: [], failed: [], error: 'Nenhuma chave Echo Free configurada.' };
    }
    try {
      const test = await testCustomProviderPoolKeys(ECHO_BASE_URL, candidates, {
        model: 'gpt-3.5-turbo',
        chatUrl: `${ECHO_BASE_URL}/chat/completions`,
      });
      const results: ProviderModelTestResult[] = candidates.map((_key, index) => {
        const invalid = test.invalid.find(item => item.index === index);
        if (!invalid) return { model: `Echo Free · chave #${index + 1}`, status: 'ok', reason: 'ok' };
        return {
          model: `Echo Free · chave #${index + 1}`,
          status: invalid.status === 0 ? 'timeout' : 'error',
          reason: invalid.status === 0
            ? 'timeout'
            : invalid.status === 401 || invalid.status === 403
              ? 'auth'
              : invalid.status === 429
                ? 'rate_limit'
                : 'error',
          ...(invalid.status === 0
            ? { detail: 'timeout/rede' }
            : { detail: `HTTP ${invalid.status}` }),
        };
      });
      return {
        ok: true,
        results,
        working: results.filter(item => item.status === 'ok').map(item => item.model),
        failed: results.filter(item => item.status !== 'ok').map(item => item.model),
      };
    } catch (error) {
      return {
        ok: false,
        results: [],
        working: [],
        failed: [],
        error: redactSecrets(error instanceof Error ? error.message : String(error)),
      };
    }
  });

  ipcMain.handle(IPC.providerModelsTest, async (event, ref: unknown, options: unknown) => {
    const fail = (message: string) => ({ ok: false, results: [], working: [], failed: [], error: message });
    const refText = typeof ref === 'string' || typeof ref === 'number' ? String(ref).trim() : '';
    if (!refText) return fail('Informe um provedor cadastrado no providers.json.');
    let provider: CustomProviderConfig;
    try {
      provider = resolveCustomProviderForModelTest(refText);
    } catch (error) {
      return fail(redactSecrets(error instanceof Error ? error.message : String(error)));
    }
    if (activeModelTests.has(provider.id)) {
      return fail('Já existe um teste de modelos em andamento.');
    }
    const raw = options && typeof options === 'object'
      ? options as { timeoutMs?: unknown; apply?: unknown }
      : {};
    const timeoutMs = typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs)
      ? raw.timeoutMs
      : undefined;
    const apply = raw.apply === true;
    const controller = new AbortController();
    activeModelTests.set(provider.id, controller);
    const abortOnDestroy = (): void => controller.abort();
    event.sender.once('destroyed', abortOnDestroy);
    try {
      const outcome = await testCustomProviderModels(provider.id, {
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        apply,
        signal: controller.signal,
        onProgress: progress => {
          if (!event.sender.isDestroyed()) {
            event.sender.send(IPC.eventProviderModelsProgress, progress);
          }
        },
      });
      if (apply && outcome.working.length > 0) sendInfo();
      return {
        ok: true,
        results: outcome.results,
        working: outcome.working,
        failed: outcome.failed,
        canceled: outcome.canceled,
        ...(outcome.backupPath ? { backupPath: outcome.backupPath } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        results: [],
        working: [],
        failed: [],
        error: redactSecrets(error instanceof Error ? error.message : String(error)),
      };
    } finally {
      activeModelTests.delete(provider.id);
      event.sender.removeListener('destroyed', abortOnDestroy);
    }
  });

  ipcMain.handle(IPC.providerModelsCancel, (_event, ref: unknown) => {
    const refText = typeof ref === 'string' || typeof ref === 'number' ? String(ref).trim() : '';
    const provider = refText
      ? loadCustomProviders().find(item =>
        item.id === refText || (item.externalId !== undefined && String(item.externalId) === refText))
      : undefined;
    const controller = (provider ? activeModelTests.get(provider.id) : undefined)
      ?? (refText ? activeModelTests.get(refText) : undefined);
    if (!controller) {
      return {
        ok: false,
        error: provider || refText
          ? 'Nenhum teste em andamento.'
          : 'Provedor personalizado não encontrado.',
      };
    }
    controller.abort();
    return { ok: true };
  });

  ipcMain.handle(IPC.providerBackupList, () => listCustomProviderBackups());

  ipcMain.handle(IPC.providerBackupRestore, (_event, name: unknown) => {
    try {
      const result = restoreCustomProviderBackup(typeof name === 'string' ? name : undefined);
      sendInfo();
      return { ok: true, path: result.path, backup: result.backup };
    } catch (error) {
      return { ok: false, error: redactSecrets(error instanceof Error ? error.message : String(error)) };
    }
  });

  ipcMain.handle(IPC.providerRemove, (_event, ref: unknown) => {
    if (typeof ref !== 'string') {
      return { ok: false, error: 'Requisição inválida.' };
    }
    try {
      if (!deleteCustomProviderByRef(ref)) {
        return { ok: false, error: 'Provedor personalizado não encontrado.' };
      }
      sendInfo();
      return { ok: true };
    } catch (error) {
      return { ok: false, error: redactSecrets(error instanceof Error ? error.message : String(error)) };
    }
  });

  ipcMain.handle(IPC.voiceModelSet, (_event, value: unknown) => {
    const requested = typeof value === 'string' ? value.trim().slice(0, 80) : '';
    const model = requested.toLowerCase() === 'auto' ? '' : requested;
    settings.setSetting('VOICE_TRANSCRIPTION_MODEL', model || null);
    return currentInfo();
  });

  ipcMain.handle(IPC.memoryGet, () => learnedMemoryView());
  ipcMain.handle(IPC.memoryUpsert, (_event, category: unknown, text: unknown) => {
    if ((category === 'global' || category === 'lesson') && typeof text === 'string') {
      if (category === 'global') learnedMemoryStore.upsertGlobalRule(text);
      else learnedMemoryStore.upsertLesson(text);
    }
    return learnedMemoryView();
  });
  ipcMain.handle(IPC.memoryUpdate, (_event, category: unknown, id: unknown, text: unknown) => {
    if ((category === 'global' || category === 'lesson') && typeof id === 'string' && typeof text === 'string') {
      learnedMemoryStore.updateItem(category, id, text);
    }
    return learnedMemoryView();
  });
  ipcMain.handle(IPC.memoryDelete, (_event, category: unknown, id: unknown) => {
    if ((category === 'global' || category === 'lesson') && typeof id === 'string') {
      learnedMemoryStore.removeItem(category, id);
    }
    return learnedMemoryView();
  });
  ipcMain.handle(IPC.memoryClear, () => {
    learnedMemoryStore.clearAll();
    return learnedMemoryView();
  });
  ipcMain.handle(IPC.memorySetAutoLearn, (_event, enabled: unknown) => {
    learnedMemoryStore.setAutoLearn(enabled === true);
    return learnedMemoryView();
  });

  ipcMain.handle(IPC.skillsList, () => skillsView());
  ipcMain.handle(IPC.skillCreate, (_event, input: unknown) => {
    const raw = (input && typeof input === 'object' ? input : {}) as { name?: unknown; description?: unknown; prompt?: unknown; scope?: unknown };
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    const description = typeof raw.description === 'string' ? raw.description.trim() : '';
    const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : '';
    const scope: SkillScope = raw.scope === 'global' ? 'global' : 'project';
    if (!name || !prompt) throw new Error('Nome e prompt da skill são obrigatórios.');
    const workdir = engine?.getWorkdir() ?? resolveWorkdir(settings.getSetting('WORKDIR'));
    const baseDir = scope === 'global' ? globalSkillsDir(dataDir) : projectSkillsDir(workdir);
    writeSkillPackage(baseDir, { id: name, name, description: description || name, prompt });
    refreshDynamicSkills(workdir);
    return skillsView();
  });
  ipcMain.handle(IPC.skillToggle, (_event, id: unknown, scope: unknown, enabled: unknown) => {
    if (typeof id === 'string' && (scope === 'builtin' || scope === 'global' || scope === 'project')) {
      engine?.toggleDisabledSkill(id, enabled === true);
    }
    return skillsView();
  });
  ipcMain.handle(IPC.skillsSetEnabled, (_event, enabled: unknown) => {
    engine?.setSkillsEnabled(enabled === true);
    return skillsView();
  });
  ipcMain.handle(IPC.skillImportZip, async (_event, zipPath: unknown, scope: unknown) => {
    if (typeof zipPath !== 'string' || !zipPath.trim()) throw new Error('Selecione um arquivo .zip válido.');
    const chosenScope: SkillScope = scope === 'global' ? 'global' : 'project';
    const workdir = engine?.getWorkdir() ?? resolveWorkdir(settings.getSetting('WORKDIR'));
    const baseDir = chosenScope === 'global' ? globalSkillsDir(dataDir) : projectSkillsDir(workdir);
    await importSkillZip(zipPath, baseDir);
    refreshDynamicSkills(workdir);
    return skillsView();
  });
  ipcMain.handle(IPC.transcribeAudio, async (_event, request: unknown): Promise<TranscriptionResult> => {
    if (!engine) {
      return { ok: false, text: '', error: 'Nucleo do Vaktor nao inicializado.' };
    }
    if (!request || typeof request !== 'object') {
      return { ok: false, text: '', error: 'Pedido de transcricao invalido.' };
    }
    const raw = request as {
      audio?: unknown; mimeType?: unknown; language?: unknown; model?: unknown; durationMs?: unknown;
    };
    const audio = raw.audio instanceof ArrayBuffer
      ? new Uint8Array(raw.audio)
      : raw.audio instanceof Uint8Array
        ? raw.audio
        : null;
    if (!audio || audio.length === 0) {
      return { ok: false, text: '', error: 'O áudio gravado está vazio.' };
    }
    const mimeType = typeof raw.mimeType === 'string' && raw.mimeType.trim()
      ? raw.mimeType.trim()
      : 'audio/webm';
    const language = typeof raw.language === 'string' && raw.language.trim()
      ? raw.language.trim()
      : 'pt';
    const durationMs = typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs)
      ? raw.durationMs
      : undefined;
    return engine.transcribeAudio(audio, mimeType, '', language, durationMs);
  });

  ipcMain.handle(IPC.documentExtract, async (_event, filePath: unknown) => {
    if (typeof filePath !== 'string' || !filePath.trim()) {
      throw new Error('Caminho do documento inválido.');
    }
    return extractDocumentFile(filePath.trim());
  });
  ipcMain.handle(IPC.videoAnalyze, async (_event, request: unknown) => {
    if (!engine) {
      return { frames: [], notes: ['Núcleo do Vaktor não inicializado.'] };
    }
    if (!request || typeof request !== 'object') {
      return { frames: [], notes: ['Pedido de análise de vídeo inválido.'] };
    }
    const raw = request as { kind?: unknown; url?: unknown; path?: unknown; name?: unknown };
    const transcribe = async (audio: Uint8Array, mimeType: string) =>
      engine!.transcribeAudio(audio, mimeType, '', 'pt');
    if (raw.kind === 'youtube' && typeof raw.url === 'string' && youtubeVideoId(raw.url)) {
      return analyzeYouTubeVideo(raw.url, transcribe);
    }
    if (raw.kind === 'file' && typeof raw.path === 'string' && raw.path.trim()) {
      const analysis = await analyzeVideoFile(raw.path, transcribe);
      const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : undefined;
      return name ? { ...analysis, title: analysis.title ?? name } : analysis;
    }
    return { frames: [], notes: ['Pedido de análise de vídeo inválido.'] };
  });

  ipcMain.handle(IPC.speakText, async (_event, request: unknown): Promise<SpeechResult> => {
    if (!request || typeof request !== 'object') {
      return { ok: false, text: '', error: 'Pedido de voz inválido.' };
    }
    const raw = request as { text?: unknown; language?: unknown; rate?: unknown };
    const text = typeof raw.text === 'string' ? raw.text : '';
    const language = typeof raw.language === 'string' ? raw.language.trim().slice(0, 20) : 'pt-BR';
    const rate = typeof raw.rate === 'number' && Number.isFinite(raw.rate) ? raw.rate : null;
    return synthesizeSpeech(rate === null ? { text, language } : { text, language, rate });
  });

  ipcMain.handle(IPC.openDiscord, () => openDiscord());

  ipcMain.handle(IPC.permissionsGet, (): PermissionState => permissionState());

  ipcMain.handle(IPC.permissionsSave, (_event, input: unknown): PermissionState => {
    const record = input && typeof input === 'object' && !Array.isArray(input)
      ? input as Record<string, unknown>
      : {};
    const saved = settings.savePermissions({
      scope: record['scope'] === 'all' ? 'all' : 'project',
      files: record['files'] !== false,
      terminal: record['terminal'] !== false,
      web: record['web'] !== false,
      network: record['network'] !== false,
      admin: record['admin'] === true,
    });
    engine?.setPermissions(saved);
    sendInfo();
    return permissionState();
  });

  ipcMain.handle(IPC.permissionsRestartAdmin, async (): Promise<{ ok: boolean; error?: string }> => {
    if (process.platform !== 'win32') {
      return { ok: false, error: 'elevação disponível apenas no Windows' };
    }
    settings.setActiveConversation(currentConversationId);
    const workdir = engine?.getWorkdir() ?? resolveWorkdir(settings.getSetting('WORKDIR'));
    const execPath = (app.isPackaged && process.env['PORTABLE_EXECUTABLE_FILE'])
      ? process.env['PORTABLE_EXECUTABLE_FILE']
      : process.execPath;
    const args = app.isPackaged ? [] : [app.getAppPath()];
    app.releaseSingleInstanceLock();
    const result = await restartAsAdmin(execPath, args, workdir);
    if (!result.ok) {
      app.requestSingleInstanceLock();
      return result;
    }
    setTimeout(() => {
      quitting = true;
      app.exit(0);
    }, 150);
    return { ok: true };
  });

  ipcMain.handle(IPC.permissionsRunElevated, async (_event, command: unknown): Promise<CmdResult> => {
    if (typeof command !== 'string' || !command.trim()) {
      throw new Error('comando inválido');
    }
    const permissions = settings.getPermissions();
    if (permissions.scope !== 'all' && !permissions.admin) {
      return {
        ok: false,
        output: 'ative "Modo Administrador" antes de executar comandos elevados',
        exitCode: 1,
        cwd: engine?.getWorkdir() ?? process.cwd(),
        durationMs: 0,
        command: command.trim(),
      };
    }
    const cwd = engine?.getWorkdir() ?? process.cwd();
    const result = await runElevatedCommand(command.trim(), cwd);
    recordCommand(command.trim(), result);
    return result;
  });

  ipcMain.handle(IPC.updateCheck, async () => {
    const info = await refreshUpdateInfo(true);
    return info && !isUpdateDismissed(info.latestVersion) ? info : null;
  });

  ipcMain.handle(IPC.updateDismiss, (_event, version: unknown) => {
    if (typeof version !== 'string' || !version.trim()) return;
    dismissUpdate(version.trim());
    if (updateInfo?.latestVersion === version.trim()) updateInfo = null;
    sendInfo();
  });

  ipcMain.handle(IPC.updateInstall, async (): Promise<{ ok: boolean; error?: string }> => {
    const result = await installVaktorUpdate();
    return result.ok ? { ok: true } : { ok: false, error: result.error ?? 'falha ao atualizar' };
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setAppUserModelId('com.vaktor.app');
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.whenReady().then(async () => {
    cleanupStaleVideoTempDirs();
    // Primeira execução: installer visível uma única vez (fora do smoke).
    const installerScript = [
      join(process.resourcesPath, 'installer.ps1'),
      join(app.getAppPath(), 'scripts', 'installer.ps1'),
      join(process.cwd(), 'scripts', 'installer.ps1'),
    ].find(candidate => existsSync(candidate)) ?? '';
    if (installerScript) {
      await ensureRuntimeInstalled(dataDir, installerScript, message => settings.appendLog('error', message));
    }
    settings.ensureLayout([
      join(process.resourcesPath, 'defaults', '.env.example'),
      join(app.getAppPath(), '.env.example'),
      join(process.cwd(), '.env.example'),
    ]);
    process.env.VAKTOR_DATA_DIR = dataDir;
    if (!process.env.VAKTOR_PROVIDERS_FILE) {
      process.env.VAKTOR_PROVIDERS_FILE = settings.providersPath;
    }
    process.env.VAKTOR_ENV_FILE = configPath;
    process.env.VAKTOR_ENV_OVERRIDE = '1';
    try {
      await initializeProviderSecretCipher(dataDir);
    } catch (error) {
      setProviderSecretCipher(null);
      settings.appendLog('error', `segredos de providers: ${error instanceof Error ? error.message : String(error)}`);
    }
    await settings.applyStoredSecrets();
    await initializeDatabase();

    adminStatus = await detectAdminStatus();
    const storedConversation = settings.getActiveConversation();
    if (storedConversation && listConversations().some(item => item.id === storedConversation)) {
      currentConversationId = storedConversation;
    }

    const workdir = resolveWorkdir(settings.getSetting('WORKDIR'));
    if (!settings.getSetting('WORKDIR')) settings.setSetting('WORKDIR', workdir);
    cmd = new CmdRunner(workdir, settings, next => {
      settings.setSetting('WORKDIR', next);
      engine?.setWorkdir(next);
      const targetManager = mcpManager;
      if (targetManager) {
        void targetManager.setWorkdir(next)
          .then(() => {
            if (mcpManager === targetManager) engine?.setMcpClient(targetManager.getClient());
          })
          .catch(error => settings.appendLog('error', `MCP workdir: ${error instanceof Error ? error.message : String(error)}`));
      }
      engine?.setMcpClient(targetManager?.getClient());
      sendInfo();
    });
    const mcpSecrets = (await safeStorageEncryptionAvailable()) ? {
      encrypt: (value: string) => safeStorage.encryptStringAsync(value),
      decrypt: (value: Buffer) => decryptSafeStorageString(value),
    } : undefined;
    mcpManager = new McpManager(dataDir, mcpSecrets);
    await mcpManager.setWorkdir(workdir);
    void mcpManager.connectEnabled();

    settings.appendLog('vaktor', `iniciando ${app.getVersion()} data=${dataDir} workdir=${workdir}`);
    registerIpc();
    startProvidersWatcher();
    void reloadCustomProviders();
    const engineTask = Promise.resolve().then(() => initEngine());
    await createWindow();
    const promptTask = preloadPromptTemplates()
      .then(templates => {
        for (const warning of templates.warnings) settings.appendLog('vaktor', warning);
        settings.appendLog(
          'vaktor',
          `VAKTOR_SYSTEM_PROMPT.md: base=${templates.base.length} chat=${templates.chat.length} code=${templates.codeMode.length} caracteres`,
        );
      })
      .catch(error => {
        settings.appendLog('vaktor', `prompts: falha no preload (${error instanceof Error ? error.message : String(error)})`);
        if (isSmoke) throw error;
      });
    if (isSmoke) {
      await Promise.all([engineTask, promptTask]);
      win?.showInactive();
      if (win) await runSmoke(win);
    } else {
      void engineTask.catch(error => {
        settings.appendLog('error', `engine init: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
      });
    }
    scheduleUpdateChecks();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) void createWindow();
    });
  }).catch(error => {
    settings.appendLog('error', `falha ao iniciar: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    if (isSmoke) app.exit(1);
  });

  app.on('before-quit', event => {
    if (quitting) return;
    quitting = true;
    event.preventDefault();
    for (const [id] of approvalWaiters) finishApproval(id, false);
    if (providersWatchTimer) clearTimeout(providersWatchTimer);
    providersWatcher?.close();
    if (updateTimer) clearInterval(updateTimer);
    cmd?.cancel();
    engine?.dispose();
    settings.appendLog('vaktor', 'encerrando');
    void Promise.allSettled([closeBrowser(), mcpManager?.close() ?? Promise.resolve()])
      .catch(() => undefined)
      .finally(() => app.quit());
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
