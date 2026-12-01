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
  HistoryConversation,
  ImageAttachment,
  ModelOption,
  PermissionSettings,
  PermissionState,
  UiMessage,
  VaktorApi,
} from '../shared/contract.js';
import { sanitizeMarkdownText } from '../../src/text/sanitize.js';
import {
  formatMemoryForDisplay,
  formatPlanForDisplay,
} from '../../src/agent/cognition-format.js';

declare global {
  interface Window {
    vaktor: VaktorApi;
  }
}

interface Activity {
  id: string;
  text: string;
  state: 'running' | 'ok' | 'bad';
  title?: string;
}

interface Streaming {
  runId: string;
  message: UiMessage;
  article: HTMLElement;
  body: HTMLElement;
  activityEl: HTMLElement;
  cognitionEl: HTMLDetailsElement;
  cognitionTextEl: HTMLElement;
  reasoningEl: HTMLDetailsElement;
  reasoningTextEl: HTMLElement;
  raw: string;
  reasoning: string;
  activities: Activity[];
  frame: number | null;
}

interface SlashCommand {
  cmd: string;
  desc: string;
  prompt?: string;
}

const SLASH_COMMANDS: SlashCommand[] = [
  { cmd: '/mode', desc: 'Alternar chat/código' },
  { cmd: '/models', desc: 'Abrir seletor de modelos' },
  { cmd: '/provider', desc: 'Cadastrar provedor compatível' },
  { cmd: '/combo', desc: 'Combo ponderado (status / set)' },
  { cmd: '/orquestrator', desc: 'Orquestrador (planner + workers)' },
  { cmd: '/new', desc: 'Nova sessão com histórico limpo' },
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
  { cmd: '/memory', desc: 'Memória do projeto (show/add/path)' },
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
const composer = byId<HTMLTextAreaElement>('composer');
const sendButton = byId<HTMLButtonElement>('send-button');
const sendIcon = byId<HTMLElement>('send-icon');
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
const openApiKeys = byId<HTMLButtonElement>('open-api-keys');
const settingsDiscord = byId<HTMLButtonElement>('settings-discord');
const settingsReload = byId<HTMLButtonElement>('settings-reload');
const apiEditor = byId<HTMLElement>('api-editor');
const apiBack = byId<HTMLButtonElement>('api-back');
const apiDataDir = byId<HTMLElement>('api-data-dir');
const apiKeyList = byId<HTMLElement>('api-key-list');
const apiKeyAdd = byId<HTMLButtonElement>('api-key-add');
const apiSave = byId<HTMLButtonElement>('api-save');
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
const cognitionToggle = byId<HTMLButtonElement>('cognition-toggle');
const modelPalette = byId<HTMLElement>('model-palette');
const modelList = byId<HTMLElement>('model-list');
const modelSearch = byId<HTMLInputElement>('model-search');
const modelFilters = byId<HTMLElement>('model-filters');
const modelCount = byId<HTMLElement>('model-palette-count');

let info: AppInfo | null = null;
let messages: UiMessage[] = [];
let busy = false;
let streaming: Streaming | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let currentApproval: ApprovalRequest | null = null;
let messageMenuTarget: UiMessage | null = null;
let apiEntries: ApiKeyEntry[] = [];
let commandPaletteOpen = false;
let commandPaletteIndex = 0;
type ModelFilter = 'all' | 'free' | 'paid';
let modelPaletteOpen = false;
let modelPaletteIndex = 0;
let modelFilter: ModelFilter = 'all';
let modelOptions: ModelOption[] | null = null;
let modelLoading = false;
const approvalQueue: ApprovalRequest[] = [];
let pendingImages: ImageAttachment[] = [];
let permissionsDraft: PermissionSettings | null = null;
let permissionsState: PermissionState | null = null;
let permissionsAllConfirmed = false;
let lastUpdate: AppUpdate | null = null;
let updateToastHidden = false;
let dragDepth = 0;

const MAX_IMAGES = 6;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

const ARROW_ICON = '<path d="M12 19V5M6 11l6-6 6 6"/>';
const STOP_ICON = '<rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor" stroke="none"/>';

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

function buildIntro(): void {
  introTitle.innerHTML = [...'Bom te ver.']
    .map((char, index) => {
      const safe = char === ' ' ? '&nbsp;' : escapeHtml(char);
      return `<span class="letter" style="--i:${index}">${safe}</span>`;
    })
    .join('');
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

function renderMarkdown(source: string): string {
  const codeBlocks: Array<{ language: string; code: string }> = [];
  let text = sanitizeMarkdownText(source).replace(/\r\n/g, '\n');
  text = text.replace(/```([^\n]*)\n([\s\S]*?)```/g, (_match, language: string, code: string) => {
    const index = codeBlocks.length;
    codeBlocks.push({ language: language.trim(), code: code.replace(/\n$/, '') });
    return `\u0000CODE${index}\u0000`;
  });

  const out: string[] = [];
  const blocks = text.split(/\n{2,}/);
  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;

    if (/^\u0000CODE\d+\u0000$/.test(trimmed)) {
      const index = Number(trimmed.replace(/\u0000CODE|\u0000/g, ''));
      const item = codeBlocks[index];
      if (item) out.push(renderCodeBlock(item.language, item.code));
      continue;
    }

    if (/^#{1,6}\s/.test(trimmed)) {
      const level = Math.min(6, (trimmed.match(/^#+/)?.[0].length ?? 1) + 1);
      out.push(`<h${level}>${renderInline(trimmed.replace(/^#+\s*/, ''))}</h${level}>`);
      continue;
    }

    if (/^>\s?/.test(trimmed)) {
      out.push(`<blockquote>${renderInline(trimmed.replace(/^>\s?/gm, ''))}</blockquote>`);
      continue;
    }

    if (/^[-*]\s+/m.test(trimmed)) {
      const items = trimmed.split('\n')
        .filter(line => /^[-*]\s+/.test(line))
        .map(line => `<li>${renderInline(line.replace(/^[-*]\s+/, ''))}</li>`)
        .join('');
      out.push(`<ul>${items}</ul>`);
      continue;
    }

    if (/^\d+\.\s+/m.test(trimmed)) {
      const items = trimmed.split('\n')
        .filter(line => /^\d+\.\s+/.test(line))
        .map(line => `<li>${renderInline(line.replace(/^\d+\.\s+/, ''))}</li>`)
        .join('');
      out.push(`<ol>${items}</ol>`);
      continue;
    }

    const paragraph = trimmed.split('\n');
    out.push(`<p>${renderInline(paragraph.join('\n')).replace(/\n/g, '<br>')}</p>`);
  }

  return out.join('');
}

function commandElement(message: UiMessage): HTMLElement {
  const block = document.createElement('div');
  block.className = `cmd-block${message.error ? ' error' : ''}`;
  const head = document.createElement('div');
  head.className = 'cmd-head';
  const label = document.createElement('span');
  label.className = 'cmd-label';
  label.textContent = 'CMD';
  const command = document.createElement('code');
  command.className = 'cmd-command';
  command.textContent = message.command ?? '';
  const status = document.createElement('span');
  status.className = 'cmd-status';
  status.textContent = [
    message.exitCode === undefined ? '' : `exit ${message.exitCode}`,
    message.durationMs === undefined ? '' : `${message.durationMs} ms`,
  ].filter(Boolean).join(' · ');
  head.append(label, command, status);
  const output = document.createElement('pre');
  output.className = 'cmd-output';
  output.textContent = message.content || '(sem saída)';
  block.append(head, output);
  return block;
}

function imagesElement(images: readonly ImageAttachment[]): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.className = 'msg-images';
  for (const image of images) {
    const img = document.createElement('img');
    img.src = image.dataUrl;
    img.alt = image.name || 'imagem anexada';
    img.loading = 'lazy';
    wrapper.append(img);
  }
  return wrapper;
}

function messageElement(message: UiMessage): HTMLElement {
  const article = document.createElement('article');
  article.className = `msg ${message.role}`;
  article.dataset.id = message.id;

  if (message.kind === 'command') {
    article.classList.add('command-message');
    article.append(commandElement(message));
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

function createStreaming(message: UiMessage): Streaming {
  const article = document.createElement('article');
  article.className = 'msg assistant streaming';
  article.dataset.id = message.id;

  const head = document.createElement('div');
  head.className = 'msg-head';
  const label = document.createElement('span');
  label.className = 'label';
  label.textContent = 'Vaktor';
  head.append(label);

  const body = document.createElement('div');
  body.className = 'msg-body';

  const activityEl = document.createElement('div');
  activityEl.className = 'activity-list';

  const cognition = document.createElement('details');
  cognition.className = 'reasoning cognition-details';
  cognition.hidden = true;
  const cognitionSummary = document.createElement('summary');
  cognitionSummary.textContent = 'Ver raciocínio';
  const cognitionText = document.createElement('p');
  cognitionText.className = 'cognition-text';
  cognition.append(cognitionSummary, cognitionText);

  const reasoning = document.createElement('details');
  reasoning.className = 'reasoning';
  reasoning.hidden = true;
  const summary = document.createElement('summary');
  summary.textContent = 'Raciocínio';
  const reasoningText = document.createElement('p');
  reasoning.append(summary, reasoningText);

  article.append(head, body, activityEl, cognition, reasoning);
  messagesEl.append(article);

  return {
    runId: '',
    message,
    article,
    body,
    activityEl,
    cognitionEl: cognition,
    cognitionTextEl: cognitionText,
    reasoningEl: reasoning,
    reasoningTextEl: reasoningText,
    raw: '',
    reasoning: '',
    activities: [],
    frame: null,
  };
}

function scheduleStreamRender(): void {
  if (!streaming || streaming.frame !== null) return;
  streaming.frame = requestAnimationFrame(() => {
    if (!streaming) return;
    streaming.frame = null;
    renderStream();
  });
}

function renderStream(): void {
  if (!streaming) return;
  const stick = isNearBottom();
  streaming.body.innerHTML = renderMarkdown(streaming.raw);
  streaming.reasoningEl.hidden = streaming.reasoning.trim().length === 0;
  streaming.reasoningTextEl.textContent = streaming.reasoning;
  renderActivities(streaming);
  if (stick) scrollToBottom(true);
}

function renderActivities(target: Streaming): void {
  target.activityEl.innerHTML = target.activities
    .map(activity => {
      const title = activity.title ? ` title="${escapeAttr(activity.title)}"` : '';
      return `<span class="activity ${activity.state}"${title}>${escapeHtml(activity.text)}</span>`;
    })
    .join('');
}

function activitySummary(args: Record<string, unknown>): string {
  const candidates = ['command', 'path', 'query', 'url', 'action', 'selector', 'mode', 'type', 'pattern', 'name'];
  for (const key of candidates) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim().replace(/\s+/g, ' ').slice(0, 90);
    }
  }
  return '';
}

const BROWSER_ACTIVITY_LABELS: Record<string, string> = {
  browser_navigate: 'Navegando',
  browser_act: 'Interagindo na página',
  browser_extract: 'Extraindo página',
  browser_inspect: 'Inspecionando página',
  browser_close: 'Fechando navegador',
};

function toolActivityName(name: string): string {
  return BROWSER_ACTIVITY_LABELS[name] ?? name;
}

function addActivity(text: string, state: Activity['state'], title?: string, id?: string): void {
  if (!streaming) return;
  const key = id ?? `${text}:${streaming.activities.length}`;
  const existing = streaming.activities.find(activity => activity.id === key);
  if (existing) {
    existing.text = text;
    existing.state = state;
    if (title) existing.title = title;
  } else {
    streaming.activities.push({
      id: key,
      text,
      state,
      ...(title ? { title } : {}),
    });
    if (streaming.activities.length > 9) streaming.activities.shift();
  }
  renderActivities(streaming);
}

function appendStreamingCommand(
  command: string,
  output: string,
  ok: boolean,
  durationMs?: number,
): void {
  if (!streaming) return;
  const element = commandElement({
    id: uid(),
    role: 'system',
    content: output,
    createdAt: Date.now(),
    kind: 'command',
    command,
    ...(ok ? { exitCode: 0 } : { exitCode: 1, error: true }),
    ...(durationMs !== undefined ? { durationMs } : {}),
  });
  streaming.article.append(element);
  scrollToBottom();
}

function handleToken(event: ChatTokenEvent): void {
  if (!streaming || !streaming.runId || event.runId !== streaming.runId) return;
  if (event.kind === 'reasoning') {
    streaming.reasoning += event.chunk;
  } else {
    streaming.raw += event.chunk;
  }
  scheduleStreamRender();
}

function handleAgent(event: ChatAgentEvent): void {
  if (!streaming || !streaming.runId || event.runId !== streaming.runId) return;
  const tool = event.event;

  switch (tool.type) {
    case 'tool_start': {
      const summary = activitySummary(tool.args);
      addActivity(
        `${toolActivityName(tool.name)}${summary ? ` · ${summary}` : ''}`,
        'running',
        JSON.stringify(tool.args).slice(0, 600),
        `tool:${tool.name}:${streaming.activities.length}`,
      );
      break;
    }
    case 'tool_end': {
      const running = [...streaming.activities]
        .reverse()
        .find(activity => activity.id.startsWith(`tool:${tool.name}:`) && activity.state === 'running');
      if (running) {
        running.state = tool.ok ? 'ok' : 'bad';
        running.text = `${toolActivityName(tool.name)} · ${tool.ok ? 'ok' : 'falhou'}`;
        const nextTitle = tool.preview || running.title;
        if (nextTitle) running.title = nextTitle;
        renderActivities(streaming);
      } else {
        addActivity(`${toolActivityName(tool.name)} · ${tool.ok ? 'ok' : 'falhou'}`, tool.ok ? 'ok' : 'bad', tool.preview);
      }
      if (tool.name === 'cmd_exec' || tool.name === 'terminal_exec') {
        const command = typeof tool.args.command === 'string' ? tool.args.command : '';
        const duration = typeof tool.args.durationMs === 'number' ? tool.args.durationMs : undefined;
        appendStreamingCommand(command, tool.output ?? tool.preview, tool.ok, duration);
      }
      break;
    }
    case 'verify_start':
      addActivity(`verificando · ${tool.command.slice(0, 70)}`, 'running', tool.command);
      break;
    case 'verify_end':
      addActivity(
        tool.ok ? 'verificação ok' : 'verificação falhou',
        tool.ok ? 'ok' : 'bad',
        tool.output.slice(0, 600),
      );
      break;
    case 'repair':
      addActivity(
        `reparo ${tool.attempt}/${tool.maxAttempts}`,
        'running',
        tool.errors.join('\n').slice(0, 600),
      );
      break;
    case 'cognition': {
      const labels: Record<typeof tool.phase, string> = {
        classify: 'Analisando',
        plan: 'Planejando',
        execute: 'Executando',
        critic: 'Revisão crítica',
        verify: 'Validando resultado',
        compact: 'Compactando contexto',
      };
      const label = labels[tool.phase] ?? 'Cognição';
      addActivity(
        `${label}${tool.detail ? ` · ${tool.detail}` : ''}`.slice(0, 180),
        'running',
        tool.detail,
        'cognition',
      );
      const blocks: string[] = [];
      if (tool.plan) blocks.push(`Plano\n${formatPlanForDisplay(tool.plan)}`);
      if (tool.memory) blocks.push(`Memória de trabalho\n${formatMemoryForDisplay(tool.memory)}`);
      if (blocks.length === 0 && tool.detail) blocks.push(tool.detail);
      if (blocks.length > 0) {
        streaming.cognitionTextEl.textContent = blocks.join('\n\n');
        streaming.cognitionEl.hidden = false;
      }
      break;
    }
    case 'error':
      addActivity(`erro · ${tool.message.slice(0, 80)}`, 'bad', tool.message);
      break;
    case 'done':
      addActivity(`agente · ${tool.iterations} passos`, 'ok');
      break;
    default:
      break;
  }
}

function finishStreaming(result: ChatDone): void {
  if (!streaming) return;
  const current = streaming;
  current.runId = '';
  current.raw = sanitizeMarkdownText(result.text || current.raw || '_Sem resposta._');
  current.reasoning = result.reasoning || current.reasoning;
  current.message.content = current.raw;
  if (current.reasoning) current.message.reasoning = current.reasoning;
  current.article.classList.remove('streaming');
  current.body.innerHTML = renderMarkdown(current.raw);
  current.reasoningEl.hidden = !current.reasoning.trim();
  current.reasoningTextEl.textContent = current.reasoning;
  renderActivities(current);

  if (result.agent) {
    addActivity(
      `concluído · ${result.agent.toolCalls} ferramentas`,
      result.agent.ok ? 'ok' : 'bad',
      result.agent.modifiedFiles.join('\n'),
    );
  }

  const cognitiveActivity = current.activities.find(activity => activity.id === 'cognition');
  if (cognitiveActivity) {
    cognitiveActivity.state = result.agent?.ok === false ? 'bad' : 'ok';
    cognitiveActivity.text = `cognição · ${result.agent?.ok === false ? 'falhou' : 'concluída'}`;
    renderActivities(current);
  }

  streaming = null;
  busy = false;
  updateSendButton();
  updateStatusDot();
  scrollToBottom();
  composer.focus();
}

function failStreaming(event: ChatErrorEvent): void {
  if (!streaming) return;
  const current = streaming;
  current.article.classList.remove('streaming');
  current.article.classList.add('error');
  const message = sanitizeMarkdownText(
    event.aborted
      ? `${current.raw ? `${current.raw}\n\n` : ''}_Resposta cancelada._`
      : `${current.raw ? `${current.raw}\n\n` : ''}${event.message}`,
  );
  current.message.content = message;
  current.message.error = true;
  current.body.innerHTML = renderMarkdown(message);
  current.reasoningEl.hidden = !current.reasoning.trim();
  const cognitiveActivity = current.activities.find(activity => activity.id === 'cognition');
  if (cognitiveActivity) {
    cognitiveActivity.state = 'bad';
    cognitiveActivity.text = 'cognição · interrompida';
    renderActivities(current);
  }
  streaming = null;
  busy = false;
  updateSendButton();
  updateStatusDot();
  scrollToBottom();
  composer.focus();
}

function updateSendButton(): void {
  sendButton.classList.toggle('stop', busy);
  sendButton.disabled = false;
  sendButton.title = busy ? 'Parar resposta' : 'Enviar';
  sendButton.setAttribute('aria-label', busy ? 'Parar resposta' : 'Enviar');
  sendIcon.innerHTML = busy ? STOP_ICON : ARROW_ICON;
}

function updateStatusDot(): void {
  statusDot.classList.toggle('busy', busy);
  statusDot.classList.toggle('ready', !busy && Boolean(info?.ready));
  statusDot.title = busy
    ? 'Respondendo'
    : !info?.ready
      ? 'Falha na inicialização'
      : info.hasApiKey
        ? 'Pronto'
        : 'Pronto — sem chave de API (adicione quando precisar)';
}

function applyInfo(next: AppInfo | null): void {
  if (!next) return;
  info = next;
  document.documentElement.dataset.platform = next.platform;
  const folder = next.workdir.split(/[\\/]/).filter(Boolean).pop() || next.workdir;
  workdirButton.textContent = folder;
  workdirButton.title = next.workdir;
  settingsWorkdir.textContent = next.workdir;
  settingsWorkdir.title = next.workdir;
  settingsDataDir.textContent = next.dataDir;
  apiDataDir.textContent = next.dataDir;
  settingsVersion.textContent = `Version ${next.version}`;
  updateModelBadge();
  updateCognitionToggle();
  updateStatusDot();
  updateSendButton();
  applyUpdate();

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
  if (!text && attachments.length === 0) return;
  if (busy) {
    toast('Aguarde ou pare a resposta atual.');
    return;
  }

  if (text.startsWith('/') && attachments.length === 0) {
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

  composer.value = '';
  resizeComposer();
  pendingImages = [];
  renderAttachments();

  await sendPrompt(text, attachments);
}

async function sendPrompt(text: string, attachments: ImageAttachment[] = []): Promise<void> {
  if (busy) {
    toast('Aguarde ou pare a resposta atual.');
    return;
  }
  if (!info?.ready) {
    openSettings();
    toast('Configure uma chave de API para conversar.');
    return;
  }

  const userMessage: UiMessage = {
    id: uid(),
    role: 'user',
    content: text,
    createdAt: Date.now(),
    ...(attachments.length > 0 ? { images: attachments } : {}),
  };
  addMessage(userMessage);

  const assistant: UiMessage = {
    id: uid(),
    role: 'assistant',
    content: '',
    createdAt: Date.now(),
  };
  messages.push(assistant);
  streaming = createStreaming(assistant);
  setBusy(true);
  scrollToBottom(true);

  try {
    const result = await api.send(text, userMessage.id, attachments);
    if (streaming) streaming.runId = result.runId;
  } catch (error) {
    if (streaming) {
      streaming.article.remove();
      messages = messages.filter(message => message.id !== streaming?.message.id);
      streaming = null;
    }
    addSystem(error instanceof Error ? error.message : String(error), true);
    setBusy(false);
  }
}

async function runSlash(text: string): Promise<void> {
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
  if (result.text) addSystem(result.text, Boolean(result.error));

  if (result.action === 'open-settings') openSettings();
  if (result.action === 'open-history') void openHistory();
  if (result.action === 'open-models') openModelPalette(result.modelFilter);
}

function resetChatView(): void {
  if (currentApproval) {
    api.respondApproval(currentApproval.id, false);
    currentApproval = null;
    approvalOverlay.hidden = true;
  }
  approvalQueue.length = 0;
  streaming = null;
  messages = [];
  pendingImages = [];
  renderAttachments();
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
    remove.title = 'Excluir conversa';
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

function openSettings(): void {
  closePanels();
  settingsOverlay.hidden = false;
  settingsPanel.hidden = false;
  apiEditor.hidden = true;
  settingsMain.hidden = false;
}

async function openApiEditor(): Promise<void> {
  settingsMain.hidden = true;
  apiEditor.hidden = false;
  apiKeyList.replaceChildren();
  const loading = document.createElement('div');
  loading.className = 'settings-hint';
  loading.textContent = 'Carregando chaves...';
  apiKeyList.append(loading);
  try {
    apiEntries = await api.listApiKeys();
    renderApiKeys();
  } catch (error) {
    apiKeyList.replaceChildren();
    toast(error instanceof Error ? error.message : String(error));
  }
}

function renderApiKeys(): void {
  apiKeyList.replaceChildren();
  for (const entry of apiEntries) {
    apiKeyList.append(apiRow(entry));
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

  const remove = document.createElement('button');
  remove.className = 'icon-button api-remove';
  remove.type = 'button';
  remove.title = 'Remover chave';
  remove.setAttribute('aria-label', 'Remover chave');
  remove.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M4 7h16M9 7V5h6v2M7 7l1 13h8l1-13"/></svg>';
  remove.addEventListener('click', () => {
    row.remove();
  });

  row.append(meta, input, remove);
  return row;
}

function addCustomApiRow(): void {
  apiKeyList.append(apiRow({
    key: '',
    label: 'Chave personalizada',
    value: '',
    group: 'Personalizadas',
    custom: true,
  }));
}

function collectApiKeys(): ApiKeyEntry[] {
  const entries: ApiKeyEntry[] = [];
  for (const row of apiKeyList.querySelectorAll<HTMLElement>('.api-key-row')) {
    const custom = row.dataset.custom === 'true';
    const key = custom
      ? (row.querySelector<HTMLInputElement>('.api-key-name')?.value ?? row.dataset.key ?? '').trim().toUpperCase()
      : row.dataset.key ?? '';
    const value = row.querySelector<HTMLInputElement>('.api-key-value')?.value.trim() ?? '';
    if (!key && !value) continue;
    entries.push({
      key,
      label: row.querySelector('.api-key-label')?.textContent ?? key,
      value,
      ...(custom ? { custom: true } : {}),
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

function closePanels(): void {
  historyPanel.hidden = true;
  settingsPanel.hidden = true;
  settingsOverlay.hidden = true;
  setCommandPalette(false);
  if (modelPaletteOpen) setModelPalette(false);
  closeMessageMenu();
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
  if (busy) {
    toast('Aguarde ou pare a resposta atual para reverter.');
    return;
  }
  try {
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

function showToast(message: string): void {
  toastEl.textContent = message;
  toastEl.classList.add('visible');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.classList.remove('visible');
    toastTimer = null;
  }, 2600);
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
    item.addEventListener('mouseenter', () => selectCommandIndex(index));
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
  modelBadge.title = empty ? 'Selecionar modelo' : `${model} — clique para trocar`;
}

function updateCognitionToggle(): void {
  const deep = info?.cognition === 'deep';
  cognitionToggle.textContent = deep ? 'Deep Brain' : 'Auto';
  cognitionToggle.classList.toggle('active', deep);
  cognitionToggle.setAttribute('aria-pressed', deep ? 'true' : 'false');
  cognitionToggle.title = deep
    ? 'Deep Brain ativo: raciocínio profundo forçado. Clique para voltar ao modo Auto.'
    : 'Auto: tarefas técnicas ativam raciocínio profundo automaticamente. Clique para forçar Deep Brain.';
}

function modelMatches(): ModelOption[] {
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

function renderModelPalette(): void {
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
    item.title = model.id;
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
    if (modelPaletteOpen) renderModelPalette();
  }
}

function setModelPalette(open: boolean): void {
  if (open && commandPaletteOpen) setCommandPalette(false);
  modelPaletteOpen = open;
  modelPalette.hidden = !open;
  if (!open) {
    modelPaletteIndex = 0;
    return;
  }
  renderModelPalette();
  modelSearch.focus();
}

function openModelPalette(filter?: 'free' | 'paid'): void {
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

async function addImageFiles(files: Iterable<File>): Promise<void> {
  const list = [...files];
  if (list.length === 0) return;
  let rejected = false;
  for (const file of list) {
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

function renderAttachments(): void {
  composerAttachments.replaceChildren();
  composerAttachments.hidden = pendingImages.length === 0;
  for (const image of pendingImages) {
    const thumb = document.createElement('div');
    thumb.className = 'attachment-thumb';
    thumb.title = `${image.name}${image.size ? ` · ${Math.round(image.size / 1024)} KB` : ''}`;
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
    remove.title = 'Remover imagem';
    remove.setAttribute('aria-label', 'Remover imagem');
    remove.textContent = '×';
    thumb.append(img, name, remove);
    composerAttachments.append(thumb);
  }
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
  closePermissionsAlert();
  permissionsAllConfirmed = false;
  permissionsOverlay.hidden = true;
  permissionsPanel.hidden = true;
  permissionsDraft = null;
}

function closePermissionsAlert(): void {
  permissionsAlertOverlay.hidden = true;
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
  }
  lastUpdate = update;
  updateBadge.hidden = !update;
  if (update) {
    updateBadgeVersion.textContent = update.latestVersion;
    updateBadge.title = `Atualização v${update.latestVersion} disponível — clique para atualizar`;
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
  composer.style.height = `${Math.min(composer.scrollHeight, 180)}px`;
}

function wireEvents(): void {
  sendButton.addEventListener('click', () => {
    if (busy) {
      void api.cancel();
      showToast('Cancelando...');
      return;
    }
    void submit();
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

  cognitionToggle.addEventListener('click', () => {
    const next = info?.cognition === 'deep' ? 'auto' : 'deep';
    void api.runCommand(`/brain ${next}`)
      .then(result => {
        if (result.error) toast(result.text);
      })
      .catch(error => {
        toast(error instanceof Error ? error.message : String(error));
      });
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
  settingsClose.addEventListener('click', closePanels);
  settingsOverlay.addEventListener('click', event => {
    if (event.target === settingsOverlay) closePanels();
  });
  historyClose.addEventListener('click', closePanels);
  historyNew.addEventListener('click', newChat);
  newChatButton.addEventListener('click', newChat);

  openApiKeys.addEventListener('click', () => {
    void openApiEditor();
  });
  apiBack.addEventListener('click', () => {
    apiEditor.hidden = true;
    settingsMain.hidden = false;
  });
  apiKeyAdd.addEventListener('click', addCustomApiRow);
  apiSave.addEventListener('click', () => {
    void saveApiKeys();
  });
  settingsReload.addEventListener('click', () => {
    void reloadEngine();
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
    if (event.key === 'Escape') {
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
      if (modelPaletteOpen) {
        event.preventDefault();
        setModelPalette(false);
        composer.focus();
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

async function reloadEngine(): Promise<void> {
  settingsReload.disabled = true;
  settingsReload.textContent = 'Recarregando...';
  try {
    const next = await api.reloadEngine();
    applyInfo(next);
    showToast(next.ready ? 'Núcleo recarregado.' : (next.engineError ?? 'Falha ao inicializar o núcleo.'));
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error));
  } finally {
    settingsReload.disabled = false;
    settingsReload.textContent = 'Recarregar núcleo';
  }
}

function subscribe(): void {
  api.onToken(handleToken);
  api.onAgent(handleAgent);
  api.onDone(finishStreaming);
  api.onError(failStreaming);
  api.onInfo(applyInfo);
  api.onApproval(enqueueApproval);
  api.onNotice(event => showToast(event.message));
  api.onPermissionsToggle(() => togglePermissions());
}

async function boot(): Promise<void> {
  buildIntro();
  wireEvents();
  subscribe();
  resizeComposer();
  try {
    const [current, stored] = await Promise.all([api.info(), api.hydrate()]);
    applyInfo(current);
    messages = Array.isArray(stored) ? stored : [];
    renderAll();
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
