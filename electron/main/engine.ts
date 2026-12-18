import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { loadConfig } from '../../src/config/env.js';
import { buildRepoMap, invalidateRepoMap, renderRepoMap } from '../../src/context/index.js';
import { collectExplicitUserFacts, formatExplicitUserFacts } from '../../src/context/compactor.js';
import { listConversations } from '../../src/database/local.js';
import { closeBrowser } from '../../src/browser/index.js';
import type { McpClient } from '../../src/mcp/client.js';
import { closeGlobalSession, initGlobalSession } from '../../src/database/session.js';
import { appendMemory, memoryPath } from '../../src/memory/index.js';
import { runOrchestration } from '../../src/orchestrator/engine.js';
import { buildOrchestrationPayload } from '../../src/orchestrator/payload.js';
import { orchestratorStore } from '../../src/orchestrator/store.js';
import type {
  OrchestrationEvent,
  OrchestrationPlan,
  OrchestrationResult,
  OrchestratorAssignments,
} from '../../src/orchestrator/types.js';
import { ensureVaktorWorkspace } from '../../src/orchestrator/workspace.js';
import {
  customProviderTypeLabel,
  deleteCustomProvider,
  loadCustomProviders,
  saveCustomProvider,
  syncCustomProviderRegistry,
  validateCustomProvider,
  type CustomProviderType,
} from '../../src/providers/custom.js';
import { parseComboMembersInput } from '../../src/router/combo.js';
import { AIRouter } from '../../src/router/index.js';
import { SKILLS, refreshDynamicSkills } from '../../src/skills/index.js';
import { formatThinkingStatus, parseThinkingCommand } from '../../src/thinking/index.js';
import { RouterController } from '../../src/tui/controller.js';
import { sanitizeMarkdownText, stripToolCallMarkup } from '../../src/text/sanitize.js';
import {
  buildLearnedMemoryBlock,
  detectProjectStack,
  extractLearnableRules,
  MemoryStore,
  successfulCommandLabels,
} from './memoryStore.js';
import { transcribeAudio as transcribeAudioFile, type TranscriptionResult } from '../../src/transcription/index.js';
import type {
  ChatImage,
  ChatMessage,
  CognitiveMode,
  CompleteOptions,
  RouterState,
} from '../../src/types/index.js';
import type { AgentEvent, PendingConfirm } from '../../src/agent/types.js';
import type { TerminalExec } from '../../src/tools/types.js';
import {
  DEFAULT_TOOL_PERMISSIONS,
  normalizeToolPermissions,
  type ToolPermissions,
} from '../../src/tools/permissions.js';
import { cmdExecTool } from './cmd-tool.js';
import type {
  ApprovalRequest,
  ChatDone,
  CommandResult,
  ModelOption,
  OrchestratorPlanResult,
  OrchestratorRunRequest,
  OrchestratorRunResult,
} from '../shared/contract.js';

function tokenizeArgs(value: string): string[] {
  const tokens: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const match of value.matchAll(pattern)) {
    const token = match[1] ?? match[2] ?? match[3] ?? '';
    if (token) tokens.push(token);
  }
  return tokens;
}

function providerHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

export interface EngineSnapshot {
  configPath: string;
  workdir: string;
  hasApiKey: boolean;
  ready: boolean;
  engineError?: string;
  model: string;
  agentEnabled: boolean;
  cognition: 'auto' | 'deep' | 'off';
  credits: {
    percentUsed: number;
  };
  context?: {
    tokens: number;
    windowTokens: number;
    usableTokens: number;
    percent: number;
    model: string;
  };
}

export type EngineEvent =
  | { type: 'token'; runId: string; kind: 'text' | 'reasoning'; chunk: string }
  | { type: 'agent'; runId: string; event: AgentEvent }
  | { type: 'done'; runId: string; result: ChatDone }
  | { type: 'error'; runId: string; message: string; aborted: boolean }
  | { type: 'snapshot'; snapshot: EngineSnapshot }
  | { type: 'orchestration'; event: OrchestrationEvent }
  | { type: 'notice'; message: string; level: 'info' | 'warning' };

interface SendHooks {
  onToken?: (chunk: string) => void;
  onReasoningToken?: (chunk: string) => void;
  onAgentEvent?: (event: AgentEvent) => void;
  signal?: AbortSignal;
  confirmFn?: (pending: PendingConfirm) => Promise<boolean>;
  extraTools?: CompleteOptions['extraTools'];
  terminalExec?: TerminalExec;
  images?: ChatImage[];
}

export class VaktorEngine {
  private controller: RouterController | null = null;
  private configPath = '';
  private workdir = process.cwd();
  private hasApiKey = false;
  private engineError: string | null = null;
  private history: ChatMessage[] = [];
  private pinnedSessionMemory = {
    initialPrompt: '',
    latestPrompt: '',
    userFacts: [] as string[],
  };
  private abort: AbortController | null = null;
  private busy = false;
  private activeRunId: string | null = null;
  private cognitionMode: 'auto' | 'deep' | 'off' = 'auto';
  private permissions: ToolPermissions = DEFAULT_TOOL_PERMISSIONS;
  private mcpClient: McpClient | undefined;
  private turnSnapshots = new Map<string, {
    workdir: string;
    entries: Array<{ path: string; existed: boolean; content?: string }>;
  }>();
  private memoryStore: MemoryStore | null = null;
  private skillsDataDir = '';
  private disabledSkillIds = new Set<string>();

  constructor(
    private readonly emit: (event: EngineEvent) => void,
    private readonly requestApproval: (request: ApprovalRequest) => Promise<boolean>,
    private readonly terminalExec: TerminalExec,
    private readonly onWorkdirChange?: (workdir: string) => void,
    private readonly onModelChange?: (model: string) => void,
  ) {}

  async init(configPath: string, workdir: string, hasApiKey: boolean): Promise<EngineSnapshot> {
    this.configPath = configPath;
    this.workdir = workdir;
    this.hasApiKey = hasApiKey;
    this.engineError = null;
    this.history = [];
    this.pinnedSessionMemory = { initialPrompt: '', latestPrompt: '', userFacts: [] };
    this.cognitionMode = 'auto';

    process.env.VAKTOR_ENV_FILE = configPath;
    process.env.VAKTOR_ROOT = resolve(workdir);

    try {
      const session = await initGlobalSession();
      syncCustomProviderRegistry();
      const config = loadConfig();
      const router = new AIRouter(config.router);
      await router.init(config.puterApiKey);
      // A sincronização assíncrona de catálogos (init) não pode sobrescrever
      // a escolha salva: reafirma o modelo persistido ao terminar de carregar.
      const savedModel = config.router.defaultModel;
      if (savedModel && savedModel !== 'auto' && router.getState().activeModel !== savedModel) {
        router.setModel(savedModel);
      }
      const controller = new RouterController(router);
      controller.setWorkdir(workdir);
      controller.setOnStateChange(state => {
        this.emitSnapshot(state);
      });
      controller.setOnNotification((message, level) => {
        this.emit({ type: 'notice', message, level });
      });
      session.update({
        defaultModel: config.router.defaultModel,
        agentEnabled: config.router.agent.enabled,
        thinkingEnabled: config.router.thinking.enabled,
      });
      this.controller = controller;
    } catch (error) {
      this.controller = null;
      const message = error instanceof Error ? error.message : String(error);
      this.engineError = message;
      try {
        closeGlobalSession();
      } catch {
        // sessão já encerrada
      }
    }

    return this.snapshot();
  }

  get isBusy(): boolean {
    return this.busy;
  }

  snapshot(state?: RouterState): EngineSnapshot {
    const current = state ?? this.controller?.getState();
    return {
      configPath: this.configPath,
      workdir: current?.workdir ?? this.workdir,
      hasApiKey: this.hasApiKey,
      ready: this.controller !== null && this.engineError === null,
      ...(this.engineError ? { engineError: this.engineError } : {}),
      model: current?.activeModel ?? '—',
      agentEnabled: current?.agentEnabled ?? false,
      cognition: this.cognitionMode,
      credits: {
        percentUsed: current?.credits?.percentUsed ?? 0,
      },
      ...(current?.context ? { context: current.context } : {}),
    };
  }

  getConfigPath(): string {
    return this.configPath;
  }

  getWorkdir(): string {
    return this.controller?.getState().workdir ?? this.workdir;
  }

  setPermissions(permissions: Partial<ToolPermissions> | null | undefined): void {
    this.permissions = normalizeToolPermissions(permissions);
  }

  setMcpClient(client: McpClient | undefined): void { this.mcpClient = client; }

  getPermissions(): ToolPermissions {
    return this.permissions;
  }

  setCognitionMode(mode: CognitiveMode): void {
    this.cognitionMode = mode === 'deep' ? 'deep' : mode === 'off' ? 'off' : 'auto';
    this.emitSnapshot();
  }

  getCognitionMode(): 'auto' | 'deep' | 'off' {
    return this.cognitionMode;
  }

  private lastUserText(): string {
    return [...this.history].reverse().find(message => message.role === 'user')?.content.trim() ?? '';
  }

  private lastAssistantText(): string {
    return [...this.history].reverse().find(message => message.role === 'assistant')?.content.trim() ?? '';
  }

  setWorkdir(workdir: string): void {
    const resolved = resolve(workdir);
    this.workdir = resolved;
    process.env.VAKTOR_ROOT = resolved;
    this.controller?.setWorkdir(resolved);
  }

  listModels(): ModelOption[] {
    if (!this.controller) return [];
    return this.controller.listModels().map(model => ({
      id: model.id,
      name: model.name,
      provider: model.provider,
      providerLabel: model.providerLabel,
      free: model.free === true,
      ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
    }));
  }

  selectModel(id: string): void {
    if (!this.controller) throw new Error('Núcleo do Vaktor não inicializado');
    this.controller.setModel(id);
    this.onModelChange?.(id);
  }

  async transcribeAudio(
    audio: Uint8Array,
    mimeType: string,
    model: string,
    language: string,
  ): Promise<TranscriptionResult> {
    const activeModel = this.controller?.getState().activeModel ?? '';
    return transcribeAudioFile({
      activeModel,
      model: model.trim(),
      language: language.trim() || 'pt',
      mimeType,
      audio,
    });
  }


  hydrate(messages: readonly { role: string; content: string; createdAt?: number; images?: ChatImage[] }[]): void {
    const conversation = messages
      .filter(
        message =>
          (message.role === 'user' || message.role === 'assistant')
          && typeof message.content === 'string'
          && (message.content.trim().length > 0 || (message.images?.length ?? 0) > 0),
      );
    const userMessages = conversation.filter(message => message.role === 'user');
    this.pinnedSessionMemory = {
      initialPrompt: userMessages[0]?.content ?? '',
      latestPrompt: userMessages.at(-1)?.content ?? '',
      userFacts: collectExplicitUserFacts(conversation),
    };
    this.history = conversation
      .map((message, index) => {
        const content = message.role === 'assistant'
          ? sanitizeMarkdownText(stripToolCallMarkup(message.content))
          : message.content;
        return {
          role: message.role as 'user' | 'assistant',
          content,
          timestamp: Number.isFinite(message.createdAt) ? Number(message.createdAt) : Date.now() + index,
          ...(message.images && message.images.length > 0 ? { images: message.images } : {}),
        };
      });
  }

  newSession(): void {
    if (this.abort) this.abort.abort();
    void closeBrowser().catch(() => undefined);
    this.history = [];
    this.pinnedSessionMemory = { initialPrompt: '', latestPrompt: '', userFacts: [] };
  }

  cancel(): void {
    this.abort?.abort();
    this.abort = null;
    this.activeRunId = null;
    this.busy = false;
  }

  setMemoryStore(store: MemoryStore | null): void {
    this.memoryStore = store;
  }

  getMemoryStore(): MemoryStore | null {
    return this.memoryStore;
  }

  setSkillsEnabled(on: boolean): void {
    this.controller?.setSkillsEnabled(on);
  }

  setSkillsDataDir(dataDir: string): void {
    this.skillsDataDir = dataDir;
    this.controller?.setSkillsDataDir?.(dataDir);
  }

  getSkillsDataDir(): string {
    return this.skillsDataDir;
  }

  toggleDisabledSkill(id: string, enabled: boolean): void {
    if (enabled) this.disabledSkillIds.delete(id);
    else this.disabledSkillIds.add(id);
  }

  refreshSkillsView(workdir: string): typeof SKILLS {
    refreshDynamicSkills(workdir);
    return SKILLS;
  }

  getDisabledSkillIds(): string[] {
    return [...this.disabledSkillIds];
  }

  private learnFromTurn(
    userText: string,
    result: {
      agent?: {
        ok: boolean;
        tools: Array<{ name: string; args: Record<string, unknown>; ok: boolean }>;
      } | undefined;
    },
  ): void {
    const store = this.memoryStore;
    if (!store || !store.snapshot().autoLearn) return;
    try {
      for (const rule of extractLearnableRules(userText)) {
        store.upsertGlobalRule(rule);
      }
      const stack = detectProjectStack(this.workdir);
      if (stack) store.rememberStack(this.workdir, stack);
      if (result.agent?.tools) {
        for (const label of successfulCommandLabels(result.agent.tools)) {
          store.rememberProjectCommand(this.workdir, label);
        }
      }
    } catch {
      // Aprendizado é silencioso: nunca bloqueia a resposta.
    }
  }

  private formatPinnedSessionMemory(): string {
    const lines = ['## Fatos e correções explícitas do usuário: âncora permanente da sessão'];
    if (this.pinnedSessionMemory.initialPrompt) {
      lines.push('### Prompt inicial, preservado integralmente', this.pinnedSessionMemory.initialPrompt);
    }
    if (this.pinnedSessionMemory.latestPrompt) {
      lines.push('### Último prompt do usuário, preservado integralmente', this.pinnedSessionMemory.latestPrompt);
    }
    const facts = formatExplicitUserFacts(this.pinnedSessionMemory.userFacts);
    if (facts) lines.push(facts);
    if (this.memoryStore) {
      const learned = buildLearnedMemoryBlock(
        this.memoryStore.snapshot(),
        this.workdir,
        this.pinnedSessionMemory.latestPrompt,
      );
      if (learned) lines.push(learned);
    }
    return lines.join('\n');
  }

  send(text: string, images?: readonly ChatImage[]): { runId: string } {
    if (!this.controller) {
      throw new Error(this.engineError ?? 'Núcleo do Vaktor não inicializado');
    }
    if (this.busy) throw new Error('Aguarde a resposta atual terminar');

    const trimmed = text.trim();
    const attachments = (images ?? []).slice(0, 6);
    if (!trimmed && attachments.length === 0) throw new Error('Mensagem vazia');
    if (trimmed.length > 200_000) throw new Error('Mensagem muito longa');

    if (!this.pinnedSessionMemory.initialPrompt) this.pinnedSessionMemory.initialPrompt = trimmed;
    this.pinnedSessionMemory.latestPrompt = trimmed;
    const newFacts = collectExplicitUserFacts([{ role: 'user', content: trimmed }]);
    this.pinnedSessionMemory.userFacts = [...new Set([...this.pinnedSessionMemory.userFacts, ...newFacts])];

    const runId = randomUUID();
    this.history.push({
      role: 'user',
      content: trimmed,
      timestamp: Date.now(),
      ...(attachments.length > 0 ? { images: [...attachments] } : {}),
    });
    this.busy = true;
    this.activeRunId = runId;
    this.abort = new AbortController();
    const signal = this.abort.signal;

    const hooks: SendHooks = {
      signal,
      onToken: chunk => this.emit({ type: 'token', runId, kind: 'text', chunk }),
      onReasoningToken: chunk =>
        this.emit({ type: 'token', runId, kind: 'reasoning', chunk }),
      onAgentEvent: event => this.emit({ type: 'agent', runId, event }),
      confirmFn: pending =>
        this.requestApproval({
          id: randomUUID(),
          kind: 'agent',
          title: pending.title,
          detail: pending.detail,
          ...(pending.path ? { path: pending.path } : {}),
        }),
      extraTools: [cmdExecTool],
      terminalExec: this.terminalExec,
      ...(attachments.length > 0 ? { images: [...attachments] } : {}),
    };

    void this.run(runId, hooks).catch(() => undefined);
    return { runId };
  }

  private async run(runId: string, hooks: SendHooks): Promise<void> {
    const controller = this.controller;
    if (!controller) return;

    try {
      if (this.workdir && controller.getState().workdir !== this.workdir) {
        controller.setWorkdir(this.workdir);
      }
      const options: CompleteOptions = {
        ...(hooks.signal ? { signal: hooks.signal } : {}),
        ...(hooks.onToken ? { onToken: hooks.onToken } : {}),
        ...(hooks.onReasoningToken ? { onReasoningToken: hooks.onReasoningToken } : {}),
        ...(hooks.onAgentEvent ? { onAgentEvent: hooks.onAgentEvent } : {}),
        ...(hooks.confirmFn ? { confirmFn: hooks.confirmFn } : {}),
        ...(hooks.extraTools ? { extraTools: hooks.extraTools } : {}),
        ...(hooks.terminalExec ? { terminalExec: hooks.terminalExec } : {}),
        permissions: this.permissions,
        cognition: this.cognitionMode,
        pinnedUserFacts: this.formatPinnedSessionMemory(),
        ...(this.mcpClient ? { mcpClient: this.mcpClient, mcpEnabled: true } : {}),
        ...(hooks.images && hooks.images.length > 0 ? { images: hooks.images } : {}),
      };

      const result = await controller.complete(this.history, {
        ...options,
        agentMode: true,
      });

      const text = sanitizeMarkdownText(stripToolCallMarkup(result.text));

      this.history.push({
        role: 'assistant',
        content: text,
        timestamp: Date.now(),
        ...(result.reasoning ? { reasoning: result.reasoning } : {}),
      });

      this.learnFromTurn(text, result);
      if (result.agent?.turnSnapshot && result.agent.turnSnapshot.length > 0) {
        this.turnSnapshots.set(runId, {
          workdir: this.getWorkdir(),
          entries: result.agent.turnSnapshot,
        });
        while (this.turnSnapshots.size > 20) {
          const oldest = this.turnSnapshots.keys().next().value;
          if (oldest === undefined) break;
          this.turnSnapshots.delete(oldest);
        }
      }

      this.emit({
        type: 'done',
        runId,
        result: {
          runId,
          text,
          model: result.model,
          ...(result.reasoning ? { reasoning: result.reasoning } : {}),
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          estimatedCostUsd: result.estimatedCostUsd,
          ...(result.agent
            ? {
                agent: {
                  ok: result.agent.ok,
                  iterations: result.agent.iterations,
                  toolCalls: result.agent.toolCalls,
                  modifiedFiles: result.agent.modifiedFiles,
                  ...(result.agent.turnSnapshot && result.agent.turnSnapshot.length > 0
                    ? {
                        createdFiles: result.agent.turnSnapshot.filter(entry => !entry.existed).map(entry => entry.path),
                        editedFiles: result.agent.turnSnapshot.filter(entry => entry.existed).map(entry => entry.path),
                        canUndo: true,
                      }
                    : {}),
                  commands: result.agent.commands,
                },
              }
            : {}),
        },
      });
    } catch (error) {
      const aborted =
        hooks.signal?.aborted === true
        || (error instanceof Error && error.name === 'AbortError');
      this.emit({
        type: 'error',
        runId,
        message: aborted
          ? 'Resposta interrompida. O conteúdo parcial e as etapas executadas foram preservados.'
          : error instanceof Error
            ? error.message
            : String(error),
        aborted,
      });
    } finally {
      if (this.activeRunId === runId) {
        this.busy = false;
        this.abort = null;
        this.activeRunId = null;
      }
      this.emitSnapshot();
    }
  }

  undoTurn(runId: string): { ok: boolean; restored: number; error?: string } {
    const snapshot = this.turnSnapshots.get(runId);
    if (!snapshot) return { ok: false, restored: 0, error: 'Snapshot do turno não encontrado.' };
    const root = resolve(snapshot.workdir);
    let restored = 0;
    try {
      for (const entry of snapshot.entries) {
        const target = resolve(root, entry.path);
        if (target !== root && !target.startsWith(`${root}${sep}`)) continue;
        if (entry.existed) {
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, entry.content ?? '', 'utf8');
        } else {
          rmSync(target, { force: true });
        }
        restored += 1;
      }
    } catch (error) {
      return {
        ok: false,
        restored,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    this.turnSnapshots.delete(runId);
    return { ok: true, restored };
  }

  getOrchestratorAssignments(): OrchestratorAssignments {
    return orchestratorStore.snapshot();
  }

  async generateOrchestrationPlan(taskPrompt: string): Promise<OrchestratorPlanResult> {
    const result = await this.runOrchestrationInternal({ taskPrompt, planOnly: true });
    return {
      ok: result.ok,
      ...(result.plan ? { plan: result.plan } : {}),
      model: result.model,
      ...(result.error ? { error: result.error } : {}),
      ...(result.usage ? { usage: result.usage } : {}),
    };
  }

  async runOrchestration(request: OrchestratorRunRequest): Promise<OrchestratorRunResult> {
    return this.runOrchestrationInternal({
      taskPrompt: request.taskPrompt,
      ...(request.plan ? { plan: request.plan } : {}),
    });
  }

  private async runOrchestrationInternal(input: {
    taskPrompt: string;
    plan?: OrchestrationPlan;
    planOnly?: boolean;
  }): Promise<OrchestrationResult> {
    const controller = this.controller;
    if (!controller) throw new Error(this.engineError ?? 'Núcleo do Vaktor não inicializado');
    const taskPrompt = input.taskPrompt.trim();
    if (!taskPrompt) throw new Error('Informe a tarefa do orquestrador.');
    if (this.busy) throw new Error('Aguarde a operação atual terminar.');
    if (!controller.complete) throw new Error('Núcleo não suporta orquestração.');

    const workdir = controller.getState().workdir;
    ensureVaktorWorkspace(workdir);
    const assignments = orchestratorStore.snapshot();
    const payload = buildOrchestrationPayload(assignments, taskPrompt);
    const complete = controller.complete.bind(controller);

    this.busy = true;
    const abort = new AbortController();
    this.abort = abort;
    try {
      return await runOrchestration(payload, {
        complete: (messages, options) =>
          complete(messages, {
            ...options,
            signal: abort.signal,
            confirmFn: pending =>
              this.requestApproval({
                id: randomUUID(),
                kind: 'agent',
                title: pending.title,
                detail: pending.detail,
                ...(pending.path ? { path: pending.path } : {}),
              }),
            extraTools: [cmdExecTool],
            terminalExec: this.terminalExec,
          }),
        workdir,
        signal: abort.signal,
        ...(input.plan ? { plan: input.plan } : {}),
        ...(input.planOnly ? { planOnly: true } : {}),
        onEvent: event => this.emit({ type: 'orchestration', event }),
      });
    } finally {
      if (this.abort === abort) {
        this.abort = null;
        this.busy = false;
      }
      this.emitSnapshot();
    }
  }

  async runCommand(text: string): Promise<CommandResult> {
    const trimmed = text.trim();
    const [rawCommand, ...restTokens] = trimmed.split(/\s+/);
    const command = (rawCommand ?? '').toLowerCase();
    const rest = trimmed.slice(rawCommand?.length ?? 0).trim();
    const controller = this.controller;

    if (command === '/config' || command === '/settings' || command === '/configuracoes') {
      return { text: 'Abrindo configurações...', action: 'open-settings' };
    }

    if (command === '/new' || command === '/novo' || command === '/clear' || command === '/limpar') {
      this.newSession();
      return { text: 'Nova conversa iniciada.', clear: true };
    }

    if (command === '/sessions' || command === '/sessoes' || command === '/sessões') {
      let text = 'Abrindo sessões de conversa...';
      try {
        const conversations = listConversations().slice(0, 12);
        if (conversations.length === 0) {
          text = 'Nenhuma sessão de conversa ainda.';
        } else {
          text = [
            `Sessões de conversa (${conversations.length}):`,
            ...conversations.map(conversation =>
              `- ${conversation.title} · ${conversation.messageCount} mensagens · ${new Date(conversation.updatedAt).toLocaleString('pt-BR')}`),
          ].join('\n');
        }
      } catch (error) {
        text = `Não foi possível listar as sessões: ${error instanceof Error ? error.message : String(error)}`;
      }
      return { text, action: 'open-history' };
    }

    if (!controller) {
      return {
        text: this.engineError ?? 'Núcleo do Vaktor não inicializado.',
        error: true,
      };
    }

    if (command === '/agent' || command === '/agente') {
      const arg = restTokens[0]?.toLowerCase();
      if (arg && arg !== 'on' && arg !== 'off') {
        return { text: 'Uso: /agent [on|off]', error: true };
      }
      const next = arg ? arg === 'on' : !controller.getState().agentEnabled;
      controller.setAgentEnabled(next);
      return { text: `Agente: ${next ? 'ligado' : 'desligado'}` };
    }

    if (command === '/brain' || command === '/cognicao' || command === '/cognição') {
      const arg = restTokens[0]?.toLowerCase();
      if (arg && !['auto', 'deep', 'on', 'off'].includes(arg)) {
        return { text: 'Uso: /brain [auto|deep|on|off]', error: true };
      }
      const next: 'auto' | 'deep' | 'off' = arg === 'deep' || arg === 'on'
        ? 'deep'
        : arg === 'off'
          ? 'off'
          : arg === 'auto'
            ? 'auto'
            : this.cognitionMode === 'deep'
              ? 'auto'
              : this.cognitionMode === 'off'
                ? 'auto'
                : 'deep';
      this.setCognitionMode(next);
      const label = next === 'deep' ? 'Deep Brain' : next === 'off' ? 'Desligado (rápido)' : 'Auto';
      return { text: `Cognição: ${label}` };
    }

    if (command === '/ship' || command === '/entregar') {
      if (this.busy) return { text: 'Aguarde a operação atual terminar.', error: true };
      const task = rest || this.lastUserText();
      if (!task) return { text: 'Uso: /ship <tarefa>', error: true };
      this.setCognitionMode('deep');
      return {
        text: '',
        action: 'send-prompt',
        prompt: [
          'Finalize a tarefa com qualidade de entrega.',
          'Planeje, inspecione antes de alterar, execute em passos atômicos, valide com comandos reais e revise criticamente.',
          'Não declare conclusão sem evidência de verificação.',
          '',
          `Tarefa:\n${task}`,
        ].join('\n'),
      };
    }

    if (command === '/ultrareview') {
      if (this.busy) return { text: 'Aguarde a operação atual terminar.', error: true };
      const target = rest || this.lastAssistantText() || this.lastUserText();
      if (!target) return { text: 'Uso: /ultrareview <alvo>', error: true };
      this.setCognitionMode('deep');
      return {
        text: '',
        action: 'send-prompt',
        prompt: [
          'Faça uma revisão adversarial ultra rigorosa do alvo abaixo.',
          'Procure bugs, imports e tipos quebrados, edge cases, falhas de segurança, permissões indevidas, recusas desnecessárias e afirmações sem evidência.',
          'Corrija apenas problemas reais e valide com comandos quando houver código.',
          '',
          `Alvo:\n${target.slice(0, 12_000)}`,
        ].join('\n'),
      };
    }

    if (command === '/loop') {
      if (this.busy) return { text: 'Aguarde a operação atual terminar.', error: true };
      const task = rest || this.lastUserText();
      if (!task) return { text: 'Uso: /loop <tarefa>', error: true };
      this.setCognitionMode('deep');
      return {
        text: '',
        action: 'send-prompt',
        prompt: [
          'Execute um ciclo iterativo de engenharia até a verificação real passar.',
          'Planeje, execute uma etapa atômica por vez, diagnostique falhas, corrija e repita.',
          'Não pare na primeira falha e não repita a mesma tool call com os mesmos argumentos.',
          '',
          `Tarefa:\n${task}`,
        ].join('\n'),
      };
    }

    if (command === '/thinking' || command === '/pensamento') {
      const parsed = parseThinkingCommand(rest);
      const status = (): string =>
        formatThinkingStatus(controller.getState().thinkingEnabled, controller.getThinkingConfig());
      switch (parsed.kind) {
        case 'status':
          return { text: status() };
        case 'on':
          controller.setThinkingMode('always');
          return { text: status() };
        case 'off':
          controller.setThinkingMode('off');
          return { text: status() };
        case 'auto':
          controller.setThinkingMode('auto');
          return { text: status() };
        case 'show':
          controller.setThinkingShow(true);
          return { text: status() };
        case 'hide':
          controller.setThinkingShow(false);
          return { text: status() };
        case 'budget':
          controller.setThinkingBudget(parsed.value);
          return { text: status() };
        case 'variant':
          controller.setThinkingVariant(parsed.value === 'auto' ? undefined : parsed.value);
          return { text: status() };
        case 'invalid':
          return { text: parsed.message, error: true };
        default:
          return { text: status() };
      }
    }

    if (command === '/skills' || command === '/habilidades') {
      const sub0 = restTokens[0]?.toLowerCase();
      if (sub0 === 'on' || sub0 === 'off') {
        controller.setSkillsEnabled(sub0 === 'on');
        return { text: 'Skills: ' + (sub0 === 'on' ? 'ligadas' : 'desligadas') };
      }
      if (!restTokens[0]) {
        return { text: 'Abrindo skills...', action: 'open-skills' };
      }

      const sub = restTokens[0]?.toLowerCase();
      const state = controller.getState();
      if (sub === 'on' || sub === 'off') {
        controller.setSkillsEnabled(sub === 'on');
        return { text: `Skills: ${sub === 'on' ? 'ligadas' : 'desligadas'}` };
      }
      const active = state.activeSkills.length > 0 ? state.activeSkills.join(', ') : 'nenhuma';
      return {
        text: [
          `Skills: ${state.skillsEnabled ? 'ligadas' : 'desligadas'} · ativas: ${active}`,
          ...SKILLS.map(skill => `- ${skill.id}: ${skill.name} — ${skill.description}`),
          '',
          'Use /skills on ou /skills off para alternar.',
        ].join('\n'),
      };
    }

    if (command === '/models' || command === '/modelos') {
      const arg = restTokens[0]?.toLowerCase() ?? '';
      const freeOnly = ['free', 'gratis', 'grátis'].includes(arg);
      const paidOnly = ['paid', 'pagos', 'pago'].includes(arg);
      const listing = ['', 'free', 'gratis', 'grátis', 'paid', 'pagos', 'pago', 'all', 'list', 'lista'].includes(arg);
      if (!listing && rest) {
        try {
          this.selectModel(rest);
          return { text: `Modelo: ${rest}` };
        } catch (error) {
          return {
            text: error instanceof Error ? error.message : String(error),
            error: true,
          };
        }
      }

      return {
        text: '',
        action: 'open-models',
        ...(freeOnly ? { modelFilter: 'free' as const } : {}),
        ...(paidOnly ? { modelFilter: 'paid' as const } : {}),
      };
    }

    if (command === '/model') {
      const id = restTokens.join(' ').trim();
      if (!id) return { text: 'Uso: /model <modelo>', error: true };
      try {
        this.selectModel(id);
        return { text: `Modelo: ${id}` };
      } catch (error) {
        return {
          text: error instanceof Error ? error.message : String(error),
          error: true,
        };
      }
    }

    if (command === '/provider' || command === '/providers' || command === '/provedor') {
      const providers = loadCustomProviders();
      const sub = restTokens[0]?.toLowerCase() ?? '';
      if (!rest || sub === 'list' || sub === 'lista') {
        return {
          text: [
            `Providers customizados (${providers.length}):`,
            ...(providers.length > 0
              ? providers.map(provider =>
                  `- ${provider.id} · ${provider.name} · ${customProviderTypeLabel(provider.type)} · ${provider.models.length} modelos · ${providerHost(provider.baseUrl)}`)
              : ['- Nenhum provider cadastrado.']),
            '',
            'Cadastrar: /provider add <nome> <baseUrl> <apiKey> [openai|anthropic]',
            'Remover: /provider remove <id>',
          ].join('\n'),
        };
      }

      const args = tokenizeArgs(rest);
      const action = (args[0] ?? '').toLowerCase();
      if (action === 'remove' || action === 'rm' || action === 'delete' || action === 'remover') {
        const target = args[1]?.trim() ?? '';
        if (!target) return { text: 'Uso: /provider remove <id>', error: true };
        const provider = providers.find(item =>
          item.id === target
          || item.id === `custom:${target}`
          || item.name.toLowerCase() === target.toLowerCase());
        if (!provider) return { text: `Provider não encontrado: ${target}`, error: true };
        deleteCustomProvider(provider.id);
        return { text: `Provider removido: ${provider.name}` };
      }

      const draftArgs = action === 'add' || action === 'novo' ? args.slice(1) : args;
      const [name, baseUrl, apiKey, rawType] = draftArgs;
      if (!name || !baseUrl || !apiKey) {
        return {
          text: 'Uso: /provider add <nome> <baseUrl> <apiKey> [openai|anthropic]',
          error: true,
        };
      }
      const type: CustomProviderType = rawType?.toLowerCase() === 'anthropic' ? 'anthropic' : 'openai';
      const validation = await validateCustomProvider({ name, baseUrl, type, apiKey });
      if (!validation.ok) {
        return {
          text: `Falha ao validar provider: ${validation.error ?? 'erro desconhecido'}`,
          error: true,
        };
      }
      const saved = saveCustomProvider(
        { name, baseUrl, type, apiKey },
        { baseUrl: validation.baseUrl, models: validation.models },
      );
      syncCustomProviderRegistry();
      return {
        text:
          `Provider salvo: ${saved.name} (${saved.id})\n` +
          `${saved.models.length} modelos · ${customProviderTypeLabel(saved.type)} · ${providerHost(saved.baseUrl)}`,
      };
    }

    if (command === '/combo') {
      const sub = restTokens[0]?.toLowerCase() ?? '';
      if (!sub) {
        const on = !controller.isComboActive();
        controller.setComboEnabled(on);
        return { text: controller.getComboDescription?.() ?? `Combo: ${on ? 'ligado' : 'desligado'}` };
      }
      if (sub === 'on' || sub === 'off') {
        controller.setComboEnabled(sub === 'on');
        return { text: controller.getComboDescription?.() ?? `Combo: ${sub === 'on' ? 'ligado' : 'desligado'}` };
      }
      if (sub === 'status' || sub === 'show' || sub === 'lista') {
        return {
          text: [
            `Combo: ${controller.isComboActive() ? 'ligado' : 'desligado'}`,
            controller.getComboDescription(),
          ].join('\n'),
        };
      }
      if (sub === 'set' || sub === 'add') {
        const members = parseComboMembersInput(restTokens.slice(1).join(' '));
        if (members.length === 0) {
          return { text: 'Uso: /combo set modelo=peso modelo2=peso', error: true };
        }
        if (sub === 'add') {
          const current = controller.getComboConfig().members;
          controller.setComboMembers([
            ...current.filter(member => !members.some(next => next.model === member.model)),
            ...members,
          ]);
        } else {
          controller.setComboMembers(members);
        }
        return { text: controller.getComboDescription() };
      }
      return { text: 'Uso: /combo [on|off|status|set <modelo=peso ...>]', error: true };
    }

    if (command === '/orquestrator' || command === '/orchestrator' || command === '/orquestrador') {
      return {
        text: '',
        action: 'open-orchestrator',
        orchestratorTask: rest,
        orchestratorAssignments: orchestratorStore.snapshot(),
      };
    }

    if (command === '/directory' || command === '/diretorio' || command === '/diretório' || command === '/workdir') {
      const path = rest.replace(/^["']|["']$/g, '').trim();
      if (!path) {
        return { text: `Diretório: ${controller.getState().workdir}` };
      }
      const absolute = resolve(path);
      try {
        if (!statSync(absolute).isDirectory()) {
          return { text: 'O caminho não é um diretório.', error: true };
        }
      } catch {
        return { text: 'Diretório não encontrado.', error: true };
      }
      controller.setWorkdir(absolute);
      this.workdir = absolute;
      this.onWorkdirChange?.(absolute);
      return { text: `Diretório: ${absolute}` };
    }

    if (command === '/credits' || command === '/credito' || command === '/créditos') {
      const credits = controller.getState().credits;
      return {
        text: `Créditos: ${credits.percentUsed.toFixed(1)}% usado.`,
      };
    }

    if (command === '/context' || command === '/contexto') {
      if (restTokens[0]?.toLowerCase() === 'refresh' || restTokens[0]?.toLowerCase() === 'reload') {
        invalidateRepoMap();
      }
      const workdir = controller.getState().workdir;
      const files = buildRepoMap(workdir, 150);
      const map = renderRepoMap(files, 6000);
      return {
        text: map
          ? `Contexto (${workdir}) — ${files.length} arquivos:\n${map}`
          : `Contexto (${workdir}) — repo map vazio.`,
      };
    }

    if (command === '/memory' || command === '/memoria' || command === '/memória') {
      const workdir = controller.getState().workdir;
      const sub = restTokens[0]?.toLowerCase() ?? '';
      const path = memoryPath(workdir);
      if (sub === 'path' || sub === 'caminho') return { text: path };
      if (sub === 'add' || sub === 'adicionar') {
        const content = restTokens.slice(1).join(' ').trim();
        if (!content) return { text: 'Uso: /memory add <texto>', error: true };
        const saved = appendMemory(workdir, 'Decisões', content);
        return { text: saved ? `Memória atualizada: ${path}` : 'Entrada idêntica ignorada.' };
      }
      return { text: 'Abrindo memória aprendida...', action: 'open-memory' };
    }

    if (command === '/remember' || command === '/learn' || command === '/lembrar') {
      const content = restTokens.join(' ').trim();
      if (!content) return { text: 'Uso: /remember <regra>', error: true };
      this.memoryStore?.upsertGlobalRule(content);
      return { text: 'Regra guardada na memória.' };
    }

    return {
      text: `Comando desconhecido: ${rawCommand}. Use Ctrl+U para ver os comandos.`,
      error: true,
    };
  }

  dispose(): void {
    this.cancel();
    void closeBrowser().catch(() => undefined);
    this.controller = null;
    try {
      closeGlobalSession();
    } catch {
      // já encerrado
    }
  }

  private emitSnapshot(state?: RouterState): void {
    this.emit({ type: 'snapshot', snapshot: this.snapshot(state) });
  }
}

