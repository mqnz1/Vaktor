import type { PermissionScope, ToolPermissions } from '../../src/tools/permissions.js';
import type {
  CognitivePhase,
  CognitivePlan,
  CognitiveRoute,
  WorkingMemory,
} from '../../src/agent/cognition-types.js';

export type PermissionSettings = ToolPermissions;
export type { PermissionScope };

export interface AdminStatus {
  elevated: boolean;
  platform: string;
  label: 'Admin Ativo' | 'Modo Padrão';
}

export interface PermissionState {
  settings: PermissionSettings;
  admin: AdminStatus;
  workdir: string;
}

export type AgentEventPayload =
  | { type: 'tool_start'; name: string; args: Record<string, unknown> }
  | {
      type: 'tool_end';
      name: string;
      args: Record<string, unknown>;
      ok: boolean;
      preview: string;
      output?: string;
      meta?: {
        path?: string;
        change?: 'create' | 'overwrite' | 'patch' | 'delete';
        added?: number;
        removed?: number;
        diff?: string;
        total?: number;
        nextOffset?: number;
        errorCode?: string;
        rva?: number;
        va?: string;
        fileOffset?: number;
        section?: string;
      };
    }
  | { type: 'verify_start'; command: string }
  | { type: 'verify_end'; ok: boolean; output: string }
  | { type: 'repair'; attempt: number; maxAttempts: number; errors: string[] }
  | {
      type: 'cognition';
      phase: CognitivePhase;
      route: CognitiveRoute;
      detail: string;
      plan?: CognitivePlan;
      memory?: WorkingMemory;
    }
  | { type: 'status'; text: string }
  | { type: 'assistant_text'; text: string }
  | { type: 'error'; message: string }
  | { type: 'done'; text: string; iterations: number; toolCalls: number };

export type UiRole = 'user' | 'assistant' | 'system';

export interface ImageAttachment {
  id: string;
  name: string;
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  /** Data URL completa: data:image/png;base64,... */
  dataUrl: string;
  size?: number;
}

export interface VideoFrame {
  timestamp: number;
  dataUrl: string;
}

export interface VideoAnalysis {
  title?: string | undefined;
  durationSeconds?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  fps?: number | undefined;
  transcript?: string | undefined;
  frames: VideoFrame[];
  notes: string[];
}

export type VideoAnalysisRequest =
  | { kind: 'youtube'; url: string }
  | { kind: 'file'; path: string; name: string };

export interface VideoCardInfo {
  title: string;
  durationSeconds?: number | undefined;
  thumbnailDataUrl?: string | undefined;
  statusText: string;
}

export interface LearnedMemoryView {
  autoLearn: boolean;
  globalRules: Array<{ id: string; text: string }>;
  lessons: Array<{ id: string; text: string }>;
  project: {
    commands: string[];
    conventions: string[];
    resolvedIssues: string[];
    stack?: string;
  };
}

export interface LocalModelInfo {
  id: string;
  name: string;
  sizeMb: number;
  highlight: string;
  installed: boolean;
  kind: 'best' | 'fast';
}

export interface LocalModelProgress {
  id: string;
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
  status: string;
}

export type SkillScope = 'global' | 'project';

export interface SkillView {
  id: string;
  name: string;
  description: string;
  category: string;
  scope: 'builtin' | SkillScope;
  enabled: boolean;
  path?: string;
}

export interface SkillsView {
  enabled: boolean;
  builtin: SkillView[];
  global: SkillView[];
  project: SkillView[];
}
export interface DocumentCardInfo {
  name: string;
  kind: 'pdf' | 'text' | 'docx' | 'rtf';
  chars: number;
  truncated: boolean;
}

export interface DocumentExtractionResult {
  name: string;
  kind: 'pdf' | 'text' | 'docx' | 'rtf';
  text: string;
  chars: number;
  truncated: boolean;
  notes: string[];
}
export interface UiMessage {
  id: string;
  role: UiRole;
  content: string;
  createdAt: number;
  model?: string;
  reasoning?: string;
  error?: boolean;
  kind?: 'text' | 'command';
  command?: string;
  exitCode?: number;
  durationMs?: number;
  images?: ImageAttachment[];
  videos?: VideoCardInfo[];
  documents?: DocumentCardInfo[];
}

export interface CreditView {
  percentUsed: number;
}

export interface AppUpdate {
  currentVersion: string;
  latestVersion: string;
  source: 'release' | 'tag' | 'package';
  url?: string;
}

export interface AppInfo {
  version: string;
  platform: string;
  configPath: string;
  dataDir: string;
  workdir: string;
  hasApiKey: boolean;
  ready: boolean;
  engineError?: string;
  model: string;
  agentEnabled: boolean;
  credits: CreditView;
  context?: {
    tokens: number;
    windowTokens: number;
    usableTokens: number;
    percent: number;
    model: string;
  };
  historyId?: string;
  voiceModel: string;
  update?: AppUpdate;
  permissions: PermissionSettings;
  admin: AdminStatus;
}

export interface ModelOption {
  id: string;
  name: string;
  provider: string;
  providerLabel: string;
  free: boolean;
  contextWindow?: number;
}

export interface ChatSendResult {
  runId: string;
}

export interface ChatRevertResult {
  messages: UiMessage[];
  text: string;
}

export interface ChatUndoResult {
  ok: boolean;
  restored: number;
  error?: string;
}

export interface ChatDone {
  runId: string;
  text: string;
  model: string;
  reasoning?: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  agent?: {
    ok: boolean;
    iterations: number;
    toolCalls: number;
    modifiedFiles: string[];
    createdFiles?: string[];
    editedFiles?: string[];
    canUndo?: boolean;
    commands: string[];
  };
}

export interface ApprovalRequest {
  id: string;
  kind: 'agent' | 'command';
  title: string;
  detail: string;
  path?: string;
  command?: string;
}

export type OrchestratorStageId = 'planner' | 'execution' | 'validation' | 'security' | 'summary';

export interface OrchestratorFinding {
  severity: 'info' | 'warning' | 'critical';
  title: string;
  detail: string;
  file?: string;
}

export type OrchestratorRoleId =
  | 'planner'
  | 'scout'
  | 'builder_backend'
  | 'builder_frontend'
  | 'fixer';

export type OrchestratorAssignments = Record<OrchestratorRoleId, string>;

export interface OrchestrationTask {
  id: string;
  role: Exclude<OrchestratorRoleId, 'planner'>;
  title: string;
  instructions: string;
  files: string[];
  dependsOn: string[];
}

export interface OrchestrationPlan {
  summary: string;
  tasks: OrchestrationTask[];
  verification: string[];
}

export interface OrchestrationTaskResult {
  id: string;
  role: Exclude<OrchestratorRoleId, 'planner'>;
  title: string;
  status: 'pending' | 'running' | 'done' | 'failed' | 'blocked';
  ok: boolean;
  model: string;
  provider?: string;
  text: string;
  modifiedFiles: string[];
  commands: string[];
  diff?: string;
  error?: string;
  durationMs: number;
}

export interface OrchestrationEvent {
  type:
    | 'status'
    | 'plan'
    | 'task_start'
    | 'task_token'
    | 'task_done'
    | 'worker_start'
    | 'worker_token'
    | 'worker_done'
    | 'result'
    | 'error'
    | 'done';
  message: string;
  timestamp: number;
  role?: OrchestratorRoleId;
  model?: string;
  fallback?: boolean;
  finalText?: string;
  taskId?: string;
  taskTitle?: string;
  plan?: OrchestrationPlan;
  task?: OrchestrationTaskResult;
  tasks?: OrchestrationTaskResult[];
  stage?: OrchestratorStageId;
  checks?: string[];
  findings?: OrchestratorFinding[];
  summaryText?: string;
  runId?: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
  };
}

export interface OrchestrationResult {
  ok: boolean;
  finalText: string;
  model: string;
  events: OrchestrationEvent[];
  error?: string;
  runId?: string;
  plan?: OrchestrationPlan;
  tasks?: OrchestrationTaskResult[];
  checks?: string[];
  findings?: OrchestratorFinding[];
  summaryText?: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
  };
}

export interface OrchestratorPlanResult {
  ok: boolean;
  plan?: OrchestrationPlan;
  model: string;
  error?: string;
  usage?: OrchestrationResult['usage'];
}

export interface OrchestratorRunRequest {
  taskPrompt: string;
  plan?: OrchestrationPlan;
}

export type OrchestratorRunResult = OrchestrationResult;

export interface CommandResult {
  text: string;
  clear?: boolean;
  action?: 'open-settings' | 'open-history' | 'open-models' | 'open-orchestrator' | 'send-prompt' | 'open-memory' | 'open-skills';
  prompt?: string;
  modelFilter?: 'free' | 'paid';
  orchestratorTask?: string;
  orchestratorAssignments?: OrchestratorAssignments;
  error?: boolean;
}

export interface CmdResult {
  ok: boolean;
  output: string;
  exitCode: number | null;
  cwd: string;
  durationMs: number;
  command: string;
  timedOut?: boolean;
  canceled?: boolean;
}

export interface HistoryConversation {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
}

export interface ApiKeyEntry {
  key: string;
  label: string;
  value: string;
  group?: string;
  custom?: boolean;
  pool?: string;
}

export interface CustomProviderView {
  id: string;
  externalId?: number;
  name: string;
  providerApi: string;
  chatApi?: string;
  models: string[];
  modelCount: number;
  hasApiKey: boolean;
  keyCount: number;
  /** Chaves do pool para pré-preencher o modal Pool Keys (ação explícita do usuário). */
  apiKeys: string[];
  headerNames: string[];
}

export interface ProvidersChangedEvent {
  path: string;
  count: number;
  error?: string;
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

export interface ProviderModelsTestResponse {
  ok: boolean;
  results: ProviderModelTestResult[];
  working: string[];
  failed: string[];
  canceled?: boolean;
  backupPath?: string;
  error?: string;
}

export interface ProviderModelsProgressEvent extends ProviderModelTestResult {
  providerId: string;
  index: number;
  total: number;
}

export interface ProviderBackupView {
  name: string;
  path: string;
  createdAt: number;
}

export interface TranscriptionRequest {
  audio: ArrayBuffer;
  mimeType: string;
  language?: string;
  model?: string;
  durationMs?: number;
}

export interface TranscriptionResult {
  ok: boolean;
  text: string;
  error?: string;
  provider?: string;
}

export interface SpeechRequest {
  text: string;
  language?: string;
  rate?: number;
}

export interface SpeechResult {
  ok: boolean;
  text?: string;
  audio?: ArrayBuffer;
  mimeType?: string;
  provider?: string;
  error?: string;
}

export const IPC = {
  info: 'vaktor:info',
  reloadEngine: 'vaktor:engine-reload',
  chooseWorkdir: 'vaktor:choose-workdir',
  windowMinimize: 'vaktor:window-minimize',
  windowMaximize: 'vaktor:window-maximize',
  windowClose: 'vaktor:window-close',
  chatSend: 'vaktor:chat-send',
  chatCancel: 'vaktor:chat-cancel',
  chatUndoTurn: 'vaktor:chat-undo-turn',
  chatNew: 'vaktor:chat-new',
  chatHydrate: 'vaktor:chat-hydrate',
  chatRevert: 'vaktor:chat-revert',
  imageRead: 'vaktor:image-read',
  mediaSaveAs: 'vaktor:media-save-as',
  mediaCopyImage: 'vaktor:media-copy-image',
  localModelsList: 'vaktor:local-models-list',
  localModelPull: 'vaktor:local-model-pull',
  commandRun: 'vaktor:command-run',
  orchestratorPlan: 'vaktor:orchestrator-plan',
  orchestratorRun: 'vaktor:orchestrator-run',
  chatAppendAssistant: 'vaktor:chat-append-assistant',
  modelsList: 'vaktor:models-list',
  modelsSelect: 'vaktor:models-select',
  mcpList: 'vaktor:mcp-list',
  mcpSave: 'vaktor:mcp-save',
  mcpConnect: 'vaktor:mcp-connect',
  mcpDisconnect: 'vaktor:mcp-disconnect',
  mcpRemove: 'vaktor:mcp-remove',
  mcpReload: 'vaktor:mcp-reload',
  mcpOpenConfig: 'vaktor:mcp-open-config',
  creditBudgetSet: 'vaktor:credit-budget-set',
  approvalRespond: 'vaktor:approval-respond',
  historyList: 'vaktor:history-list',
  historyOpen: 'vaktor:history-open',
  historyDelete: 'vaktor:history-delete',
  apiKeysList: 'vaktor:api-keys-list',
  apiKeysSave: 'vaktor:api-keys-save',
  apiKeysRestoreDefault: 'vaktor:api-keys-restore-default',
  providersOpen: 'vaktor:providers-open',
  providersList: 'vaktor:providers-list',
  providerKeyUpdate: 'vaktor:provider-key-update',
  providerPoolUpdate: 'vaktor:provider-pool-update',
  providerPoolTest: 'vaktor:provider-pool-test',
  echoModelsTest: 'vaktor:echo-models-test',
  providerModelsTest: 'vaktor:provider-models-test',
  providerModelsCancel: 'vaktor:provider-models-cancel',
  providerBackupList: 'vaktor:provider-backup-list',
  providerBackupRestore: 'vaktor:provider-backup-restore',
  providerRemove: 'vaktor:provider-remove',
  voiceModelSet: 'vaktor:voice-model-set',
  transcribeAudio: 'vaktor:transcribe-audio',
  memoryGet: 'vaktor:memory-get',
  memoryUpsert: 'vaktor:memory-upsert',
  memoryUpdate: 'vaktor:memory-update',
  memoryDelete: 'vaktor:memory-delete',
  memoryClear: 'vaktor:memory-clear',
  memorySetAutoLearn: 'vaktor:memory-set-auto-learn',
  skillsList: 'vaktor:skills-list',
  skillCreate: 'vaktor:skill-create',
  skillToggle: 'vaktor:skill-toggle',
  skillImportZip: 'vaktor:skill-import-zip',
  skillsSetEnabled: 'vaktor:skills-set-enabled',
  videoAnalyze: 'vaktor:video-analyze',
  documentExtract: 'vaktor:document-extract',
  speakText: 'vaktor:speak-text',
  openDiscord: 'vaktor:open-discord',
  permissionsGet: 'vaktor:permissions-get',
  permissionsSave: 'vaktor:permissions-save',
  permissionsRestartAdmin: 'vaktor:permissions-restart-admin',
  permissionsRunElevated: 'vaktor:permissions-run-elevated',
  updateCheck: 'vaktor:update-check',
  updateDismiss: 'vaktor:update-dismiss',
  updateInstall: 'vaktor:update-install',
  eventPermissionsToggle: 'vaktor:event-permissions-toggle',
  eventToken: 'vaktor:event-token',
  eventAgent: 'vaktor:event-agent',
  eventDone: 'vaktor:event-done',
  eventError: 'vaktor:event-error',
  eventInfo: 'vaktor:event-info',
  eventApproval: 'vaktor:event-approval',
  eventNotice: 'vaktor:event-notice',
  eventOrchestrator: 'vaktor:event-orchestrator',
  eventProvidersChanged: 'vaktor:event-providers-changed',
  eventProviderModelsProgress: 'vaktor:event-provider-models-progress',
} as const;

export interface ChatTokenEvent {
  runId: string;
  kind: 'text' | 'reasoning';
  chunk: string;
}

export interface ChatAgentEvent {
  runId: string;
  event: AgentEventPayload;
}

export interface ChatErrorEvent {
  runId: string;
  message: string;
  aborted: boolean;
}

export interface ChatNoticeEvent {
  message: string;
  level: 'info' | 'warning';
}

export interface VaktorApi {
  info(): Promise<AppInfo>;
  reloadEngine(): Promise<AppInfo>;
  chooseWorkdir(): Promise<AppInfo | null>;
  windowMinimize(): void;
  windowMaximize(): void;
  windowClose(): void;
  send(text: string, messageId?: string, images?: ImageAttachment[]): Promise<ChatSendResult>;
  cancel(): Promise<void>;
  newChat(): Promise<void>;
  hydrate(): Promise<UiMessage[]>;
  revertMessage(messageId: string): Promise<ChatRevertResult>;
  undoTurn(runId: string): Promise<ChatUndoResult>;
  /** Lê uma imagem gerada dentro do workdir e devolve como data URL. */
  imageRead(path: string): Promise<string | null>;
  saveMediaAs(sourcePath: string, defaultName: string): Promise<{ saved: boolean }>;
  copyMediaImage(sourcePath: string): Promise<{ copied: boolean }>;
  listLocalModels(): Promise<LocalModelInfo[]>;
  pullLocalModel(id: string, onProgress: (progress: LocalModelProgress) => void): Promise<LocalModelInfo[]>;
  runCommand(text: string): Promise<CommandResult>;
  generateOrchestrationPlan(taskPrompt: string): Promise<OrchestratorPlanResult>;
  runOrchestration(request: OrchestratorRunRequest): Promise<OrchestratorRunResult>;
  appendAssistantMessage(text: string, model?: string): Promise<UiMessage>;
  listModels(): Promise<ModelOption[]>;
  selectModel(id: string): Promise<AppInfo>;
  listMcpServers(): Promise<Array<Record<string, unknown>>>;
  saveMcpServer(config: Record<string, unknown>): Promise<void>;
  connectMcpServer(name: string): Promise<void>;
  disconnectMcpServer(name: string): Promise<void>;
  removeMcpServer(name: string): Promise<void>;
  reloadMcpServers(): Promise<Array<Record<string, unknown>>>;
  openMcpConfig(): Promise<{ path: string }>;
  respondApproval(id: string, approved: boolean): void;
  listHistory(): Promise<HistoryConversation[]>;
  openHistory(id: string): Promise<UiMessage[]>;
  deleteHistory(id: string): Promise<HistoryConversation[]>;
  listApiKeys(): Promise<ApiKeyEntry[]>;
  saveApiKeys(entries: ApiKeyEntry[]): Promise<AppInfo>;
  restoreDefaultApiKeys(): Promise<AppInfo>;
  openProvidersFile(): Promise<{ ok: boolean; path: string; error?: string }>;
  listCustomProviders(): Promise<CustomProviderView[]>;
  updateCustomProviderKey(id: string, apiKey: string): Promise<{ ok: boolean; error?: string }>;
  updateCustomProviderPool(id: string, apiKeys: string[]): Promise<{ ok: boolean; error?: string }>;
  testCustomProviderPool(id: string, apiKeys: string[], options?: { model?: string }): Promise<{
    ok: boolean;
    validIndexes: number[];
    invalid: Array<{ index: number; status: number }>;
    error?: string;
  }>;
  testEchoModels(keys: string[]): Promise<ProviderModelsTestResponse>;
  testCustomProviderModels(
    id: string,
    options?: { timeoutMs?: number; apply?: boolean },
  ): Promise<ProviderModelsTestResponse>;
  cancelCustomProviderModelsTest(id: string): Promise<{ ok: boolean; error?: string }>;
  listCustomProviderBackups(): Promise<ProviderBackupView[]>;
  restoreCustomProviderBackup(name?: string): Promise<{ ok: boolean; path?: string; backup?: string; error?: string }>;
  removeCustomProvider(id: string): Promise<{ ok: boolean; error?: string }>;
  setVoiceModel(model: string): Promise<AppInfo>;
  transcribeAudio(request: TranscriptionRequest): Promise<TranscriptionResult>;
  getLearnedMemory(): Promise<LearnedMemoryView>;
  upsertLearnedMemory(category: 'global' | 'lesson', text: string): Promise<LearnedMemoryView>;
  updateLearnedMemory(category: 'global' | 'lesson', id: string, text: string): Promise<LearnedMemoryView>;
  deleteLearnedMemory(category: 'global' | 'lesson', id: string): Promise<LearnedMemoryView>;
  clearLearnedMemory(): Promise<LearnedMemoryView>;
  setMemoryAutoLearn(enabled: boolean): Promise<LearnedMemoryView>;
  listSkills(): Promise<SkillsView>;
  createSkill(input: { name: string; description: string; prompt: string; scope: SkillScope }): Promise<SkillsView>;
  toggleSkill(id: string, scope: 'builtin' | SkillScope, enabled: boolean): Promise<SkillsView>;
  importSkillZip(zipPath: string, scope: SkillScope): Promise<SkillsView>;
  setSkillsEnabled(enabled: boolean): Promise<SkillsView>;
  analyzeVideo(request: VideoAnalysisRequest): Promise<VideoAnalysis>;
  extractDocument(path: string): Promise<DocumentExtractionResult>;
  getPathForFile(file: unknown): string;
  speakText(request: SpeechRequest): Promise<SpeechResult>;
  openDiscord(): Promise<{ ok: boolean; error?: string }>;
  getPermissions(): Promise<PermissionState>;
  savePermissions(settings: PermissionSettings): Promise<PermissionState>;
  restartAsAdmin(): Promise<{ ok: boolean; error?: string }>;
  runElevated(command: string): Promise<CmdResult>;
  checkUpdate(): Promise<AppUpdate | null>;
  dismissUpdate(version: string): Promise<void>;
  installUpdate(): Promise<{ ok: boolean; error?: string }>;
  onPermissionsToggle(cb: () => void): () => void;
  onToken(cb: (event: ChatTokenEvent) => void): () => void;
  onAgent(cb: (event: ChatAgentEvent) => void): () => void;
  onDone(cb: (event: ChatDone) => void): () => void;
  onError(cb: (event: ChatErrorEvent) => void): () => void;
  onInfo(cb: (info: AppInfo) => void): () => void;
  onApproval(cb: (request: ApprovalRequest) => void): () => void;
  onNotice(cb: (event: ChatNoticeEvent) => void): () => void;
  onOrchestrator(cb: (event: OrchestrationEvent) => void): () => void;
  onProvidersChanged(cb: (event: ProvidersChangedEvent) => void): () => void;
  onProviderModelsProgress(cb: (event: ProviderModelsProgressEvent) => void): () => void;
}
