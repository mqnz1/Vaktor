// =============================================================
// Loop do agente: modelo -> tool calls -> resultados -> repete.
// Verificação e Best-of-N acontecem apenas quando não há tool calls.
// =============================================================
import type { AllowedCommand, ChatMessage } from '../types/index.js';
import type {
  AgentEvent,
  AgentOptions,
  AgentResult,
  ToolTrace,
  TurnFileSnapshotEntry,
  VerifyResult,
} from './types.js';
import type { ToolContext, ToolSpec } from '../tools/types.js';
import { executeTool, isToolAllowed, TOOLS } from '../tools/index.js';
import { DEFAULT_ALLOWED_COMMANDS } from '../tools/allowlist.js';
import { filterToolsByPermissions, normalizeToolPermissions } from '../tools/permissions.js';
import { classifyAgentError } from './errors.js';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import {
  formatDuplicateWarning,
  formatProtocolError,
  formatToolResult,
  parseToolCalls,
} from './protocol.js';
import { buildAgentSystemPrompt, ensurePromptTemplatesLoaded, MAX_AGENT_SYSTEM_CHARS } from './prompt.js';
import { isCasualPrompt } from '../router/cache.js';
import { isStandaloneRequest, isStandaloneScanTool } from './standalone.js';
import { estimateComplexity } from '../thinking/index.js';
import { buildRepoMap, invalidateRepoMap, renderRepoMap, selectContext } from '../context/index.js';
import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  TOOL_OUTPUT_PRUNE_THRESHOLD,
  buildExplicitUserFacts,
  estimateMessageTokens,
  estimatePayloadTokens,
} from '../context/compactor.js';
import { loadProjectInstructions } from '../memory/index.js';
import { loadResources } from '../resources/index.js';
import { loadSecurityProfile } from '../security/index.js';
import { buildMcpContext, runMcpCall } from '../mcp/bridge.js';
import { logSession } from '../dataset/index.js';
import {
  describeVerification,
  detectVerification,
  formatVerifyFeedback,
  parseVerificationErrors,
  runVerification,
  verificationSignature,
} from './verify.js';
import { runBestOfN } from './bestofn.js';
import {
  buildCriticMessages,
  buildPlannerMessages,
  classifyCognition,
  createWorkingMemory,
  fallbackPlan,
  formatCriticFeedback,
  parseCriticResponse,
  parsePlan,
  recordMemory,
  renderCognitiveContext,
  syncMemoryStep,
} from './cognition.js';
import type { CognitivePlan, WorkingMemory } from './cognition-types.js';
import { sanitizeMarkdownText } from '../text/sanitize.js';
import { readStatusTags, stripStatusTags } from '../text/status.js';
import { isChatTool, withAgentTools } from './tools/index.js';
import {
  formatCodeQualityFeedback,
  validateCodeText,
  validateWorkspaceFiles,
  type CodeIssue,
} from './code-quality.js';

function cloneAllowed(commands: readonly AllowedCommand[]): AllowedCommand[] {
  return commands.map(command => ({ label: command.label, bin: command.bin, args: [...command.args] }));
}

function casualUserFacts(pinnedUserFacts: string | undefined): string {
  if (!pinnedUserFacts) return '';
  return pinnedUserFacts
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.startsWith('- ') || line.startsWith('* '))
    .slice(0, 8)
    .join(' ')
    .slice(0, 600);
}

function buildCasualSystemPrompt(pinnedUserFacts: string | undefined): string {
  const today = new Date().toLocaleDateString('pt-BR');
  const facts = casualUserFacts(pinnedUserFacts);
  return [
    'Você é o Vaktor, assistente de desktop.',
    `Data atual: ${today}.`,
    'Responda no idioma do usuário, de forma natural, direta e leve.',
    'Não use ferramentas, não cite workspace e não use tom de auditoria em conversa comum.',
    ...(facts ? [`Fatos do usuário: ${facts}`] : []),
  ].join(' ');
}

function normalizeHistory(history: ChatMessage[]): ChatMessage[] {
  return history
    .filter(message => message.role !== 'system')
    .map(message => ({
      role: message.role === 'tool' ? 'user' : message.role,
      content: message.content,
      timestamp: message.timestamp,
      ...(message.tokenCount !== undefined ? { tokenCount: message.tokenCount } : {}),
      ...(message.reasoning !== undefined ? { reasoning: message.reasoning } : {}),
    }));
}

const COMPACTION_SUMMARY_PREFIXES = [
  '## Resumo da sessão',
  '## Contexto compactado automaticamente',
];

function extractCompactionSummary(history: ChatMessage[]): string | undefined {
  let found: string | undefined;
  for (const message of history) {
    if (message.role !== 'system') continue;
    const text = message.content.trimStart();
    if (COMPACTION_SUMMARY_PREFIXES.some(prefix => text.startsWith(prefix))) {
      found = message.content;
    }
  }
  return found;
}

function oneLine(text: string, maxChars: number): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, maxChars);
}

function sessionObjective(messages: readonly ChatMessage[], fallback: string): string {
  const firstUser = messages.find(
    message => message.role === 'user' && !message.content.startsWith('## TOOL RESULT'),
  );
  return oneLine(firstUser?.content ?? fallback, 1200);
}

function userConstraints(messages: readonly ChatMessage[]): string[] {
  const noted: string[] = [];
  for (const message of messages) {
    if (message.role !== 'user' || message.content.startsWith('## TOOL RESULT')) continue;
    const line = oneLine(message.content, 300);
    if (/não|nunca|sempre|sem |preciso|deve|limite|proibid/i.test(line)) noted.push(line);
  }
  return noted.slice(-3);
}

function compactToolResult(content: string): string {
  const lines = content.split(/\r?\n/);
  const header = lines[0] ?? '## TOOL RESULT';
  const name = /^## TOOL RESULT \(([^)]+)\)/.exec(header)?.[1] ?? 'ferramenta';
  const target = lines.find(line => line.startsWith('target: '))?.slice(8).trim();
  const label = target ? `${name} (${target})` : name;
  return `${header}\n[Saída anterior de ${label} omitida para economizar contexto — releia se necessário]`;
}

function trimToolHistoryInternal(messages: ChatMessage[], contextWindowTokens: number): boolean {
  let totalTokens = estimatePayloadTokens(messages);
  const pruneLimitTokens = contextWindowTokens * TOOL_OUTPUT_PRUNE_THRESHOLD;
  if (totalTokens <= pruneLimitTokens) return false;

  const userTurnIndexes = messages
    .map((message, index) => ({ message, index }))
    .filter(item => item.message.role === 'user' && !item.message.content.startsWith('## TOOL RESULT'))
    .map(item => item.index);
  const recentTurnStart = userTurnIndexes.length > 3 ? userTurnIndexes[userTurnIndexes.length - 3] ?? 0 : 0;
  if (recentTurnStart === 0) return false;

  let changed = false;
  for (let index = 0; index < recentTurnStart && totalTokens > pruneLimitTokens; index++) {
    const message = messages[index];
    if (!message || !message.content.startsWith('## TOOL RESULT')) continue;
    if (message.content.length <= 1200) continue;
    const replacement = compactToolResult(message.content);
    if (replacement.length >= message.content.length) continue;
    totalTokens -= estimateMessageTokens(message) - estimateMessageTokens({ ...message, content: replacement });
    messages[index] = { ...message, content: replacement };
    changed = true;
  }
  return changed;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      output[key] = canonical((value as Record<string, unknown>)[key]);
    }
    return output;
  }
  return value;
}

/** Detecta repetição idêntica mesmo quando o modelo muda a ordem das chaves. */
function duplicateKey(name: string, args: Record<string, unknown>): string {
  try {
    return `${name}:${JSON.stringify(canonical(args))}`;
  } catch {
    return `${name}:${String(args)}`;
  }
}

const MODIFYING_TOOLS = new Set(['write_file', 'edit_file', 'apply_patch', 'delete_file']);
const FILE_PATH_RE = /(?<![\w/\\])([A-Za-z0-9_.-]+(?:[\\/][A-Za-z0-9_.-]+)*\.(?:ts|tsx|js|jsx|mjs|cjs|py|html|css|json|md|yml|yaml|sql|sh|ps1|bat|cmd|toml|xml|txt|png|svg))/g;

function recentFileTargets(messages: readonly ChatMessage[], workdir: string): string[] {
  const root = resolve(workdir);
  const files: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string): void => {
    const rel = candidate.replace(/\\/g, '/').replace(/^\.\//, '').trim();
    if (!rel || rel.includes('..') || /^[A-Za-z]:/.test(rel) || rel.startsWith('/')) return;
    const target = resolve(root, rel);
    if (target !== root && !target.startsWith(`${root}${sep}`)) return;
    const key = rel.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    files.push(rel);
  };
  for (let index = messages.length - 1; index >= 0 && files.length < 6; index -= 1) {
    const message = messages[index];
    if (!message) continue;
    if (message.content.startsWith('## TOOL RESULT')) {
      if (!/^## TOOL RESULT \((write_file|edit_file|apply_patch|delete_file)\)/.test(message.content)) continue;
      const target = /^target:\s*(.+)$/m.exec(message.content)?.[1]?.trim();
      if (target) add(target);
      continue;
    }
    for (const line of message.content.split(/\r?\n/)) {
      if (!/(criado|alterad[oa]|editad[oa]|target:|arquivos?\s+criados)/i.test(line)) continue;
      for (const match of line.matchAll(FILE_PATH_RE)) add(match[1] ?? '');
    }
  }
  return files;
}

function isPromiseOnlyTurn(text: string): boolean {
  const clean = stripStatusTags(text).trim();
  if (!clean || clean.length > 3000 || /^(\*\*\*\s*Begin Patch|diff --git)/m.test(clean)) return false;
  const pt = /(?:^|[\s.,;:!?])(?:vou|agora\s+vou|j[áa]\s+vou|em\s+seguida\s+vou|vamos|prestes\s+a)\s+(?:verificar|ler|checar|conferir|inspecionar|adicionar|criar|editar|alterar|atualizar|corrigir|ajustar|aplicar|escrever|gravar|salvar|remover|refatorar|implementar|executar|rodar|testar|validar|revisar)\b/i;
  const en = /\b(?:now\s+I(?:'ll|\s+will)|I(?:'ll|\s+will)\s+now|I(?:'m|\s+am)\s+going\s+to|let\s+me)\s+(?:check|read|inspect|add|create|edit|update|fix|apply|write|save|remove|refactor|implement|run|test|verify|review)\b/i;
  return pt.test(clean) || en.test(clean);
}

function collectModifiedFiles(traces: readonly ToolTrace[]): string[] {
  const files = new Set<string>();
  for (const trace of traces) {
    if (!trace.ok) continue;
    if (!MODIFYING_TOOLS.has(trace.name)) continue;
    const rawPath = trace.args['path'] ?? trace.args['file_path'] ?? trace.args['filePath'];
    const path = typeof rawPath === 'string' ? rawPath : undefined;
    if (typeof path === 'string' && path.trim()) files.add(path.trim().replace(/\\/g, '/'));
  }
  return [...files];
}

function collectCommands(traces: readonly ToolTrace[]): string[] {
  const commands: string[] = [];
  for (const trace of traces) {
    if (trace.name !== 'run_command') continue;
    const label = trace.args['label'];
    if (typeof label === 'string' && label.trim()) commands.push(label.trim());
  }
  return commands;
}

function captureWorkspaceDiff(workdir: string): string {
  try {
    const status = spawnSync('git', ['status', '--porcelain'], {
      cwd: workdir,
      encoding: 'utf8',
      timeout: 4000,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    });
    if (status.status !== 0) return '';
    const diff = spawnSync('git', ['diff', '--no-color'], {
      cwd: workdir,
      encoding: 'utf8',
      timeout: 8000,
      maxBuffer: 512 * 1024,
      windowsHide: true,
    });
    if (diff.status !== 0 || typeof diff.stdout !== 'string') return '';
    return diff.stdout.trim().slice(0, 20_000);
  } catch {
    return '';
  }
}

export async function runAgent(
  input: string,
  history: ChatMessage[],
  complete: (messages: ChatMessage[], options?: import('../types/index.js').CompleteOptions) => Promise<import('../types/index.js').RouterResponse>,
  options: AgentOptions,
): Promise<AgentResult> {
  const workdir = options.workdir;
  // 0 (ou inválido) = sem limite: execução contínua até concluir a tarefa,
  // travar em chamadas repetidas sem progresso ou o usuário cancelar.
  // O Modo Code não recebe tetos por turno; outros chamadores podem definir
  // limites explícitos, por exemplo os workers do orquestrador.
  const rawMaxIterations = Math.floor(options.maxIterations);
  const maxIterations = options.codeMode === true
    ? 0
    : Number.isFinite(rawMaxIterations) && rawMaxIterations > 0 ? rawMaxIterations : 0;
  const rawMaxToolCalls = Math.floor(options.maxToolCalls);
  const maxToolCalls = options.codeMode === true
    ? 0
    : Number.isFinite(rawMaxToolCalls) && rawMaxToolCalls > 0 ? rawMaxToolCalls : 0;
  const emit = (event: AgentEvent): void => options.onEvent(event);
  const chatMode = options.chatMode === true && options.codeMode !== true;
  const standaloneMode = !chatMode && isStandaloneRequest(input);
  // Saudação/pergunta casual: payload enxuto (prompt mínimo, sem catálogo de
  // tools, repo map, memória ou MCP) e max_tokens pequeno para não
  // disparar pré-reserva de créditos.
  const casualLean = isCasualPrompt(input);
  const permissions = normalizeToolPermissions(options.permissions);
  const extraTools = options.extraTools ?? [];
  const dynamicMcpTools: ToolSpec[] = [];
  if (!casualLean && !chatMode && !standaloneMode && options.mcpEnabled && options.mcpClient) {
    const safePart = (value: string): string => value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48) || 'tool';
    for (const server of options.mcpClient.getEnabledServerNames()) {
      try {
        const discovered = await options.mcpClient.listTools(server);
        for (const tool of discovered) {
          const name = `mcp__${safePart(server)}__${safePart(tool.name)}`.slice(0, 64);
          if (TOOLS.some(item => item.name === name) || dynamicMcpTools.some(item => item.name === name)) continue;
          dynamicMcpTools.push({
            name,
            description: `MCP ${server}.${tool.name}: ${(tool.description ?? 'Ferramenta MCP').slice(0, 300)}`,
            parameters: Object.fromEntries(Object.keys((tool.inputSchema.properties as Record<string, unknown> | undefined) ?? {}).slice(0, 32).map(key => [key, 'parâmetro MCP'])),
            destructive: false,
            run: async (args, ctx) => runMcpCall({ server, tool: tool.name, args }, ctx),
          });
        }
      } catch { /* ferramenta MCP indisponível não interrompe o turno */ }
    }
  }
  const baseToolset: readonly ToolSpec[] = withAgentTools(
    extraTools.length + dynamicMcpTools.length > 0 ? [...TOOLS, ...extraTools, ...dynamicMcpTools] : TOOLS,
  );
  const permissionToolset = filterToolsByPermissions(baseToolset, permissions);
  const toolset = standaloneMode
    ? permissionToolset.filter(tool => !isStandaloneScanTool(tool.name))
    : permissionToolset;
  const permissionFiltered = permissionToolset.length !== baseToolset.length;
  const allowedTools = chatMode
    ? (options.allowedTools ?? [])
        .filter(isChatTool)
        .filter(name => toolset.some(tool => tool.name === name))
    : options.allowedTools !== undefined
      ? options.allowedTools.filter(name => toolset.some(tool => tool.name === name))
      : permissionFiltered
        ? toolset.map(tool => tool.name)
        : undefined;

  const contextFiles = !casualLean && !chatMode && !standaloneMode && options.context?.inject ? buildRepoMap(workdir, 150) : [];
  const contextBudget = Math.max(1000, options.context?.maxChars ?? 8000);
  const selectedMap = !casualLean && !chatMode && !standaloneMode && options.context?.inject
    ? (selectContext(input, contextFiles, contextBudget) || renderRepoMap(contextFiles, contextBudget))
    : '';
  const memory = casualLean || chatMode || standaloneMode
    ? ''
    : loadProjectInstructions(
        workdir,
        Math.min(2600, contextBudget),
        options.memoryFile ?? 'VAKTOR.md',
      );
  const resources = casualLean || chatMode || standaloneMode || options.resourcesEnabled === false
    ? ''
    : loadResources(
        workdir,
        Math.min(2200, contextBudget),
        options.resourcesFile ?? 'RESOURCES.md',
      );
  const security = !casualLean && !chatMode && !standaloneMode && options.securityEnabled
    ? loadSecurityProfile(workdir, Math.min(2500, contextBudget), options.securityFile ?? 'SECURITY.md')
    : '';
  // Cliente MCP injetado pela sessão (o loop nunca cria o próprio).
  const mcpClient = !casualLean && !chatMode && !standaloneMode && options.mcpEnabled ? options.mcpClient : undefined;

  // Catálogo dinâmico das tools MCP (descoberta automática via tools/list).
  // Vai como mensagem system dedicada, fora do teto do system prompt.
  let mcpContext = '';
  if (mcpClient) {
    try {
      mcpContext = await buildMcpContext(mcpClient, { workdir, maxToolsPerServer: 15 });
    } catch {
      mcpContext = ''; // catálogo indisponível não derruba a execução
    }
  }

  await ensurePromptTemplatesLoaded();
  const pinnedFacts = options.pinnedUserFacts ?? buildExplicitUserFacts([
    ...history,
    { role: 'user', content: input },
  ]);
  const systemPromptBase = casualLean
    ? buildCasualSystemPrompt(pinnedFacts)
    : buildAgentSystemPrompt({
        workdir,
        ...(options.model ? { model: options.model } : {}),
        ...(options.provider ? { provider: options.provider } : {}),
        codeMode: options.codeMode === true,
        chatMode,
        permissions,
        ...(selectedMap ? { repoMap: selectedMap } : {}),
        ...(memory ? { memory } : {}),
        ...(resources ? { resources } : {}),
        ...(security ? { security } : {}),
        ...(options.systemPrompt ? { basePrompt: options.systemPrompt } : {}),
        pinnedUserFacts: pinnedFacts,
        ...(allowedTools !== undefined ? { allowedTools } : {}),
        ...(extraTools.length > 0 ? { extraTools } : {}),
        tools: toolset,
        ...(!options.codeMode && (security || resources)
          ? {
              maxChars:
                MAX_AGENT_SYSTEM_CHARS +
                (security ? security.length + 256 : 0) +
                (resources ? resources.length + 256 : 0),
            }
          : {}),
        maxIterations,
        maxToolCalls,
      });
  const standaloneDirective = standaloneMode
    ? '\n\n## Pedido autocontido\nResponda diretamente com o conteúdo pedido, sem listar, varrer, buscar ou inspecionar o workspace. Não abra ferramentas de exploração do projeto; se precisar gerar um arquivo, entregue-o completo e em um único passo.'
    : '';
  const systemPrompt = `${systemPromptBase}${standaloneDirective}`;

  const allPermissions = permissions.scope === 'all';
  const toolContext: ToolContext = {
    workdir,
    allowWrite: allPermissions ? true : options.allowWrite && permissions.files,
    autoApprove: allPermissions ? true : options.autoApprove,
    maxFileBytes: Math.max(1024, options.maxFileBytes ?? 204800),
    maxOutputChars: Math.max(1000, options.maxOutputChars ?? 20000),
    commandTimeoutMs: Math.max(5000, options.commandTimeoutMs ?? 120000),
    allowedCommands: cloneAllowed(options.allowedCommands ?? DEFAULT_ALLOWED_COMMANDS),
    allowNetwork: allPermissions
      ? true
      : (options.allowNetwork ?? false) && (permissions.network || permissions.web),
    allowInstall: allPermissions ? true : (options.allowInstall ?? false),
    allowGitWrite: allPermissions ? true : (options.allowGitWrite ?? false),
    allowedDomains: options.allowedDomains ?? [],
    permissions,
    activeModel: options.model ?? '',
    readPaths: new Set<string>(),
    ...(mcpClient ? { mcpClient } : {}),
    ...(options.onConfirm ? { confirmAction: options.onConfirm } : {}),
    ...(options.terminalExec ? { terminalExec: options.terminalExec } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.toolTimeoutMs !== undefined ? { toolTimeoutMs: options.toolTimeoutMs } : {}),
  };

  const sessionStateIndex = casualLean || standaloneMode ? -1 : 1;
  const compactionSummary = casualLean || standaloneMode ? undefined : extractCompactionSummary(history);
  const initialObjective = sessionObjective(history, input);
  const initialTargets = casualLean || standaloneMode ? [] : recentFileTargets(history, workdir);
  const initialFilesLabel = initialTargets.length > 0 ? initialTargets.join(', ') : '(nenhum ainda)';
  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt, timestamp: Date.now() },
    ...(!casualLean && !standaloneMode
      ? [{
          role: 'system',
          content: chatMode
            ? `[sistema] Foco ativo da sessão\nObjetivo principal: ${initialObjective}\nArquivos criados/alterados nesta execução: ${initialFilesLabel}`
            : `[sistema] Workspace ativo: ${workdir}\nObjetivo principal: ${initialObjective}\nArquivos criados/alterados nesta execução: ${initialFilesLabel}`,
          timestamp: Date.now(),
        } satisfies ChatMessage]
      : []),
    ...(compactionSummary
      ? [{ role: 'system', content: compactionSummary, timestamp: Date.now() } satisfies ChatMessage]
      : []),
    ...normalizeHistory(history),
    ...(mcpContext ? [{ role: 'system', content: mcpContext, timestamp: Date.now() } satisfies ChatMessage] : []),
    {
      role: 'user',
      content: input,
      timestamp: Date.now(),
      ...(options.images && options.images.length > 0 ? { images: options.images } : {}),
    },
  ];

  let iterations = 0;
  let toolCalls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let lastModel = '';
  let lastText = '';
  let verifyRan = false;
  let verifyOk = true;
  let verifyAttempts = 0;
  let verifyCommand: string | undefined;
  let lastVerifySignature = '';
  const traces: ToolTrace[] = [];
  const turnSnapshot = new Map<string, TurnFileSnapshotEntry>();
  let turnSnapshotBytes = 0;
  const captureTurnSnapshot = (call: { name: string; args: Record<string, unknown> }): void => {
    if (!MODIFYING_TOOLS.has(call.name)) return;
    const raw = call.args['path'] ?? call.args['file_path'] ?? call.args['filePath'];
    if (typeof raw !== 'string' || !raw.trim()) return;
    const root = resolve(workdir);
    const target = resolve(root, raw);
    if (target !== root && !target.startsWith(`${root}${sep}`)) return;
    const rel = target.slice(root.length + 1).replace(/\\/g, '/');
    if (!rel || turnSnapshot.has(rel)) return;
    if (!existsSync(target)) {
      turnSnapshot.set(rel, { path: rel, existed: false });
      return;
    }
    try {
      const info = statSync(target);
      if (!info.isFile() || info.size > 512 * 1024 || turnSnapshotBytes + info.size > 2 * 1024 * 1024) return;
      const content = readFileSync(target, 'utf8');
      turnSnapshotBytes += info.size;
      turnSnapshot.set(rel, { path: rel, existed: true, content });
    } catch {
      // Snapshot indisponível para este caminho não bloqueia a escrita.
    }
  };
  let seenCalls = new Set<string>();
  let lastDuplicateKey: string | null = null;
  let duplicateStreak = 0;
  let autoContinueAttempts = 0;
  let qualityAttempts = 0;
  let qualityTraceCursor = 0;

  const shouldAutoContinueCodeTurn = (text: string): boolean => {
    if (options.codeMode !== true || autoContinueAttempts >= 2) {
      return false;
    }
    const asksConfirmation = /\b(posso\s+(continuar|prosseguir|aplicar|editar|seguir)|deseja\s+que\s+eu\s+(continue|prossiga|aplique|edite|ajuste)|quer\s+que\s+eu\s+(continue|prossiga|aplique|edite)|aguardo\s+sua\s+confirma|confirma\s+se\s+posso)\b/i;
    const delegatesManual = /\b(abra\s+o\s+arquivo|edite\s+manualmente|restaure\s+manualmente|aplique\s+manualmente|fa[çc]a\s+(isso|a\s+altera[çc][ãa]o|a\s+edi[çc][ãa]o)\s+manualmente|cole\s+o\s+c[óo]digo|cole\s+o\s+arquivo|por\s+conta\s+pr[óo]pria)\b/i;
    return asksConfirmation.test(text) || delegatesManual.test(text) || isPromiseOnlyTurn(text);
  };

  const usage = (): { inputTokens: number; outputTokens: number; costUsd: number } => ({
    inputTokens,
    outputTokens,
    costUsd,
  });

  const finish = (text: string, errorMessage?: string): AgentResult => {
    if (errorMessage) emit({ type: 'error', message: errorMessage });
    const safeText = sanitizeMarkdownText(text);
    const modifiedFiles = collectModifiedFiles(traces);
    const commands = collectCommands(traces);
    const diff = options.captureDiff === false || standaloneMode ? undefined : captureWorkspaceDiff(workdir);
    const result: AgentResult = {
      text: safeText,
      ok: errorMessage === undefined,
      ...(errorMessage ? { error: errorMessage } : {}),
      iterations,
      toolCalls,
      verify: {
        ran: verifyRan,
        ok: verifyOk,
        attempts: verifyAttempts,
        ...(verifyCommand ? { command: verifyCommand } : {}),
      },
      usage: usage(),
      tools: [...traces],
      model: lastModel || options.model || '',
      ...(options.provider ? { provider: options.provider } : {}),
      modifiedFiles,
      ...(turnSnapshot.size > 0 ? { turnSnapshot: [...turnSnapshot.values()] } : {}),
      commands,
      ...(diff ? { diff } : {}),
    };

    if (options.dataset?.enabled) {
      logSession({
        model: lastModel || 'agent',
        input,
        output: safeText,
        tools: traces.map(trace => ({ name: trace.name, args: trace.args, ok: trace.ok })),
        verify: result.verify,
      }, workdir, true);
    }

    emit({ type: 'done', text: safeText, iterations, toolCalls });
    return result;
  };

  const accumulate = (response: { inputTokens: number; outputTokens: number; estimatedCostUsd: number }): void => {
    inputTokens += response.inputTokens;
    outputTokens += response.outputTokens;
    costUsd += response.estimatedCostUsd;
  };

  const cognitiveRoute = classifyCognition(input, options.cognition ?? 'auto');
  const cognitiveEnabled = cognitiveRoute === 'deep' && !standaloneMode;
  if (!cognitiveEnabled) {
    emit({
      type: 'cognition',
      phase: 'classify',
      route: 'fast',
      detail: standaloneMode
        ? 'Pedido autocontido; respondendo sem pipeline profundo nem varredura do workspace.'
        : 'Pergunta direta; respondendo sem pipeline profundo.',
    });
  }
  let cognitivePlan: CognitivePlan | undefined;
  let workingMemory: WorkingMemory | undefined;
  let cognitiveMessageIndex = -1;
  let criticRevisions = 0;

  const memorySnapshot = (memory: WorkingMemory): WorkingMemory => ({
    ...memory,
    facts: [...memory.facts],
    actions: [...memory.actions],
  });

  const abortError = (): Error => {
    const error = new Error('Aborted');
    error.name = 'AbortError';
    return error;
  };
  const assertNotAborted = (): void => {
    if (options.signal?.aborted) throw abortError();
  };

  const refreshSessionState = (): void => {
    if (sessionStateIndex < 0) return;
    const files = [...new Set([...collectModifiedFiles(traces), ...recentFileTargets(history, workdir)])];
    const objective = sessionObjective(messages, input);
    const constraints = userConstraints(messages);
    const lines = [
      `[sistema] ${chatMode ? 'Foco ativo da sessão' : 'Estado vivo da sessão'}`,
      `Objetivo principal: ${objective || '(conversa em andamento)'}`,
    ];
    if (constraints.length > 0) {
      lines.push(`Restrições/decisões recentes do usuário: ${constraints.join('; ')}`);
    }
    lines.push(
      `Arquivos criados/alterados nesta execução: ${files.length > 0 ? files.join(', ') : '(nenhum ainda)'}`,
    );
    if (files.length > 0 && !chatMode) {
      lines.push(`Arquivo(s) alvo provável(is) da conversa: ${files.join(', ')}. Releia com read_file antes de editar.`);
    }
    if (chatMode) {
      lines.push(
        'Mantenha o tema, o objetivo e o histórico recente estruturado; não peça ao usuário para colar arquivos nem rodar comandos.',
      );
    } else {
      lines.push(`Workspace ativo: ${workdir}`);
      if (!standaloneMode) {
        try {
          const map = renderRepoMap(buildRepoMap(workdir, 150), 2500);
          if (map) lines.push(`Mapa atual de arquivos (atualizado):\n${map}`);
        } catch {
          // Mapa indisponível não derruba a execução; as tools releem o disco.
        }
      }
      lines.push(
        'Antes de afirmar o que existe ou não existe no disco, releia o workspace real com read_file/search_code/list_files.',
        'Mesmo após falhas de ferramenta ou encerramento de um lote de etapas, continue a partir do estado real no disco via read_file/edit_file/write_file, sem delegar leitura, restauração ou edição ao usuário.',
      );
    }
    messages[sessionStateIndex] = {
      role: 'system',
      content: lines.join('\n'),
      timestamp: Date.now(),
    };
  };

  const compactHistory = (): void => {
    const changed = trimToolHistoryInternal(
      messages,
      Math.max(1000, options.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS),
    );
    if (!changed || !cognitiveEnabled) return;
    emit({
      type: 'cognition',
      phase: 'compact',
      route: 'deep',
      detail: 'Contexto antigo compactado; erros, diffs e caminhos preservados.',
      ...(workingMemory ? { memory: memorySnapshot(workingMemory) } : {}),
    });
  };

  const collectQualityIssues = (finalText?: string): CodeIssue[] => {
    const files = collectModifiedFiles(traces);
    const issues = files.length > 0 ? validateWorkspaceFiles(workdir, files) : [];
    if (finalText) issues.push(...validateCodeText(finalText));
    return issues.slice(0, 20);
  };

  const requestQualityRepair = (issues: readonly CodeIssue[]): boolean => {
    if (issues.length === 0 || qualityAttempts >= 2) return false;
    qualityAttempts += 1;
    emit({
      type: 'cognition',
      phase: 'review',
      route: cognitiveEnabled ? 'deep' : 'fast',
      detail: `Revisão automática de código: ${issues.length} problema(s); corrigindo antes de concluir.`,
    });
    messages.push({
      role: 'user',
      content: formatCodeQualityFeedback(issues),
      timestamp: Date.now(),
    });
    compactHistory();
    return true;
  };

  const cognitiveComplete = async (
    plannerMessages: ChatMessage[],
    maxTokens: number,
  ): Promise<string> => {
    const response = await complete(plannerMessages, {
      bypassCache: true,
      thinking: false,
      temperature: 0.1,
      maxTokens,
      ...(options.model ? { model: options.model } : {}),
      ...(options.provider ? { provider: options.provider } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    accumulate(response);
    return response.text;
  };

  if (cognitiveEnabled) {
    let planSource = 'model';
    let planText = '';
    try {
      planText = await cognitiveComplete(
        buildPlannerMessages(input, selectedMap || undefined, workdir),
        1800,
      );
    } catch (error) {
      if (options.signal?.aborted) throw error;
      planSource = 'fallback';
      emit({
        type: 'cognition',
        phase: 'plan',
        route: 'deep',
        detail: `Planejador indisponível; usando contingência. ${error instanceof Error ? error.message : String(error)}`,
      });
    }

    const parsedPlan = planText ? parsePlan(planText) : undefined;
    cognitivePlan = parsedPlan ?? fallbackPlan(input);
    if (!parsedPlan) planSource = 'fallback';
    workingMemory = createWorkingMemory(cognitivePlan);
    syncMemoryStep(workingMemory, cognitivePlan, 1);
    messages.splice(messages.length - 1, 0, {
      role: 'system',
      content: renderCognitiveContext(cognitivePlan, workingMemory, 'deep'),
      timestamp: Date.now(),
    });
    cognitiveMessageIndex = messages.length - 2;
    emit({
      type: 'cognition',
      phase: 'plan',
      route: 'deep',
      detail: planSource === 'model' ? 'Plano criado.' : 'Plano de contingência criado.',
      plan: cognitivePlan,
      memory: memorySnapshot(workingMemory),
    });
  }

  for (let iteration = 1; maxIterations <= 0 || iteration <= maxIterations; iteration++) {
    assertNotAborted();

    if (options.isOverBudget?.()) {
      return finish(lastText, 'Orçamento de créditos esgotado; execução do agente interrompida.');
    }

    // Na última iteração (somente com teto finito), força um fechamento.
    if (maxIterations > 0 && iteration === maxIterations && iteration > 1) {
      messages.push({
        role: 'user',
        content:
          '[sistema] Última iteração disponível: finalize agora com a melhor resposta, ' +
          'sem novas tool calls. Se algo falhou, explique o que falta.',
        timestamp: Date.now(),
      });
    }

    if (cognitiveEnabled && cognitivePlan && workingMemory) {
      syncMemoryStep(workingMemory, cognitivePlan, iteration);
      if (cognitiveMessageIndex >= 0 && messages[cognitiveMessageIndex]) {
        messages[cognitiveMessageIndex] = {
          ...messages[cognitiveMessageIndex]!,
          content: renderCognitiveContext(cognitivePlan, workingMemory, 'deep'),
        };
      }
      emit({
        type: 'cognition',
        phase: 'execute',
        route: 'deep',
        detail: workingMemory.nextStep,
        memory: memorySnapshot(workingMemory),
      });
    }

    let statusBuffer = '';
    let statusCount = 0;
    const tokenSink = options.onToken;
    const onToken = tokenSink
      ? (chunk: string): void => {
          statusBuffer += chunk;
          const view = readStatusTags(statusBuffer);
          for (let index = statusCount; index < view.statuses.length; index += 1) {
            const text = view.statuses[index];
            if (text) emit({ type: 'status', text });
          }
          statusCount = view.statuses.length;
          tokenSink(chunk);
        }
      : undefined;

    refreshSessionState();
    emit({ type: 'status', text: 'Pensando' });

    let response;
    try {
      response = await complete(messages, {
        bypassCache: true,
        thinking: options.thinking ?? false,
        temperature: options.temperature ?? 0.2,
        ...((casualLean || options.maxTokens !== undefined)
          ? { maxTokens: casualLean ? Math.min(options.maxTokens ?? 256, 256) : options.maxTokens! }
          : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.provider ? { provider: options.provider } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(onToken ? { onToken } : {}),
        ...(options.onReasoningToken ? { onReasoningToken: options.onReasoningToken } : {}),
        onKeyRotation: event => emit({
          type: 'status',
          text: `Testando chave ${event.position}/${event.total} (${event.provider})`,
        }),
      });
    } catch (error) {
      throw classifyAgentError(error, options.provider);
    }

    accumulate(response);
    iterations = iteration;
    lastModel = response.model;
    const beforeAssistant = [...messages];
    const assistantText = stripStatusTags(response.text);
    messages.push({ role: 'assistant', content: assistantText, timestamp: Date.now() });

    const parsed = parseToolCalls(assistantText);
    if (parsed.errors.length > 0) {
      const message = parsed.errors.join('\n');
      emit({ type: 'error', message });
      messages.push({
        role: 'user',
        content: formatProtocolError(message),
        timestamp: Date.now(),
      });
      compactHistory();
      continue;
    }

    if (parsed.calls.length === 0) {
      emit({ type: 'status', text: 'Consolidando a resposta' });
      let finalText = (parsed.rest || assistantText).trim();
      if (!finalText) {
        finalText = response.reasoning?.trim()
          ? 'O provedor retornou apenas raciocínio (reasoning), sem conteúdo final utilizável. Tente novamente ou troque de modelo.'
          : 'O provedor retornou resposta vazia (HTTP 200 sem content). Tente novamente em instantes ou troque de modelo/provedor.';
      }

      if (shouldAutoContinueCodeTurn(finalText)) {
        autoContinueAttempts += 1;
        const targets = [...new Set([...collectModifiedFiles(traces), ...recentFileTargets(history, workdir)])].slice(0, 6);
        const firstTarget = targets[0];
        const targetHint = targets.length > 0
          ? `\nArquivo(s) alvo confirmado(s) no workspace: ${targets.join(', ')}.`
          : '';
        messages.push({
          role: 'user',
          content:
            '[sistema] A resposta anterior anunciou uma ação imediata mas não executou nenhuma ferramenta ' +
            'nem aplicou alterações no disco. Não encerre a rodada pedindo confirmação nem delegando ' +
            'abertura, edição ou restauração manual. Aja agora de forma autônoma: ' +
            `leia ${firstTarget ? `o arquivo ${firstTarget}` : 'os arquivos necessários'} com read_file ` +
            'para conferir o estado real e aplique a mudança diretamente no disco com edit_file ou ' +
            'write_file, emitindo uma chamada <tool_call> JSON válida.' + targetHint,
          timestamp: Date.now(),
        });
        compactHistory();
        continue;
      }

      if (options.codeMode === true && isPromiseOnlyTurn(finalText)) {
        return finish(
          finalText,
          'O modelo parou sem executar ferramenta nem aplicar alterações após 2 tentativas de continuação; a ação prometida não foi concluída.',
        );
      }

      // Best-of-N só para resposta final, sem tool calls, em tarefa difícil.
      let bestOfNUsed = false;
      if (
        options.bestOfN &&
        options.bestOfN.n > 1 &&
        estimateComplexity(input) === 'hard'
      ) {
        const estimated = options.estimateCost
          ? options.estimateCost(beforeAssistant) * options.bestOfN.n
          : 0;
        if (estimated <= options.bestOfN.maxCostUsd) {
          try {
            const best = await runBestOfN(beforeAssistant, complete, {
              ...options.bestOfN,
              ...(options.signal ? { signal: options.signal } : {}),
            });
            finalText = best.text;
            inputTokens += best.usage.inputTokens;
            outputTokens += best.usage.outputTokens;
            costUsd += best.usage.costUsd;
            bestOfNUsed = true;
          } catch (error) {
            emit({
              type: 'error',
              message: `Best-of-N falhou; usando a resposta original. ${error instanceof Error ? error.message : String(error)}`,
            });
          }
        }
      }

      let finalChanged = bestOfNUsed;

      // VERIFY roda ANTES do CRITIC: o revisor recebe a saída real da
      // validação em vez de afirmar que "está tudo certo" sem evidência.
      const codeChanged = traces.some(
        trace => trace.ok && MODIFYING_TOOLS.has(trace.name),
      );
      const wantVerify = !standaloneMode && (options.verify || (cognitiveEnabled && codeChanged));
      const verifyCommands = wantVerify ? detectVerification(workdir) : [];
      const shouldVerify = wantVerify
        && (options.verifyRunner !== undefined || verifyCommands.length > 0);
      let verificationSummary: string | undefined;

      if (!shouldVerify) {
        verificationSummary = wantVerify
          ? 'Nenhum comando de verificação detectado; validação crítica final aplicada.'
          : 'Verificação não exigida para esta resposta.';
      } else {
        verifyRan = true;
        if (verifyAttempts >= options.verifyMaxAttempts) {
          return finish(finalText, `Verificação excedeu ${options.verifyMaxAttempts} tentativa(s).`);
        }
        verifyAttempts += 1;

        const display = options.verifyRunner
          ? (describeVerification(verifyCommands) || 'verificação simulada')
          : describeVerification(verifyCommands);
        if (cognitiveEnabled && workingMemory) {
          emit({
            type: 'cognition',
            phase: 'verify',
            route: 'deep',
            detail: `Validando com ${display}`,
            memory: memorySnapshot(workingMemory),
          });
        }
        emit({ type: 'verify_start', command: display });

        let run: VerifyResult;
        try {
          run = options.verifyRunner
            ? await options.verifyRunner(verifyAttempts)
            : await runVerification(verifyCommands, toolContext);
        } catch (error) {
          run = {
            ran: true,
            ok: false,
            attempts: verifyAttempts,
            command: display,
            output: `erro ao executar verificação: ${error instanceof Error ? error.message : String(error)}`,
          };
        }

        verifyCommand = (run.command ?? display) || 'verificação';
        emit({ type: 'verify_end', ok: run.ok, output: run.output ?? '' });
        verificationSummary =
          `Comando: ${verifyCommand}\nResultado: ${run.ok ? 'sucesso' : 'falha'}\n` +
          `${(run.output ?? '').slice(0, 3000)}`;

        if (run.ok) {
          verifyOk = true;
        } else {
          verifyOk = false;
          const signature = verificationSignature(run);
          if (lastVerifySignature && signature === lastVerifySignature) {
            return finish(finalText, 'A verificação falhou novamente com o mesmo erro; abortando para não repetir.');
          }
          lastVerifySignature = signature;

          if (verifyAttempts >= options.verifyMaxAttempts) {
            return finish(finalText, `Verificação falhou após ${verifyAttempts} tentativa(s).`);
          }

          const errors = parseVerificationErrors(run.output ?? '');
          emit({
            type: 'repair',
            attempt: verifyAttempts,
            maxAttempts: options.verifyMaxAttempts,
            errors,
          });
          messages.push({
            role: 'user',
            content: formatVerifyFeedback(run),
            timestamp: Date.now(),
          });
          compactHistory();
          continue;
        }
      }

      if (cognitiveEnabled && cognitivePlan && workingMemory) {
        syncMemoryStep(workingMemory, cognitivePlan, cognitivePlan.atomic_steps.length + 1);
        emit({
          type: 'cognition',
          phase: 'critic',
          route: 'deep',
          detail: 'Revisão crítica adversarial em andamento.',
          plan: cognitivePlan,
          memory: memorySnapshot(workingMemory),
        });
        try {
          const criticText = await cognitiveComplete(
            buildCriticMessages(input, finalText, cognitivePlan, workingMemory, traces, verificationSummary),
            1400,
          );
          const critic = parseCriticResponse(criticText);
          if (!critic) {
            emit({
              type: 'cognition',
              phase: 'critic',
              route: 'deep',
              detail: 'Crítico retornou formato inválido; seguindo com a resposta original.',
              memory: memorySnapshot(workingMemory),
            });
          } else if (critic.verdict === 'revise') {
            const revised = critic.revisedAnswer?.trim() ?? '';
            if (revised && revised !== finalText && criticRevisions < 2) {
              finalText = revised;
              finalChanged = true;
              criticRevisions += 1;
              emit({
                type: 'cognition',
                phase: 'critic',
                route: 'deep',
                detail: `Crítica aplicada: ${critic.issues[0] ?? 'ajuste de qualidade'}`,
                memory: memorySnapshot(workingMemory),
              });
            } else if (criticRevisions < 2 && (maxIterations <= 0 || iterations < maxIterations)) {
              criticRevisions += 1;
              messages.push({
                role: 'user',
                content: formatCriticFeedback(critic),
                timestamp: Date.now(),
              });
              compactHistory();
              continue;
            } else {
              emit({
                type: 'cognition',
                phase: 'critic',
                route: 'deep',
                detail: 'Crítica pendente; mantendo a melhor resposta disponível.',
                memory: memorySnapshot(workingMemory),
              });
            }
          } else {
            emit({
              type: 'cognition',
              phase: 'critic',
              route: 'deep',
              detail: 'Crítica aprovou a resposta.',
              memory: memorySnapshot(workingMemory),
            });
          }
        } catch (error) {
          if (options.signal?.aborted) throw error;
          emit({
            type: 'cognition',
            phase: 'critic',
            route: 'deep',
            detail: `Crítico indisponível: ${error instanceof Error ? error.message : String(error)}`,
            memory: memorySnapshot(workingMemory),
          });
        }
      }

      // Revisão obrigatória antes de entregar: arquivos alterados e blocos
      // de código da resposta precisam passar pela validação determinística.
      const qualityIssues = collectQualityIssues(finalText);
      if (qualityIssues.length > 0) {
        if (requestQualityRepair(qualityIssues)) continue;
        emit({
          type: 'error',
          message: `Revisão automática de código: ${qualityIssues.length} pendência(s) após 2 tentativas.`,
        });
      }

      if (finalChanged) {
        emit({ type: 'assistant_text', text: sanitizeMarkdownText(finalText) });
      }
      lastText = finalText;
      return finish(finalText);
    }

    // Há tool calls: valida nomes antes de executar qualquer uma.
    const unknown = parsed.calls.filter(
      call => !toolset.some(tool => tool.name === call.name)
        || !isToolAllowed(call.name, allowedTools),
    );
    if (unknown.length > 0) {
      const list = unknown.map(call => call.name).join(', ');
      emit({ type: 'error', message: `Ferramenta não permitida: ${list}` });
      messages.push({
        role: 'user',
        content: formatProtocolError(`ferramenta não permitida: ${list}`),
        timestamp: Date.now(),
      });
      compactHistory();
      continue;
    }

    if (maxToolCalls > 0 && toolCalls + parsed.calls.length > maxToolCalls) {
      return finish(
        lastText,
        `Limite de ${maxToolCalls} chamadas de ferramentas atingido; execução interrompida.`,
      );
    }

    // Separa leituras (podem rodar em paralelo) de escritas e ferramentas
    // seriais (ordem no disco, confirmação ou estado compartilhado).
    const runnable: Array<{ id?: string | undefined; name: string; args: Record<string, unknown>; serial: boolean }> = [];
    const batchKeys = new Set<string>();
    let stuckTool: string | null = null;
    for (const call of parsed.calls) {
      const key = duplicateKey(call.name, call.args);
      if (seenCalls.has(key) || batchKeys.has(key)) {
        emit({ type: 'error', message: `Chamada duplicada ignorada: ${call.name}` });
        messages.push({
          role: 'user',
          content: formatDuplicateWarning(call.name),
          timestamp: Date.now(),
        });
        if (key === lastDuplicateKey) duplicateStreak += 1;
        else {
          lastDuplicateKey = key;
          duplicateStreak = 1;
        }
        if (duplicateStreak >= 3) {
          stuckTool = call.name;
          break;
        }
        continue;
      }
      batchKeys.add(key);
      lastDuplicateKey = null;
      duplicateStreak = 0;
      toolCalls += 1;
      const spec = toolset.find(tool => tool.name === call.name);
      runnable.push({
        id: call.id,
        name: call.name,
        args: call.args,
        serial: spec?.destructive === true || spec?.serial === true,
      });
    }
    if (runnable.length > 0) {
      seenCalls = batchKeys;
    }

    if (stuckTool) {
      return finish(
        lastText.trim() || 'A mesma chamada de ferramenta se repetiu sem avanço. Interrompi o loop para evitar repetir a ação.',
        `Loop travado: ${stuckTool} foi chamada repetidamente sem progresso; execução interrompida.`,
      );
    }

    const recordResult = (
      call: { id?: string | undefined; name: string; args: Record<string, unknown> },
      result: Awaited<ReturnType<typeof executeTool>>,
    ): void => {
      traces.push({ name: call.name, args: call.args, ok: result.ok });
      if (result.ok && MODIFYING_TOOLS.has(call.name)) {
        invalidateRepoMap();
        seenCalls.clear();
      } else if (call.name === 'run_command' || call.name === 'cmd_exec' || call.name === 'terminal_exec') {
        seenCalls.clear();
      }
      if (cognitiveEnabled && workingMemory) {
        recordMemory(workingMemory, { name: call.name, args: call.args, ok: result.ok }, result.output);
      }
      emit({
        type: 'tool_end',
        name: call.name,
        args: call.args,
        ok: result.ok,
        preview: result.output.trim().slice(0, 2000),
        ...(result.meta ? { meta: result.meta } : {}),
      });
      messages.push({
        role: 'tool',
        content: formatToolResult(call.name, result, call.args),
        timestamp: Date.now(),
        toolCallId: call.id,
        name: call.name,
        ...(result.images && result.images.length > 0 ? { images: result.images } : {}),
      });
      compactHistory();
    };

    // Modo profundo: um passo atômico por resposta. As demais chamadas
    // voltam para o modelo na próxima iteração, sem serem contabilizadas.
    let activeCalls = runnable;
    if (cognitiveEnabled && activeCalls.length > 1) {
      const deferred = activeCalls.slice(1);
      toolCalls -= deferred.length;
      activeCalls = activeCalls.slice(0, 1);
      emit({
        type: 'cognition',
        phase: 'execute',
        route: 'deep',
        detail: 'Etapa atômica única; demais chamadas ficam para a próxima iteração.',
        ...(workingMemory ? { memory: memorySnapshot(workingMemory) } : {}),
      });
      messages.push({
        role: 'user',
        content:
          '[sistema] No modo profundo execute apenas UMA ferramenta por resposta. ' +
          'As demais chamadas deste bloco não foram executadas; continue na próxima iteração.',
        timestamp: Date.now(),
      });
    }

    assertNotAborted();
    for (const call of activeCalls) captureTurnSnapshot(call);
    const parallelCalls = activeCalls.filter(call => !call.serial);
    const serialCalls = activeCalls.filter(call => call.serial);

    if (parallelCalls.length === 1) {
      const call = parallelCalls[0]!;
      emit({ type: 'tool_start', name: call.name, args: call.args });
      recordResult(call, await executeTool(call.name, call.args, toolContext, toolset));
    } else if (parallelCalls.length > 1) {
      for (const call of parallelCalls) {
        emit({ type: 'tool_start', name: call.name, args: call.args });
      }
      const results = await Promise.all(
        parallelCalls.map(call => executeTool(call.name, call.args, toolContext, toolset)),
      );
      for (let index = 0; index < parallelCalls.length; index++) {
        recordResult(parallelCalls[index]!, results[index]!);
      }
    }

    for (const call of serialCalls) {
      assertNotAborted();
      emit({ type: 'tool_start', name: call.name, args: call.args });
      recordResult(call, await executeTool(call.name, call.args, toolContext, toolset));
    }

    // Revisão automática imediatamente após gravar código: sintaxe,
    // linguagem/extensão, delimitadores e caracteres de arte/caixa.
    const newTraces = traces.slice(qualityTraceCursor);
    qualityTraceCursor = traces.length;
    if (newTraces.some(trace => trace.ok && MODIFYING_TOOLS.has(trace.name))) {
      const issues = collectQualityIssues();
      if (requestQualityRepair(issues)) continue;
    }
  }

  return finish(lastText);
}
