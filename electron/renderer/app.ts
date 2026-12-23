import './styles.css';
import type {
  ApiKeyEntry,
  AppInfo,
  AppUpdate,
  ApprovalRequest,
  ChatAgentEvent,
  ChatDone,
  ChatErrorEvent,
  ChatTokenEvent,
  CommandResult,
  CustomProviderView,
  HistoryConversation,
  ImageAttachment,
  ModelOption,
  OrchestrationEvent,
  OrchestrationPlan,
  OrchestrationTaskResult,
  OrchestratorAssignments,
  OrchestratorFinding,
  OrchestratorStageId,
  PermissionSettings,
  PermissionState,
  ProviderBackupView,
  ProviderModelTestResult,
  SpeechResult,
  UiMessage,
  VaktorApi,
  VideoAnalysis,
  VideoCardInfo,
  DocumentCardInfo,
  VideoFrame,
} from '../shared/contract.js';
import { redactSecretText, sanitizeMarkdownText, stripToolCallMarkup } from '../../src/text/sanitize.js';
import { formatProgressStatus, readStatusTags } from '../../src/text/status.js';
import { speechFriendlyText } from '../shared/speech.js';
import {
  getSoundsEnabled,
  playMessageSentSound,
  playModeSwitchSound,
  playCompletionSound,
  setSoundsEnabled,
} from './audio-feedback.js';

declare global {
  interface Window {
    vaktor: VaktorApi;
  }
}

interface StreamingSource {
  title: string;
  url: string;
}

interface FileChange {
  path: string;
  change: 'create' | 'overwrite' | 'patch' | 'delete';
  added: number;
  removed: number;
  diff: string;
}

interface AgentActivity {
  name: string;
  label: string;
  status: 'running' | 'ok' | 'error';
  args: Record<string, unknown>;
  output?: string;
  expanded?: boolean;
}

interface Streaming {
  runId: string;
  message: UiMessage;
  requestContext: string;
  startedAt: number;
  durationMs?: number;
  article: HTMLElement;
  body: HTMLElement;
  statusEl: HTMLElement;
  statusTextEl: HTMLElement;
  statusTimer?: ReturnType<typeof setTimeout>;
  statusRevealed: boolean;
  toolActivityEl: HTMLElement;
  fileChanges: FileChange[];
  activities: AgentActivity[];
  traceExpanded?: boolean;
  liveStatus: string;
  iterations?: number;
  modelStatusSeen: boolean;
  reasoningEl: HTMLDetailsElement;
  reasoningSummaryEl: HTMLElement;
  reasoningTextEl: HTMLElement;
  sourcesEl: HTMLElement;
  sourceListEl: HTMLElement;
  sourceCountEl: HTMLElement;
  turnFilesEl: HTMLElement;
  actionsEl: HTMLElement;
  turnCreatedFiles?: string[];
  turnEditedFiles?: string[];
  turnCanUndo?: boolean;
  turnRunId?: string;
  sources: StreamingSource[];
  revealedWords: number;
  /** HTML-fonte de cada bloco já renderizado (para atualizar só o que mudou). */
  blocks: string[];
  /** Palavras já presentes fora do bloco vivo (último bloco). */
  committedWords: number;
  raw: string;
  reasoning: string;
  reasoningView?: string;
  reasoningViewSource?: string;
  frame: number | null;
}

interface SlashCommand {
  cmd: string;
  desc: string;
  prompt?: string;
}

const SLASH_COMMANDS: SlashCommand[] = [
  { cmd: '/models', desc: 'Abrir seletor de modelos' },
  { cmd: '/mcp', desc: 'Gerenciar servidores e ferramentas MCP' },
  { cmd: '/provider', desc: 'Cadastrar provedor compatível' },
  { cmd: '/combo', desc: 'Combo ponderado (status / set)' },
  { cmd: '/orquestrator', desc: 'Orquestrador (planner + workers)' },
  { cmd: '/new', desc: 'Nova sessão com histórico limpo' },
  { cmd: '/clear', desc: 'Limpar conversa atual e iniciar um novo chat' },
  { cmd: '/sessions', desc: 'Sessões de conversa' },
  { cmd: '/directory', desc: 'Diretório de trabalho (/directory <caminho>)', prompt: '/directory ' },
  { cmd: '/credits', desc: 'Créditos' },
  { cmd: '/skills', desc: 'Skills on/off e lista' },
  { cmd: '/thinking', desc: 'Raciocínio (on/off/auto)' },
  { cmd: '/brain', desc: 'Cognição Auto/Deep Brain (auto/deep/on/off)' },
  { cmd: '/ship', desc: 'Entrega amplificada com validação (/ship <tarefa>)', prompt: '/ship ' },
  { cmd: '/ultrareview', desc: 'Revisão adversarial rigorosa (/ultrareview <alvo>)', prompt: '/ultrareview ' },
  { cmd: '/loop', desc: 'Ciclo iterativo até verificar (/loop <tarefa>)', prompt: '/loop ' },
  { cmd: '/agent', desc: 'Agente manual (on/off)' },
  { cmd: '/context', desc: 'Mapa do repositório' },
  { cmd: '/memory', desc: 'Memória projeto (show/add/path)' },
  { cmd: '/remember', desc: 'Guarda uma regra na memória aprendida', prompt: '/remember ' },
];

const api = window.vaktor;

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Elemento ausente: ${id}`);
  return element as T;
}

const app = byId<HTMLDivElement>('titlebar').closest('.app') as HTMLDivElement;
const chatScroll = byId<HTMLElement>('chat-scroll');
const messagesEl = byId<HTMLElement>('messages');
const introEl = byId<HTMLElement>('intro');
const introTitle = byId<HTMLElement>('intro-title');
const introSub = byId<HTMLParagraphElement>('intro-sub');
const composer = byId<HTMLTextAreaElement>('composer');
const sendButton = byId<HTMLButtonElement>('send-button');
const sendIcon = byId<HTMLElement>('send-icon');
const micBars = byId<HTMLElement>('mic-bars');
const attachmentModal = byId<HTMLElement>('attachment-modal');
const memoryOverlay = byId<HTMLElement>('memory-overlay');
const skillsOverlay = byId<HTMLElement>('skills-overlay');
const attachmentModalImg = byId<HTMLImageElement>('attachment-modal-img');
const statusDot = byId<HTMLElement>('status-dot');
const configButton = byId<HTMLButtonElement>('config-button');
const historyButton = byId<HTMLButtonElement>('history-button');
const discordButton = byId<HTMLButtonElement>('discord-button');
const newChatButton = byId<HTMLButtonElement>('new-chat-button');
const workdirButton = byId<HTMLButtonElement>('workdir-button');
const historyPanel = byId<HTMLElement>('history-panel');
const historyClose = byId<HTMLButtonElement>('history-close');
const historyNew = byId<HTMLButtonElement>('history-new');
const historyList = byId<HTMLElement>('history-list');
const settingsOverlay = byId<HTMLElement>('settings-overlay');
const settingsPanel = byId<HTMLElement>('settings-panel');
const settingsClose = byId<HTMLButtonElement>('settings-close');
const settingsMain = byId<HTMLElement>('settings-main');
const settingsWorkdir = byId<HTMLButtonElement>('settings-workdir');
const settingsDataDir = byId<HTMLElement>('settings-data-dir');
const settingsVersion = byId<HTMLElement>('settings-version');
const settingsSounds = byId<HTMLButtonElement>('settings-sounds');
const settingsMic = byId<HTMLButtonElement>('settings-mic');
const settingsMicWrap = byId<HTMLElement>('settings-mic-wrap');
const settingsMicLabel = byId<HTMLElement>('settings-mic-label');
const settingsMicPopover = byId<HTMLElement>('settings-mic-popover');
const settingsMicOptions = byId<HTMLElement>('settings-mic-options');
const settingsMicRefresh = byId<HTMLButtonElement>('settings-mic-refresh');
const settingsMicLevel = byId<HTMLElement>('settings-mic-level');
const openApiKeys = byId<HTMLButtonElement>('open-api-keys');
const settingsDiscord = byId<HTMLButtonElement>('settings-discord');
const apiEditor = byId<HTMLElement>('api-editor');
const apiBack = byId<HTMLButtonElement>('api-back');
const apiDataDir = byId<HTMLElement>('api-data-dir');
const apiKeyList = byId<HTMLElement>('api-key-list');
const customProviderList = byId<HTMLElement>('custom-provider-list');
const providersPathEl = byId<HTMLElement>('providers-path');
const apiKeyAdd = byId<HTMLButtonElement>('api-key-add');
const apiSave = byId<HTMLButtonElement>('api-save');
const apiPoolOverlay = byId<HTMLElement>('api-pool-overlay');
const apiPoolTitle = byId<HTMLElement>('api-pool-title');
const apiPoolTextarea = byId<HTMLTextAreaElement>('api-pool-textarea');
const apiPoolCount = byId<HTMLElement>('api-pool-count');
const apiPoolClose = byId<HTMLButtonElement>('api-pool-close');
const apiPoolCancel = byId<HTMLButtonElement>('api-pool-cancel');
const apiPoolSave = byId<HTMLButtonElement>('api-pool-save');
const apiPoolTest = byId<HTMLButtonElement>('api-pool-test');
const apiPoolRemoveInvalid = byId<HTMLButtonElement>('api-pool-remove-invalid');
const apiPoolTestStatus = byId<HTMLElement>('api-pool-test-status');
const orchestratorOverlay = byId<HTMLElement>('orchestrator-overlay');
const orchestratorPanel = byId<HTMLElement>('orchestrator-panel');
const orchestratorClose = byId<HTMLButtonElement>('orchestrator-close');
const orchestratorTaskInput = byId<HTMLTextAreaElement>('orchestrator-task');
const orchestratorGenerate = byId<HTMLButtonElement>('orchestrator-generate');
const orchestratorStart = byId<HTMLButtonElement>('orchestrator-start');
const orchestratorStop = byId<HTMLButtonElement>('orchestrator-stop');
const orchestratorAssignmentsEl = byId<HTMLElement>('orchestrator-assignments');
const orchestratorPlanSummary = byId<HTMLTextAreaElement>('orchestrator-plan-summary');
const orchestratorPlanTasks = byId<HTMLElement>('orchestrator-plan-tasks');
const orchestratorAddTask = byId<HTMLButtonElement>('orchestrator-add-task');
const orchestratorPlanVerification = byId<HTMLTextAreaElement>('orchestrator-plan-verification');
const orchestratorExecution = byId<HTMLElement>('orchestrator-execution');
const orchestratorValidation = byId<HTMLElement>('orchestrator-validation');
const orchestratorSecurity = byId<HTMLElement>('orchestrator-security');
const orchestratorSummaryInput = byId<HTMLTextAreaElement>('orchestrator-summary');
const orchestratorCopySummary = byId<HTMLButtonElement>('orchestrator-copy-summary');
const orchestratorComposerSummary = byId<HTMLButtonElement>('orchestrator-composer-summary');
const orchestratorInsertSummary = byId<HTMLButtonElement>('orchestrator-insert-summary');
const approvalOverlay = byId<HTMLElement>('approval-overlay');
const approvalKicker = byId<HTMLElement>('approval-kicker');
const approvalTitle = byId<HTMLElement>('approval-title');
const approvalDetail = byId<HTMLElement>('approval-detail');
const approvalCommand = byId<HTMLElement>('approval-command');
const approvalApprove = byId<HTMLButtonElement>('approval-approve');
const approvalDeny = byId<HTMLButtonElement>('approval-deny');
const toastEl = byId<HTMLElement>('toast');
const messageMenu = byId<HTMLElement>('message-menu');
const messageRevert = byId<HTMLButtonElement>('message-revert');
const messageCopy = byId<HTMLButtonElement>('message-copy');
const commandPalette = byId<HTMLElement>('command-palette');
const commandPaletteList = byId<HTMLElement>('command-palette-list');
const commandToggle = byId<HTMLButtonElement>('command-toggle');
const permissionsToggle = byId<HTMLButtonElement>('permissions-toggle');
const permissionsOverlay = byId<HTMLElement>('permissions-overlay');
const permissionsPanel = byId<HTMLElement>('permissions-panel');
const permissionsClose = byId<HTMLButtonElement>('permissions-close');
const permissionsCancel = byId<HTMLButtonElement>('permissions-cancel');
const permissionsSave = byId<HTMLButtonElement>('permissions-save');
const permissionScope = byId<HTMLElement>('permission-scope');
const permissionWorkdir = byId<HTMLElement>('permission-workdir');
const permissionsAlertOverlay = byId<HTMLElement>('permissions-alert-overlay');
const permissionsAlertCancel = byId<HTMLButtonElement>('permissions-alert-cancel');
const permissionsAlertConfirm = byId<HTMLButtonElement>('permissions-alert-confirm');
const adminBadge = byId<HTMLElement>('admin-badge');
const adminDetail = byId<HTMLElement>('admin-detail');
const adminRestart = byId<HTMLButtonElement>('admin-restart');
const attachButton = byId<HTMLButtonElement>('attach-button');
const imageInput = byId<HTMLInputElement>('image-input');
const composerAttachments = byId<HTMLElement>('composer-attachments');
const dropOverlay = byId<HTMLElement>('drop-overlay');
const updateBadge = byId<HTMLButtonElement>('update-badge');
const updateBadgeVersion = byId<HTMLElement>('update-badge-version');
const updateToast = byId<HTMLElement>('update-toast');
const updateToastVersion = byId<HTMLElement>('update-toast-version');
const updateInstall = byId<HTMLButtonElement>('update-install');
const updateLater = byId<HTMLButtonElement>('update-later');
const updateClose = byId<HTMLButtonElement>('update-close');
const modelBadge = byId<HTMLButtonElement>('model-badge');
const modelPalette = byId<HTMLElement>('model-palette');
const modelsOverlay = byId<HTMLElement>('models-overlay');
const mcpOverlay = byId<HTMLElement>('mcp-overlay');
const mcpList = byId<HTMLElement>('mcp-list');
const mcpForm = byId<HTMLFormElement>('mcp-form');
const mcpName = byId<HTMLInputElement>('mcp-name');
const mcpTransport = byId<HTMLSelectElement>('mcp-transport');
const mcpCommand = byId<HTMLInputElement>('mcp-command');
const mcpArgs = byId<HTMLInputElement>('mcp-args');
const mcpUrl = byId<HTMLInputElement>('mcp-url');
const mcpCwd = byId<HTMLInputElement>('mcp-cwd');
const mcpSecrets = byId<HTMLInputElement>('mcp-secrets');
const mcpCancelEdit = byId<HTMLButtonElement>('mcp-cancel-edit');
const modelList = byId<HTMLElement>('model-list');
const modelSearch = byId<HTMLInputElement>('model-search');
const modelFilters = byId<HTMLElement>('model-filters');
const modelCount = byId<HTMLElement>('model-palette-count');
const contextMeter = byId<HTMLElement>('context-meter');
const contextMeterFill = byId<HTMLElement>('context-meter-fill');
const contextMeterValue = byId<HTMLElement>('context-meter-value');

const CONTEXT_FALLBACK_TOKENS = 32_768;
const contextWindows = new Map<string, number>();

let info: AppInfo | null = null;
let contextUpdateQueued = false;
let messages: UiMessage[] = [];
let busy = false;
let streaming: Streaming | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let currentApproval: ApprovalRequest | null = null;
let messageMenuTarget: UiMessage | null = null;
let apiEntries: ApiKeyEntry[] = [];
let customProviders: CustomProviderView[] = [];
let customProviderBackups: ProviderBackupView[] = [];
let confirmingBackupRestore = false;
let providerModelTest: {
  providerId: string;
  running: boolean;
  lines: ProviderModelTestResult[];
  summary: string;
  backupPath?: string;
} | null = null;
let echoModelTest: {
  running: boolean;
  lines: ProviderModelTestResult[];
  summary: string;
} | null = null;
let confirmingCustomProviderId: string | null = null;
let apiPoolRow: HTMLElement | null = null;
let apiPoolTrigger: HTMLElement | null = null;
let apiPoolCustomProvider: CustomProviderView | null = null;
let apiPoolTesting = false;
let apiPoolTestValidIndexes: number[] = [];
let commandPaletteOpen = false;
let commandPaletteIndex = 0;
type ModelFilter = 'all' | 'free' | 'paid' | 'local';
let modelPaletteOpen = false;
let modelPaletteIndex = 0;
let modelFilter: ModelFilter = 'all';
let modelOptions: ModelOption[] | null = null;
let modelLoading = false;
let editingMcpName = '';
const approvalQueue: ApprovalRequest[] = [];
let pendingImages: ImageAttachment[] = [];

interface PendingVideo {
  id: string;
  file: File;
  objectUrl: string;
  status: 'ready' | 'processing' | 'done' | 'error';
  statusText?: string | undefined;
  durationSeconds?: number | undefined;
}
let pendingVideos: PendingVideo[] = [];

interface PendingDocument {
  id: string;
  file: File;
  kind: 'pdf' | 'text' | 'docx' | 'rtf';
}
let pendingDocuments: PendingDocument[] = [];
let permissionsDraft: PermissionSettings | null = null;
let permissionsState: PermissionState | null = null;
let permissionsAllConfirmed = false;
let lastUpdate: AppUpdate | null = null;
let updateToastHidden = false;
let skillZipPath = '';
let orchestratorOpen = false;
let orchestratorRunning = false;
let orchestratorAssignments: OrchestratorAssignments | null = null;
let orchestratorPlan: OrchestrationPlan | null = null;
let orchestratorModel = '';
let orchestratorSummary = '';
let orchestratorChecks: string[] = [];
let orchestratorFindings: OrchestratorFinding[] = [];
let orchestratorLastFocus: HTMLElement | null = null;
const orchestratorTaskStatuses = new Map<string, string>();
const orchestratorTaskResults = new Map<string, OrchestrationTaskResult>();
const orchestratorLiveText = new Map<string, string>();
let dragDepth = 0;

const MAX_IMAGES = 6;
const MAX_VIDEO_BYTES = 200 * 1024 * 1024;
const MAX_VIDEO_FRAMES = 12;
const MAX_DOCUMENTS = 3;
const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024;
const DOCUMENT_EXTENSIONS = new Set(['pdf', 'txt', 'md', 'csv', 'tsv', 'json', 'log', 'xml', 'html', 'htm', 'rtf', 'docx']);
const YOUTUBE_URL_RE = /(?:https?:\/\/)?(?:www\.)?(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/)([\w-]{6,})/i;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const FEEDBACK_STORAGE_KEY = 'vaktor:message-feedback';

type MessageFeedback = 'like' | 'dislike';

const ARROW_ICON = '<path d="M12 19V5M6 11l6-6 6 6"/>';
const STOP_ICON = '<rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor" stroke="none"/>';
const MIC_ICON = '<path d="M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Z"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3M9 21h6"/>';
const SPEAKER_ICON = '<path d="M5 9v6h3l4 4V5L8 9H5Z"/><path d="M16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/>';

let micActive = false;
let transcribing = false;
let recordStream: MediaStream | null = null;
let recordRecorder: MediaRecorder | null = null;
let recordChunks: Blob[] = [];
let recordMimeType = '';
let recordSession = 0;
let recordStartedAt = 0;
let recordPeakLevel = 0;
let recordAudioContext: AudioContext | null = null;
let recordLevelFrame = 0;
let liveTranscriptText = '';
let liveTranscribeTask: Promise<void> | null = null;
let liveTranscribePending = false;
let previewStream: MediaStream | null = null;
let previewAudioContext: AudioContext | null = null;
let previewFrame = 0;
let micDevices: MediaDeviceInfo[] = [];
let lastPrompt = '';
const modalCloseTimers = new Map<HTMLElement, number>();
let readAloud: { messageId: string; phase: 'loading' | 'playing' } | null = null;
let readAloudAudio: HTMLAudioElement | null = null;
let readAloudUrl = '';
let readAloudRun = 0;
let readAloudUtterances: SpeechSynthesisUtterance[] = [];
let localSpeechVoice: SpeechSynthesisVoice | null = null;
let localSpeechNoticeShown = false;

const MIC_DEVICE_KEY = 'vaktor.micDevice';

function readMicDevice(): string {
  try {
    return localStorage.getItem(MIC_DEVICE_KEY) ?? '';
  } catch {
    return '';
  }
}

let selectedMicDeviceId = readMicDevice();

function uid(): string {
  return globalThis.crypto?.randomUUID?.()
    ?? `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeAttr(value: string): string {
  return escapeHtml(value);
}

type IntroMode = 'chat' | 'code';

const INTRO_GREETINGS: Record<IntroMode, string[]> = {
  chat: [
    'E aí, por onde começamos?',
    'Bom te ver.',
    'Pronto quando você estiver.',
    'Como posso ajudar agora?',
    'Manda o que você tem em mente.',
  ],
  code: [
    'O que vamos construir hoje?',
    'Qual é o plano de hoje?',
    'Bora resolver algo hoje?',
    'Qual bug ou feature vamos atacar?',
    'Vamos tirar algo do papel?',
    'Pronto para codar ou trocar ideia.',
    'Qual projeto ou ideia entra em cena hoje?',
  ],
};

const INTRO_SUBTITLES: Record<IntroMode, string> = {
  chat: 'Pergunte, escreva código ou peça para o agente agir no seu projeto.',
  code: 'Descreva uma tarefa técnica ou peça para o agente agir no seu projeto.',
};

let introMode: IntroMode = 'chat';
let introTransitionTimer: ReturnType<typeof setTimeout> | null = null;

function introGreetingText(mode: IntroMode): string {
  const list = INTRO_GREETINGS[mode];
  return list[Math.floor(Math.random() * list.length)] ?? list[0]!;
}

function renderIntroText(text: string): void {
  introTitle.innerHTML = [...text]
    .map((char, index) => {
      const safe = char === ' ' ? '&nbsp;' : escapeHtml(char);
      return `<span class="letter" style="--i:${index}">${safe}</span>`;
    })
    .join('');
}

function buildIntro(): void {
  renderIntroText(introGreetingText(introMode));
  introSub.textContent = INTRO_SUBTITLES[introMode];
}

function updateIntroForMode(mode: IntroMode): void {
  if (mode === introMode) return;
  introMode = mode;
  const text = introGreetingText(mode);
  const subtitle = INTRO_SUBTITLES[mode];
  introEl.classList.add('is-transitioning');
  if (introTransitionTimer) clearTimeout(introTransitionTimer);
  introTransitionTimer = setTimeout(() => {
    renderIntroText(text);
    introSub.textContent = subtitle;
    introEl.classList.remove('is-transitioning');
    introTransitionTimer = null;
  }, 140);
}

function renderInline(raw: string): string {
  let text = escapeHtml(raw);
  text = text.replace(/`([^`\n]+)`/g, (_match, code: string) => `<code class="inline">${code}</code>`);
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
  text = text.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  text = text.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  text = text.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="$2" target="_blank" rel="noreferrer noopener">$1</a>',
  );
  return text;
}

function renderCodeBlock(language: string, code: string): string {
  const lang = language || 'texto';
  return [
    '<div class="code-block">',
    `<div class="code-head"><span>${escapeHtml(lang)}</span>`,
    `<button class="code-copy" type="button" data-code="${escapeAttr(encodeURIComponent(code))}">Copiar</button></div>`,
    `<pre><code>${escapeHtml(code)}</code></pre>`,
    '</div>',
  ].join('');
}

function splitTableRow(line: string): string[] {
  const value = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let current = '';
  let escaped = false;
  for (const char of value) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  cells.push(current.trim());
  return cells;
}

function tableAlignment(cell: string): 'left' | 'center' | 'right' {
  const value = cell.trim();
  if (value.startsWith(':') && value.endsWith(':')) return 'center';
  if (value.endsWith(':')) return 'right';
  return 'left';
}

function isTableSeparator(line: string): boolean {
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every(cell => /^:?-{3,}:?$/.test(cell.trim()));
}

function renderMarkdownTable(block: string): string | null {
  const lines = block.split('\n').map(line => line.trim()).filter(Boolean);
  if (lines.length < 2 || !lines[0]?.includes('|') || !isTableSeparator(lines[1] ?? '')) {
    return null;
  }
  const headers = splitTableRow(lines[0] ?? '');
  const aligns = splitTableRow(lines[1] ?? '').map(tableAlignment);
  const head = headers
    .map((cell, index) => `<th class="align-${aligns[index] ?? 'left'}">${renderInline(cell)}</th>`)
    .join('');
  const body = lines.slice(2)
    .filter(line => line.includes('|'))
    .map(line => {
      const cells = splitTableRow(line);
      return `<tr>${headers.map((_header, index) => (
        `<td class="align-${aligns[index] ?? 'left'}">${renderInline(cells[index] ?? '')}</td>`
      )).join('')}</tr>`;
    })
    .join('');
  return `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function renderMarkdownBlocks(source: string): string[] {
  const codeBlocks: Array<{ language: string; code: string }> = [];
  let text = sanitizeMarkdownText(source).replace(/\r\n/g, '\n');
  text = text.replace(/```([^\n]*)\n([\s\S]*?)```/g, (_match, language: string, code: string) => {
    const index = codeBlocks.length;
    codeBlocks.push({ language: language.trim(), code: code.replace(/\n$/, '') });
    return `\u0000CODE${index}\u0000`;
  });

  const renderTextBlock = (trimmed: string): string | null => {
    if (/^#{1,6}\s/.test(trimmed)) {
      const level = Math.min(6, (trimmed.match(/^#+/)?.[0].length ?? 1) + 1);
      return `<h${level}>${renderInline(trimmed.replace(/^#+\s*/, ''))}</h${level}>`;
    }

    const table = renderMarkdownTable(trimmed);
    if (table) return table;

    if (/^>\s?/.test(trimmed)) {
      return `<blockquote>${renderInline(trimmed.replace(/^>\s?/gm, ''))}</blockquote>`;
    }

    if (/^[-*]\s+/m.test(trimmed)) {
      const items = trimmed.split('\n')
        .filter(line => /^[-*]\s+/.test(line))
        .map(line => `<li>${renderInline(line.replace(/^[-*]\s+/, ''))}</li>`)
        .join('');
      return `<ul>${items}</ul>`;
    }

    if (/^\d+\.\s+/m.test(trimmed)) {
      const items = trimmed.split('\n')
        .filter(line => /^\d+\.\s+/.test(line))
        .map(line => `<li>${renderInline(line.replace(/^\d+\.\s+/, ''))}</li>`)
        .join('');
      return `<ol>${items}</ol>`;
    }

    const paragraph = trimmed.split('\n');
    return `<p>${renderInline(paragraph.join('\n')).replace(/\n/g, '<br>')}</p>`;
  };

  const out: string[] = [];
  let nextOrderedStart: number | null = null;
  const blocks = text.split(/\n{2,}/);
  for (const block of blocks) {
    const parts = block.split(/(\u0000CODE\d+\u0000)/g);
    for (const part of parts) {
      const marker = part.match(/^\u0000CODE(\d+)\u0000$/);
      if (marker) {
        const item = codeBlocks[Number(marker[1])];
        if (item) out.push(renderCodeBlock(item.language, item.code));
        continue;
      }
      const trimmed = part.replace(/\u0000/g, '').trim();
      if (!trimmed) continue;
      if (/^\d+\.\s+/m.test(trimmed)) {
        const itemLines = trimmed.split('\n').filter(line => /^\d+\.\s+/.test(line));
        const firstNumber = Number(itemLines[0]?.match(/^(\d+)\./)?.[1] ?? 1);
        const start: number = nextOrderedStart ?? firstNumber;
        const items = itemLines
          .map(line => `<li>${renderInline(line.replace(/^\d+\.\s+/, ''))}</li>`)
          .join('');
        out.push(start === 1 ? `<ol>${items}</ol>` : `<ol start="${start}">${items}</ol>`);
        nextOrderedStart = start + itemLines.length;
        continue;
      }
      nextOrderedStart = null;
      const rendered = renderTextBlock(trimmed);
      if (rendered) out.push(rendered);
    }
  }

  return out.map(html => html.replace(/\u0000CODE\d+\u0000/g, '').replace(/\u0000/g, ''));
}

function renderMarkdown(source: string): string {
  return renderMarkdownBlocks(source).join('');
}

function imagesElement(images: readonly ImageAttachment[]): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.className = 'msg-images';
  for (const image of images) {
    const img = document.createElement('img');
    img.src = image.dataUrl;
    img.alt = image.name || 'imagem anexada';
    img.loading = 'lazy';
    img.addEventListener('contextmenu', event => {
      event.preventDefault();
      void (async () => {
        if (image.dataUrl.startsWith('data:')) {
          const blob = await (await fetch(image.dataUrl)).blob();
          const bitmap = await createImageBitmap(blob);
          const canvas = document.createElement('canvas');
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          const context = canvas.getContext('2d');
          if (context) {
            context.drawImage(bitmap, 0, 0);
            const png = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
            if (png) {
              const item = new ClipboardItem({ 'image/png': png });
              await navigator.clipboard.write([item]).catch(() => undefined);
            }
          }
        } else {
          await api.copyMediaImage(image.dataUrl).catch(() => ({ copied: false }));
        }
      })();
    });
    wrapper.append(img);
  }
  return wrapper;
}
function openSkillsModal(): void {
  closePanels(false);
  skillsOverlay.hidden = false;
  void refreshSkillsModal();
  byId<HTMLElement>('skills-close').focus();
}

function closeSkillsModal(): void {
  skillsOverlay.hidden = true;
  dismissToastNow();
  composer.focus();
}

async function refreshSkillsModal(): Promise<void> {
  const view = await api.listSkills().catch(() => null);
  if (!view) return;
  byId<HTMLInputElement>('skills-enabled').checked = view.enabled;
  const renderSection = (elementId: string, items: Array<{ id: string; name: string; description: string; scope: 'builtin' | 'global' | 'project'; enabled: boolean }>): void => {
    const list = byId<HTMLElement>(elementId);
    list.replaceChildren();
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'settings-hint';
      empty.textContent = 'Nenhuma skill.';
      list.append(empty);
      return;
    }
    for (const skill of items) {
      const row = document.createElement('div');
      row.className = 'memory-item';
      const toggle = document.createElement('input');
      toggle.type = 'checkbox';
      toggle.checked = skill.enabled;
      toggle.addEventListener('change', () => {
        void api.toggleSkill(skill.id, skill.scope, toggle.checked).then(refreshSkillsModal);
      });
      const text = document.createElement('span');
      text.style.flex = '1';
      text.textContent = `${skill.name} (${skill.id}) — ${skill.description}`;
      row.append(toggle, text);
      list.append(row);
    }
  };
  renderSection('skills-builtin-list', view.builtin);
  renderSection('skills-global-list', view.global);
  renderSection('skills-project-list', view.project);
}
async function openMemoryModal(): Promise<void> {
  closePanels(false);
  memoryOverlay.hidden = false;
  await refreshMemoryModal();
  byId<HTMLElement>('memory-close').focus();
}

function closeMemoryModal(): void {
  memoryOverlay.hidden = true;
  dismissToastNow();
  composer.focus();
}

async function refreshMemoryModal(): Promise<void> {
  const view = await api.getLearnedMemory().catch(() => null);
  if (!view) return;
  byId<HTMLInputElement>('memory-autolearn').checked = view.autoLearn;
  const renderList = (elementId: string, items: Array<{ id: string; text: string }>, category: 'global' | 'lesson'): void => {
    const list = byId<HTMLElement>(elementId);
    list.replaceChildren();
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'settings-hint';
      empty.textContent = 'Nenhum item.';
      list.append(empty);
      return;
    }
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'memory-item';
      const text = document.createElement('span');
      text.textContent = item.text;
      text.style.flex = '1';
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'button small';
      edit.textContent = 'Editar';
      edit.addEventListener('click', () => {
        const next = window.prompt('Editar memória', item.text);
        if (next?.trim()) void api.updateLearnedMemory(category, item.id, next).then(refreshMemoryModal);
      });
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'button small';
      remove.textContent = '×';
      remove.addEventListener('click', () => {
        void api.deleteLearnedMemory(category, item.id).then(refreshMemoryModal);
      });
      row.append(text, edit, remove);
      list.append(row);
    }
  };
  renderList('memory-global-list', view.globalRules, 'global');
  renderList('memory-lessons-list', view.lessons, 'lesson');
  const projectList = byId<HTMLElement>('memory-project-list');
  projectList.replaceChildren();
  const projectLines = [
    view.project.stack ? `Stack: ${view.project.stack}` : '',
    ...view.project.commands.map(command => `Comando validado: ${command}`),
    ...view.project.conventions.map(line => line),
    ...view.project.resolvedIssues.map(line => `Resolvido: ${line}`),
  ].filter(Boolean);
  projectList.textContent = projectLines.length > 0 ? projectLines.join('\n') : 'Nenhum perfil do projeto ainda.';
}

function messageElement(message: UiMessage): HTMLElement {
  const article = document.createElement('article');
  article.className = `msg ${message.role}`;
  article.dataset.id = message.id;

  if (message.kind === 'command') {
    article.hidden = true;
    return article;
  }

  if (message.role === 'user') {
    if (message.content) {
      const text = document.createElement('span');
      text.className = 'msg-text';
      text.textContent = message.content;
      article.append(text);
    }
    if (message.images && message.images.length > 0) {
      article.append(imagesElement(message.images));
    }
    if (message.videos && message.videos.length > 0) {
      for (const card of message.videos) article.append(videoCardElement(card));
    }
    if (message.documents && message.documents.length > 0) {
      for (const card of message.documents) article.append(documentCardElement(card));
    }
    return article;
  }

  if (message.role === 'system') {
    article.textContent = message.content;
    if (message.error) article.classList.add('error');
    return article;
  }

  const head = document.createElement('div');
  head.className = 'msg-head';
  const label = document.createElement('span');
  label.className = 'label';
  label.textContent = 'Vaktor';
  head.append(label);

  const body = document.createElement('div');
  body.className = 'msg-body';
  body.innerHTML = renderMarkdown(message.content);

  article.append(head, body);

  if (message.reasoning) {
    article.append(reasoningElement(message.reasoning));
  }

  const actionsEl = document.createElement('div');
  actionsEl.className = 'msg-actions';
  article.append(actionsEl);
  renderMessageActions(actionsEl, message, () => message.content);

  return article;
}

function reasoningElement(text: string): HTMLDetailsElement {
  const details = document.createElement('details');
  details.className = 'reasoning';
  const summary = document.createElement('summary');
  summary.textContent = 'Raciocínio';
  const paragraph = document.createElement('p');
  paragraph.textContent = text;
  details.append(summary, paragraph);
  return details;
}

function addMessage(message: UiMessage): HTMLElement {
  messages.push(message);
  const element = messageElement(message);
  messagesEl.append(element);
  updateIntro();
  updateContextMeter(info?.context ?? null);
  return element;
}

function addSystem(text: string, error = false): void {
  addMessage({
    id: uid(),
    role: 'system',
    content: text,
    createdAt: Date.now(),
    ...(error ? { error: true } : {}),
  });
  scrollToBottom();
}

function renderAll(): void {
  messagesEl.replaceChildren();
  for (const message of messages) {
    messagesEl.append(messageElement(message));
  }
  updateIntro();
  updateContextMeter(info?.context ?? null);
}

function updateIntro(): void {
  introEl.classList.toggle('hidden', messages.length > 0 || busy);
  app.classList.toggle('has-messages', messages.length > 0);
}

function isNearBottom(): boolean {
  return chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight < 120;
}

function scrollToBottom(force = false): void {
  if (!force && !isNearBottom()) return;
  requestAnimationFrame(() => {
    chatScroll.scrollTop = chatScroll.scrollHeight;
  });
}


function visibleStreamText(target: Streaming): string {
  return readStatusTags(stripToolCallMarkup(target.raw)).text;
}

function contextualStatus(target: Streaming): string {
  return target.liveStatus || objectiveStatus(target.requestContext);
}

function objectiveStatus(requestContext: string): string {
  const line = requestContext.split(/\r?\n/).map(value => value.trim()).find(value => value && !/^[-*#>]/.test(value)) ?? '';
  const clean = redactSecretText(line.replace(/```[\s\S]*?```/g, ' ').replace(/`([^`]*)`/g, '$1'))
    .replace(/https?:\/\/\S+/gi, '').replace(/\s+/g, ' ').trim();
  if (!clean) return 'Analisando a solicitação';
  return formatProgressStatus(`Analisando ${clean.split(' ').slice(0, 8).join(' ')}`);
}

function formatContextualProgress(requestContext: string, value: string): string {
  const clean = redactSecretText(formatProgressStatus(value)).replace(/\s+/g, ' ').trim();
  const internal = /tarefa técnica detectada|resposta técnica|nenhum comando de verificação detectado|validação crítica final|verificação não exigida|ativando raciocínio/i.test(clean);
  if (!clean || internal) return objectiveStatus(requestContext);
  const recognized = /^(Analisando|Pensando|Consolidando|Buscando|Listando|Lendo|Inspecionando|Desassemblando|Executando|Verificando|Criando|Editando|Removendo|Abrindo|Interagindo|Gerando|Corrigindo|Conectando)\b/i.test(clean);
  return recognized ? compactText(clean, 68) : objectiveStatus(requestContext);
}

// Sem conteúdo ainda: só o indicador de status discreto, sem card/caixa.
function syncThinkingState(target: Streaming): void {
  const thinking = visibleStreamText(target).trim().length === 0;
  target.article.classList.toggle('is-thinking', thinking);
  if (!thinking) {
    target.statusEl.hidden = true;
    return;
  }
  target.statusEl.hidden = false;
  const text = contextualStatus(target);
  target.statusTextEl.hidden = !text || !target.statusRevealed;
  target.statusTextEl.textContent = formatContextualProgress(target.requestContext, text);
}

function extractUrls(text: string): string[] {
  const matches = text.match(/https?:\/\/[^\s<>"`)\]]+/gi) ?? [];
  const output: string[] = [];
  for (const raw of matches) {
    const url = raw.replace(/[.,;:!?]+$/, '');
    if (!output.includes(url)) output.push(url);
  }
  return output;
}

function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return 'fonte';
  }
}

function createSourceIcon(url: string): HTMLElement {
  const host = domainOf(url);
  const icon = document.createElement('img');
  icon.className = 'source-icon-img';
  icon.alt = '';
  icon.referrerPolicy = 'no-referrer';
  icon.loading = 'lazy';
  icon.decoding = 'async';
  icon.draggable = false;
  const candidates = [
    `https://${host}/favicon.ico`,
    `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=64`,
    `https://icons.duckduckgo.com/ip3/${host}.ico`,
  ];
  let step = 0;
  icon.src = candidates[0]!;
  icon.addEventListener('error', () => {
    step += 1;
    const next = candidates[step];
    if (next) {
      icon.src = next;
    } else {
      const fallback = document.createElement('span');
      fallback.className = 'source-icon source-icon-fallback';
      fallback.textContent = (host[0] ?? '?').toUpperCase();
      icon.replaceWith(fallback);
    }
  });
  return icon;
}

function countContentWords(value: string): number {
  let count = 0;
  for (const token of value.split(/(\s+|https?:\/\/[^\s<>"`)\]]+)/g).filter(Boolean)) {
    if (/^\s+$/.test(token)) continue;
    if (/^https?:\/\//i.test(token)) continue;
    count += 1;
  }
  return count;
}

/**
 * Percorre apenas `root` (a parte que mudou) e envolve cada palavra NOVA em
 * `.stream-token`, preservando os nós já animados intactos.
 * `startIndex` é o índice absoluto da primeira palavra de `root` e `revealFrom`
 * é o índice já exibido: abaixo disso a palavra já estava na tela e não re-anima.
 * Retorna o índice absoluto final (total de palavras contadas).
 */
function decorate(target: Streaming, root: Node, startIndex: number, revealFrom: number): number {
  let index = startIndex;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);

  for (const node of nodes) {
    const parent = node.parentElement;
    if (!parent) continue;
    const value = node.nodeValue ?? '';
    if (!value.trim()) continue;
    if (/^(CODE|PRE)$/.test(parent.tagName)) continue;
    if (parent.closest('.stream-token, .source-chip')) {
      index += countContentWords(value);
      continue;
    }

    const fragment = document.createDocumentFragment();
    const tokens = value.split(/(\s+|https?:\/\/[^\s<>"`)\]]+)/g).filter(Boolean);
    for (const token of tokens) {
      if (/^https?:\/\//i.test(token)) {
        const url = token.replace(/[.,;:!?]+$/, '');
        if (!target.sources.some(source => source.url === url)) {
          target.sources.push({ title: domainOf(url), url });
        }
        const chip = document.createElement('a');
        chip.className = 'source-chip';
        chip.href = url;
        chip.target = '_blank';
        chip.rel = 'noopener noreferrer';
        chip.prepend(createSourceIcon(url));
        chip.append(document.createTextNode(domainOf(url)));
        fragment.append(chip);
        // Consome um slot de palavra: o chip é contado como 1 em toda passada.
        index += 1;
        continue;
      }
      if (/^\s+$/.test(token)) {
        fragment.append(document.createTextNode(token));
        continue;
      }
      if (index >= revealFrom) {
        const span = document.createElement('span');
        span.className = 'stream-token';
        span.textContent = token;
        fragment.append(span);
      } else {
        fragment.append(document.createTextNode(token));
      }
      index += 1;
    }
    node.replaceWith(fragment);
  }

  return index;
}

function renderSources(target: Streaming): void {
  target.sourceCountEl.textContent = String(target.sources.length);
  target.sourceListEl.replaceChildren();
  for (const source of target.sources.slice(0, 12)) {
    const link = document.createElement('a');
    link.href = source.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.append(createSourceIcon(source.url), document.createTextNode(`${source.title} · ${source.url}`));
    target.sourceListEl.append(link);
  }
  target.sourcesEl.hidden = target.sources.length === 0;
  const avatars = target.sourcesEl.querySelector('.source-avatars');
  if (avatars) {
    avatars.replaceChildren();
    for (const source of target.sources.slice(0, 4)) {
      const avatar = document.createElement('span');
      avatar.className = 'source-avatar';
      avatar.textContent = source.title.slice(0, 1).toUpperCase();
      avatar.setAttribute('aria-hidden', 'true');
      avatars.append(avatar);
    }
  }
}

function compactText(value: unknown, limit = 64): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= limit) return text;
  const visible = text.slice(0, Math.max(1, limit - 1));
  const wordEnd = visible.lastIndexOf(' ');
  return `${(wordEnd > 0 ? visible.slice(0, wordEnd) : visible).trimEnd()}…`;
}

function baseNameOf(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized.split('/').pop() || normalized;
}

function toolActivityLabel(name: string, args: Record<string, unknown>): string {
  if (name.startsWith('mcp__')) return `Executando MCP · ${name.slice(5).replace('__', '.')}`;
  const file = baseNameOf(args['path'] ?? args['filePath'] ?? args['file_path']);
  switch (name) {
    case 'read_file':
      return file ? `Lendo ${file}` : 'Lendo arquivo';
    case 'write_file':
      return file ? `Criando ${file}` : 'Criando arquivo';
    case 'apply_patch':
    case 'edit_file':
      return file ? `Editando ${file}` : 'Editando arquivo';
    case 'delete_file':
      return file ? `Removendo ${file}` : 'Removendo arquivo';
    case 'list_dir':
    case 'list_files':
      return 'Listando arquivos';
    case 'search':
    case 'search_code': {
      const query = compactText(redactSecretText(String(args['pattern'] ?? args['query'] ?? '')), 42);
      return query ? `Buscando "${query}"` : 'Buscando no código';
    }
    case 'inspect_pe':
      return file ? `Inspecionando PE ${file}` : 'Inspecionando binário PE';
    case 'disassemble_pe':
      return file ? `Desassemblando ${file}` : 'Desassemblando binário PE';
    case 'run_command':
    case 'cmd_exec':
      return 'Executando comando';
    case 'git_status':
      return 'Verificando git';
    case 'git_diff':
      return 'Lendo diff do git';
    case 'git_commit':
      return 'Criando commit';
    case 'create_pr':
      return 'Criando pull request';
    case 'npm_install':
      return 'Instalando dependências';
    case 'web_search': {
      const query = compactText(args['query'], 42);
      return query ? `Pesquisando "${query}"` : 'Pesquisando na web';
    }
    case 'web_fetch':
    case 'browser_navigate':
      return 'Abrindo página';
    case 'browser_act':
      return 'Interagindo com a página';
    default:
      return `Executando ${name}`;
  }
}

function setLiveStatus(target: Streaming, text: string): void {
  const status = formatContextualProgress(target.requestContext, text);
  if (!status) return;
  target.liveStatus = status;
  if (visibleStreamText(target).trim().length > 0) return;
  target.statusEl.hidden = false;
  target.statusTextEl.hidden = !target.statusRevealed;
  target.statusTextEl.textContent = status;
}

function pushActivity(
  target: Streaming,
  name: string,
  label: string,
  status: AgentActivity['status'],
  args: Record<string, unknown> = {},
): void {
  target.activities.push({ name, label, status, args });
  renderToolActivity(target);
  scrollToBottom();
}

function markActivity(
  target: Streaming,
  name: string,
  status: AgentActivity['status'],
): AgentActivity | undefined {
  for (let cursor = target.activities.length - 1; cursor >= 0; cursor -= 1) {
    const activity = target.activities[cursor];
    if (activity?.name === name && activity.status === 'running') {
      activity.status = status;
      return activity;
    }
  }
  return undefined;
}

function finishActivity(
  target: Streaming,
  name: string,
  args: Record<string, unknown>,
  status: AgentActivity['status'],
  output: string,
): void {
  let matched: AgentActivity | undefined;
  for (let cursor = target.activities.length - 1; cursor >= 0; cursor -= 1) {
    const activity = target.activities[cursor];
    if (activity?.name === name && activity.status === 'running') {
      activity.status = status;
      activity.args = args;
      activity.output = output;
      matched = activity;
      break;
    }
  }
  if (!matched) {
    target.activities.push({ name, label: toolActivityLabel(name, args), status, args, output });
  }
  refreshActivityStatus(target);
  renderToolActivity(target);
  scrollToBottom();
}

function refreshActivityStatus(target: Streaming): void {
  const running = [...target.activities].reverse().find(activity => activity.status === 'running');
  if (!running) {
    target.liveStatus = '';
    syncThinkingState(target);
    return;
  }
  setLiveStatus(target, `${running.label}...`);
}

function fileChangeLabel(change: FileChange['change']): string {
  if (change === 'create') return 'criado';
  if (change === 'delete') return 'removido';
  return 'editado';
}

function formatTurnDuration(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(durationMs / 1000));
  if (totalSeconds < 60) return `${totalSeconds} s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes} min ${seconds} s`;
}

function renderToolActivity(target: Streaming, final = false): void {
  const container = target.toolActivityEl;
  container.replaceChildren();
  const hasDetails = target.activities.length > 0 || target.fileChanges.length > 0;
  if (!hasDetails) {
    container.hidden = true;
    return;
  }

  container.hidden = false;
  const failures = target.activities.filter(activity => activity.status === 'error').length;
  const trace = document.createElement('details');
  trace.className = 'agent-trace';
  trace.open = target.traceExpanded ?? !final;
  trace.addEventListener('toggle', () => {
    target.traceExpanded = trace.open;
  });

  const traceSummary = document.createElement('summary');
  traceSummary.className = 'agent-trace-summary';
  const runningCount = target.activities.filter(activity => activity.status === 'running').length;
  const totalSteps = target.activities.length;
  traceSummary.textContent = final
    ? `Trabalhou por ${formatTurnDuration(target.durationMs ?? 0)}`
    : runningCount > 0
      ? `Executando · ${runningCount} etapa${runningCount === 1 ? '' : 's'}`
      : totalSteps > 0
        ? `Etapas executadas · ${totalSteps} etapa${totalSteps === 1 ? '' : 's'}`
        : 'Aguardando resposta';
  if (failures > 0) traceSummary.setAttribute('aria-label', `Trabalhou por ${formatTurnDuration(target.durationMs ?? 0)}; ${failures} falhas`);
  trace.append(traceSummary);

  const traceList = document.createElement('div');
  traceList.className = 'agent-trace-list';
  for (const activity of target.activities) {
    const item = document.createElement('div');
    item.className = 'agent-step-item';
    const step = document.createElement('button');
    step.type = 'button';
    step.className = `agent-step is-${activity.status}`;
    step.setAttribute('aria-expanded', String(Boolean(activity.expanded)));
    const dot = document.createElement('span');
    dot.className = 'agent-step-dot';
    dot.setAttribute('aria-hidden', 'true');
    const chevron = document.createElement('span');
    chevron.className = 'agent-step-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'agent-step-label';
    label.textContent = formatProgressStatus(redactSecretText(activity.label));
    step.append(dot, label, chevron);
    step.addEventListener('click', () => {
      target.traceExpanded = trace.open;
      activity.expanded = !activity.expanded;
      renderToolActivity(target, final);
    });
    item.append(step);
    if (activity.expanded) {
      const log = document.createElement('div');
      log.className = 'agent-step-log';
      const args = document.createElement('pre');
      args.className = 'agent-step-log-content';
      args.textContent = redactSecretText(JSON.stringify(activity.args, null, 2));
      log.append(args);
      if (activity.output) {
        const output = document.createElement('pre');
        output.className = 'agent-step-log-content';
        output.textContent = redactSecretText(activity.output.length > 4000 ? activity.output.slice(0, 4000) + '\\n[... saída truncada ...]' : activity.output);
        log.append(output);
      } else if (activity.status === 'running') {
        const pending = document.createElement('div');
        pending.className = 'agent-step-log-pending';
        pending.textContent = 'Ação em andamento';
        log.append(pending);
      }
      item.append(log);
    }
    traceList.append(item);
  }

  if (target.fileChanges.length > 0) {
    const totalAdded = target.fileChanges.reduce((sum, file) => sum + file.added, 0);
    const totalRemoved = target.fileChanges.reduce((sum, file) => sum + file.removed, 0);
    const head = document.createElement('div');
    head.className = 'tool-activity-head';
    head.textContent = `Alterações (${target.fileChanges.length}) +${totalAdded} -${totalRemoved}`;
    traceList.append(head);

    const list = document.createElement('div');
    list.className = 'tool-change-list';
    for (const file of target.fileChanges) {
      const item = document.createElement('div');
      item.className = 'tool-change';

      const row = document.createElement('div');
      row.className = 'tool-change-row';
      const title = document.createElement('span');
      title.className = 'tool-change-path';
      title.textContent = `${fileChangeLabel(file.change)} ${file.path}`;
      const stats = document.createElement('span');
      stats.className = 'tool-change-stats';
      stats.textContent = `+${file.added} -${file.removed}`;
      row.append(title, stats);
      item.append(row);

      if (file.diff) {
        const details = document.createElement('details');
        details.className = 'tool-diff';
        const summary = document.createElement('summary');
        summary.textContent = 'ver diff';
        const diff = document.createElement('pre');
        diff.textContent = redactSecretText(file.diff.length > 4000 ? file.diff.slice(0, 4000) + '\\n[... diff truncado ...]' : file.diff);
        details.append(summary, diff);
        item.append(details);
      }

      list.append(item);
    }
    traceList.append(list);
  }

  if (target.activities.length === 0 && target.fileChanges.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'agent-step-note';
    empty.textContent = 'Nenhuma etapa de ferramenta registrada.';
    traceList.append(empty);
  }

  trace.append(traceList);
  container.append(trace);
}

function readFeedbackMap(): Record<string, MessageFeedback> {
  try {
    const raw = localStorage.getItem(FEEDBACK_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? parsed as Record<string, MessageFeedback> : {};
  } catch {
    return {};
  }
}

function messageFeedback(messageId: string): MessageFeedback | null {
  const value = readFeedbackMap()[messageId];
  return value === 'like' || value === 'dislike' ? value : null;
}

function saveMessageFeedback(messageId: string, value: MessageFeedback | null): void {
  const feedback = readFeedbackMap();
  if (value) feedback[messageId] = value;
  else delete feedback[messageId];
  try {
    localStorage.setItem(FEEDBACK_STORAGE_KEY, JSON.stringify(feedback));
  } catch {
    // Sem localStorage: o estado continua ativo apenas nesta sessão.
  }
}

function readAloudActive(messageId: string): boolean {
  return readAloud?.messageId === messageId;
}

function updateSpeechButtons(): void {
  for (const button of document.querySelectorAll<HTMLButtonElement>('.msg-actions button[data-action="ouvir"]')) {
    const active = Boolean(button.dataset.messageId && readAloud?.messageId === button.dataset.messageId);
    const label = active ? 'Parar leitura' : 'Ouvir resposta';
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
    button.setAttribute('aria-label', label);
    button.classList.toggle('is-loading', active && readAloud?.phase === 'loading');
    const icon = active ? STOP_ICON : SPEAKER_ICON;
    button.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">${icon}</svg>`;
  }
}

function cleanupReadAloudAudio(): void {
  if (readAloudAudio) {
    readAloudAudio.onended = null;
    readAloudAudio.onerror = null;
    readAloudAudio.pause();
    readAloudAudio.removeAttribute('src');
    readAloudAudio.load();
    readAloudAudio = null;
  }
  if (readAloudUrl) {
    URL.revokeObjectURL(readAloudUrl);
    readAloudUrl = '';
  }
}

function stopReadAloud(): void {
  readAloudRun += 1;
  cleanupReadAloudAudio();
  if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  readAloudUtterances = [];
  readAloud = null;
  updateSpeechButtons();
}

function finishReadAloud(run: number): void {
  if (run !== readAloudRun) return;
  cleanupReadAloudAudio();
  if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  readAloudUtterances = [];
  readAloud = null;
  updateSpeechButtons();
}

function splitLocalSpeech(text: string): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > 240) {
    const window = rest.slice(0, 240);
    const cut = Math.max(
      window.lastIndexOf('. '),
      window.lastIndexOf('! '),
      window.lastIndexOf('? '),
      window.lastIndexOf('; '),
      window.lastIndexOf(', '),
    );
    const end = cut >= 120 ? cut + 1 : 240;
    chunks.push(rest.slice(0, end).trim());
    rest = rest.slice(end).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

function pickLocalSpeechVoice(): SpeechSynthesisVoice | null {
  if (localSpeechVoice) return localSpeechVoice;
  if (!('speechSynthesis' in window)) return null;
  const voices = window.speechSynthesis.getVoices().filter(voice => /^pt/i.test(voice.lang));
  if (voices.length === 0) return null;
  const score = (voice: SpeechSynthesisVoice): number => {
    const name = voice.name.toLowerCase();
    if (/natural|neural|online/.test(name)) return 4;
    if (/google/.test(name)) return 3;
    if (/thalita|francisca|maria|antonio|daniel/.test(name)) return 2;
    if (/^pt-br/i.test(voice.lang)) return 1;
    return 0;
  };
  localSpeechVoice = [...voices].sort((left, right) => score(right) - score(left))[0] ?? null;
  return localSpeechVoice;
}

function speakLocally(run: number, messageId: string, text: string): void {
  if (run !== readAloudRun) return;
  if (!('speechSynthesis' in window)) {
    toast('Áudio indisponível neste ambiente.');
    finishReadAloud(run);
    return;
  }
  readAloud = { messageId, phase: 'playing' };
  updateSpeechButtons();
  window.speechSynthesis.cancel();
  const chunks = splitLocalSpeech(text);
  const voice = pickLocalSpeechVoice();
  let index = 0;
  const next = (): void => {
    if (run !== readAloudRun) return;
    if (index >= chunks.length) {
      finishReadAloud(run);
      return;
    }
    const utterance = new SpeechSynthesisUtterance(chunks[index]);
    index += 1;
    utterance.lang = voice?.lang ?? 'pt-BR';
    utterance.rate = 0.98;
    utterance.pitch = 1;
    if (voice) utterance.voice = voice;
    utterance.onend = next;
    utterance.onerror = event => {
      if (run !== readAloudRun) return;
      if (event.error === 'canceled' || event.error === 'interrupted') return;
      finishReadAloud(run);
    };
    readAloudUtterances.push(utterance);
    window.speechSynthesis.speak(utterance);
  };
  next();
}

async function playReadAloud(run: number, messageId: string, text: string): Promise<void> {
  let result: SpeechResult | null = null;
  try {
    result = await api.speakText({ text, language: 'pt-BR' });
  } catch {
    result = null;
  }
  if (run !== readAloudRun) return;

  if (result?.ok && result.audio && result.audio.byteLength > 0) {
    const url = URL.createObjectURL(new Blob([result.audio], { type: result.mimeType ?? 'audio/mpeg' }));
    const audio = new Audio(url);
    readAloudAudio = audio;
    readAloudUrl = url;
    readAloud = { messageId, phase: 'playing' };
    updateSpeechButtons();
    let fellBack = false;
    const fallback = (): void => {
      if (fellBack || run !== readAloudRun) return;
      fellBack = true;
      cleanupReadAloudAudio();
      speakLocally(run, messageId, result?.text ?? text);
    };
    audio.addEventListener('ended', () => finishReadAloud(run), { once: true });
    audio.addEventListener('error', fallback, { once: true });
    try {
      await audio.play();
    } catch {
      fallback();
    }
    return;
  }

  if (!localSpeechNoticeShown) {
    localSpeechNoticeShown = true;
    toast('Voz neural indisponível; usando a voz local.');
  }
  speakLocally(run, messageId, result?.text ?? text);
}

function toggleReadAloud(messageId: string, raw: string): void {
  if (readAloud?.messageId === messageId) {
    stopReadAloud();
    return;
  }
  stopReadAloud();
  const text = speechFriendlyText(raw);
  if (!text) {
    toast('Não há texto para ler.');
    return;
  }
  const run = readAloudRun;
  readAloud = { messageId, phase: 'loading' };
  updateSpeechButtons();
  void playReadAloud(run, messageId, text);
}

interface MessageAction {
  label: string;
  ariaLabel: string;
  icon: string;
  run: () => void;
  toggle?: boolean;
  pressed?: boolean;
}

function renderMessageActions(
  container: HTMLElement,
  message: UiMessage,
  content: () => string,
): void {
  container.replaceChildren();
  const feedback = messageFeedback(message.id);
  const listening = readAloudActive(message.id);
  const actions: MessageAction[] = [
    {
      label: 'copiar',
      ariaLabel: 'Copiar resposta',
      icon: '<rect x="7" y="7" width="11" height="12" rx="2"/><path d="M5 15V5h9"/>',
      run: () => {
        void copyText(content());
        toast('Resposta copiada.');
      },
    },
    {
      label: 'ouvir',
      ariaLabel: listening ? 'Parar leitura' : 'Ouvir resposta',
      icon: listening ? STOP_ICON : SPEAKER_ICON,
      toggle: true,
      pressed: listening,
      run: () => toggleReadAloud(message.id, content()),
    },
    {
      label: 'like',
      ariaLabel: feedback === 'like' ? 'Remover gostei' : 'Gostei desta resposta',
      icon: '<path d="M7 10v10H4V10h3Z"/><path d="M7 10l4-7a2 2 0 0 1 2 2v4h5a2 2 0 0 1 2 2.3l-1.3 6.4A2 2 0 0 1 16.7 20H7"/>',
      toggle: true,
      pressed: feedback === 'like',
      run: () => {
        saveMessageFeedback(message.id, feedback === 'like' ? null : 'like');
        renderMessageActions(container, message, content);
      },
    },
    {
      label: 'dislike',
      ariaLabel: feedback === 'dislike' ? 'Remover nao gostei' : 'Nao gostei desta resposta',
      icon: '<path d="M17 14V4h3v10h-3Z"/><path d="M17 14l-4 7a2 2 0 0 1-2-2v-4H6a2 2 0 0 1-2-2.3l1.3-6.4A2 2 0 0 1 7.3 4H17"/>',
      toggle: true,
      pressed: feedback === 'dislike',
      run: () => {
        saveMessageFeedback(message.id, feedback === 'dislike' ? null : 'dislike');
        renderMessageActions(container, message, content);
      },
    },
    {
      label: 'regenerar',
      ariaLabel: 'Regenerar resposta',
      icon: '<path d="M4 11a8 8 0 1 1 2 6M4 5v6h6"/>',
      run: () => {
        if (busy) return;
        const text = lastPrompt || [...messages].reverse().find(m => m.role === 'user')?.content || '';
        if (!text) return;
        composer.value = text;
        resizeComposer();
        composer.focus();
      },
    },
  ];

  for (const action of actions) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.action = action.label;
    button.dataset.messageId = message.id;
    button.setAttribute('aria-label', action.ariaLabel);
    if (action.toggle) button.setAttribute('aria-pressed', action.pressed ? 'true' : 'false');
    button.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">${action.icon}</svg>`;
    button.addEventListener('click', action.run);
    container.append(button);
  }
}

function renderActions(target: Streaming): void {
  renderMessageActions(target.actionsEl, target.message, () => target.raw);
  if (target.sources.length > 0) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'sources-toggle';
    button.textContent = `fontes (${target.sources.length})`;
    button.addEventListener('click', () => target.sourcesEl.classList.toggle('open'));
    target.actionsEl.append(button);
  }
  const createdFiles = target.turnCreatedFiles ?? [];
  const editedFiles = target.turnEditedFiles ?? [];
  const hasFiles = createdFiles.length > 0 || editedFiles.length > 0;
  const hasUndo = Boolean(target.turnCanUndo && target.turnRunId);
  target.turnFilesEl.replaceChildren();
  if (!hasFiles && !hasUndo) {
    target.turnFilesEl.hidden = true;
    return;
  }
  target.turnFilesEl.hidden = false;
  const summary = document.createElement('span');
  summary.className = 'turn-files-summary';
  const parts: string[] = [];
  if (createdFiles.length > 0) parts.push(`criado: ${createdFiles.join(', ')}`);
  if (editedFiles.length > 0) parts.push(`editado: ${editedFiles.join(', ')}`);
  const summaryText = parts.join('; ');
  summary.textContent = summaryText;
  if (summaryText) summary.title = summaryText;
  target.turnFilesEl.append(summary);

  if (target.turnCanUndo && target.turnRunId) {
    const runId = target.turnRunId;
    const undo = document.createElement('button');
    undo.type = 'button';
    undo.className = 'turn-undo-btn';
    undo.textContent = 'Desfazer alterações';
    undo.addEventListener('click', () => {
      void (async () => {
        undo.disabled = true;
        try {
          const outcome = await window.vaktor.undoTurn(runId);
          undo.textContent = outcome.ok
            ? `Alterações desfeitas (${outcome.restored})`
            : (outcome.error ?? 'Não foi possível desfazer.');
        } catch {
          undo.textContent = 'Não foi possível desfazer.';
        }
      })();
    });
    target.turnFilesEl.append(undo);
  }
}

function startStatusWave(statusEl: HTMLElement): void {
  const dots = Array.from(statusEl.querySelectorAll<HTMLElement>('.wave-dot'));
  const supported = Boolean(
    window.CSS?.supports?.('animation', 'statusWave 1.1s ease-in-out infinite'),
  );
  if (supported) return;

  const started = performance.now();
  const tick = (now: number): void => {
    const time = (now - started) / 160;
    dots.forEach((dot, index) => {
      const wave = Math.sin(time + index * 0.9);
      dot.style.transform = `translateY(${(wave * 2.4).toFixed(2)}px)`;
      dot.style.opacity = String(0.45 + (wave + 1) * 0.27);
    });
    const frame = requestAnimationFrame(tick);
    (statusEl as HTMLElement & { waveFrame?: number }).waveFrame = frame;
  };
  const frame = requestAnimationFrame(tick);
  (statusEl as HTMLElement & { waveFrame?: number }).waveFrame = frame;
}

function stopStatusWave(statusEl: HTMLElement): void {
  const frame = (statusEl as HTMLElement & { waveFrame?: number }).waveFrame;
  if (typeof frame === 'number') cancelAnimationFrame(frame);
  delete (statusEl as HTMLElement & { waveFrame?: number }).waveFrame;
}

function clearStatusTimer(target: Streaming): void {
  if (target.statusTimer !== undefined) window.clearTimeout(target.statusTimer);
  delete target.statusTimer;
}

function createStreaming(message: UiMessage, requestContext: string): Streaming {
  const article = document.createElement('article');
  article.className = 'msg assistant streaming is-thinking';
  article.dataset.id = message.id;
  article.dataset.mode = 'code';

  const statusEl = document.createElement('div');
  statusEl.className = 'status-wave status-line';
  const statusText = document.createElement('span');
  statusText.className = 'status-text';
  statusText.textContent = objectiveStatus(requestContext);
  statusText.hidden = true;
  statusEl.append(statusText);
  for (let index = 0; index < 3; index += 1) {
    const dot = document.createElement('i');
    dot.className = 'wave-dot';
    statusEl.append(dot);
  }
  startStatusWave(statusEl);

  const head = document.createElement('div');
  head.className = 'msg-head';
  const label = document.createElement('span');
  label.className = 'label';
  label.textContent = 'Vaktor';
  head.append(label);

  const body = document.createElement('div');
  body.className = 'msg-body';

  const toolActivity = document.createElement('div');
  toolActivity.className = 'tool-activity';
  toolActivity.hidden = true;

  const reasoning = document.createElement('details');
  reasoning.className = 'reasoning';
  reasoning.hidden = true;
  const summary = document.createElement('summary');
  summary.textContent = 'Raciocínio';
  const reasoningText = document.createElement('p');
  reasoning.append(summary, reasoningText);

  const sourcesEl = document.createElement('section');
  sourcesEl.className = 'sources-expander';
  sourcesEl.hidden = true;
  const sourcesClip = document.createElement('div');
  const sourcesRow = document.createElement('div');
  sourcesRow.className = 'sources-row';
  const avatars = document.createElement('span');
  avatars.className = 'source-avatars';
  const count = document.createElement('span');
  count.className = 'source-count';
  count.textContent = '0';
  const sourcesToggleHint = document.createElement('span');
  sourcesToggleHint.textContent = 'fontes';
  sourcesRow.append(avatars, count, sourcesToggleHint);
  const sourceList = document.createElement('div');
  sourceList.className = 'source-list';
  sourcesClip.append(sourcesRow, sourceList);
  sourcesEl.append(sourcesClip);

  const turnFilesEl = document.createElement('div');
  turnFilesEl.className = 'turn-files-bar';
  turnFilesEl.hidden = true;

  const actionsEl = document.createElement('div');
  actionsEl.className = 'msg-actions';

  article.append(statusEl, head, body, toolActivity, reasoning, sourcesEl, turnFilesEl, actionsEl);
  messagesEl.append(article);

  const target: Streaming = {
    runId: '',
    message,
    requestContext,
    startedAt: performance.now(),
    article,
    body,
    statusEl,
    statusTextEl: statusText,
    statusRevealed: false,
    toolActivityEl: toolActivity,
    fileChanges: [],
    activities: [],
    liveStatus: '',
    modelStatusSeen: false,
    reasoningEl: reasoning,
    reasoningSummaryEl: summary,
    reasoningTextEl: reasoningText,
    sourcesEl,
    sourceListEl: sourceList,
    sourceCountEl: count,
    turnFilesEl,
    actionsEl,
    sources: [],
    revealedWords: 0,
    blocks: [],
    committedWords: 0,
    raw: '',
    reasoning: '',
    frame: null,
  };
  target.statusTimer = window.setTimeout(() => {
    if (!article.classList.contains('streaming')) return;
    target.statusRevealed = true;
    requestAnimationFrame(() => statusText.classList.add('is-visible'));
    syncThinkingState(target);
  }, 500);
  return target;
}

function scheduleStreamRender(): void {
  if (!streaming || streaming.frame !== null) return;
  streaming.frame = requestAnimationFrame(() => {
    if (!streaming) return;
    streaming.frame = null;
    renderStream();
  });
}

/** Re-renderiza o corpo inteiro (só quando um bloco antigo foi reescrito). */
function rebuildBody(target: Streaming, blocks: string[]): void {
  target.body.innerHTML = blocks.join('');
  target.blocks = blocks;
  settleBody(target);
}

/** Marca o que já foi exibido para que nada já visível volte a animar. */
function settleBody(target: Streaming): void {
  const children = Array.from(target.body.children) as HTMLElement[];
  const revealFrom = target.revealedWords;
  let index = 0;
  for (let i = 0; i < children.length; i += 1) {
    if (i === children.length - 1) target.committedWords = index;
    index = decorate(target, children[i], index, revealFrom);
  }
  if (children.length === 0) target.committedWords = 0;
  target.revealedWords = index;
}

/**
 * Atualiza o último bloco preservando os nós já renderizados: o delta seguro é
 * anexado no fim do elemento, então as animações em curso nunca são destruídas.
 */
function patchTail(el: HTMLElement, prevSource: string, source: string): HTMLElement {
  const prevHolder = document.createElement('div');
  prevHolder.innerHTML = prevSource;
  const prevInner = prevHolder.firstElementChild?.innerHTML ?? '';

  const holder = document.createElement('div');
  holder.innerHTML = source;
  const next = holder.firstElementChild as HTMLElement | null;
  if (!next) return el;

  if (next.tagName !== el.tagName) {
    el.replaceWith(next);
    return next;
  }

  const nextInner = next.innerHTML;
  if (nextInner.startsWith(prevInner) && nextInner.length > prevInner.length) {
    const delta = nextInner.slice(prevInner.length);
    const probe = document.createElement('div');
    probe.innerHTML = delta;
    // Só anexa quando o parser reproduz o delta exatamente (sem desaninhar tags).
    if (probe.innerHTML === delta) {
      el.insertAdjacentHTML('beforeend', delta);
      return el;
    }
  }

  el.innerHTML = nextInner;
  return el;
}

/**
 * Aplica os blocos renderizados toque por toque: blocos já exibidos mantêm os
 * mesmos nós no DOM e só o bloco vivo (ou os blocos novos) é alterado — assim
 * cada palavra nova continua sendo um nó próprio com animação intacta.
 */
function applyStreamBlocks(target: Streaming, blocks: string[]): void {
  const previous = target.blocks;
  const count = blocks.length;
  const prevCount = previous.length;

  let common = 0;
  const maxCommon = Math.min(count, prevCount);
  while (common < maxCommon && blocks[common] === previous[common]) common += 1;

  const unchanged = prevCount > 0 && count === prevCount && common === prevCount;
  const tailOnly = prevCount > 0 && count >= prevCount && common === prevCount - 1;
  const prefixStable = prevCount > 0 && count > prevCount && common === prevCount;

  if (unchanged) return;

  if (!tailOnly && !prefixStable) {
    rebuildBody(target, blocks);
    target.blocks = blocks;
    return;
  }

  const children = Array.from(target.body.children) as HTMLElement[];
  const tailEl = children[prevCount - 1];
  if (!tailEl && tailOnly) {
    rebuildBody(target, blocks);
    target.blocks = blocks;
    return;
  }

  const revealFrom = target.revealedWords;
  let index = tailOnly ? target.committedWords : revealFrom;

  const region: HTMLElement[] = [];
  if (tailOnly && tailEl) {
    region.push(patchTail(tailEl, previous[prevCount - 1], blocks[prevCount - 1]));
  }

  for (let i = prevCount; i < count; i += 1) {
    const holder = document.createElement('div');
    holder.innerHTML = blocks[i];
    const element = holder.firstElementChild as HTMLElement | null;
    if (!element) continue;
    target.body.append(element);
    region.push(element);
  }

  let lastStart = index;
  for (const root of region) {
    lastStart = index;
    index = decorate(target, root, index, revealFrom);
  }

  target.committedWords = lastStart;
  target.revealedWords = index;
  target.blocks = blocks;
}

function visibleReasoningText(source: string): string {
  if (!source) return '';
  const plain = !/[<`]|dsml|tool[_ -]?call|<\/?status/i.test(source);
  return plain ? source.replace(/\n{3,}/g, '\n\n') : readStatusTags(stripToolCallMarkup(source)).text;
}

function renderStream(): void {
  if (!streaming) return;
  const stick = isNearBottom();
  const textView = readStatusTags(stripToolCallMarkup(streaming.raw));
  const visible = textView.text;
  if (streaming.reasoningViewSource !== streaming.reasoning) {
    streaming.reasoningViewSource = streaming.reasoning;
    streaming.reasoningView = visibleReasoningText(streaming.reasoning);
  }
  const visibleReasoning = streaming.reasoningView ?? '';
  if (textView.statuses.length > 0) {
    streaming.modelStatusSeen = true;
    setLiveStatus(streaming, textView.statuses.at(-1) ?? '');
  }
  const blocks = renderMarkdownBlocks(visible);
  for (const url of extractUrls(visible)) {
    if (!streaming.sources.some(source => source.url === url)) {
      streaming.sources.push({ title: domainOf(url), url });
    }
  }
  applyStreamBlocks(streaming, blocks);
  syncThinkingState(streaming);
  const hasReasoning = visibleReasoning.trim().length > 0;
  const answerStarted = visible.trim().length > 0;
  streaming.reasoningEl.hidden = !hasReasoning;
  streaming.reasoningTextEl.textContent = visibleReasoning;
  if (hasReasoning) {
    if (answerStarted) {
      streaming.reasoningSummaryEl.textContent = 'Raciocínio';
      streaming.reasoningEl.open = false;
    } else if (streaming.article.dataset.mode === 'code') {
      streaming.reasoningSummaryEl.textContent = 'Raciocinando...';
      streaming.reasoningEl.open = true;
    } else {
      streaming.reasoningSummaryEl.textContent = 'Raciocínio';
    }
  }
  renderSources(streaming);
  if (stick) scrollToBottom(true);
}

function handleToken(event: ChatTokenEvent): void {
  if (!streaming || !streaming.runId || event.runId !== streaming.runId) return;
  if (event.kind === 'reasoning') {
    streaming.reasoning += event.chunk;
  } else {
    streaming.raw += event.chunk;
    const view = readStatusTags(stripToolCallMarkup(streaming.raw));
    if (view.statuses.length > 0) {
      streaming.modelStatusSeen = true;
      setLiveStatus(streaming, view.statuses.at(-1) ?? '');
    }
  }
  scheduleStreamRender();
  scheduleContextUpdate();
}

function handleAgent(event: ChatAgentEvent): void {
  if (!streaming || !streaming.runId || event.runId !== streaming.runId) return;
  const target = streaming;
  const tool = event.event;

  if (tool.type === 'status') {
    target.modelStatusSeen = true;
    setLiveStatus(target, tool.text);
    return;
  }

  if (tool.type === 'tool_start') {
    const label = toolActivityLabel(tool.name, tool.args);
    pushActivity(target, tool.name, label, 'running', tool.args);
    setLiveStatus(target, `${label}...`);
    return;
  }

  if (tool.type === 'tool_end') {
    finishActivity(target, tool.name, tool.args, tool.ok ? 'ok' : 'error', tool.preview);
    const meta = tool.meta;
    if (
      tool.ok
      && meta?.path
      && meta.change
      && ['write_file', 'edit_file', 'apply_patch', 'delete_file'].includes(tool.name)
    ) {
      const fileChange: FileChange = {
        path: meta.path,
        change: meta.change,
        added: typeof meta.added === 'number' ? meta.added : 0,
        removed: typeof meta.removed === 'number' ? meta.removed : 0,
        diff: typeof meta.diff === 'string' ? meta.diff : '',
      };
      const existing = target.fileChanges.find(file => file.path === fileChange.path);
      if (existing) Object.assign(existing, fileChange);
      else target.fileChanges.push(fileChange);
      renderToolActivity(target);
      scrollToBottom();
    }
    return;
  }

  if (tool.type === 'verify_start') {
    const label = 'Verificando alterações';
    pushActivity(target, 'verify', label, 'running', { command: '[comando de verificação]' });
    setLiveStatus(target, `${label}...`);
    return;
  }

  if (tool.type === 'verify_end') {
    const activity = markActivity(target, 'verify', tool.ok ? 'ok' : 'error');
    if (activity) activity.output = tool.output;
    refreshActivityStatus(target);
    renderToolActivity(target);
    return;
  }

  if (tool.type === 'repair') {
    setLiveStatus(target, `Corrigindo falhas (${tool.attempt}/${tool.maxAttempts})...`);
    return;
  }

  if (tool.type === 'error') {
    const running = target.activities.some(activity => activity.status === 'running');
    if (!running) {
      target.liveStatus = '';
      syncThinkingState(target);
    }
    return;
  }

  if (tool.type === 'cognition') {
    return;
  }
}
function finishStreaming(result: ChatDone): void {
  if (!streaming) return;
  if (result.runId && streaming.runId && result.runId !== streaming.runId) return;
  const current = streaming;
  clearStatusTimer(current);
  current.durationMs = Math.max(0, performance.now() - current.startedAt);
  current.traceExpanded = false;
  current.runId = '';
  const noText = result.agent
    ? (result.agent.modifiedFiles.length > 0
        ? 'A execução terminou sem uma resposta final. As alterações feitas foram mantidas.'
        : 'A execução terminou sem uma resposta final.')
    : 'Sem resposta do modelo.';
  current.raw = sanitizeMarkdownText(
    readStatusTags(stripToolCallMarkup(result.text || current.raw || noText)).text,
  );
  current.reasoning = readStatusTags(stripToolCallMarkup(result.reasoning || current.reasoning)).text;
  current.message.content = current.raw;
  if (current.reasoning) current.message.reasoning = current.reasoning;
  current.article.classList.remove('streaming', 'is-thinking');
  current.liveStatus = '';
  current.modelStatusSeen = false;
  stopStatusWave(current.statusEl);
  rebuildBody(current, renderMarkdownBlocks(current.raw));
  current.statusEl.hidden = true;
  current.statusEl.replaceChildren();
  current.reasoningEl.hidden = !current.reasoning.trim();
  current.reasoningEl.open = false;
  current.reasoningSummaryEl.textContent = 'Raciocínio';
  current.reasoningTextEl.textContent = current.reasoning;
  if (result.agent?.iterations !== undefined) current.iterations = result.agent.iterations;
  renderToolActivity(current, true);
  renderSources(current);
  current.turnCreatedFiles = result.agent?.createdFiles ?? [];
  current.turnEditedFiles = result.agent?.editedFiles ?? [];
  current.turnCanUndo = result.agent?.canUndo ?? false;
  current.turnRunId = result.runId;
  renderActions(current);
  playCompletionSound();
  streaming = null;
  busy = false;
  updateSendButton();
  updateStatusDot();
  scrollToBottom();
  composer.focus();
  updateContextMeter(info?.context ?? null);
}
function failStreaming(event: ChatErrorEvent): void {
  if (!streaming) return;
  if (event.runId && streaming.runId && event.runId !== streaming.runId) return;
  const current = streaming;
  clearStatusTimer(current);
  current.durationMs = Math.max(0, performance.now() - current.startedAt);
  current.traceExpanded = false;
  current.article.classList.remove('streaming', 'is-thinking');
  current.article.classList.add('error');
  current.liveStatus = '';
  stopStatusWave(current.statusEl);
  current.statusEl.hidden = true;
  current.statusEl.replaceChildren();
  const partial = readStatusTags(stripToolCallMarkup(current.raw)).text;
  const failureText = actionableFailure(event.message);
  const message = sanitizeMarkdownText(
    event.aborted
      ? `${partial ? `${partial}\n\n` : ''}Resposta interrompida. O conteúdo parcial e as etapas executadas foram preservados.`
      : `${partial ? `${partial}\n\n` : ''}${failureText}`,
  );
  current.message.content = message;
  current.message.error = true;
  rebuildBody(current, renderMarkdownBlocks(message));
  current.reasoningEl.hidden = !current.reasoning.trim();
  current.reasoningEl.open = false;
  current.reasoningSummaryEl.textContent = 'Raciocínio';
  renderToolActivity(current, true);
  streaming = null;
  busy = false;
  updateSendButton();
  updateStatusDot();
  scrollToBottom();
  composer.focus();
  updateContextMeter(info?.context ?? null);
}

function actionableFailure(message: string): string {
  const detail = message.trim() || 'A execução falhou sem detalhes adicionais.';
  if (/enoent|no such file|caminho.*(inexist|não encontrado)|arquivo.*não existe/i.test(detail)) {
    return `${detail}\nAção recomendada: confira o caminho e o diretório de trabalho ativos.`;
  }
  if (/process.*(closed|exited|not found)|processo.*(fechado|encerrado|não encontrado)|access is denied/i.test(detail)) {
    return `${detail}\nAção recomendada: confirme se o processo alvo está aberto e se o acesso foi permitido.`;
  }
  if (/timeout|timed out|tempo limite/i.test(detail)) {
    return `${detail}\nAção recomendada: reduza o escopo da operação ou aumente o limite de tempo, se disponível.`;
  }
  if (/validation|valida[cç][aã]o|typecheck|smoke|compil/i.test(detail)) {
    return `${detail}\nAção recomendada: corrija a primeira falha indicada e execute a validação novamente.`;
  }
  return detail;
}
function errorDetail(error: unknown): string {
  if (error instanceof Error) return `${error.name || 'Erro'}: ${error.message || 'sem detalhe'}`;
  return String(error);
}

function stopStream(stream: MediaStream | null): void {
  stream?.getTracks().forEach(track => track.stop());
}

function micDeviceLabel(deviceId: string): string {
  const index = micDevices.findIndex(device => device.deviceId === deviceId);
  if (index < 0) return 'Padrao do sistema';
  return micDevices[index]?.label || `Microfone ${index + 1}`;
}

function persistMicDevice(deviceId: string): void {
  try {
    if (deviceId) localStorage.setItem(MIC_DEVICE_KEY, deviceId);
    else localStorage.removeItem(MIC_DEVICE_KEY);
  } catch {
    // Persistencia indisponivel.
  }
}

function updateMicTrigger(): void {
  settingsMicLabel.textContent = selectedMicDeviceId ? micDeviceLabel(selectedMicDeviceId) : 'Padrao do sistema';
  settingsMic.setAttribute('aria-expanded', String(!settingsMicPopover.hidden));
}

function renderMicOptions(): void {
  settingsMicOptions.replaceChildren();
  const choices = [
    { id: '', label: 'Padrao do sistema' },
    ...micDevices
      .filter(device => device.deviceId && device.deviceId !== 'default' && device.deviceId !== 'communications')
      .map((device, index) => ({ id: device.deviceId, label: device.label || `Microfone ${index + 1}` })),
  ];
  for (const choice of choices) {
    const option = document.createElement('button');
    option.type = 'button';
    option.className = 'mic-option';
    option.dataset['deviceId'] = choice.id;
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', String((choice.id || '') === selectedMicDeviceId));
    const check = document.createElement('span');
    check.className = 'mic-option-check';
    check.textContent = (choice.id || '') === selectedMicDeviceId ? '✓' : '';
    const label = document.createElement('span');
    label.className = 'mic-option-label';
    label.textContent = choice.label;
    option.append(check, label);
    option.addEventListener('click', () => {
      selectedMicDeviceId = choice.id;
      persistMicDevice(choice.id);
      updateMicTrigger();
      renderMicOptions();
      setMicPopover(false);
      if (micActive) stopMic();
      void startMicPreview();
    });
    settingsMicOptions.append(option);
  }
}

function setMicPopover(open: boolean): void {
  if (open && (micActive || transcribing)) return;
  settingsMicPopover.hidden = !open;
  settingsMic.setAttribute('aria-expanded', String(open));
  if (open) {
    void refreshMicDevices();
    void startMicPreview();
  } else {
    stopMicPreview();
  }
}

function micErrorMessage(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  const detail = errorDetail(error);
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return `Permissao de microfone negada. Libere o acesso nas configuracoes do Windows (${detail}).`;
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return `Nenhum microfone encontrado (${detail}).`;
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return `O microfone esta em uso por outro aplicativo (${detail}).`;
  }
  return `Nao foi possivel acessar o microfone (${detail}).`;
}

async function requestMicStream(): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new DOMException('getUserMedia indisponivel', 'NotSupportedError');
  }
  const audioDevices = (await navigator.mediaDevices.enumerateDevices())
    .filter(device => device.kind === 'audioinput');
  micDevices = audioDevices;
  const valid = audioDevices.some(device => device.deviceId === selectedMicDeviceId);
  if (!valid && selectedMicDeviceId) {
    selectedMicDeviceId = '';
    persistMicDevice('');
    updateMicTrigger();
    renderMicOptions();
  }

  if (valid) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: { ideal: selectedMicDeviceId } },
      });
      if (stream.getAudioTracks().some(track => track.readyState === 'live')) return stream;
      stopStream(stream);
    } catch (error) {
      if (!(error instanceof Error && (error.name === 'NotFoundError' || error.name === 'NotReadableError'))) {
        throw error;
      }
    }
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (stream.getAudioTracks().some(track => track.readyState === 'live')) return stream;
    stopStream(stream);
  } catch (error) {
    if (!(error instanceof Error && (error.name === 'NotFoundError' || error.name === 'NotReadableError'))) {
      throw error;
    }
  }

  let lastError: unknown = new DOMException('Nenhum dispositivo de audio disponivel', 'NotFoundError');
  for (const device of audioDevices) {
    if (!device.deviceId) continue;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: { exact: device.deviceId } },
      });
      if (stream.getAudioTracks().some(track => track.readyState === 'live')) return stream;
      stopStream(stream);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function refreshMicDevices(): Promise<void> {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    micDevices = devices.filter(device => device.kind === 'audioinput');
    if (selectedMicDeviceId && !micDevices.some(device => device.deviceId === selectedMicDeviceId)) {
      selectedMicDeviceId = '';
      persistMicDevice('');
    }
    updateMicTrigger();
    renderMicOptions();
  } catch {
    // Lista indisponivel sem permissao; o padrao continua valido.
  }
}

function stopRecordLevelMonitor(): void {
  cancelAnimationFrame(recordLevelFrame);
  recordLevelFrame = 0;
  void recordAudioContext?.close().catch(() => undefined);
  recordAudioContext = null;
}

function startRecordLevelMonitor(stream: MediaStream): void {
  stopRecordLevelMonitor();
  recordPeakLevel = 0;
  const AudioCtor = window.AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtor) return;
  try {
    const context = new AudioCtor();
    recordAudioContext = context;
    if (context.state === 'suspended') void context.resume();
    const analyser = context.createAnalyser();
    analyser.fftSize = 256;
    context.createMediaStreamSource(stream).connect(analyser);
    const values = new Uint8Array(analyser.frequencyBinCount);
    const tick = (): void => {
      if (!micActive) return;
      analyser.getByteFrequencyData(values);
      let sum = 0;
      for (const value of values) sum += value;
      recordPeakLevel = Math.max(recordPeakLevel, Math.min(100, Math.round((sum / values.length) * 1.8)));
      recordLevelFrame = requestAnimationFrame(tick);
    };
    recordLevelFrame = requestAnimationFrame(tick);
  } catch {
    stopRecordLevelMonitor();
  }
}

function stopMicPreview(): void {
  cancelAnimationFrame(previewFrame);
  previewFrame = 0;
  stopStream(previewStream);
  previewStream = null;
  void previewAudioContext?.close().catch(() => undefined);
  previewAudioContext = null;
  settingsMicLevel.style.width = '0%';
}

async function startMicPreview(): Promise<void> {
  if (micActive || transcribing || settingsPanel.hidden) return;
  stopMicPreview();
  try {
    previewStream = await requestMicStream();
    const AudioCtor = window.AudioContext
      ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtor) return;
    previewAudioContext = new AudioCtor();
    if (previewAudioContext.state === 'suspended') void previewAudioContext.resume();
    const source = previewAudioContext.createMediaStreamSource(previewStream);
    const analyser = previewAudioContext.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.7;
    source.connect(analyser);
    const values = new Uint8Array(analyser.frequencyBinCount);
    const tick = (): void => {
      if (!previewStream) return;
      analyser.getByteFrequencyData(values);
      let sum = 0;
      for (const value of values) sum += value;
      const level = Math.min(100, Math.round((sum / values.length) * 1.8));
      settingsMicLevel.style.width = `${level}%`;
      previewFrame = requestAnimationFrame(tick);
    };
    previewFrame = requestAnimationFrame(tick);
    void refreshMicDevices();
  } catch (error) {
    settingsMicLevel.style.width = '0%';
    toast(micErrorMessage(error));
  }
}

function pickRecorderMimeType(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  for (const type of ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/ogg']) {
    if (MediaRecorder.isTypeSupported(type)) return type;
  }
  return '';
}

function buildRecordBlob(): Blob | null {
  if (recordChunks.length === 0) return null;
  const blob = new Blob(recordChunks.slice(), { type: recordMimeType || 'audio/webm' });
  return blob.size > 0 ? blob : null;
}

function commonPrefixLength(left: string, right: string): number {
  const max = Math.min(left.length, right.length);
  let index = 0;
  while (index < max && left[index] === right[index]) index += 1;
  return index;
}

function appendTranscriptDelta(fullText: string, final = false): void {
  const clean = fullText.trim();
  if (!clean) return;
  const previous = liveTranscriptText;
  let delta = '';
  if (!previous) {
    delta = clean;
  } else if (clean.startsWith(previous)) {
    delta = clean.slice(previous.length);
  } else if (previous.startsWith(clean)) {
    return;
  } else {
    const common = commonPrefixLength(previous, clean);
    if (!final || common < Math.min(previous.length, clean.length) * 0.6) return;
    delta = clean.slice(common);
  }
  if (clean.length >= previous.length) liveTranscriptText = clean;
  const piece = delta.trimStart();
  if (!piece.trim()) return;
  const current = composer.value;
  const punctuation = /^[.,!?;:%)]/.test(piece);
  const separator = current.length > 0 && !/\s$/.test(current) && !punctuation ? ' ' : '';
  composer.value = `${current}${separator}${piece}`;
  resizeComposer();
  composer.focus();
  const end = composer.value.length;
  composer.selectionStart = end;
  composer.selectionEnd = end;
}

async function transcribeBlob(blob: Blob): Promise<string> {
  if (blob.size === 0) throw new Error('O áudio gravado está vazio.');
  const durationMs = recordStartedAt > 0 ? Date.now() - recordStartedAt : 0;
  if (durationMs > 0 && durationMs < 500) {
    throw new Error('Gravação muito curta. Fale por mais de 0,5s.');
  }
  if (recordAudioContext && recordPeakLevel < 3) {
    throw new Error('Nenhum som detectado. Verifique o microfone e tente novamente.');
  }
  const buffer = await blob.arrayBuffer();
  if (buffer.byteLength === 0) throw new Error('O áudio gravado está vazio.');
  const result = await api.transcribeAudio({
    audio: buffer,
    mimeType: recordMimeType || blob.type || 'audio/webm',
    language: 'pt',
    model: '',
    ...(durationMs > 0 ? { durationMs } : {}),
  });
  if (!result.ok) throw new Error(result.error || 'Transcrição indisponível no momento.');
  const text = result.text.trim();
  if (!text) throw new Error('O provedor retornou uma transcricao vazia.');
  return text;
}

function requestLiveTranscription(session: number): void {
  if (!micActive || session !== recordSession) return;
  if (liveTranscribeTask) {
    liveTranscribePending = true;
    return;
  }
  const blob = buildRecordBlob();
  if (!blob) return;
  let task!: Promise<void>;
  task = (async () => {
    try {
      const text = await transcribeBlob(blob);
      if (session !== recordSession || !micActive) return;
      appendTranscriptDelta(text);
    } catch {
      liveTranscribePending = false;
    } finally {
      if (liveTranscribeTask === task) liveTranscribeTask = null;
      if (liveTranscribePending && session === recordSession) {
        liveTranscribePending = false;
        if (micActive) requestLiveTranscription(session);
      }
    }
  })();
  liveTranscribeTask = task;
}

async function finishRecording(): Promise<void> {
  const blob = buildRecordBlob();
  const stream = recordStream;
  recordRecorder = null;
  recordStream = null;
  stopStream(stream);
  if (!blob) {
    stopRecordLevelMonitor();
    recordStartedAt = 0;
    recordChunks = [];
    recordMimeType = '';
    micActive = false;
    transcribing = false;
    updateSendButton();
    toast('Nenhum áudio foi gravado.');
    return;
  }
  const hadLiveText = liveTranscriptText.length > 0;
  transcribing = true;
  micActive = false;
  updateSendButton();
  try {
    const finalBlob = buildRecordBlob() ?? blob;
    if (finalBlob.size === 0) throw new Error('O audio gravado esta vazio.');
    const text = await transcribeBlob(finalBlob);
    appendTranscriptDelta(text, true);
    toast(hadLiveText || liveTranscriptText.length > 0 ? 'Transcricao atualizada.' : 'Transcricao inserida.');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (liveTranscriptText.length > 0) toast(`Transcrição parcial mantida: ${detail}`);
    else toast(detail);
  } finally {
    stopRecordLevelMonitor();
    recordStartedAt = 0;
    recordChunks = [];
    recordMimeType = '';
    micActive = false;
    transcribing = false;
    liveTranscriptText = '';
    liveTranscribePending = false;
    updateSendButton();
    composer.focus();
  }
}

function stopMic(): void {
  const recorder = recordRecorder;
  const stream = recordStream;
  recordSession += 1;
  micActive = false;
  recordStream = null;
  if (!recorder || recorder.state === 'inactive') {
    recordRecorder = null;
    stopStream(stream);
    if (recordChunks.length > 0) {
      transcribing = true;
      updateSendButton();
      void finishRecording();
    } else {
      updateSendButton();
    }
    return;
  }
  transcribing = true;
  updateSendButton();
  try {
    recorder.stop();
  } catch (error) {
    stopRecordLevelMonitor();
    recordStartedAt = 0;
    recordRecorder = null;
    recordChunks = [];
    recordMimeType = '';
    transcribing = false;
    updateSendButton();
    toast(`Gravacao: ${errorDetail(error)}`);
  }
  stopStream(stream);
}

async function startMic(): Promise<void> {
  if (micActive || transcribing) return;
  if (typeof MediaRecorder === 'undefined') {
    toast('MediaRecorder indisponivel neste ambiente.');
    return;
  }
  let stream: MediaStream | null = null;
  try {
    stopMicPreview();
    stream = await requestMicStream();
    if (!stream.getAudioTracks().some(track => track.readyState === 'live')) {
      stopStream(stream);
      throw new Error('Nenhum track de audio ativo.');
    }
    const mimeType = pickRecorderMimeType();
    const recorder = mimeType
      ? new MediaRecorder(stream, { mimeType })
      : new MediaRecorder(stream);
    const session = recordSession + 1;
    recordSession = session;
    recordStream = stream;
    recordRecorder = recorder;
    recordChunks = [];
    recordMimeType = recorder.mimeType || mimeType || 'audio/webm';
    recordStartedAt = Date.now();
    startRecordLevelMonitor(stream);
    liveTranscriptText = '';
    liveTranscribePending = false;
    liveTranscribeTask = null;
    recorder.addEventListener('dataavailable', event => {
      if (event.data.size === 0) return;
      recordChunks.push(event.data);
      requestLiveTranscription(session);
    });
    recorder.addEventListener('stop', () => {
      void finishRecording();
    });
    recorder.addEventListener('error', event => {
      const error = (event as Event & { error?: DOMException }).error;
      toast(`Gravacao: ${errorDetail(error ?? event)}`);
      stopMic();
    });
    recorder.start(1500);
    micActive = true;
    updateSendButton();
    void refreshMicDevices();
  } catch (error) {
    stopRecordLevelMonitor();
    stopStream(stream ?? recordStream);
    recordStream = null;
    recordRecorder = null;
    recordStartedAt = 0;
    recordChunks = [];
    recordMimeType = '';
    micActive = false;
    transcribing = false;
    liveTranscriptText = '';
    liveTranscribePending = false;
    liveTranscribeTask = null;
    updateSendButton();
    toast(micErrorMessage(error));
  }
}

function updateSendButton(): void {
  sendButton.classList.toggle('stop', busy);
  sendButton.classList.toggle('mic-active', micActive && !busy);
  sendButton.classList.toggle('transcribing', transcribing);
  sendButton.disabled = transcribing;
  sendIcon.hidden = (micActive && !busy) || transcribing;
  micBars.hidden = !(micActive && !busy);
  const label = transcribing
    ? 'Transcrevendo audio'
    : busy
      ? 'Parar resposta'
      : micActive
        ? 'Parar gravacao'
        : composer.value.trim()
          ? 'Enviar'
          : 'Gravar audio';
  sendButton.setAttribute('aria-label', label);
  sendIcon.innerHTML = busy ? STOP_ICON : ARROW_ICON;
  if (!micActive && !busy && !transcribing) {
    sendIcon.innerHTML = composer.value.trim() ? ARROW_ICON : MIC_ICON;
  }
  for (const bar of micBars.querySelectorAll<HTMLElement>('i')) bar.style.transform = '';
}

function updateStatusDot(): void {
  statusDot.classList.toggle('busy', busy);
  statusDot.classList.toggle('ready', !busy && Boolean(info?.ready));
  statusDot.setAttribute('aria-label', busy
    ? 'Processando'
    : !info?.ready
      ? 'Falha na inicialização'
      : info.hasApiKey
        ? 'Pronto'
        : 'Pronto, sem chave de API');
}

function rememberModelWindows(options: ModelOption[]): void {
  for (const option of options) {
    if (option.contextWindow && option.contextWindow > 0) {
      contextWindows.set(option.id, option.contextWindow);
    }
  }
}

function contextLimitTokens(): number {
  let configured = 0;
  try {
    configured = Number(localStorage.getItem('vaktor:contextWindowTokens')) || 0;
  } catch {
    configured = 0;
  }
  if (configured > 0) return Math.floor(configured);
  const fromInfo = info?.context?.windowTokens ?? 0;
  if (fromInfo > 0) return fromInfo;
  const fromModel = info?.model ? contextWindows.get(info.model) ?? 0 : 0;
  return fromModel > 0 ? fromModel : CONTEXT_FALLBACK_TOKENS;
}

function estimateConversationTokens(): number {
  let total = 0;
  for (const message of messages) {
    const text = streaming && message.id === streaming.message.id ? streaming.raw : message.content;
    total += Math.ceil(text.length / 4);
  }
  return total;
}

function updateContextMeter(context: AppInfo['context'] | null): void {
  const limit = contextLimitTokens();
  const reported = context?.tokens ?? 0;
  const used = (reported > 0 ? reported : estimateConversationTokens()) + Math.ceil(composer.value.length / 4);
  const percent = limit > 0 ? Math.max(0, Math.min(100, Math.round((used / limit) * 100))) : 0;
  const level = percent >= 80 ? 'critical' : percent >= 50 ? 'medium' : 'free';
  const label = level === 'critical' ? 'Crítico' : level === 'medium' ? 'Médio' : 'Livre';
  const detail = `${used.toLocaleString('pt-BR')} / ${limit.toLocaleString('pt-BR')} tokens · ${label}`;
  contextMeter.dataset.level = level;
  contextMeter.title = detail;
  contextMeter.setAttribute('aria-label', `Uso de contexto: ${detail}`);
  contextMeterFill.style.width = `${percent}%`;
  contextMeterValue.textContent = `${percent}%`;
}

function scheduleContextUpdate(): void {
  if (contextUpdateQueued) return;
  contextUpdateQueued = true;
  requestAnimationFrame(() => {
    contextUpdateQueued = false;
    updateContextMeter(info?.context ?? null);
  });
}

function updateModeUi(): void {
  composer.placeholder = 'Descreva uma tarefa técnica ou comando no diretório ativo...';
  document.documentElement.dataset.mode = 'code';
  updateIntroForMode('code');
}

function applyInfo(next: AppInfo | null): void {
  if (!next) return;
  info = next;
  document.documentElement.dataset.platform = next.platform;
  const folder = next.workdir.split(/[\\/]/).filter(Boolean).pop() || next.workdir;
  workdirButton.textContent = folder;
  workdirButton.setAttribute('aria-label', `Diretório de trabalho: ${next.workdir}`);
  settingsWorkdir.textContent = next.workdir;
  settingsWorkdir.setAttribute('aria-label', `Diretório de trabalho: ${next.workdir}`);
  settingsDataDir.textContent = next.dataDir;
  apiDataDir.textContent = next.dataDir;
  providersPathEl.textContent = `${next.dataDir.replace(/[\\/]+$/, '')}\\providers.json`;
  settingsVersion.textContent = `Version ${next.version}`;
  modelOptions = null;
  updateModelBadge();
  updateContextMeter(next.context);
  updateModeUi();
  updateStatusDot();
  updateSendButton();
  applyUpdate();
  for (const article of messagesEl.querySelectorAll<HTMLElement>('.msg.assistant')) {
    article.dataset.mode = 'code';
  }

  if (!next.ready && next.engineError) {
    showToast(next.engineError);
  }
}

function setBusy(next: boolean): void {
  busy = next;
  updateSendButton();
  updateStatusDot();
  updateIntro();
}

async function submit(): Promise<void> {
  const text = composer.value.trim();
  const attachments = pendingImages.slice();
  const hasVideoInput = pendingVideos.length > 0 || pendingDocuments.length > 0 || YOUTUBE_URL_RE.test(text);
  if (!text && attachments.length === 0 && !hasVideoInput) return;
  if (busy) return;

  if (text.startsWith('/') && attachments.length === 0 && !hasVideoInput) {
    composer.value = '';
    resizeComposer();
    await runSlash(text);
    return;
  }

  if (!info?.ready) {
    openSettings();
    toast('Configure uma chave de API para conversar.');
    return;
  }

  const prepared = await prepareVideoInputs(text);
  composer.value = '';
  resizeComposer();
  pendingImages = [];
  for (const video of pendingVideos) URL.revokeObjectURL(video.objectUrl);
  pendingVideos = [];
  pendingDocuments = [];
  renderAttachments();

  await sendPrompt(prepared.text, [...attachments, ...prepared.frames], prepared.cards, prepared.documents);
}

async function sendPrompt(
  text: string,
  attachments: ImageAttachment[] = [],
  videos: VideoCardInfo[] = [],
  documents: DocumentCardInfo[] = [],
): Promise<void> {
  if (busy) return;
  if (!info?.ready) {
    openSettings();
    toast('Configure uma chave de API para conversar.');
    return;
  }

  lastPrompt = text;
  const userMessage: UiMessage = {
    id: uid(),
    role: 'user',
    content: text,
    createdAt: Date.now(),
    ...(attachments.length > 0 ? { images: attachments } : {}),
    ...(videos.length > 0 ? { videos } : {}),
    ...(documents.length > 0 ? { documents } : {}),
  };
  addMessage(userMessage);
  playMessageSentSound();

  const assistant: UiMessage = {
    id: uid(),
    role: 'assistant',
    content: '',
    createdAt: Date.now(),
  };
  messages.push(assistant);
  streaming = createStreaming(assistant, text);
  setBusy(true);
  scrollToBottom(true);

  try {
    const result = await api.send(text, userMessage.id, attachments);
    if (streaming) streaming.runId = result.runId;
  } catch (error) {
    if (streaming) {
      clearStatusTimer(streaming);
      stopStatusWave(streaming.statusEl);
      streaming.article.remove();
      messages = messages.filter(message => message.id !== streaming?.message.id);
      streaming = null;
    }
    addSystem(error instanceof Error ? error.message : String(error), true);
    setBusy(false);
  }
}

async function runSlash(text: string): Promise<void> {
  const mcpCommand = text.trim().match(/^\/mcp(?:\s+(list|reload))?$/i);
  if (mcpCommand) {
    if (mcpCommand[1]?.toLowerCase() === 'list') {
      const servers = await api.listMcpServers();
      addSystem(servers.length ? servers.map(row => `${String(row['name'])} · ${String(row['transport'])} · ${String(row['status'])} · ${String(row['toolCount'] ?? 0)} ferramentas`).join('\n') : 'Nenhum servidor MCP configurado.');
      return;
    }
    openMcpModal();
    if (mcpCommand[1]?.toLowerCase() === 'reload') await refreshMcpServers(true);
    return;
  }
  const modeCommand = /^\/(?:mode|modo)(?:\s|$)/i.test(text.trim());
  let result: CommandResult;
  try {
    result = await api.runCommand(text);
  } catch (error) {
    addSystem(error instanceof Error ? error.message : String(error), true);
    return;
  }

  if (result.clear) {
    resetChatView();
    return;
  }
  if (result.action === 'send-prompt' && result.prompt) {
    await sendPrompt(result.prompt);
    return;
  }
  if (result.text && !(modeCommand && !result.error)) {
    addSystem(result.text, Boolean(result.error));
  }

  if (modeCommand) {
    playModeSwitchSound();
  }
  if (result.action === 'open-settings') openSettings();
  if (result.action === 'open-history') void openHistory();
  if (result.action === 'open-models') openModelPalette(result.modelFilter);
  if (result.action === 'open-memory') void openMemoryModal();
  if (result.action === 'open-skills') openSkillsModal();
  if (result.action === 'open-orchestrator') {
    openOrchestrator(result.orchestratorAssignments, result.orchestratorTask);
  }
}

function openMcpModal(): void {
  closePanels(false);
  showModalOverlay(mcpOverlay);
  byId<HTMLButtonElement>('mcp-close').focus({ preventScroll: true });
  resetMcpForm();
  void refreshMcpServers();
  mcpName.focus();
}

function resetMcpForm(): void {
  editingMcpName = '';
  mcpForm.reset();
  mcpName.disabled = false;
  byId<HTMLElement>('mcp-form-title').textContent = 'Adicionar servidor';
  mcpCancelEdit.hidden = true;
}

function renderMcpServers(servers: Array<Record<string, unknown>>): void {
  mcpList.replaceChildren();
  if (!servers.length) {
    const empty = document.createElement('div');
    empty.className = 'mcp-empty';
    empty.textContent = 'Nenhum servidor configurado. Adicione um servidor abaixo.';
    mcpList.append(empty);
    return;
  }
  for (const server of servers) {
    const name = String(server['name'] ?? 'Servidor');
    const row = document.createElement('article');
    row.className = 'mcp-server';
    const head = document.createElement('div');
    head.className = 'mcp-server-head';
    const title = document.createElement('span');
    title.className = 'mcp-server-name';
    title.textContent = name;
    const meta = document.createElement('span');
    meta.className = 'mcp-server-meta';
    const active = server['enabled'] === true;
    meta.textContent = `${String(server['transport'] ?? '')} · ${active ? String(server['status'] ?? 'Desconectado') : 'Desativado'} · ${String(server['toolCount'] ?? 0)} ferramentas`;
    head.append(title, meta);
    const actions = document.createElement('div');
    actions.className = 'mcp-server-actions';
    const action = (label: string, run: () => void): void => {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'button'; button.textContent = label;
      button.addEventListener('click', run);
      actions.append(button);
    };
    action(active ? 'Reconectar' : 'Ativar', () => {
      void (active ? api.connectMcpServer(name) : updateMcpEnabled(server, true)).then(() => refreshMcpServers());
    });
    action('Desativar', () => { void updateMcpEnabled(server, false).then(() => refreshMcpServers()); });
    action('Editar', () => editMcpServer(server));
    action('Remover', () => {
      if (window.confirm(`Remover o servidor MCP "${name}"?`)) void api.removeMcpServer(name).then(() => refreshMcpServers());
    });
    head.append(actions);
    row.append(head);
    if (typeof server['error'] === 'string' && server['error']) {
      const error = document.createElement('div'); error.className = 'mcp-server-error'; error.textContent = server['error'].slice(0, 180); row.append(error);
    }
    const tools = Array.isArray(server['tools']) ? server['tools'] as Array<Record<string, unknown>> : [];
    if (tools.length) {
      const toolList = document.createElement('div'); toolList.className = 'mcp-server-tools';
      toolList.textContent = tools.map(tool => `${String(tool['name'])}${tool['description'] ? ` · ${String(tool['description']).split('\n')[0].slice(0, 100)}` : ''}`).join('\n');
      row.append(toolList);
    }
    mcpList.append(row);
  }
}

function editMcpServer(server: Record<string, unknown>): void {
  editingMcpName = String(server['name'] ?? '');
  mcpName.value = editingMcpName; mcpName.disabled = true;
  mcpTransport.value = String(server['transport'] ?? 'stdio');
  mcpCommand.value = String(server['command'] ?? '');
  mcpArgs.value = Array.isArray(server['args']) ? (server['args'] as string[]).join(' ') : '';
  mcpUrl.value = String(server['url'] ?? ''); mcpCwd.value = String(server['cwd'] ?? '');
  mcpSecrets.value = '';
  byId<HTMLElement>('mcp-form-title').textContent = `Editar servidor · ${editingMcpName}`;
  mcpCancelEdit.hidden = false;
  mcpForm.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function updateMcpEnabled(server: Record<string, unknown>, enabled: boolean): Promise<void> {
  await api.saveMcpServer({ ...server, transport: server['transport'], enabled, secrets: {} });
}

async function refreshMcpServers(reload = false): Promise<void> {
  try {
    const servers = reload ? await api.reloadMcpServers() : await api.listMcpServers();
    renderMcpServers(servers);
  } catch (error) { toast(error instanceof Error ? error.message : String(error)); }
}

function resetChatView(): void {
  stopReadAloud();
  if (currentApproval) {
    api.respondApproval(currentApproval.id, false);
    currentApproval = null;
    approvalOverlay.hidden = true;
  }
  approvalQueue.length = 0;
  if (streaming) {
    clearStatusTimer(streaming);
    stopStatusWave(streaming.statusEl);
  }
  streaming = null;
  messages = [];
  pendingImages = [];
  for (const video of pendingVideos) URL.revokeObjectURL(video.objectUrl);
  pendingVideos = [];
  pendingDocuments = [];
  renderAttachments();
  updateContextMeter(null);
  busy = false;
  renderAll();
  updateSendButton();
  updateStatusDot();
  closePanels();
  composer.focus();
}

function newChat(): void {
  void api.newChat();
  resetChatView();
  toast('Nova conversa.');
}

async function openHistory(): Promise<void> {
  closePanels();
  historyPanel.hidden = false;
  await refreshHistory();
}

async function refreshHistory(): Promise<void> {
  historyList.replaceChildren();
  const loading = document.createElement('div');
  loading.className = 'history-empty';
  loading.textContent = 'Carregando...';
  historyList.append(loading);
  try {
    const conversations = await api.listHistory();
    renderHistory(conversations);
  } catch (error) {
    renderHistory([]);
    toast(error instanceof Error ? error.message : String(error));
  }
}

function renderHistory(conversations: HistoryConversation[]): void {
  historyList.replaceChildren();
  if (conversations.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'history-empty';
    empty.textContent = 'Nenhuma conversa ainda.';
    historyList.append(empty);
    return;
  }
  for (const conversation of conversations) {
    const item = document.createElement('div');
    item.className = 'history-item';
    item.dataset.id = conversation.id;
    const button = document.createElement('button');
    button.className = 'history-open';
    button.type = 'button';
    const title = document.createElement('span');
    title.className = 'history-title';
    title.textContent = conversation.title;
    const meta = document.createElement('span');
    meta.className = 'history-meta';
    meta.textContent = `${new Date(conversation.updatedAt).toLocaleDateString('pt-BR')} · ${conversation.messageCount} mensagens`;
    button.append(title, meta);
    button.addEventListener('click', () => {
      void openConversation(conversation.id);
    });
    const remove = document.createElement('button');
    remove.className = 'icon-button history-delete';
    remove.type = 'button';
    remove.setAttribute('aria-label', 'Excluir conversa');
    remove.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M4 7h16M9 7V5h6v2M7 7l1 13h8l1-13M10 11v5M14 11v5"/></svg>';
    remove.addEventListener('click', async event => {
      event.stopPropagation();
      try {
        const next = await api.deleteHistory(conversation.id);
        renderHistory(next);
        if (info?.historyId === conversation.id) {
          messages = [];
          renderAll();
        }
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error));
      }
    });
    item.append(button, remove);
    historyList.append(item);
  }
}

async function openConversation(id: string): Promise<void> {
  try {
    stopReadAloud();
    const stored = await api.openHistory(id);
    messages = stored;
    renderAll();
    closePanels();
    scrollToBottom(true);
    composer.focus();
    const current = await api.info();
    applyInfo(current);
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error));
  }
}

function updateSoundsButton(): void {
  settingsSounds.textContent = getSoundsEnabled() ? 'Ativados' : 'Desativados';
  settingsSounds.classList.toggle('off', !getSoundsEnabled());
}

function openSettings(): void {
  closePanels(false);
  showModalOverlay(settingsOverlay);
  settingsPanel.hidden = false;
  settingsClose.focus({ preventScroll: true });
  apiEditor.hidden = true;
  settingsMain.hidden = false;
  updateSoundsButton();
  void refreshMicDevices();
}

async function openApiEditor(): Promise<void> {
  settingsMain.hidden = true;
  apiEditor.hidden = false;
  echoModelTest = null;
  apiKeyList.replaceChildren();
  const loading = document.createElement('div');
  loading.className = 'settings-hint';
  loading.textContent = 'Carregando chaves...';
  apiKeyList.append(loading);
  try {
    const [entries, providers, backups] = await Promise.all([
      api.listApiKeys(),
      api.listCustomProviders().catch(() => [] as CustomProviderView[]),
      api.listCustomProviderBackups().catch(() => [] as ProviderBackupView[]),
    ]);
    apiEntries = entries;
    customProviders = providers;
    customProviderBackups = backups;
    renderApiKeys();
  } catch (error) {
    apiKeyList.replaceChildren();
    customProviderList.replaceChildren();
    toast(error instanceof Error ? error.message : String(error));
  }
}

function renderApiKeys(): void {
  apiKeyList.replaceChildren();
  if (apiEntries.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'api-key-empty';
    empty.append(document.createTextNode('Nenhum provedor configurado. Adicione um provedor personalizado pelo providers.json ou restaure o padrão.'));
    const restore = document.createElement('button');
    restore.type = 'button';
    restore.className = 'button danger api-restore-default';
    restore.textContent = 'Restaurar Echo Free';
    restore.addEventListener('click', () => void restoreDefaultApiKeysFromUi());
    empty.append(restore);
    apiKeyList.append(empty);
  }
  for (const entry of apiEntries) {
    const row = apiRow(entry);
    apiKeyList.append(row);
    if (entry.key === 'ECHO_API_KEY' && echoModelTest) renderEchoTestPanel(row);
  }
  renderCustomProviders();
}

function modelTestStatusLabel(line: ProviderModelTestResult): string {
  if (line.status === 'ok') return 'ok';
  if (line.status === 'timeout') return 'timeout';
  if (line.status === 'canceled') return 'cancelado';
  if (line.reason === 'auth') return 'auth';
  if (line.reason === 'unavailable') return 'indisponível';
  if (line.reason === 'rate_limit') return 'rate limit';
  return 'falha';
}

function renderEchoTestPanel(row: HTMLElement): void {
  const next = row.nextElementSibling;
  const existing = next?.classList.contains('echo-model-test') ? next : null;
  if (!echoModelTest) {
    existing?.remove();
    return;
  }
  const panel = existing ?? document.createElement('div');
  panel.className = 'custom-provider-models echo-model-test';
  panel.replaceChildren();
  const summary = document.createElement('div');
  summary.className = 'custom-provider-models-summary';
  summary.textContent = echoModelTest.summary;
  panel.append(summary);
  for (const line of echoModelTest.lines) {
    const item = document.createElement('div');
    item.className = 'custom-provider-model-line';
    item.dataset.status = line.status;
    const modelName = document.createElement('span');
    modelName.className = 'model-name';
    modelName.textContent = line.model;
    const state = document.createElement('span');
    state.className = 'model-status';
    state.textContent = modelTestStatusLabel(line);
    item.append(modelName, state);
    if (line.detail) {
      const detail = document.createElement('span');
      detail.className = 'model-detail';
      detail.textContent = line.detail;
      item.append(detail);
    }
    panel.append(item);
  }
  if (existing) existing.replaceWith(panel);
  else row.after(panel);
}

async function startEchoFreeModelTest(row: HTMLElement, entry: ApiKeyEntry): Promise<void> {
  if (echoModelTest?.running) return;
  const keys = [
    ...(entry.value.trim() ? [entry.value.trim()] : []),
    ...(entry.pool ?? '').split(/[,;\r\n]+/).map(value => value.trim()).filter(Boolean),
  ];
  if (keys.length === 0) {
    toast('Configure uma chave Echo Free antes de testar.');
    return;
  }
  echoModelTest = { running: true, lines: [], summary: 'Testando modelos (Echo Free)...' };
  const testButton = row.querySelector<HTMLButtonElement>('.api-key-test');
  if (testButton) testButton.disabled = true;
  renderEchoTestPanel(row);
  try {
    const result = await api.testEchoModels(keys);
    echoModelTest = result.ok
      ? {
          running: false,
          lines: result.results,
          summary: `${result.working.length} aprovado(s) · ${result.failed.length} reprovado(s)`,
        }
      : {
          running: false,
          lines: [],
          summary: result.error ?? 'Falha ao testar modelos Echo Free.',
        };
  } catch (error) {
    echoModelTest = {
      running: false,
      lines: [],
      summary: error instanceof Error ? error.message : String(error),
    };
  } finally {
    renderEchoTestPanel(row);
    if (testButton) {
      const current = apiEntries.find(item => item.key === entry.key);
      testButton.disabled = echoModelTest.running || (!current?.value.trim() && !(current?.pool ?? '').trim());
    }
  }
}

function renderCustomProviders(): void {
  customProviderList.replaceChildren();
  const headingRow = document.createElement('div');
  headingRow.className = 'custom-provider-heading';
  const heading = document.createElement('div');
  heading.className = 'settings-label';
  heading.textContent = 'Provedores personalizados (providers.json)';
  headingRow.append(heading);
  if (customProviderBackups.length > 0) {
    const restore = document.createElement('button');
    restore.type = 'button';
    restore.className = 'button secondary custom-provider-mini';
    restore.textContent = confirmingBackupRestore
      ? `Confirmar restauração (${customProviderBackups.length} backups)`
      : `Restaurar backup (${customProviderBackups.length})`;
    restore.addEventListener('click', () => {
      if (!confirmingBackupRestore) {
        confirmingBackupRestore = true;
        renderCustomProviders();
        return;
      }
      void restoreProviderBackup(customProviderBackups[0]?.name);
    });
    headingRow.append(restore);
    if (confirmingBackupRestore) {
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'button custom-provider-mini';
      cancel.textContent = 'Cancelar';
      cancel.addEventListener('click', () => {
        confirmingBackupRestore = false;
        renderCustomProviders();
      });
      headingRow.append(cancel);
    }
  }
  customProviderList.append(headingRow);
  if (customProviders.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'custom-provider-empty';
    empty.textContent = 'Nenhum provedor personalizado no providers.json.';
    customProviderList.append(empty);
    return;
  }
  for (const provider of customProviders) {
    const row = document.createElement('div');
    row.className = 'custom-provider-row';
    const top = document.createElement('div');
    top.className = 'custom-provider-top';
    const main = document.createElement('div');
    main.className = 'custom-provider-main';
    const name = document.createElement('span');
    name.className = 'custom-provider-name';
    name.textContent = provider.name;
    const meta = document.createElement('span');
    meta.className = 'custom-provider-meta';
    const idLabel = provider.externalId !== undefined ? `#${provider.externalId}` : provider.id;
    meta.textContent = `${idLabel} · ${provider.providerApi}`;
    main.append(name, meta);

    const side = document.createElement('div');
    side.className = 'custom-provider-side';
    const status = document.createElement('span');
    status.className = 'custom-provider-status';
    status.textContent = provider.hasApiKey
      ? `${provider.modelCount} modelos${provider.keyCount > 1 ? ` · ${provider.keyCount} chaves` : ''}`
      : 'sem chave';
    side.append(status);

    if (confirmingCustomProviderId === provider.id) {
      const ask = document.createElement('span');
      ask.className = 'custom-provider-confirm-label';
      ask.textContent = 'Remover?';
      const confirmRemove = document.createElement('button');
      confirmRemove.type = 'button';
      confirmRemove.className = 'button danger custom-provider-mini';
      confirmRemove.textContent = 'Confirmar';
      confirmRemove.addEventListener('click', () => void (async () => {
        try {
          const result = await api.removeCustomProvider(provider.id);
          if (!result.ok) {
            toast(result.error ?? 'Não foi possível remover o provedor.');
            return;
          }
          confirmingCustomProviderId = null;
          customProviders = customProviders.filter(item => item.id !== provider.id);
          showToast('Provedor removido.');
          void reloadApiEditorLists();
        } catch (error) {
          toast(error instanceof Error ? error.message : String(error));
        }
      })());
      const cancelRemove = document.createElement('button');
      cancelRemove.type = 'button';
      cancelRemove.className = 'button custom-provider-mini';
      cancelRemove.textContent = 'Cancelar';
      cancelRemove.addEventListener('click', () => {
        confirmingCustomProviderId = null;
        renderCustomProviders();
      });
      side.append(ask, confirmRemove, cancelRemove);
    } else {
      const actions = document.createElement('div');
      actions.className = 'custom-provider-actions';
      const testButton = document.createElement('button');
      testButton.className = 'icon-button custom-provider-test';
      testButton.type = 'button';
      testButton.title = `Testar modelos (${provider.name})`;
      testButton.setAttribute('aria-label', `Testar modelos (${provider.name})`);
      testButton.disabled = providerModelTest?.running === true;
      testButton.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M9 3h6M10 3v5l-5 9a2 2 0 0 0 2 3h10a2 2 0 0 0 2-3l-5-9V3"/><path d="M7 15h10"/></svg>';
      testButton.addEventListener('click', () => {
        if (providerModelTest?.running) return;
        void startProviderModelTest(provider);
      });
      const keyButton = document.createElement('button');
      keyButton.className = 'icon-button custom-provider-key';
      keyButton.type = 'button';
      keyButton.title = `Editar chave (${provider.name})`;
      keyButton.setAttribute('aria-label', `Editar chave (${provider.name})`);
      keyButton.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="8" cy="15" r="3"/><path d="m10.5 12.5 7-7M15 5l3 3M13 7l2 2"/></svg>';
      keyButton.addEventListener('click', () => {
        confirmingCustomProviderId = null;
        renderCustomProviders();
        openCustomProviderPool(provider, keyButton);
      });
      const removeButton = document.createElement('button');
      removeButton.className = 'icon-button custom-provider-remove';
      removeButton.type = 'button';
      removeButton.title = `Remover provedor (${provider.name})`;
      removeButton.setAttribute('aria-label', `Remover provedor (${provider.name})`);
      removeButton.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M4 7h16M9 7V5h6v2M7 7l1 13h8l1-13"/></svg>';
      removeButton.addEventListener('click', () => {
        confirmingCustomProviderId = provider.id;
        renderCustomProviders();
      });
      actions.append(testButton, keyButton, removeButton);
      side.append(actions);
    }
    top.append(main, side);
    row.append(top);

    if (providerModelTest?.providerId === provider.id) {
      const status = document.createElement('div');
      status.className = 'custom-provider-models';
      const summary = document.createElement('div');
      summary.className = 'custom-provider-models-summary';
      summary.textContent = providerModelTest.summary;
      status.append(summary);
      for (const line of providerModelTest.lines) {
        const item = document.createElement('div');
        item.className = 'custom-provider-model-line';
        item.dataset.status = line.status;
        const modelName = document.createElement('span');
        modelName.className = 'model-name';
        modelName.textContent = line.model;
        const state = document.createElement('span');
        state.className = 'model-status';
        state.textContent = modelTestStatusLabel(line);
        item.append(modelName, state);
        if (line.detail) {
          const detail = document.createElement('span');
          detail.className = 'model-detail';
          detail.textContent = line.detail;
          item.append(detail);
        }
        status.append(item);
      }
      if (providerModelTest.running) {
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'button custom-provider-mini';
        cancel.textContent = 'Cancelar teste';
        cancel.addEventListener('click', () => void cancelProviderModelTest(provider.id));
        status.append(cancel);
      }
      if (providerModelTest.backupPath) {
        const restore = document.createElement('button');
        restore.type = 'button';
        restore.className = 'button secondary custom-provider-mini';
        restore.textContent = 'Restaurar backup deste teste';
        restore.addEventListener('click', () => void restoreProviderBackup(providerModelTest?.backupPath));
        status.append(restore);
      }
      row.append(status);
    }

    customProviderList.append(row);
  }
}

async function restoreDefaultApiKeysFromUi(): Promise<void> {
  try {
    const next = await api.restoreDefaultApiKeys();
    applyInfo(next);
    await reloadApiEditorLists();
    showToast('Echo Free restaurado como provedor padrão.');
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error));
  }
}

async function openProvidersFileFromUi(): Promise<void> {
  const errorEl = byId<HTMLElement>('api-key-add-error');
  errorEl.hidden = true;
  errorEl.textContent = '';
  try {
    const result = await api.openProvidersFile();
    if (!result.ok) {
      errorEl.textContent = result.error ?? 'Não foi possível abrir o providers.json.';
      errorEl.hidden = false;
      return;
    }
    showToast(`Editando ${result.path}`);
  } catch (error) {
    errorEl.textContent = error instanceof Error ? error.message : String(error);
    errorEl.hidden = false;
  }
}

async function startProviderModelTest(provider: CustomProviderView): Promise<void> {
  if (providerModelTest?.running) return;
  if (!provider.hasApiKey) {
    toast('Provedor sem apiKey preenchida no providers.json. Adicione uma chave antes de testar.');
    return;
  }
  providerModelTest = {
    providerId: provider.id,
    running: true,
    lines: [],
    summary: `Testando ${provider.modelCount} modelo(s)...`,
  };
  renderCustomProviders();
  try {
    const result = await api.testCustomProviderModels(provider.id, { apply: true });
    if (!result.ok) {
      const message = result.error ?? 'Falha ao testar modelos.';
      providerModelTest = {
        providerId: provider.id,
        running: false,
        lines: [],
        summary: message,
      };
      toast(message);
    } else {
      providerModelTest = {
        providerId: provider.id,
        running: false,
        lines: result.results,
        summary: `${result.working.length} aprovado(s) · ${result.failed.length} reprovado(s)`
          + (result.canceled ? ' · cancelado' : '')
          + (result.backupPath ? ' · backup criado' : ''),
        ...(result.backupPath ? { backupPath: result.backupPath } : {}),
      };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    providerModelTest = {
      providerId: provider.id,
      running: false,
      lines: [],
      summary: message,
    };
    toast(message);
  } finally {
    await reloadApiEditorLists();
  }
}

async function cancelProviderModelTest(providerId: string): Promise<void> {
  const result = await api.cancelCustomProviderModelsTest(providerId)
    .catch(error => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));
  if (!result.ok) toast(result.error ?? 'Não foi possível cancelar o teste.');
}

async function restoreProviderBackup(name?: string): Promise<void> {
  const result = await api.restoreCustomProviderBackup(name)
    .catch(error => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));
  confirmingBackupRestore = false;
  providerModelTest = null;
  if (!result.ok) {
    toast(result.error ?? 'Não foi possível restaurar o backup.');
    return;
  }
  showToast('Backup do providers.json restaurado.');
  await reloadApiEditorLists();
}

async function reloadApiEditorLists(): Promise<void> {
  try {
    const [entries, providers, backups] = await Promise.all([
      api.listApiKeys(),
      api.listCustomProviders().catch(() => customProviders),
      api.listCustomProviderBackups().catch(() => customProviderBackups),
    ]);
    apiEntries = entries;
    customProviders = providers;
    customProviderBackups = backups;
    if (!apiEditor.hidden) renderApiKeys();
  } catch {
    // O evento de provedores apenas atualiza a UI quando o modal está aberto.
  }
}

function apiRow(entry: ApiKeyEntry): HTMLElement {
  const row = document.createElement('div');
  row.className = 'api-key-row';
  row.dataset.key = entry.key;
  if (entry.custom) row.dataset.custom = 'true';

  const meta = document.createElement('div');
  meta.className = 'api-key-meta';
  const label = document.createElement('span');
  label.className = 'api-key-label';
  label.textContent = entry.label || entry.key;
  if (entry.custom) {
    row.classList.add('custom');
    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'api-key-name';
    nameInput.placeholder = 'NOME_DA_CHAVE';
    nameInput.value = entry.key;
    nameInput.autocomplete = 'off';
    nameInput.spellcheck = false;
    meta.append(label, nameInput);
  } else {
    const code = document.createElement('code');
    code.textContent = entry.key;
    meta.append(label, code);
  }

  const input = document.createElement('input');
  input.type = 'password';
  input.className = 'api-key-value';
  input.placeholder = 'Não configurada';
  input.value = entry.value;
  input.autocomplete = 'off';
  input.spellcheck = false;

  const pool = document.createElement('input');
  pool.type = 'hidden';
  pool.className = 'api-key-pool';
  pool.value = entry.pool ?? '';

  const actions = document.createElement('div');
  actions.className = 'api-key-actions';

  if (entry.key === 'ECHO_API_KEY') {
    const testButton = document.createElement('button');
    testButton.className = 'icon-button api-key-test';
    testButton.type = 'button';
    const hasKey = Boolean(entry.value.trim() || (entry.pool ?? '').trim());
    testButton.disabled = echoModelTest?.running === true || !hasKey;
    testButton.title = hasKey ? 'Testar modelos (Echo Free)' : 'Configure uma chave Echo Free para testar';
    testButton.setAttribute('aria-label', testButton.title);
    testButton.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M9 3h6M10 3v5l-5 9a2 2 0 0 0 2 3h10a2 2 0 0 0 2-3l-5-9V3"/><path d="M7 15h10"/></svg>';
    testButton.addEventListener('click', () => {
      if (testButton.disabled) return;
      void startEchoFreeModelTest(row, entry);
    });
    actions.append(testButton);
  }

  const poolButton = document.createElement('button');
  poolButton.className = 'icon-button api-pool';
  poolButton.type = 'button';
  poolButton.setAttribute('aria-label', `Pool Keys (${entry.label || entry.key})`);
  poolButton.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="8" cy="15" r="3"/><path d="m10.5 12.5 7-7M15 5l3 3M13 7l2 2"/></svg>';
  poolButton.addEventListener('click', () => openApiPool(row, entry, poolButton));

  const remove = document.createElement('button');
  remove.className = 'icon-button api-remove';
  remove.type = 'button';
  remove.setAttribute('aria-label', 'Remover chave');
  remove.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M4 7h16M9 7V5h6v2M7 7l1 13h8l1-13"/></svg>';
  remove.addEventListener('click', () => {
    row.remove();
  });

  actions.append(poolButton, remove);
  row.append(meta, input, pool, actions);
  return row;
}

function openApiPool(row: HTMLElement, entry: ApiKeyEntry, trigger: HTMLElement): void {
  apiPoolTrigger?.setAttribute('aria-expanded', 'false');
  apiPoolRow = row;
  apiPoolTrigger = trigger;
  const label = entry.label || entry.key || 'provedor';
  apiPoolTitle.textContent = `Pool Keys (${label})`;
  const hidden = row.querySelector<HTMLInputElement>('.api-key-pool');
  apiPoolTextarea.value = (hidden?.value ?? entry.pool ?? '')
    .split(/[,;\r\n]+/)
    .map(value => value.trim())
    .filter(Boolean)
    .join('\n');
  updateApiPoolCount();
  apiPoolTest.hidden = true;
  apiPoolRemoveInvalid.hidden = true;
  apiPoolTestStatus.hidden = true;
  apiPoolOverlay.hidden = false;
  requestAnimationFrame(() => {
    apiPoolTextarea.focus();
    apiPoolTextarea.setSelectionRange(apiPoolTextarea.value.length, apiPoolTextarea.value.length);
  });
  trigger.setAttribute('aria-expanded', 'true');
}

function openCustomProviderPool(provider: CustomProviderView, trigger: HTMLElement): void {
  apiPoolTrigger?.setAttribute('aria-expanded', 'false');
  apiPoolRow = null;
  apiPoolCustomProvider = provider;
  apiPoolTrigger = trigger;
  apiPoolTitle.textContent = `Pool Keys (${provider.name})`;
  apiPoolTextarea.value = [...(provider.apiKeys ?? [])].join('\n');
  updateApiPoolCount();
  apiPoolTestValidIndexes = [];
  apiPoolTest.hidden = false;
  apiPoolRemoveInvalid.hidden = false;
  apiPoolTestStatus.hidden = true;
  apiPoolOverlay.hidden = false;
  requestAnimationFrame(() => {
    apiPoolTextarea.focus();
    apiPoolTextarea.setSelectionRange(apiPoolTextarea.value.length, apiPoolTextarea.value.length);
  });
  trigger.setAttribute('aria-expanded', 'true');
}

function closeApiPool(): void {
  const wasOpen = !apiPoolOverlay.hidden;
  apiPoolOverlay.hidden = true;
  apiPoolTrigger?.setAttribute('aria-expanded', 'false');
  apiPoolTrigger = null;
  apiPoolRow = null;
  apiPoolCustomProvider = null;
  if (wasOpen) composer.focus({ preventScroll: true });
}

type OrchestratorUiStatus = 'waiting' | 'active' | 'done' | 'attention' | 'error';

const ORCHESTRATOR_STAGE_LABELS: Record<OrchestratorUiStatus, string> = {
  waiting: 'Aguardando',
  active: 'Ativo',
  done: 'Concluído',
  attention: 'Atenção',
  error: 'Erro',
};

const ORCHESTRATOR_ROLES: Array<{ id: keyof OrchestratorAssignments; label: string }> = [
  { id: 'planner', label: 'Planner' },
  { id: 'scout', label: 'Scout' },
  { id: 'builder_backend', label: 'Backend' },
  { id: 'builder_frontend', label: 'Frontend' },
  { id: 'fixer', label: 'Fixer' },
];

function orchestratorSection(stage: OrchestratorStageId): HTMLElement | null {
  return orchestratorPanel.querySelector<HTMLElement>(`[data-stage="${stage}"]`);
}

function setOrchestratorStage(stage: OrchestratorStageId, status: OrchestratorUiStatus): void {
  const section = orchestratorSection(stage);
  if (!section) return;
  section.dataset.status = status;
  const label = section.querySelector('[data-stage-status]');
  if (label) label.textContent = ORCHESTRATOR_STAGE_LABELS[status];
}

function expandOrchestratorStage(stage: OrchestratorStageId, expanded = true): void {
  const section = orchestratorSection(stage);
  if (!section) return;
  section.dataset.collapsed = expanded ? 'false' : 'true';
  section.querySelector<HTMLButtonElement>('[data-stage-toggle]')?.setAttribute(
    'aria-expanded',
    expanded ? 'true' : 'false',
  );
}

function resetOrchestratorStages(): void {
  const stages: OrchestratorStageId[] = ['planner', 'execution', 'validation', 'security', 'summary'];
  for (const stage of stages) {
    setOrchestratorStage(stage, 'waiting');
    expandOrchestratorStage(stage, stage === 'planner');
  }
}

function renderOrchestratorAssignments(): void {
  orchestratorAssignmentsEl.replaceChildren();
  if (!orchestratorAssignments) return;
  for (const role of ORCHESTRATOR_ROLES) {
    const chip = document.createElement('span');
    chip.className = 'orch-assignment-chip';
    chip.textContent = `${role.label}: ${orchestratorAssignments[role.id]}`;
    orchestratorAssignmentsEl.append(chip);
  }
}

function splitOrchestratorList(value: string): string[] {
  return value
    .split(/[,;\n]+/)
    .map(item => item.trim())
    .filter(Boolean)
    .slice(0, 30);
}

function createOrchestratorTaskRow(task?: OrchestrationPlan['tasks'][number]): HTMLElement {
  const row = document.createElement('div');
  row.className = 'orch-plan-task';
  row.dataset.taskId = task?.id ?? `t${Date.now().toString(36)}`;

  const titleRow = document.createElement('div');
  titleRow.className = 'orch-plan-task-title-row';
  const title = document.createElement('input');
  title.className = 'orchestrator-input';
  title.dataset.field = 'title';
  title.type = 'text';
  title.placeholder = 'Título da tarefa';
  title.value = task?.title ?? '';
  title.setAttribute('aria-label', 'Título da tarefa');
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'button orch-remove-task';
  remove.textContent = 'Remover';
  remove.addEventListener('click', () => {
    row.remove();
    if (orchestratorPlanTasks.children.length === 0) appendOrchestratorTaskRow();
  });
  titleRow.append(title, remove);

  const grid = document.createElement('div');
  grid.className = 'orch-plan-task-grid';
  const role = document.createElement('select');
  role.className = 'orchestrator-select';
  role.dataset.field = 'role';
  role.setAttribute('aria-label', 'Papel da tarefa');
  for (const option of ORCHESTRATOR_ROLES.filter(item => item.id !== 'planner')) {
    const element = document.createElement('option');
    element.value = option.id;
    element.textContent = option.label;
    if (task?.role === option.id) element.selected = true;
    role.append(element);
  }
  const files = document.createElement('input');
  files.className = 'orchestrator-input';
  files.dataset.field = 'files';
  files.type = 'text';
  files.placeholder = 'Arquivos separados por vírgula';
  files.value = task?.files.join(', ') ?? '';
  files.setAttribute('aria-label', 'Arquivos da tarefa');
  grid.append(role, files);

  const instructions = document.createElement('textarea');
  instructions.className = 'orchestrator-textarea';
  instructions.dataset.field = 'instructions';
  instructions.rows = 2;
  instructions.placeholder = 'Instruções para esta tarefa';
  instructions.value = task?.instructions ?? '';
  instructions.setAttribute('aria-label', 'Instruções da tarefa');

  const depends = document.createElement('input');
  depends.className = 'orchestrator-input';
  depends.dataset.field = 'dependsOn';
  depends.type = 'text';
  depends.placeholder = 'Depende de IDs separados por vírgula';
  depends.value = task?.dependsOn.join(', ') ?? '';
  depends.setAttribute('aria-label', 'Dependências da tarefa');

  row.append(titleRow, grid, instructions, depends);
  return row;
}

function appendOrchestratorTaskRow(task?: OrchestrationPlan['tasks'][number]): void {
  orchestratorPlanTasks.append(createOrchestratorTaskRow(task));
}

function renderOrchestratorPlan(plan: OrchestrationPlan | null): void {
  orchestratorPlan = plan;
  orchestratorPlanSummary.value = plan?.summary ?? '';
  orchestratorPlanVerification.value = plan?.verification.join('\n') ?? '';
  orchestratorPlanTasks.replaceChildren();
  orchestratorTaskStatuses.clear();
  orchestratorTaskResults.clear();
  orchestratorLiveText.clear();
  if (plan && plan.tasks.length > 0) {
    for (const task of plan.tasks) {
      orchestratorTaskStatuses.set(task.id, 'pending');
      appendOrchestratorTaskRow(task);
    }
  } else {
    appendOrchestratorTaskRow();
  }
  renderOrchestratorExecution();
}

function collectOrchestratorPlan(): OrchestrationPlan | null {
  const rows = [...orchestratorPlanTasks.querySelectorAll<HTMLElement>('.orch-plan-task')];
  const seen = new Set<string>();
  const tasks: OrchestrationPlan['tasks'] = [];
  for (const [index, row] of rows.entries()) {
    const title = row.querySelector<HTMLInputElement>('[data-field="title"]')?.value.trim() ?? '';
    const instructions = row.querySelector<HTMLTextAreaElement>('[data-field="instructions"]')?.value.trim() ?? '';
    if (!title && !instructions) continue;
    const roleValue = row.querySelector<HTMLSelectElement>('[data-field="role"]')?.value ?? 'fixer';
    const role = (['scout', 'builder_backend', 'builder_frontend', 'fixer'] as const).includes(
      roleValue as OrchestrationPlan['tasks'][number]['role'],
    )
      ? (roleValue as OrchestrationPlan['tasks'][number]['role'])
      : 'fixer';
    let id = (row.dataset.taskId ?? '').trim() || `t${index + 1}`;
    id = id.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40) || `t${index + 1}`;
    if (seen.has(id)) id = `${id}-${index + 1}`;
    seen.add(id);
    tasks.push({
      id,
      role,
      title: title || `Tarefa ${id}`,
      instructions: instructions || title || `Tarefa ${id}`,
      files: splitOrchestratorList(row.querySelector<HTMLInputElement>('[data-field="files"]')?.value ?? ''),
      dependsOn: splitOrchestratorList(row.querySelector<HTMLInputElement>('[data-field="dependsOn"]')?.value ?? ''),
    });
  }
  if (tasks.length === 0) return null;
  const ids = new Set(tasks.map(task => task.id));
  for (const task of tasks) task.dependsOn = task.dependsOn.filter(dep => dep !== task.id && ids.has(dep));
  return {
    summary: orchestratorPlanSummary.value.trim().slice(0, 2000) || `Plano para: ${orchestratorTaskInput.value.trim().slice(0, 160)}`,
    tasks,
    verification: orchestratorPlanVerification.value
      .split(/\r?\n/)
      .map(item => item.trim())
      .filter(Boolean)
      .slice(0, 8),
  };
}

function renderOrchestratorExecution(): void {
  orchestratorExecution.replaceChildren();
  const planTasks = orchestratorPlan?.tasks ?? [];
  const resultIds = [...orchestratorTaskResults.keys()];
  const taskIds = [...new Set([...planTasks.map(task => task.id), ...resultIds, ...orchestratorTaskStatuses.keys()])];
  if (taskIds.length === 0 && orchestratorLiveText.size === 0) {
    const empty = document.createElement('div');
    empty.className = 'orch-empty';
    empty.textContent = 'Nenhuma execução iniciada.';
    orchestratorExecution.append(empty);
    return;
  }
  const byId = new Map(planTasks.map(task => [task.id, task]));
  for (const id of taskIds) {
    const task = byId.get(id);
    const result = orchestratorTaskResults.get(id);
    const status = result?.status ?? orchestratorTaskStatuses.get(id) ?? 'pending';
    const live = orchestratorLiveText.get(id) ?? '';
    const line = document.createElement('div');
    line.className = 'orch-output-line';
    if (status === 'failed' || status === 'blocked') line.dataset.kind = 'error';
    if (status === 'done') line.dataset.kind = 'success';
    const detail = result?.text || live;
    line.textContent = `${id} · ${task?.title ?? result?.title ?? id} · ${status}${detail ? ` — ${compactText(detail, 220)}` : ''}`;
    orchestratorExecution.append(line);
    if (result?.modifiedFiles.length) {
      const files = document.createElement('div');
      files.className = 'orch-output-line';
      files.textContent = `Arquivos: ${result.modifiedFiles.join(', ')}`;
      orchestratorExecution.append(files);
    }
  }
  const log = orchestratorLiveText.get('__log__');
  if (log) {
    const line = document.createElement('div');
    line.className = 'orch-output-line';
    line.dataset.kind = 'warning';
    line.textContent = log;
    orchestratorExecution.prepend(line);
  }
}

function renderOrchestratorValidation(): void {
  orchestratorValidation.replaceChildren();
  if (orchestratorChecks.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'orch-empty';
    empty.textContent = 'A validação aparece após a execução.';
    orchestratorValidation.append(empty);
    return;
  }
  for (const check of orchestratorChecks) {
    const line = document.createElement('div');
    line.className = 'orch-output-line';
    if (/falhou|falha|erro/i.test(check)) line.dataset.kind = 'error';
    else if (/ok|conclu/i.test(check)) line.dataset.kind = 'success';
    line.textContent = check;
    orchestratorValidation.append(line);
  }
}

function renderOrchestratorSecurity(): void {
  orchestratorSecurity.replaceChildren();
  if (orchestratorFindings.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'orch-empty';
    empty.textContent = 'A análise de segurança aparece após a validação.';
    orchestratorSecurity.append(empty);
    return;
  }
  for (const finding of orchestratorFindings) {
    const item = document.createElement('div');
    item.className = 'orch-finding';
    item.dataset.severity = finding.severity;
    const title = document.createElement('div');
    title.className = 'orch-finding-title';
    title.textContent = `${finding.severity} · ${finding.title}`;
    const detail = document.createElement('div');
    detail.textContent = `${finding.detail}${finding.file ? ` (${finding.file})` : ''}`;
    item.append(title, detail);
    orchestratorSecurity.append(item);
  }
}

function renderOrchestratorSummary(): void {
  orchestratorSummaryInput.value = orchestratorSummary;
  orchestratorInsertSummary.disabled = !orchestratorSummary.trim();
}

function setOrchestratorBusy(running: boolean): void {
  orchestratorRunning = running;
  orchestratorGenerate.disabled = running;
  orchestratorStart.disabled = running;
  orchestratorStop.hidden = !running;
}

function openOrchestrator(
  assignments?: OrchestratorAssignments,
  task?: string,
  focusTask = true,
): void {
  orchestratorLastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  closePanels();
  orchestratorOpen = true;
  orchestratorOverlay.hidden = false;
  orchestratorPanel.hidden = false;
  if (assignments) orchestratorAssignments = assignments;
  if (typeof task === 'string' && task.trim()) orchestratorTaskInput.value = task;
  renderOrchestratorAssignments();
  if (focusTask) {
    requestAnimationFrame(() => {
      orchestratorTaskInput.focus();
      orchestratorTaskInput.setSelectionRange(orchestratorTaskInput.value.length, orchestratorTaskInput.value.length);
    });
  }
}

function closeOrchestrator(): void {
  orchestratorOpen = false;
  orchestratorOverlay.hidden = true;
  orchestratorPanel.hidden = true;
  if (orchestratorLastFocus?.isConnected) orchestratorLastFocus.focus();
  else composer.focus();
}

function applyOrchestratorResult(result: Awaited<ReturnType<VaktorApi['runOrchestration']>>): void {
  orchestratorModel = result.model || orchestratorModel;
  if (result.plan) renderOrchestratorPlan(result.plan);
  for (const task of result.tasks ?? []) {
    orchestratorTaskResults.set(task.id, task);
    orchestratorTaskStatuses.set(task.id, task.status);
  }
  orchestratorChecks = result.checks ?? orchestratorChecks;
  orchestratorFindings = result.findings ?? orchestratorFindings;
  orchestratorSummary = result.summaryText || result.finalText || orchestratorSummary;
  renderOrchestratorExecution();
  renderOrchestratorValidation();
  renderOrchestratorSecurity();
  renderOrchestratorSummary();
  const failed = (result.tasks ?? []).filter(task => !task.ok);
  const critical = orchestratorFindings.some(finding => finding.severity === 'critical');
  const warnings = orchestratorFindings.some(finding => finding.severity === 'warning');
  setOrchestratorStage('planner', 'done');
  setOrchestratorStage('execution', failed.length > 0 ? 'attention' : 'done');
  setOrchestratorStage(
    'validation',
    failed.length > 0 || /falhou|falha/i.test(orchestratorChecks.join(' ')) ? 'attention' : 'done',
  );
  setOrchestratorStage('security', critical ? 'error' : warnings ? 'attention' : 'done');
  setOrchestratorStage('summary', orchestratorSummary ? 'done' : 'attention');
  expandOrchestratorStage('summary', true);
}

function handleOrchestratorEvent(event: OrchestrationEvent): void {
  if (!orchestratorOpen && !orchestratorRunning) return;
  if (event.plan) {
    orchestratorPlan = event.plan;
    for (const task of event.plan.tasks) {
      if (!orchestratorTaskStatuses.has(task.id)) orchestratorTaskStatuses.set(task.id, 'pending');
    }
    setOrchestratorStage('planner', 'active');
    expandOrchestratorStage('planner', true);
    renderOrchestratorExecution();
  }
  if (event.type === 'task_start' && event.taskId) {
    orchestratorTaskStatuses.set(event.taskId, 'running');
    setOrchestratorStage('execution', 'active');
    expandOrchestratorStage('execution', true);
    renderOrchestratorExecution();
  }
  if (event.type === 'task_token' && event.taskId) {
    orchestratorLiveText.set(event.taskId, event.message);
    renderOrchestratorExecution();
  }
  if (event.task) {
    orchestratorTaskResults.set(event.task.id, event.task);
    orchestratorTaskStatuses.set(event.task.id, event.task.status);
    setOrchestratorStage('execution', 'active');
    renderOrchestratorExecution();
  }
  if (event.checks) {
    orchestratorChecks = event.checks;
    renderOrchestratorValidation();
  }
  if (event.findings) {
    orchestratorFindings = event.findings;
    renderOrchestratorSecurity();
  }
  if (event.stage === 'validation') {
    setOrchestratorStage('execution', 'done');
    setOrchestratorStage('validation', 'active');
    expandOrchestratorStage('validation', true);
  }
  if (event.stage === 'security') {
    const critical = orchestratorFindings.some(finding => finding.severity === 'critical');
    const warnings = orchestratorFindings.some(finding => finding.severity === 'warning');
    setOrchestratorStage('validation', 'done');
    setOrchestratorStage('security', critical ? 'error' : warnings ? 'attention' : 'done');
    expandOrchestratorStage('security', true);
  }
  if (event.summaryText) {
    orchestratorSummary = event.summaryText;
    renderOrchestratorSummary();
    setOrchestratorStage('summary', 'done');
    expandOrchestratorStage('summary', true);
  }
  if (event.type === 'error') {
    orchestratorLiveText.set('__log__', event.message);
    const stage = event.stage ?? 'execution';
    setOrchestratorStage(stage, 'attention');
    expandOrchestratorStage(stage, true);
    renderOrchestratorExecution();
  }
  if (event.type === 'result' || event.type === 'done') {
    orchestratorModel = event.model ?? orchestratorModel;
    if (event.tasks) {
      for (const task of event.tasks) {
        orchestratorTaskResults.set(task.id, task);
        orchestratorTaskStatuses.set(task.id, task.status);
      }
    }
    if (event.checks) orchestratorChecks = event.checks;
    if (event.findings) orchestratorFindings = event.findings;
    if (event.summaryText || event.finalText) {
      orchestratorSummary = event.summaryText || event.finalText || orchestratorSummary;
    }
    renderOrchestratorExecution();
    renderOrchestratorValidation();
    renderOrchestratorSecurity();
    renderOrchestratorSummary();
    if (orchestratorSummary) setOrchestratorStage('summary', 'done');
    if (!orchestratorRunning) setOrchestratorBusy(false);
  }
}

async function generateOrchestratorPlanFromUi(): Promise<void> {
  if (orchestratorRunning) return;
  const task = orchestratorTaskInput.value.trim();
  if (!task) {
    toast('Informe a tarefa do orquestrador.');
    orchestratorTaskInput.focus();
    return;
  }
  resetOrchestratorStages();
  setOrchestratorStage('planner', 'active');
  expandOrchestratorStage('planner', true);
  setOrchestratorBusy(true);
  try {
    const result = await api.generateOrchestrationPlan(task);
    if (!result.plan) throw new Error(result.error || 'O planner não gerou um plano.');
    orchestratorModel = result.model || orchestratorModel;
    renderOrchestratorPlan(result.plan);
    setOrchestratorStage('planner', 'done');
    setOrchestratorStage('execution', 'waiting');
    expandOrchestratorStage('planner', true);
    showToast('Plano gerado. Revise e inicie a execução.');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    orchestratorLiveText.set('__log__', `Plano falhou: ${message}`);
    setOrchestratorStage('planner', 'attention');
    renderOrchestratorExecution();
    toast(message);
  } finally {
    setOrchestratorBusy(false);
  }
}

async function startOrchestratorRunFromUi(): Promise<void> {
  if (orchestratorRunning) return;
  const task = orchestratorTaskInput.value.trim();
  if (!task) {
    toast('Informe a tarefa do orquestrador.');
    orchestratorTaskInput.focus();
    return;
  }
  const plan = collectOrchestratorPlan();
  if (!plan) {
    toast('Gere ou edite um plano com pelo menos uma tarefa.');
    expandOrchestratorStage('planner', true);
    setOrchestratorStage('planner', 'attention');
    return;
  }
  orchestratorPlan = plan;
  orchestratorTaskStatuses.clear();
  orchestratorTaskResults.clear();
  orchestratorLiveText.clear();
  orchestratorChecks = [...plan.verification];
  orchestratorFindings = [];
  orchestratorSummary = '';
  for (const item of plan.tasks) orchestratorTaskStatuses.set(item.id, 'pending');
  setOrchestratorStage('planner', 'done');
  setOrchestratorStage('execution', 'active');
  setOrchestratorStage('validation', 'waiting');
  setOrchestratorStage('security', 'waiting');
  setOrchestratorStage('summary', 'waiting');
  expandOrchestratorStage('execution', true);
  renderOrchestratorExecution();
  renderOrchestratorValidation();
  renderOrchestratorSecurity();
  renderOrchestratorSummary();
  setOrchestratorBusy(true);
  try {
    const result = await api.runOrchestration({ taskPrompt: task, plan });
    applyOrchestratorResult(result);
    showToast(result.ok ? 'Orquestração concluída.' : 'Orquestração concluída com pendências.');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    orchestratorLiveText.set('__log__', `Execução falhou: ${message}`);
    setOrchestratorStage('execution', 'attention');
    expandOrchestratorStage('execution', true);
    renderOrchestratorExecution();
    toast(message);
  } finally {
    setOrchestratorBusy(false);
  }
}

async function insertOrchestratorSummary(): Promise<void> {
  const summary = orchestratorSummaryInput.value.trim() || orchestratorSummary.trim();
  if (!summary) return;
  orchestratorInsertSummary.disabled = true;
  try {
    const message = await api.appendAssistantMessage(summary, orchestratorModel || undefined);
    addMessage(message);
    closeOrchestrator();
    scrollToBottom(true);
    showToast('Resumo inserido na conversa.');
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error));
  } finally {
    orchestratorInsertSummary.disabled = !summary;
  }
}

function wireOrchestratorEvents(): void {
  orchestratorClose.addEventListener('click', closeOrchestrator);
  orchestratorOverlay.addEventListener('click', event => {
    if (event.target === orchestratorOverlay) closeOrchestrator();
  });
  orchestratorPanel.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeOrchestrator();
    }
  });
  orchestratorPanel.querySelectorAll<HTMLButtonElement>('[data-stage-toggle]').forEach(button => {
    button.addEventListener('click', () => {
      const stage = button.dataset.stageToggle as OrchestratorStageId | undefined;
      if (!stage) return;
      const section = orchestratorSection(stage);
      const expanded = section?.dataset.collapsed !== 'true';
      expandOrchestratorStage(stage, !expanded);
    });
  });
  orchestratorGenerate.addEventListener('click', () => void generateOrchestratorPlanFromUi());
  orchestratorStart.addEventListener('click', () => void startOrchestratorRunFromUi());
  orchestratorStop.addEventListener('click', () => {
    void api.cancel();
    showToast('Parando o orquestrador...');
  });
  orchestratorAddTask.addEventListener('click', () => {
    appendOrchestratorTaskRow();
    orchestratorPlanTasks.lastElementChild?.querySelector<HTMLInputElement>('[data-field="title"]')?.focus();
  });
  orchestratorCopySummary.addEventListener('click', async () => {
    const summary = orchestratorSummaryInput.value;
    if (!summary.trim()) return;
    try {
      await navigator.clipboard.writeText(summary);
      showToast('Resumo copiado.');
    } catch {
      orchestratorSummaryInput.select();
      showToast('Selecione o resumo para copiar.');
    }
  });
  orchestratorComposerSummary.addEventListener('click', () => {
    const summary = orchestratorSummaryInput.value.trim() || orchestratorSummary.trim();
    if (!summary) return;
    composer.value = summary;
    resizeComposer();
    closeOrchestrator();
    composer.focus();
  });
  orchestratorInsertSummary.addEventListener('click', () => void insertOrchestratorSummary());
}

function normalizeApiPool(value: string): string {
  const keys: string[] = [];
  for (const part of value.split(/[,;\r\n]+/)) {
    const key = part.trim();
    if (key && !keys.includes(key)) keys.push(key);
  }
  return keys.join(',');
}

function readApiPoolKeys(): string[] {
  const keys: string[] = [];
  for (const part of apiPoolTextarea.value.split(/[,;\r\n]+/)) {
    const key = part.trim();
    if (key && !keys.includes(key)) keys.push(key);
  }
  return keys;
}

function apiPoolCreditTestModel(provider: CustomProviderView): string {
  const prefix = `${provider.id}::`;
  if (info?.model.startsWith(prefix)) {
    const active = info.model.slice(prefix.length).trim();
    if (active) return active;
  }
  const paid = provider.models.find(model => !/:free$/i.test(model));
  return paid ?? provider.models[0] ?? '';
}

function updateApiPoolCount(): void {
  const total = apiPoolTextarea.value
    .split(/[,;\r\n]+/)
    .map(value => value.trim())
    .filter(Boolean).length;
  apiPoolCount.textContent = total === 1 ? '1 chave no pool' : `${total} chaves no pool`;
}

function collectApiKeys(): ApiKeyEntry[] {
  const entries: ApiKeyEntry[] = [];
  for (const row of apiKeyList.querySelectorAll<HTMLElement>('.api-key-row')) {
    const custom = row.dataset.custom === 'true';
    const key = custom
      ? (row.querySelector<HTMLInputElement>('.api-key-name')?.value ?? row.dataset.key ?? '').trim().toUpperCase()
      : row.dataset.key ?? '';
    const value = row.querySelector<HTMLInputElement>('.api-key-value')?.value.trim() ?? '';
    const pool = row.querySelector<HTMLInputElement>('.api-key-pool')?.value.trim() ?? '';
    if (!key && !value && !pool) continue;
    entries.push({
      key,
      label: row.querySelector('.api-key-label')?.textContent ?? key,
      value,
      ...(custom ? { custom: true } : {}),
      ...(pool ? { pool } : {}),
    });
  }
  return entries;
}

async function saveApiKeys(): Promise<void> {
  apiSave.disabled = true;
  apiSave.textContent = 'Salvando...';
  try {
    const next = await api.saveApiKeys(collectApiKeys());
    applyInfo(next);
    settingsMain.hidden = false;
    apiEditor.hidden = true;
    showToast('Chaves salvas.');
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error));
  } finally {
    apiSave.disabled = false;
    apiSave.textContent = 'Salvar chaves';
  }
}

function closePanels(restoreFocus = true): void {
  const hadModal = !settingsOverlay.hidden || !mcpOverlay.hidden || !modelsOverlay.hidden;
  setMicPopover(false);
  historyPanel.hidden = true;
  hideModalOverlay(settingsOverlay, settingsPanel);
  orchestratorPanel.hidden = true;
  orchestratorOverlay.hidden = true;
  orchestratorOpen = false;
  setCommandPalette(false);
  if (modelPaletteOpen) setModelPalette(false, restoreFocus);
  hideModalOverlay(mcpOverlay);
  closeMessageMenu();
  if (restoreFocus && hadModal) composer.focus({ preventScroll: true });
}

function showModalOverlay(overlay: HTMLElement): void {
  const timer = modalCloseTimers.get(overlay);
  if (timer !== undefined) window.clearTimeout(timer);
  modalCloseTimers.delete(overlay);
  overlay.classList.remove('is-closing');
  overlay.hidden = false;
}

function hideModalOverlay(overlay: HTMLElement, panel?: HTMLElement): void {
  if (overlay.hidden) return;
  const previous = modalCloseTimers.get(overlay);
  if (previous !== undefined) window.clearTimeout(previous);
  overlay.classList.add('is-closing');
  const timer = window.setTimeout(() => {
    overlay.hidden = true;
    overlay.classList.remove('is-closing');
    if (panel) panel.hidden = true;
    modalCloseTimers.delete(overlay);
  }, 150);
  modalCloseTimers.set(overlay, timer);
}

function closeMessageMenu(): void {
  messageMenu.hidden = true;
  messageMenu.style.visibility = '';
  messageMenuTarget = null;
}

function openMessageMenu(message: UiMessage, x: number, y: number): void {
  messageMenuTarget = message;
  messageMenu.hidden = false;
  messageMenu.style.visibility = 'hidden';
  messageMenu.style.left = `${x}px`;
  messageMenu.style.top = `${y}px`;
  requestAnimationFrame(() => {
    if (!messageMenuTarget) return;
    const margin = 8;
    const rect = messageMenu.getBoundingClientRect();
    const left = Math.min(Math.max(margin, x), Math.max(margin, window.innerWidth - rect.width - margin));
    const top = Math.min(Math.max(margin, y), Math.max(margin, window.innerHeight - rect.height - margin));
    messageMenu.style.left = `${left}px`;
    messageMenu.style.top = `${top}px`;
    messageMenu.style.visibility = '';
    messageRevert.focus({ preventScroll: true });
  });
}

async function copyMessage(): Promise<void> {
  const target = messageMenuTarget;
  closeMessageMenu();
  if (!target) return;
  await copyText(target.content);
  toast('Mensagem copiada.');
}

async function revertMessage(): Promise<void> {
  const target = messageMenuTarget;
  closeMessageMenu();
  if (!target) return;
  if (busy) return;
  try {
    stopReadAloud();
    const result = await api.revertMessage(target.id);
    messages = result.messages;
    renderAll();
    composer.value = result.text;
    resizeComposer();
    composer.focus();
    composer.setSelectionRange(composer.value.length, composer.value.length);
    scrollToBottom(true);
    toast('Mensagem revertida. Edite e envie.');
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error));
  }
}

function enqueueApproval(request: ApprovalRequest): void {
  if (currentApproval) {
    approvalQueue.push(request);
    return;
  }
  currentApproval = request;
  approvalKicker.textContent = request.kind === 'command' ? 'Execução no CMD' : 'Aprovação necessária';
  approvalTitle.textContent = request.title;
  approvalDetail.textContent = request.detail;
  approvalCommand.hidden = !request.command;
  approvalCommand.textContent = request.command ?? '';
  approvalApprove.textContent = request.kind === 'command' ? 'Aprovar e executar' : 'Aprovar';
  approvalOverlay.hidden = false;
  approvalApprove.focus();
}

function resolveApproval(approved: boolean): void {
  const request = currentApproval;
  if (!request) return;
  api.respondApproval(request.id, approved);
  currentApproval = null;
  approvalOverlay.hidden = true;

  const next = approvalQueue.shift();
  if (next) setTimeout(() => enqueueApproval(next), 80);
}

let lastToastMessage = '';

function dismissToastNow(): void {
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = null;
  lastToastMessage = '';
  toastEl.classList.remove('visible');
  toastEl.textContent = '';
}

function showToast(message: string): void {
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.classList.remove('visible');
    toastTimer = null;
    lastToastMessage = '';
  }, 5000);
  if (message === lastToastMessage && toastEl.classList.contains('visible')) return;
  lastToastMessage = message;
  toastEl.textContent = message;
  toastEl.classList.add('visible');
}

function toast(message: string): void {
  showToast(message);
}

function commandMatches(): SlashCommand[] {
  const value = composer.value.trimStart();
  if (!value.startsWith('/')) return SLASH_COMMANDS;
  if (/\s/.test(value)) return [];
  const lower = value.toLowerCase();
  return SLASH_COMMANDS.filter(command => command.cmd.startsWith(lower));
}

function updateCommandSelection(scroll = false): void {
  const items = commandPaletteList.querySelectorAll<HTMLButtonElement>('.command-item');
  items.forEach((item, index) => {
    const selected = index === commandPaletteIndex;
    item.classList.toggle('selected', selected);
    item.setAttribute('aria-selected', selected ? 'true' : 'false');
    if (selected && scroll) item.scrollIntoView({ block: 'nearest' });
  });
}

function selectCommandIndex(index: number, scroll = false): void {
  const items = commandPaletteList.querySelectorAll<HTMLButtonElement>('.command-item');
  if (items.length === 0) {
    commandPaletteIndex = 0;
    return;
  }
  const next = Math.max(0, Math.min(items.length - 1, index));
  if (next === commandPaletteIndex && !scroll) return;
  commandPaletteIndex = next;
  updateCommandSelection(scroll);
}

function renderCommandPalette(): void {
  const items = commandMatches();
  commandPaletteIndex = items.length === 0
    ? 0
    : Math.max(0, Math.min(commandPaletteIndex, items.length - 1));
  commandPaletteList.replaceChildren();
  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'command-palette-empty';
    empty.textContent = 'Nenhum comando encontrado.';
    commandPaletteList.append(empty);
    return;
  }
  items.forEach((command, index) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'command-item';
    item.setAttribute('role', 'option');
    item.dataset.index = String(index);
    const name = document.createElement('span');
    name.className = 'command-name';
    name.textContent = command.cmd;
    const desc = document.createElement('span');
    desc.className = 'command-desc';
    desc.textContent = command.desc;
    item.append(name, desc);
    item.addEventListener('mousemove', () => selectCommandIndex(index));
    item.addEventListener('click', () => {
      executeSlashCommand(command);
    });
    commandPaletteList.append(item);
  });
  updateCommandSelection();
}

function setCommandPalette(open: boolean, reset = true): void {
  if (open && modelPaletteOpen) setModelPalette(false);
  commandPaletteOpen = open;
  commandPalette.hidden = !open;
  if (!open) {
    commandPaletteIndex = 0;
    return;
  }
  if (reset) commandPaletteIndex = 0;
  renderCommandPalette();
}

function toggleCommandPalette(): void {
  setCommandPalette(!commandPaletteOpen);
  if (commandPaletteOpen) composer.focus();
}

function moveCommandSelection(delta: number): void {
  selectCommandIndex(commandPaletteIndex + delta, true);
}

function executeSlashCommand(command: SlashCommand): void {
  setCommandPalette(false);
  if (command.prompt) {
    composer.value = command.prompt;
    resizeComposer();
    composer.focus();
    return;
  }
  composer.value = '';
  resizeComposer();
  void runSlash(command.cmd).finally(() => {
    if (!modelPaletteOpen) composer.focus();
  });
}

function modelBadgeLabel(model: string): string {
  if (!model || model === '—') return 'modelo';
  const parts = model.split('::');
  if (parts.length < 2) return model;
  return `${parts[0]} · ${parts.slice(1).join('::')}`;
}

function updateModelBadge(): void {
  const model = info?.model ?? '';
  const empty = !model || model === '—';
  modelBadge.textContent = modelBadgeLabel(model);
  modelBadge.classList.toggle('placeholder', empty);
  modelBadge.setAttribute('aria-label', empty ? 'Selecionar modelo' : `Modelo atual: ${model}`);
}

function modelMatches(): ModelOption[] {
  if (modelFilter === 'local') return [];
  const query = modelSearch.value.trim().toLowerCase();
  return (modelOptions ?? []).filter(model => {
    if (modelFilter === 'free' && !model.free) return false;
    if (modelFilter === 'paid' && model.free) return false;
    if (!query) return true;
    return `${model.name} ${model.id} ${model.provider} ${model.providerLabel}`
      .toLowerCase()
      .includes(query);
  });
}

function updateModelSelection(scroll = false): void {
  const items = modelList.querySelectorAll<HTMLButtonElement>('.model-item');
  items.forEach((item, index) => {
    const selected = index === modelPaletteIndex;
    item.classList.toggle('selected', selected);
    item.setAttribute('aria-selected', selected ? 'true' : 'false');
    if (selected && scroll) item.scrollIntoView({ block: 'nearest' });
  });
}

function formatBytesLocal(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1).replace('.', ',')} GB`;
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

async function renderLocalModels(): Promise<void> {
  modelCount.textContent = 'Local';
  modelList.replaceChildren();
  const loading = document.createElement('div');
  loading.className = 'model-empty';
  loading.textContent = 'Carregando modelos locais...';
  modelList.append(loading);
  let models: Awaited<ReturnType<typeof api.listLocalModels>> = [];
  try {
    models = await api.listLocalModels();
  } catch {
    models = [];
  }
  if (modelFilter !== 'local' || !modelPaletteOpen) return;
  modelList.replaceChildren();
  const sections: Array<{ title: string; kind: 'best' | 'fast' }> = [
    { title: 'Melhores modelos', kind: 'best' },
    { title: 'Modelos mais rápidos', kind: 'fast' },
  ];
  for (const section of sections) {
    const entries = models.filter(model => model.kind === section.kind);
    if (entries.length === 0) continue;
    const heading = document.createElement('div');
    heading.className = 'model-empty';
    heading.textContent = section.title;
    modelList.append(heading);
    for (const model of entries) {
      const item = document.createElement('div');
      item.className = 'model-item';
      const main = document.createElement('span');
      main.className = 'model-item-main';
      const name = document.createElement('span');
      name.className = 'model-item-name';
      name.textContent = model.name;
      const meta = document.createElement('span');
      meta.className = 'model-item-meta';
      meta.textContent = `${model.highlight} · ${formatBytesLocal(model.sizeMb * 1024 * 1024)}`;
      main.append(name, meta);
      item.append(main);
      if (model.installed) {
        const tag = document.createElement('span');
        tag.className = 'model-tag free';
        tag.textContent = 'instalado';
        item.append(tag);
        item.addEventListener('click', () => {
          void api.selectModel(model.id).then(next => { if (next) applyInfo(next); }).catch(() => undefined);
        });
      } else {
        const progress = document.createElement('span');
        progress.className = 'local-model-progress';
        const download = document.createElement('button');
        download.type = 'button';
        download.className = 'media-download-btn';
        download.textContent = '↓';
        download.setAttribute('aria-label', `Baixar ${model.name}`);
        download.addEventListener('click', event => {
          event.stopPropagation();
          download.disabled = true;
          void api.pullLocalModel(model.id, update => {
            const total = update.totalBytes > 0 ? update.totalBytes : model.sizeMb * 1024 * 1024;
            progress.textContent = `${update.percent}% · ${formatBytesLocal(update.downloadedBytes)} / ${formatBytesLocal(total)}`;
          }).then(() => renderLocalModels()).catch(() => { progress.textContent = 'Ollama indisponível.'; });
        });
        item.append(progress, download);
      }
      modelList.append(item);
    }
  }
  if (models.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'model-empty';
    empty.textContent = 'Nenhum modelo local no catálogo.';
    modelList.append(empty);
  }
}

function renderModelPalette(): void {
  if (modelFilter === 'local') {
    void renderLocalModels();
    return;
  }
  const items = modelMatches();
  if (modelPaletteIndex >= items.length) {
    modelPaletteIndex = Math.max(0, items.length - 1);
  }
  modelList.replaceChildren();
  if (modelLoading && !modelOptions) {
    modelCount.textContent = '';
    const loading = document.createElement('div');
    loading.className = 'model-empty';
    loading.textContent = 'Carregando modelos...';
    modelList.append(loading);
    return;
  }
  modelCount.textContent = `${items.length} de ${(modelOptions ?? []).length}`;
  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'model-empty';
    empty.textContent = modelOptions?.length ? 'Nenhum modelo encontrado.' : 'Nenhum modelo disponível.';
    modelList.append(empty);
    return;
  }
  items.forEach((model, index) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'model-item';
    item.setAttribute('role', 'option');
    item.dataset.index = String(index);
    item.setAttribute('aria-label', `${model.name} (${model.providerLabel})`);
    const main = document.createElement('span');
    main.className = 'model-item-main';
    const name = document.createElement('span');
    name.className = 'model-item-name';
    name.textContent = model.name;
    const meta = document.createElement('span');
    meta.className = 'model-item-meta';
    meta.textContent = model.providerLabel;
    main.append(name, meta);
    const tag = document.createElement('span');
    tag.className = model.free ? 'model-tag free' : 'model-tag';
    tag.textContent = model.free ? 'grátis' : 'pago';
    item.append(main, tag);
    item.addEventListener('mouseenter', () => {
      modelPaletteIndex = index;
      updateModelSelection();
    });
    item.addEventListener('click', () => {
      void chooseModel(model);
    });
    modelList.append(item);
  });
  updateModelSelection();
}

function setModelFilter(next: ModelFilter): void {
  modelFilter = next;
  modelFilters.querySelectorAll<HTMLButtonElement>('.model-filter').forEach(button => {
    button.classList.toggle('active', button.dataset.filter === next);
  });
  modelPaletteIndex = 0;
  renderModelPalette();
}

async function loadModels(force = false): Promise<void> {
  if (modelOptions && !force) {
    renderModelPalette();
    return;
  }
  if (modelLoading) return;
  modelLoading = true;
  renderModelPalette();
  try {
    modelOptions = await api.listModels();
  } catch (error) {
    modelOptions = [];
    toast(error instanceof Error ? error.message : String(error));
  } finally {
    modelLoading = false;
    rememberModelWindows(modelOptions ?? []);
    updateContextMeter(info?.context ?? null);
    if (modelPaletteOpen) renderModelPalette();
  }
}

function setModelPalette(open: boolean, restoreFocus = true): void {
  if (open && commandPaletteOpen) setCommandPalette(false);
  modelPaletteOpen = open;
  if (open) showModalOverlay(modelsOverlay);
  else hideModalOverlay(modelsOverlay);
  if (!open) {
    modelPaletteIndex = 0;
    if (restoreFocus) composer.focus({ preventScroll: true });
    return;
  }
  renderModelPalette();
  modelSearch.focus();
}

function openModelPalette(filter?: 'free' | 'paid'): void {
  closePanels(false);
  modelSearch.value = '';
  setModelFilter(filter ?? 'all');
  setModelPalette(true);
  void loadModels(true);
}

function moveModelSelection(delta: number): void {
  const items = modelMatches();
  if (items.length === 0) return;
  modelPaletteIndex = (modelPaletteIndex + delta + items.length) % items.length;
  updateModelSelection(true);
}

async function chooseModel(model: ModelOption): Promise<void> {
  try {
    const next = await api.selectModel(model.id);
    setModelPalette(false);
    if (next) applyInfo(next);
    updateModelBadge();
    showToast(`Modelo: ${model.name}`);
    composer.focus();
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error));
  }
}

function selectModelFromPalette(): void {
  const items = modelMatches();
  const selected = items[modelPaletteIndex] ?? items[0];
  if (selected) void chooseModel(selected);
}

function imageMediaTypeOf(file: File): ImageAttachment['mediaType'] | null {
  if (IMAGE_TYPES.has(file.type)) return file.type as ImageAttachment['mediaType'];
  if (file.type === 'image/jpg' || file.type === 'image/pjpeg') return 'image/jpeg';
  const extension = file.name.toLowerCase().split('.').pop() ?? '';
  if (extension === 'png') return 'image/png';
  if (extension === 'jpg' || extension === 'jpeg') return 'image/jpeg';
  if (extension === 'webp') return 'image/webp';
  if (extension === 'gif') return 'image/gif';
  return null;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

async function fileToAttachment(file: File): Promise<ImageAttachment | null> {
  const mediaType = imageMediaTypeOf(file);
  if (!mediaType) {
    toast(`Formato não suportado: ${file.type || file.name}`);
    return null;
  }
  if (file.size > MAX_IMAGE_BYTES) {
    toast(`Imagem muito grande (máx. ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} MB).`);
    return null;
  }
  try {
    const dataUrl = `data:${mediaType};base64,${arrayBufferToBase64(await file.arrayBuffer())}`;
    return {
      id: uid(),
      name: file.name || 'imagem',
      mediaType,
      dataUrl,
      size: file.size,
    };
  } catch {
    toast('Não foi possível ler a imagem.');
    return null;
  }
}

function isVideoFile(file: File): boolean {
  return file.type === 'video/mp4' || file.name.toLowerCase().endsWith('.mp4');
}

function addPendingVideo(file: File): boolean {
  if (file.size > MAX_VIDEO_BYTES) {
    toast(`Vídeo muito grande (máx. ${Math.round(MAX_VIDEO_BYTES / 1024 / 1024)} MB).`);
    return false;
  }
  if (pendingVideos.length >= 2) {
    toast('Máximo de 2 vídeos por mensagem.');
    return false;
  }
  pendingVideos.push({ id: uid(), file, objectUrl: URL.createObjectURL(file), status: 'ready' });
  return true;
}

function isDocumentFile(file: File): boolean {
  const ext = file.name.toLowerCase().split('.').pop() ?? '';
  return DOCUMENT_EXTENSIONS.has(ext) || file.type === 'application/pdf';
}

function documentKindOf(file: File): PendingDocument['kind'] {
  const ext = file.name.toLowerCase().split('.').pop() ?? '';
  if (ext === 'pdf' || file.type === 'application/pdf') return 'pdf';
  if (ext === 'docx') return 'docx';
  if (ext === 'rtf') return 'rtf';
  return 'text';
}

function addPendingDocument(file: File): boolean {
  if (file.size > MAX_DOCUMENT_BYTES) {
    toast(`Documento muito grande (máx. ${Math.round(MAX_DOCUMENT_BYTES / 1024 / 1024)} MB).`);
    return false;
  }
  if (pendingDocuments.length >= MAX_DOCUMENTS) {
    toast(`Máximo de ${MAX_DOCUMENTS} documentos por mensagem.`);
    return false;
  }
  pendingDocuments.push({ id: uid(), file, kind: documentKindOf(file) });
  return true;
}
async function addImageFiles(files: Iterable<File>): Promise<void> {
  const list = [...files];
  if (list.length === 0) return;
  let rejected = false;
  for (const file of list) {
    if (isVideoFile(file)) {
      if (!addPendingVideo(file)) rejected = true;
      continue;
    }
    if (isDocumentFile(file)) {
      if (!addPendingDocument(file)) rejected = true;
      continue;
    }
    if (pendingImages.length >= MAX_IMAGES) {
      rejected = true;
      break;
    }
    const attachment = await fileToAttachment(file);
    if (attachment) pendingImages.push(attachment);
  }
  if (rejected) toast(`Máximo de ${MAX_IMAGES} imagens por mensagem.`);
  renderAttachments();
  composer.focus();
}

function openAttachmentModal(dataUrl: string, thumb?: HTMLElement): void {
  attachmentModalImg.src = dataUrl;
  attachmentModal.hidden = false;
  const targetRect = attachmentModalImg.getBoundingClientRect();
  if (thumb) {
    const origin = thumb.getBoundingClientRect();
    const scaleX = Math.max(0.1, origin.width / Math.max(1, targetRect.width));
    const scaleY = Math.max(0.1, origin.height / Math.max(1, targetRect.height));
    const dx = origin.left + origin.width / 2 - (targetRect.left + targetRect.width / 2);
    const dy = origin.top + origin.height / 2 - (targetRect.top + targetRect.height / 2);
    attachmentModalImg.style.transform = `translate(${dx}px, ${dy}px) scale(${scaleX}, ${scaleY})`;
  }
  requestAnimationFrame(() => {
    attachmentModal.classList.add('visible');
    attachmentModalImg.style.transform = '';
  });
}

function closeAttachmentModal(): void {
  if (attachmentModal.hidden) return;
  attachmentModal.classList.remove('visible');
  window.setTimeout(() => {
    attachmentModal.hidden = true;
    attachmentModalImg.removeAttribute('src');
  }, 180);
}

function renderAttachments(): void {
  composerAttachments.replaceChildren();
  composerAttachments.hidden = pendingImages.length === 0 && pendingVideos.length === 0 && pendingDocuments.length === 0;
  composer.parentElement?.classList.toggle('has-attachments', pendingImages.length > 0 || pendingVideos.length > 0 || pendingDocuments.length > 0);
  for (const image of pendingImages) {
    const thumb = document.createElement('div');
    thumb.className = 'attachment-thumb';
    thumb.setAttribute('aria-label', `${image.name}${image.size ? ` · ${Math.round(image.size / 1024)} KB` : ''}`);
    const img = document.createElement('img');
    img.src = image.dataUrl;
    img.alt = image.name;
    const name = document.createElement('span');
    name.className = 'attachment-name';
    name.textContent = image.name;
    const remove = document.createElement('button');
    remove.className = 'attachment-remove';
    remove.type = 'button';
    remove.dataset.remove = image.id;
    remove.setAttribute('aria-label', 'Remover imagem');
    remove.textContent = '×';
    img.addEventListener('click', () => openAttachmentModal(image.dataUrl, thumb));
    thumb.append(img, name, remove);
    composerAttachments.append(thumb);
  for (const pendingDocument of pendingDocuments) {
    const chip = globalThis.document.createElement('div');
    chip.className = 'attachment-thumb document-chip';
    chip.setAttribute('aria-label', pendingDocument.file.name);
    const badge = globalThis.document.createElement('span');
    badge.className = 'document-badge';
    badge.textContent = pendingDocument.kind.toUpperCase();
    const label = globalThis.document.createElement('span');
    label.className = 'attachment-name';
    label.textContent = pendingDocument.file.name;
    const remove = globalThis.document.createElement('button');
    remove.className = 'attachment-remove';
    remove.type = 'button';
    remove.dataset.removeDocument = pendingDocument.id;
    remove.setAttribute('aria-label', 'Remover documento');
    remove.textContent = '×';
    chip.append(badge, label, remove);
    composerAttachments.append(chip);
  }
  }
  for (const video of pendingVideos) {
    const chip = document.createElement('div');
    chip.className = 'attachment-thumb video-chip';
    const preview = document.createElement('video');
    preview.src = video.objectUrl;
    preview.muted = true;
    preview.playsInline = true;
    preview.preload = 'metadata';
    preview.className = 'attachment-video-preview';
    const label = document.createElement('span');
    label.className = 'attachment-name';
    label.textContent = video.file.name;
    const status = document.createElement('span');
    status.className = 'video-status';
    status.dataset.state = video.status;
    status.textContent = video.statusText ?? (video.status === 'processing' ? 'Analisando vídeo' : 'Vídeo pronto');
    const remove = document.createElement('button');
    remove.className = 'attachment-remove';
    remove.type = 'button';
    remove.dataset.removeVideo = video.id;
    remove.setAttribute('aria-label', 'Remover vídeo');
    remove.textContent = '×';
    chip.append(preview, label, status, remove);
    composerAttachments.append(chip);
  }
}

function formatVideoDuration(seconds?: number): string | undefined {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return undefined;
  const total = Math.round(seconds);
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

function formatVideoBlock(title: string, source: string, analysis: VideoAnalysis): string {
  const lines = [`[Vídeo: ${title} (${source})]`];
  const meta: string[] = [];
  if (analysis.durationSeconds) meta.push(`duração ${formatVideoDuration(analysis.durationSeconds) ?? `${Math.round(analysis.durationSeconds)}s`}`);
  if (analysis.width && analysis.height) meta.push(`${analysis.width}x${analysis.height}`);
  if (analysis.fps) meta.push(`${analysis.fps} fps`);
  if (meta.length > 0) lines.push(`Metadados: ${meta.join('; ')}`);
  if (analysis.transcript) {
    lines.push(`Transcrição: ${analysis.transcript.replace(/\s+/g, ' ').trim().slice(0, 6000)}`);
  }
  if (analysis.frames.length > 0) {
    lines.push(`Frames analisados (timestamps): ${analysis.frames.map(frame => `${frame.timestamp}s`).join(', ')}`);
  }
  for (const note of analysis.notes) lines.push(`Nota: ${note}`);
  return lines.join('\n');
}

async function captureVideoFrames(file: File): Promise<{
  frames: VideoFrame[];
  durationSeconds?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
}> {
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = url;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('metadata timeout')), 15000);
      video.onloadedmetadata = () => { window.clearTimeout(timer); resolve(); };
      video.onerror = () => { window.clearTimeout(timer); reject(new Error('video load error')); };
    });
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    const width = video.videoWidth || 640;
    const height = video.videoHeight || 360;
    const count = Math.min(MAX_VIDEO_FRAMES, Math.max(1, Math.floor(duration / 2) || 1));
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 640 / Math.max(1, width));
    canvas.width = Math.max(2, Math.round(width * scale));
    canvas.height = Math.max(2, Math.round(height * scale));
    const context = canvas.getContext('2d');
    if (!context) return { frames: [], durationSeconds: duration || undefined, width, height };
    const frames: VideoFrame[] = [];
    for (let index = 0; index < count; index += 1) {
      const timestamp = duration > 0 ? (duration * index) / Math.max(1, count - 1 || 1) : 0;
      if (duration > 0 && index > 0) {
        await new Promise<void>(resolve => {
          const timer = window.setTimeout(resolve, 4000);
          video.onseeked = () => { window.clearTimeout(timer); resolve(); };
          video.currentTime = Math.min(timestamp, Math.max(0, duration - 0.05));
        });
      }
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      frames.push({ timestamp: Math.round(timestamp), dataUrl: canvas.toDataURL('image/jpeg', 0.72) });
    }
    return { frames, durationSeconds: duration || undefined, width, height };
  } catch {
    return { frames: [] };
  } finally {
    URL.revokeObjectURL(url);
    video.removeAttribute('src');
    video.load();
  }
}

function encodeWav16kMono(audio: AudioBuffer): ArrayBuffer {
  const targetRate = 16000;
  const source = audio.getChannelData(0);
  const ratio = audio.sampleRate / targetRate;
  const length = Math.max(1, Math.floor(source.length / ratio));
  const buffer = new ArrayBuffer(44 + length * 2);
  const view = new DataView(buffer);
  const writeString = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index += 1) view.setUint8(offset + index, text.charCodeAt(index));
  };
  writeString(0, 'RIFF');
  view.setUint32(4, 36 + length * 2, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(36, 'data');
  view.setUint32(40, length * 2, true);
  for (let index = 0; index < length; index += 1) {
    const sample = Math.max(-1, Math.min(1, source[Math.floor(index * ratio)] ?? 0));
    view.setInt16(44 + index * 2, Math.round(sample * 32767), true);
  }
  return buffer;
}

async function transcribeVideoFileAudio(file: File): Promise<string | undefined> {
  try {
    const bytes = await file.arrayBuffer();
    const context = new AudioContext();
    try {
      const decoded = await context.decodeAudioData(bytes.slice(0));
      if (!decoded.length) return undefined;
      const wav = encodeWav16kMono(decoded);
      const result = await window.vaktor.transcribeAudio({ audio: wav, mimeType: 'audio/wav', language: 'pt' });
      return result.ok && result.text.trim() ? result.text.trim() : undefined;
    } finally {
      void context.close();
    }
  } catch {
    return undefined;
  }
}

async function analyzeLocalPendingVideo(
  video: PendingVideo,
  onStage: (text: string) => void,
): Promise<VideoAnalysis> {
  let analysis: VideoAnalysis = { frames: [], notes: [] };
  onStage('Extraindo metadados...');
  const path = window.vaktor.getPathForFile?.(video.file) ?? '';
  if (path) {
    try {
      analysis = await window.vaktor.analyzeVideo({ kind: 'file', path, name: video.file.name });
    } catch {
      analysis = { frames: [], notes: [] };
    }
  }
  if (analysis.frames.length === 0) {
    onStage('Analisando quadros...');
    const captured = await captureVideoFrames(video.file);
    if (captured.frames.length > 0) {
      analysis = {
        ...analysis,
        frames: captured.frames,
        durationSeconds: analysis.durationSeconds ?? captured.durationSeconds,
        width: analysis.width ?? captured.width,
        height: analysis.height ?? captured.height,
      };
    }
  }
  if (!analysis.transcript) {
    onStage('Extraindo áudio e transcrevendo...');
    const transcript = await transcribeVideoFileAudio(video.file);
    if (transcript) analysis = { ...analysis, transcript };
    else if (!analysis.notes.some(note => note.includes('áudio'))) {
      analysis.notes = [...analysis.notes, 'Transcrição indisponível: sem faixa de áudio legível ou serviço de transcrição sem chave.'];
    }
  }
  return analysis;
}

async function prepareVideoInputs(text: string): Promise<{
  text: string;
  frames: ImageAttachment[];
  cards: VideoCardInfo[];
  documents: DocumentCardInfo[];
}> {
  const blocks: string[] = [];
  const frames: ImageAttachment[] = [];
  const cards: VideoCardInfo[] = [];
  const documents: DocumentCardInfo[] = [];
  const pushAnalysis = (title: string, source: string, analysis: VideoAnalysis): void => {
    blocks.push(formatVideoBlock(title, source, analysis));
    for (const frame of analysis.frames) {
      frames.push({
        id: uid(),
        name: `frame-${title}-${frame.timestamp}s.jpg`,
        mediaType: 'image/jpeg',
        dataUrl: frame.dataUrl,
      });
    }
    cards.push({
      title,
      durationSeconds: analysis.durationSeconds,
      thumbnailDataUrl: analysis.frames[0]?.dataUrl,
      statusText: analysis.frames.length > 0
        ? `Analisado · ${analysis.frames.length} frames`
        : 'Metadados extraídos',
    });
  };

  for (const video of pendingVideos) {
    video.status = 'processing';
    video.statusText = 'Extraindo metadados...';
    renderAttachments();
    try {
      const analysis = await analyzeLocalPendingVideo(video, text => {
        video.statusText = text;
        renderAttachments();
      });
      video.status = 'done';
      video.statusText = undefined;
      video.durationSeconds = analysis.durationSeconds;
      pushAnalysis(analysis.title ?? video.file.name, video.file.name, analysis);
    } catch {
      video.status = 'error';
      blocks.push(`[Vídeo: ${video.file.name}]\nNota: análise do vídeo falhou.`);
      cards.push({ title: video.file.name, statusText: 'Falha na análise' });
    }
    renderAttachments();
  }

  const seenUrls = new Set<string>();
  const urlPattern = new RegExp(YOUTUBE_URL_RE.source, 'gi');
  for (const match of text.matchAll(urlPattern)) {
    const url = match[0];
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);
    toast('Extraindo metadados do vídeo do YouTube...');
    try {
      const analysis = await window.vaktor.analyzeVideo({ kind: 'youtube', url });
      pushAnalysis(analysis.title ?? url, url, analysis);
    } catch {
      blocks.push(`[Vídeo do YouTube: ${url}]\nNota: análise do link falhou.`);
      cards.push({ title: url, statusText: 'Falha na análise' });
    }
  }

  for (const document of pendingDocuments) {
    try {
      const path = window.vaktor.getPathForFile?.(document.file) ?? '';
      if (!path) throw new Error('caminho do documento indisponivel');
      const extracted = await window.vaktor.extractDocument(path);
      documents.push({ name: extracted.name, kind: extracted.kind, chars: extracted.chars, truncated: extracted.truncated });
      const notes = extracted.notes.length > 0 ? ' Nota: ' + extracted.notes.join(' ') : '';
      blocks.push('[Documento anexado: ' + extracted.name + ' (' + extracted.kind + ', ' + extracted.chars + ' caracteres' + (extracted.truncated ? ', truncado' : '') + ')]\n--- inicio do documento ---\n' + extracted.text + '\n--- fim do documento ---' + notes);
    } catch (error) {
      blocks.push('[Documento anexado: ' + document.file.name + ']\nNota: nao foi possivel extrair o texto (' + (error instanceof Error ? error.message : String(error)) + ').');
      documents.push({ name: document.file.name, kind: document.kind, chars: 0, truncated: false });
    }
  }

  return { text: blocks.length > 0 ? [text, ...blocks].filter(Boolean).join('\n\n') : text, frames, cards, documents };
}

function documentCardElement(card: DocumentCardInfo): HTMLElement {
  const element = document.createElement('div');
  element.className = 'document-card';
  const badge = document.createElement('span');
  badge.className = 'document-badge';
  badge.textContent = card.kind.toUpperCase();
  const meta = document.createElement('div');
  meta.className = 'video-card-meta';
  const title = document.createElement('div');
  title.className = 'video-card-title';
  title.textContent = card.name;
  const status = document.createElement('span');
  status.className = 'video-status';
  status.textContent = card.chars > 0 ? `${card.chars} caracteres${card.truncated ? ' (truncado)' : ''}` : 'Sem texto extraível';
  meta.append(title, status);
  element.append(badge, meta);
  return element;
}
function videoCardElement(card: VideoCardInfo): HTMLElement {
  const element = document.createElement('div');
  element.className = 'video-card';
  if (card.thumbnailDataUrl) {
    const thumb = document.createElement('img');
    thumb.src = card.thumbnailDataUrl;
    thumb.alt = card.title;
    thumb.className = 'video-card-thumb';
    element.append(thumb);
  }
  const meta = document.createElement('div');
  meta.className = 'video-card-meta';
  const title = document.createElement('div');
  title.className = 'video-card-title';
  title.textContent = card.title;
  const status = document.createElement('span');
  status.className = 'video-status';
  status.textContent = card.statusText;
  meta.append(title, status);
  const duration = formatVideoDuration(card.durationSeconds);
  if (duration) {
    const durationEl = document.createElement('span');
    durationEl.className = 'video-card-duration';
    durationEl.textContent = duration;
    meta.append(durationEl);
  }
  element.append(meta);
  const download = document.createElement('button');
  download.type = 'button';
  download.className = 'media-download-btn';
  download.textContent = '↓';
  download.setAttribute('aria-label', 'Baixar vídeo');
  download.addEventListener('click', () => {
    void api.saveMediaAs(card.title, `${card.title.replace(/[\\/:*?"<>|]+/g, '-').slice(0, 80) || 'video'}.mp4`)
      .catch(() => ({ saved: false }));
  });
  element.append(download);
  return element;
}

function hasDraggedFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

function openPermissions(): void {
  closePanels();
  closePermissionsAlert();
  permissionsAllConfirmed = false;
  permissionsOverlay.hidden = false;
  permissionsPanel.hidden = false;
  permissionsDraft = null;
  void (async () => {
    try {
      permissionsState = await api.getPermissions();
      permissionsDraft = { ...permissionsState.settings };
      renderPermissions();
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error));
    }
  })();
}

function closePermissions(): void {
  const wasOpen = !permissionsOverlay.hidden;
  closePermissionsAlert();
  permissionsAllConfirmed = false;
  permissionsOverlay.hidden = true;
  permissionsPanel.hidden = true;
  permissionsDraft = null;
  if (wasOpen) composer.focus({ preventScroll: true });
}

function closePermissionsAlert(): void {
  const wasOpen = !permissionsAlertOverlay.hidden;
  permissionsAlertOverlay.hidden = true;
  if (wasOpen) composer.focus({ preventScroll: true });
}

function confirmAllPermissions(): void {
  if (!permissionsDraft) return;
  permissionsAllConfirmed = true;
  permissionsDraft = { ...permissionsDraft, scope: 'all' };
  closePermissionsAlert();
  renderPermissions();
}

function togglePermissions(): void {
  if (permissionsOverlay.hidden) openPermissions();
  else closePermissions();
}

function renderPermissions(): void {
  if (!permissionsDraft) return;
  permissionScope.querySelectorAll<HTMLButtonElement>('.scope-option').forEach(button => {
    button.classList.toggle('active', button.dataset.scope === permissionsDraft?.scope);
  });
  document.querySelectorAll<HTMLInputElement>('[data-permission]').forEach(input => {
    const key = input.dataset.permission as keyof PermissionSettings;
    input.checked = permissionsDraft ? permissionsDraft[key] === true : false;
  });
  permissionWorkdir.textContent = permissionsState?.workdir || info?.workdir || 'Diretório ativo';
  const elevated = permissionsState?.admin.elevated === true;
  adminBadge.textContent = elevated ? 'Admin Ativo' : 'Modo Padrão';
  adminBadge.classList.toggle('active', elevated);
  adminDetail.textContent = elevated
    ? 'O Vaktor está elevado. Comandos administrativos rodam sem novo UAC.'
    : 'Sem elevação. Comandos administrativos pedirão UAC quando permitidos.';
  adminRestart.disabled = elevated || !permissionsState;
  adminRestart.textContent = elevated ? 'Administrador ativo' : 'Reiniciar como Administrador';
}

async function savePermissions(): Promise<void> {
  if (!permissionsDraft) return;
  permissionsSave.disabled = true;
  permissionsSave.textContent = 'Salvando...';
  try {
    permissionsState = await api.savePermissions(permissionsDraft);
    permissionsDraft = { ...permissionsState.settings };
    renderPermissions();
    const next = await api.info();
    applyInfo(next);
    closePermissions();
    toast('Permissões atualizadas.');
    composer.focus();
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error));
  } finally {
    permissionsSave.disabled = false;
    permissionsSave.textContent = 'Salvar permissões';
  }
}

async function restartAsAdmin(): Promise<void> {
  adminRestart.disabled = true;
  adminRestart.textContent = 'Reiniciando...';
  try {
    const result = await api.restartAsAdmin();
    if (!result.ok) {
      toast(result.error ?? 'Não foi possível elevar o Vaktor.');
      renderPermissions();
      return;
    }
    toast('Reabrindo o Vaktor como Administrador...');
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error));
    renderPermissions();
  }
}

function applyUpdate(): void {
  const update = info?.update ?? null;
  if (update && (!lastUpdate || lastUpdate.latestVersion !== update.latestVersion)) {
    updateToastHidden = false;
    playCompletionSound();
  }
  lastUpdate = update;
  updateBadge.hidden = !update;
  if (update) {
    updateBadgeVersion.textContent = update.latestVersion;
    updateBadge.setAttribute('aria-label', `Atualização v${update.latestVersion} disponível`);
    updateToastVersion.textContent = update.latestVersion;
  }
  updateToast.hidden = !update || updateToastHidden;
}

async function installAppUpdate(): Promise<void> {
  updateInstall.disabled = true;
  updateInstall.textContent = 'Atualizando...';
  try {
    const result = await api.installUpdate();
    if (result.ok) {
      showToast('Atualização iniciada. O Vaktor será reiniciado.');
    } else {
      showToast(result.error ?? 'Falha ao atualizar.');
    }
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error));
  } finally {
    updateInstall.disabled = false;
    updateInstall.textContent = 'Atualizar';
  }
}

function hideUpdateToast(): void {
  updateToast.hidden = true;
  updateToastHidden = true;
}

function resizeComposer(): void {
  composer.style.height = 'auto';
  composer.style.height = `${Math.min(composer.scrollHeight, 160)}px`;
  composer.parentElement?.classList.toggle('has-attachments', pendingImages.length > 0 || pendingVideos.length > 0 || pendingDocuments.length > 0);
  if (!busy && !micActive) updateSendButton();
}

function wireEvents(): void {
  wireOrchestratorEvents();
  resetOrchestratorStages();
  renderOrchestratorPlan(null);
  renderOrchestratorValidation();
  renderOrchestratorSecurity();
  renderOrchestratorSummary();
  sendButton.addEventListener('click', () => {
    if (busy) {
      void api.cancel();
      showToast('Cancelando...');
      if (streaming) {
        failStreaming({ runId: streaming.runId, message: '', aborted: true });
      }
      return;
    }
    if (micActive) {
      stopMic();
      return;
    }
    if (!composer.value.trim()) {
      void startMic();
      return;
    }
    void submit();
  });

  attachmentModal.addEventListener('click', event => {
    if (event.target === attachmentModal || (event.target as Element).closest('#attachment-modal-img') === null) {
      closeAttachmentModal();
    }
  });
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !attachmentModal.hidden) closeAttachmentModal();
  });

  composer.addEventListener('keydown', event => {
    if (commandPaletteOpen) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        moveCommandSelection(1);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        moveCommandSelection(-1);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setCommandPalette(false);
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (commandPaletteOpen) {
        const items = commandMatches();
        const selected = items[commandPaletteIndex] ?? items[0];
        if (selected) {
          executeSlashCommand(selected);
          return;
        }
      }
      void submit();
      return;
    }
    if (event.ctrlKey && event.key.toLowerCase() === 'u') {
      event.preventDefault();
      toggleCommandPalette();
      return;
    }
    if (event.ctrlKey && event.key.toLowerCase() === 'o') {
      event.preventDefault();
      togglePermissions();
      return;
    }
    if (event.key === 'Tab' && !event.shiftKey) {
      event.preventDefault();
      composer.setRangeText('  ', composer.selectionStart, composer.selectionEnd, 'end');
    }
  });
  composer.addEventListener('input', () => {
    resizeComposer();
    scheduleContextUpdate();
    const value = composer.value.trimStart();
    const filtering = value.startsWith('/') && !/\s/.test(value);
    if (filtering) {
      if (modelPaletteOpen) setModelPalette(false);
      if (!commandPaletteOpen) {
        commandPaletteOpen = true;
        commandPalette.hidden = false;
        commandPaletteIndex = 0;
      }
      renderCommandPalette();
    } else if (commandPaletteOpen) {
      setCommandPalette(false);
    }
  });

  commandToggle.addEventListener('click', () => {
    composer.focus();
    toggleCommandPalette();
  });

  permissionsToggle.addEventListener('click', () => {
    togglePermissions();
  });
  permissionsClose.addEventListener('click', closePermissions);
  permissionsCancel.addEventListener('click', closePermissions);
  permissionsOverlay.addEventListener('click', event => {
    if (event.target === permissionsOverlay) closePermissions();
  });
  permissionsSave.addEventListener('click', () => {
    void savePermissions();
  });
  permissionScope.querySelectorAll<HTMLButtonElement>('.scope-option').forEach(button => {
    button.addEventListener('click', () => {
      if (!permissionsDraft) return;
      if (button.dataset.scope === 'all') {
        if (permissionsDraft.scope === 'all' && permissionsAllConfirmed) return;
        permissionsAlertOverlay.hidden = false;
        permissionsAlertCancel.focus();
        return;
      }
      permissionsAllConfirmed = false;
      permissionsDraft = { ...permissionsDraft, scope: 'project' };
      renderPermissions();
    });
  });
  permissionsAlertCancel.addEventListener('click', closePermissionsAlert);
  permissionsAlertConfirm.addEventListener('click', confirmAllPermissions);
  permissionsAlertOverlay.addEventListener('click', event => {
    if (event.target === permissionsAlertOverlay) closePermissionsAlert();
  });
  document.querySelectorAll<HTMLInputElement>('[data-permission]').forEach(input => {
    input.addEventListener('change', () => {
      if (!permissionsDraft) return;
      const key = input.dataset.permission as keyof PermissionSettings;
      if (key === 'scope') return;
      permissionsDraft = { ...permissionsDraft, [key]: input.checked };
      renderPermissions();
    });
  });
  adminRestart.addEventListener('click', () => {
    void restartAsAdmin();
  });

  attachButton.addEventListener('click', () => {
    imageInput.click();
  });
  imageInput.addEventListener('change', () => {
    if (imageInput.files) void addImageFiles(imageInput.files);
    imageInput.value = '';
  });
  composerAttachments.addEventListener('click', event => {
    const documentButton = (event.target as Element).closest<HTMLButtonElement>('[data-remove-document]');
    if (documentButton) {
      pendingDocuments = pendingDocuments.filter(document => document.id !== documentButton.dataset.removeDocument);
      renderAttachments();
      composer.focus();
      return;
    }
    const videoButton = (event.target as Element).closest<HTMLButtonElement>('[data-remove-video]');
    if (videoButton) {
      const removed = pendingVideos.find(video => video.id === videoButton.dataset.removeVideo);
      if (removed) URL.revokeObjectURL(removed.objectUrl);
      pendingVideos = pendingVideos.filter(video => video.id !== videoButton.dataset.removeVideo);
      renderAttachments();
      composer.focus();
      return;
    }
    const button = (event.target as Element).closest<HTMLButtonElement>('[data-remove]');
    if (!button) return;
    pendingImages = pendingImages.filter(image => image.id !== button.dataset.remove);
    renderAttachments();
    composer.focus();
  });

  document.addEventListener('paste', event => {
    const target = event.target instanceof Element ? event.target : null;
    const editable = target?.closest('input, textarea, [contenteditable="true"]');
    if (editable && editable !== composer) return;
    const items = event.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length > 0) {
      event.preventDefault();
      void addImageFiles(files);
    }
  });

  window.addEventListener('dragenter', event => {
    event.preventDefault();
    if (!hasDraggedFiles(event)) return;
    dragDepth += 1;
    dropOverlay.hidden = false;
  });
  window.addEventListener('dragover', event => {
    event.preventDefault();
    if (hasDraggedFiles(event) && event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('dragleave', event => {
    event.preventDefault();
    if (dropOverlay.hidden) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropOverlay.hidden = true;
  });
  window.addEventListener('drop', event => {
    event.preventDefault();
    dragDepth = 0;
    dropOverlay.hidden = true;
    const files = event.dataTransfer?.files;
    if (files && files.length > 0) void addImageFiles(files);
  });

  updateBadge.addEventListener('click', () => {
    updateToastHidden = false;
    applyUpdate();
  });
  updateInstall.addEventListener('click', () => {
    void installAppUpdate();
  });
  updateLater.addEventListener('click', () => {
    hideUpdateToast();
  });
  updateClose.addEventListener('click', () => {
    hideUpdateToast();
  });

  modelBadge.addEventListener('click', () => {
    if (modelPaletteOpen) setModelPalette(false);
    else openModelPalette();
  });

  byId<HTMLButtonElement>('mcp-close').addEventListener('click', () => closePanels());
  mcpOverlay.addEventListener('click', event => { if (event.target === mcpOverlay) closePanels(); });
  byId<HTMLButtonElement>('mcp-reload').addEventListener('click', () => { void refreshMcpServers(true); });
  byId<HTMLButtonElement>('mcp-open-config').addEventListener('click', () => {
    void api.openMcpConfig().catch(error => toast(error instanceof Error ? error.message : String(error)));
  });
  mcpCancelEdit.addEventListener('click', resetMcpForm);
  mcpForm.addEventListener('submit', event => {
    event.preventDefault();
    let secrets: Record<string, string> = {};
    if (mcpSecrets.value.trim()) {
      try {
        const parsed: unknown = JSON.parse(mcpSecrets.value);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
        secrets = parsed as Record<string, string>;
      } catch { toast('Env/headers devem ser um objeto JSON válido.'); return; }
    }
    const transport = mcpTransport.value as 'stdio' | 'http';
    const payload: Record<string, unknown> = {
      name: editingMcpName || mcpName.value.trim(), transport,
      command: mcpCommand.value.trim(),
      args: mcpArgs.value.trim() ? mcpArgs.value.trim().split(/\s+/) : [],
      url: mcpUrl.value.trim(), cwd: mcpCwd.value.trim(), enabled: true,
      ...(transport === 'stdio' ? { env: secrets } : { headers: secrets }),
    };
    void api.saveMcpServer(payload).then(() => { resetMcpForm(); return refreshMcpServers(); })
      .catch(error => toast(error instanceof Error ? error.message : 'Falha ao salvar servidor MCP.'));
  });

  modelSearch.addEventListener('input', () => {
    modelPaletteIndex = 0;
    renderModelPalette();
  });

  modelSearch.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveModelSelection(1);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveModelSelection(-1);
      return;
    }
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      selectModelFromPalette();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      setModelPalette(false);
      composer.focus();
    }
  });

  modelFilters.querySelectorAll<HTMLButtonElement>('.model-filter').forEach(button => {
    button.addEventListener('click', () => {
      const value = button.dataset.filter;
      setModelFilter(value === 'free' || value === 'paid' ? value : 'all');
      modelSearch.focus();
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-window]').forEach(button => {
    button.addEventListener('click', () => {
      const action = button.dataset.window;
      if (action === 'minimize') api.windowMinimize();
      else if (action === 'maximize') api.windowMaximize();
      else if (action === 'close') api.windowClose();
    });
  });

  configButton.addEventListener('click', openSettings);
  byId<HTMLButtonElement>('skills-close').addEventListener('click', closeSkillsModal);
  skillsOverlay.addEventListener('click', event => {
    if (event.target === skillsOverlay) closeSkillsModal();
  });
  byId<HTMLInputElement>('skills-enabled').addEventListener('change', event => {
    void api.setSkillsEnabled((event.target as HTMLInputElement).checked).then(refreshSkillsModal);
  });
  byId<HTMLButtonElement>('skill-create-run').addEventListener('click', () => {
    const name = byId<HTMLInputElement>('skill-new-name').value.trim();
    const description = byId<HTMLInputElement>('skill-new-description').value.trim();
    const prompt = byId<HTMLTextAreaElement>('skill-new-prompt').value.trim();
    const scope = byId<HTMLSelectElement>('skill-new-scope').value === 'global' ? 'global' : 'project';
    if (!name || !prompt) return;
    const zipError = byId<HTMLElement>('skill-zip-error');
    zipError.hidden = true;
    zipError.textContent = '';
    void api.createSkill({ name, description, prompt, scope }).then(refreshSkillsModal);
  });
  byId<HTMLButtonElement>('skill-zip-import').addEventListener('click', () => {
    const zipError = byId<HTMLElement>('skill-zip-error');
    zipError.hidden = true;
    zipError.textContent = '';
    const zipPath = skillZipPath.trim();
    if (!zipPath) {
      zipError.textContent = 'Arraste um pacote .zip para o painel para importar.';
      zipError.hidden = false;
      return;
    }
    const scope = byId<HTMLSelectElement>('skill-zip-scope').value === 'global' ? 'global' : 'project';
    void api.importSkillZip(zipPath, scope).then(refreshSkillsModal).catch(error => {
      zipError.textContent = error instanceof Error ? error.message : String(error);
      zipError.hidden = false;
    });
  });
  skillsOverlay.addEventListener('drop', event => {
    if (!event.dataTransfer?.files?.length) return;
    event.preventDefault();
    const file = event.dataTransfer.files[0];
    if (!file) return;
    const viaApi = window.vaktor as unknown as { getPathForFile?: (f: File) => string };
    const path = viaApi.getPathForFile?.(file) ?? '';
    if (path) skillZipPath = path;
  });
  byId<HTMLButtonElement>('memory-close').addEventListener('click', closeMemoryModal);
  memoryOverlay.addEventListener('click', event => {
    if (event.target === memoryOverlay) closeMemoryModal();
  });
  byId<HTMLInputElement>('memory-autolearn').addEventListener('change', event => {
    void api.setMemoryAutoLearn((event.target as HTMLInputElement).checked).then(refreshMemoryModal);
  });
  byId<HTMLButtonElement>('memory-global-add').addEventListener('click', () => {
    const input = byId<HTMLInputElement>('memory-global-input');
    const text = input.value.trim();
    if (!text) return;
    void api.upsertLearnedMemory('global', text).then(() => { input.value = ''; return refreshMemoryModal(); });
  });
  byId<HTMLButtonElement>('memory-lesson-add').addEventListener('click', () => {
    const input = byId<HTMLInputElement>('memory-lesson-input');
    const text = input.value.trim();
    if (!text) return;
    void api.upsertLearnedMemory('lesson', text).then(() => { input.value = ''; return refreshMemoryModal(); });
  });
  byId<HTMLButtonElement>('memory-clear').addEventListener('click', () => {
    if (window.confirm('Limpar toda a memória aprendida?')) {
      void api.clearLearnedMemory().then(refreshMemoryModal);
    }
  });
  historyButton.addEventListener('click', () => {
    if (historyPanel.hidden) void openHistory();
    else closePanels();
  });
  discordButton.addEventListener('click', () => {
    void api.openDiscord();
  });
  settingsDiscord.addEventListener('click', () => {
    void api.openDiscord();
  });
  settingsClose.addEventListener('click', () => closePanels());
  settingsOverlay.addEventListener('click', event => {
    if (event.target === settingsOverlay) closePanels();
  });
  historyClose.addEventListener('click', () => closePanels());
  historyNew.addEventListener('click', newChat);
  newChatButton.addEventListener('click', newChat);

  openApiKeys.addEventListener('click', () => {
    void openApiEditor();
  });
  apiBack.addEventListener('click', () => {
    apiEditor.hidden = true;
    settingsMain.hidden = false;
  });
  apiKeyAdd.addEventListener('click', () => void openProvidersFileFromUi());
  apiSave.addEventListener('click', () => {
    void saveApiKeys();
  });
  apiPoolTextarea.addEventListener('input', () => {
    updateApiPoolCount();
    if (!apiPoolTesting) {
      apiPoolTestValidIndexes = [];
      apiPoolTestStatus.hidden = true;
    }
  });
  const runApiPoolTest = async (provider: CustomProviderView, keys: string[]): Promise<boolean> => {
    const model = apiPoolCreditTestModel(provider);
    apiPoolTesting = true;
    apiPoolTest.disabled = true;
    apiPoolSave.disabled = true;
    apiPoolRemoveInvalid.disabled = true;
    apiPoolTestStatus.hidden = false;
    apiPoolTestStatus.textContent = model
      ? `Testando ${keys.length} chave(s) com ${model} (1 token por chave)...`
      : `Testando ${keys.length} chave(s)...`;
    try {
      const result = await api.testCustomProviderPool(provider.id, keys, model ? { model } : undefined);
      if (apiPoolCustomProvider?.id !== provider.id) return false;
      if (!result.ok) {
        apiPoolTestStatus.textContent = result.error ?? 'Falha ao testar o pool.';
        return false;
      }
      apiPoolTestValidIndexes = result.validIndexes;
      const codes = [...new Set(result.invalid.map(item => (item.status === 0 ? 'timeout/rede' : String(item.status))))].join('/');
      const creditNote = result.invalid.some(item => item.status === 402) ? ' · 402 = sem crédito' : '';
      apiPoolTestStatus.textContent = `${result.validIndexes.length} válidas · ${result.invalid.length} inválidas (${codes || 'sem erros'})${creditNote}`;
      return true;
    } catch (error) {
      if (apiPoolCustomProvider?.id === provider.id) {
        apiPoolTestStatus.textContent = error instanceof Error ? error.message : String(error);
      }
      return false;
    } finally {
      apiPoolTesting = false;
      if (apiPoolCustomProvider?.id === provider.id) {
        apiPoolTest.disabled = false;
        apiPoolSave.disabled = false;
        apiPoolRemoveInvalid.disabled = false;
      }
    }
  };
  apiPoolTest.addEventListener('click', () => {
    const provider = apiPoolCustomProvider;
    if (!provider || apiPoolTesting) return;
    const keys = readApiPoolKeys();
    if (keys.length === 0) {
      toast('Cole ao menos uma chave para testar.');
      return;
    }
    void runApiPoolTest(provider, keys);
  });
  apiPoolRemoveInvalid.addEventListener('click', () => {
    const provider = apiPoolCustomProvider;
    if (!provider || apiPoolTesting) return;
    const keys = readApiPoolKeys();
    if (keys.length === 0) {
      toast('Cole ao menos uma chave para testar.');
      return;
    }
    void (async () => {
      const ok = await runApiPoolTest(provider, keys);
      if (!ok || apiPoolCustomProvider?.id !== provider.id) return;
      const valid = new Set(apiPoolTestValidIndexes);
      const removed = keys.length - valid.size;
      apiPoolTextarea.value = keys.filter((_key, index) => valid.has(index)).join('\n');
      updateApiPoolCount();
      apiPoolTestValidIndexes = [];
      apiPoolTestStatus.hidden = false;
      apiPoolTestStatus.textContent = `${valid.size} válidas mantidas · ${removed} removida(s) (sem crédito/inválidas). Revise e clique em Salvar pool.`;
    })();
  });
  apiPoolClose.addEventListener('click', closeApiPool);
  apiPoolCancel.addEventListener('click', closeApiPool);
  apiPoolOverlay.addEventListener('click', event => {
    if (event.target === apiPoolOverlay) closeApiPool();
  });
  apiPoolSave.addEventListener('click', () => {
    if (apiPoolCustomProvider) {
      void (async () => {
        const provider = apiPoolCustomProvider;
        const keys = readApiPoolKeys();
        if (keys.length === 0) {
          toast('Informe ao menos uma chave no pool.');
          return;
        }
        try {
          const result = await api.updateCustomProviderPool(provider.id, keys);
          if (!result.ok) {
            toast(result.error ?? 'Não foi possível salvar o pool.');
            return;
          }
          closeApiPool();
          showToast('Pool atualizado.');
          void reloadApiEditorLists();
        } catch (error) {
          toast(error instanceof Error ? error.message : String(error));
        }
      })();
      return;
    }
    if (apiPoolRow) {
      const hidden = apiPoolRow.querySelector<HTMLInputElement>('.api-key-pool');
      if (hidden) hidden.value = normalizeApiPool(apiPoolTextarea.value);
    }
    closeApiPool();
  });
  settingsSounds.addEventListener('click', () => {
    setSoundsEnabled(!getSoundsEnabled());
    updateSoundsButton();
    playModeSwitchSound();
  });
  settingsMic.addEventListener('click', () => {
    setMicPopover(settingsMicPopover.hidden);
    updateMicTrigger();
  });
  settingsMicRefresh.addEventListener('click', event => {
    event.stopPropagation();
    void refreshMicDevices();
    void startMicPreview();
  });
  document.addEventListener('click', event => {
    const target = event.target as Node;
    if (commandPaletteOpen && !commandPalette.contains(target) && target !== commandToggle && !commandToggle.contains(target)) {
      setCommandPalette(false);
      composer.focus();
    }
    if (settingsMicPopover.hidden) return;
    if (!settingsMicWrap.contains(target)) setMicPopover(false);
  });

  settingsWorkdir.addEventListener('click', chooseWorkdir);
  workdirButton.addEventListener('click', chooseWorkdir);

  approvalApprove.addEventListener('click', () => resolveApproval(true));
  approvalDeny.addEventListener('click', () => resolveApproval(false));

  messageRevert.addEventListener('click', () => {
    void revertMessage();
  });
  messageCopy.addEventListener('click', () => {
    void copyMessage();
  });

  messagesEl.addEventListener('contextmenu', event => {
    const target = event.target as Element;
    const article = target.closest('.msg.user') as HTMLElement | null;
    if (!article) return;
    event.preventDefault();
    const message = messages.find(item => item.id === article.dataset.id && item.role === 'user');
    if (!message) return;
    openMessageMenu(message, event.clientX, event.clientY);
  });

  messagesEl.addEventListener('click', event => {
    const target = event.target as Element;
    const copy = target.closest('.code-copy') as HTMLButtonElement | null;
    if (copy) {
      const encoded = copy.dataset.code ?? '';
      let code = encoded;
      try {
        code = decodeURIComponent(encoded);
      } catch {
        // mantém valor original
      }
      void copyText(code).then(() => {
        copy.textContent = 'Copiado';
        setTimeout(() => {
          copy.textContent = 'Copiar';
        }, 1200);
      });
      return;
    }

    const anchor = target.closest('a[href]') as HTMLAnchorElement | null;
    if (anchor) {
      const href = anchor.getAttribute('href') ?? '';
      if (/^https?:\/\//i.test(href)) {
        event.preventDefault();
        window.open(href, '_blank', 'noopener');
      }
    }
  });

  document.addEventListener('keydown', event => {
    if (event.defaultPrevented) return;
    if (event.ctrlKey || event.metaKey) {
      const shortcutKey = event.key.toLowerCase();
      if (shortcutKey === 'n') {
        event.preventDefault();
        newChat();
        return;
      }
      if (shortcutKey === ',') {
        event.preventDefault();
        if (settingsOverlay.hidden) openSettings();
        else closePanels();
        return;
      }
      if (shortcutKey === 'k') {
        event.preventDefault();
        openModelPalette();
        modelSearch.focus();
        return;
      }
    }
    if (event.key === 'Escape') {
      if (!skillsOverlay.hidden) {
        event.preventDefault();
        closeSkillsModal();
        return;
      }
      if (!memoryOverlay.hidden) {
        event.preventDefault();
        closeMemoryModal();
        return;
      }
      if (!messageMenu.hidden) {
        event.preventDefault();
        closeMessageMenu();
        composer.focus();
        return;
      }
      if (currentApproval) {
        event.preventDefault();
        resolveApproval(false);
        return;
      }
      if (commandPaletteOpen) {
        event.preventDefault();
        setCommandPalette(false);
        composer.focus();
        return;
      }
      if (!apiPoolOverlay.hidden) {
        event.preventDefault();
        closeApiPool();
        return;
      }
      if (!permissionsAlertOverlay.hidden) {
        event.preventDefault();
        closePermissionsAlert();
        return;
      }
      if (!permissionsOverlay.hidden) {
        event.preventDefault();
        closePermissions();
        composer.focus();
        return;
      }
      if (!mcpOverlay.hidden) {
        event.preventDefault();
        closePanels();
        return;
      }
      if (modelPaletteOpen) {
        event.preventDefault();
        setModelPalette(false);
        return;
      }
      if (!historyPanel.hidden || !settingsOverlay.hidden) {
        event.preventDefault();
        closePanels();
        return;
      }
    }
    if (event.ctrlKey && event.key.toLowerCase() === 'u') {
      event.preventDefault();
      toggleCommandPalette();
      return;
    }
    if (event.ctrlKey && event.key.toLowerCase() === 'o') {
      event.preventDefault();
      togglePermissions();
    }
  });

  document.addEventListener('pointerdown', event => {
    const target = event.target as Node | null;
    if (!target) return;
    if (!messageMenu.hidden && !messageMenu.contains(target)) closeMessageMenu();
    if (
      commandPaletteOpen
      && !commandPalette.contains(target)
      && !composer.contains(target)
      && !commandToggle.contains(target)
    ) {
      setCommandPalette(false);
    }
    if (modelPaletteOpen && !modelPalette.contains(target) && !modelBadge.contains(target)) {
      setModelPalette(false);
    }
  });

  chatScroll.addEventListener('scroll', closeMessageMenu, { passive: true });
  window.addEventListener('resize', closeMessageMenu);
}

async function chooseWorkdir(): Promise<void> {
  const next = await api.chooseWorkdir();
  if (next) {
    applyInfo(next);
    showToast(`Diretório: ${next.workdir}`);
  }
}

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
}

function subscribe(): void {
  api.onToken(handleToken);
  api.onAgent(handleAgent);
  api.onDone(finishStreaming);
  api.onError(failStreaming);
  api.onInfo(applyInfo);
  api.onApproval(enqueueApproval);
  api.onNotice(() => undefined);
  api.onOrchestrator(handleOrchestratorEvent);
  api.onProvidersChanged(event => {
    modelOptions = null;
    if (event.error) toast(event.error);
    void reloadApiEditorLists();
  });
  api.onProviderModelsProgress(event => {
    if (!providerModelTest?.running || providerModelTest.providerId !== event.providerId) return;
    const lines = providerModelTest.lines.filter(line => line.model !== event.model);
    lines.push({
      model: event.model,
      status: event.status,
      ...(event.reason ? { reason: event.reason } : {}),
      ...(event.detail ? { detail: event.detail } : {}),
    });
    providerModelTest = {
      providerId: providerModelTest.providerId,
      running: true,
      lines,
      summary: `Testando ${event.index}/${event.total}: ${event.model}...`,
      ...(providerModelTest.backupPath ? { backupPath: providerModelTest.backupPath } : {}),
    };
    if (!apiEditor.hidden) renderCustomProviders();
  });
  api.onPermissionsToggle(() => togglePermissions());
}

async function boot(): Promise<void> {
  buildIntro();
  wireEvents();
  subscribe();
  updateSoundsButton();
  resizeComposer();
  try {
    const [current, stored] = await Promise.all([api.info(), api.hydrate()]);
    applyInfo(current);
    messages = Array.isArray(stored) ? stored : [];
    renderAll();
    void api.listModels()
      .then(rememberModelWindows)
      .then(() => updateContextMeter(info?.context ?? null))
      .catch(() => undefined);
    if (messages.length > 0) scrollToBottom(true);
    if (info?.ready) composer.focus();
  } catch (error) {
    addSystem(`Falha ao iniciar a interface: ${error instanceof Error ? error.message : String(error)}`, true);
  }
}

if (!api) {
  document.body.innerHTML =
    '<div style="padding:32px;color:#d8a5a5;font-family:Segoe UI,sans-serif">Preload do Vaktor não carregou.</div>';
} else {
  void boot();
}
