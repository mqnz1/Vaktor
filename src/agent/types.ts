// =============================================================
// Tipos públicos do agente de código
// =============================================================
import type {
  AllowedCommand,
  ChatMessage,
  CognitiveMode,
  CompleteOptions,
  RouterResponse,
} from '../types/index.js';
import type {
  CognitivePhase,
  CognitivePlan,
  CognitiveRoute,
  WorkingMemory,
} from './cognition-types.js';
import type { ProviderId } from '../thinking/index.js';
import type { McpClient } from '../mcp/client.js';
import type { TerminalExec, ToolResult, ToolSpec } from '../tools/types.js';
import type { ToolPermissions } from '../tools/permissions.js';

// Ação que exige confirmação do usuário antes de acontecer. Vale tanto para
// escrita de arquivo (kind create/overwrite/patch) quanto para ações
// irreversíveis (install/commit/push/pr), que NUNCA são auto-aprovadas.
export type ConfirmKind =
  | 'create'
  | 'overwrite'
  | 'patch'
  | 'delete'
  | 'install'
  | 'commit'
  | 'push'
  | 'pr'
  | 'mcp';

export interface PendingConfirm {
  kind: ConfirmKind;
  title: string;
  detail: string;
  path?: string;
}

export interface ToolTrace {
  id?: string;
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
}

export interface VerifySummary {
  ran: boolean;
  ok: boolean;
  attempts: number;
  command?: string;
}

export interface VerifyResult extends VerifySummary {
  output?: string;
}

export type AgentEvent =
  | { type: 'tool_start'; name: string; args: Record<string, unknown> }
  | {
      type: 'tool_end';
      name: string;
      args: Record<string, unknown>;
      ok: boolean;
      preview: string;
      meta?: ToolResult['meta'];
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

export interface TurnFileSnapshotEntry {
  path: string;
  existed: boolean;
  content?: string;
}

export interface AgentResult {
  text: string;
  ok: boolean;
  error?: string;
  iterations: number;
  toolCalls: number;
  verify: VerifySummary;
  usage: {
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
  };
  tools: ToolTrace[];
  model: string;
  provider?: ProviderId;
  modifiedFiles: string[];
  turnSnapshot?: TurnFileSnapshotEntry[];
  commands: string[];
  diff?: string;
}

export interface ContextOptions {
  inject: boolean;
  maxChars: number;
}

export interface BestOfNOptions {
  n: number;
  criticModel?: string;
  maxCostUsd: number;
  verifyCandidate?: (text: string) => Promise<boolean>;
  signal?: AbortSignal;
}

export interface DatasetOptions {
  enabled: boolean;
}

export type CompleteFn = (
  messages: ChatMessage[],
  options?: CompleteOptions,
) => Promise<RouterResponse>;

export interface AgentOptions {
  workdir: string;
  maxIterations: number;
  maxToolCalls: number;
  allowWrite: boolean;
  autoApprove: boolean;
  verify: boolean;
  verifyMaxAttempts: number;
  onEvent: (event: AgentEvent) => void;
  onConfirm?: (pending: PendingConfirm) => Promise<boolean>;
  model?: string;
  provider?: ProviderId;
  systemPrompt?: string;
  pinnedUserFacts?: string;
  contextWindowTokens?: number;
  codeMode?: boolean;
  chatMode?: boolean;
  allowedTools?: string[];
  maxTokens?: number;
  temperature?: number;
  thinking?: boolean;
  signal?: AbortSignal;
  onToken?: (chunk: string) => void;
  onReasoningToken?: (chunk: string) => void;
  captureDiff?: boolean;
  maxFileBytes?: number;
  maxOutputChars?: number;
  commandTimeoutMs?: number;
  toolTimeoutMs?: number;
  allowedCommands?: AllowedCommand[];
  // Capacidades extras. Padrão: desligadas.
  allowNetwork?: boolean;
  allowInstall?: boolean;
  allowGitWrite?: boolean;
  allowedDomains?: string[];
  // Cliente MCP injetado pela sessão (o loop nunca cria o próprio).
  mcpEnabled?: boolean;
  mcpClient?: McpClient | undefined;
  context?: ContextOptions;
  memoryFile?: string;
  // Perfil de segurança (SECURITY.md) injetado no system prompt do agente.
  securityEnabled?: boolean;
  securityFile?: string;
  // Contexto persistente do usuário (RESOURCES.md).
  resourcesEnabled?: boolean;
  resourcesFile?: string;
  bestOfN?: BestOfNOptions;
  dataset?: DatasetOptions;
  isOverBudget?: () => boolean;
  verifyRunner?: (attempt: number) => Promise<VerifyResult>;
  estimateCost?: (messages: ChatMessage[]) => number;
  extraTools?: readonly ToolSpec[];
  terminalExec?: TerminalExec;
  /** Permissões do usuário (Ctrl+O). Ausente = comportamento legado. */
  permissions?: ToolPermissions;
  /** Imagens anexadas à mensagem atual (multimodal). */
  images?: import('../types/index.js').ChatImage[];
  /** Rota do motor cognitivo: automática, forçada ou desligada. */
  cognition?: CognitiveMode;
}
