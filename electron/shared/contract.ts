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
}

export interface CreditView {
  remainingUsd: number;
  budgetUsd: number;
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
  mode: 'chat' | 'code';
  agentEnabled: boolean;
  creditBudgetUsd: number;
  cognition: 'auto' | 'deep' | 'off';
  credits: CreditView;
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
}

export interface ChatSendResult {
  runId: string;
}

export interface ChatRevertResult {
  messages: UiMessage[];
  text: string;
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

export interface CommandResult {
  text: string;
  clear?: boolean;
  action?: 'open-settings' | 'open-history' | 'open-models' | 'send-prompt';
  prompt?: string;
  modelFilter?: 'free' | 'paid';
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

export interface TranscriptionRequest {
  audio: ArrayBuffer;
  mimeType: string;
  language?: string;
  model?: string;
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
  chatNew: 'vaktor:chat-new',
  chatHydrate: 'vaktor:chat-hydrate',
  chatRevert: 'vaktor:chat-revert',
  imageRead: 'vaktor:image-read',
  commandRun: 'vaktor:command-run',
  modelsList: 'vaktor:models-list',
  modelsSelect: 'vaktor:models-select',
  creditBudgetSet: 'vaktor:credit-budget-set',
  approvalRespond: 'vaktor:approval-respond',
  historyList: 'vaktor:history-list',
  historyOpen: 'vaktor:history-open',
  historyDelete: 'vaktor:history-delete',
  apiKeysList: 'vaktor:api-keys-list',
  apiKeysSave: 'vaktor:api-keys-save',
  voiceModelSet: 'vaktor:voice-model-set',
  transcribeAudio: 'vaktor:transcribe-audio',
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
  /** Lê uma imagem gerada dentro do workdir e devolve como data URL. */
  imageRead(path: string): Promise<string | null>;
  runCommand(text: string): Promise<CommandResult>;
  listModels(): Promise<ModelOption[]>;
  selectModel(id: string): Promise<AppInfo>;
  setCreditBudget(budgetUsd: number): Promise<AppInfo>;
  respondApproval(id: string, approved: boolean): void;
  listHistory(): Promise<HistoryConversation[]>;
  openHistory(id: string): Promise<UiMessage[]>;
  deleteHistory(id: string): Promise<HistoryConversation[]>;
  listApiKeys(): Promise<ApiKeyEntry[]>;
  saveApiKeys(entries: ApiKeyEntry[]): Promise<AppInfo>;
  setVoiceModel(model: string): Promise<AppInfo>;
  transcribeAudio(request: TranscriptionRequest): Promise<TranscriptionResult>;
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
}
