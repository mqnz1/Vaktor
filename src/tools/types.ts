// =============================================================
// Contratos das ferramentas do agente
// =============================================================
import type { AllowedCommand, ChatImage } from '../types/index.js';
import type { PendingConfirm } from '../agent/types.js';
import type { McpClient } from '../mcp/client.js';
import type { McpProgressEvent } from '../mcp/types.js';
import type { ToolPermissions } from './permissions.js';

export interface ToolResult {
  ok: boolean;
  output: string;
  /** Imagens produzidas pela ferramenta (ex.: captura de janela) para o provedor de visão. */
  images?: ChatImage[];
  meta?: {
    exitCode?: number;
    matches?: number;
    bytes?: number;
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

export interface TerminalExecRequest {
  command: string;
  reason?: string;
  workdir: string;
  /** O usuário liberou elevação de administrador nas permissões. */
  adminAllowed?: boolean;
}

export type TerminalExec = (request: TerminalExecRequest) => Promise<ToolResult>;

export interface ToolContext {
  workdir: string;
  allowWrite: boolean;
  autoApprove: boolean;
  maxFileBytes: number;
  maxOutputChars: number;
  commandTimeoutMs: number;
  toolTimeoutMs?: number;
  allowedCommands: AllowedCommand[];
  // Capacidades extras (ver AgentConfig).
  allowNetwork: boolean;
  allowInstall: boolean;
  allowGitWrite: boolean;
  allowedDomains: string[];
  // Arquivos lidos nesta execução. Escrita só é permitida depois da leitura.
  readPaths: Set<string>;
  // Cliente MCP (injetado pela sessão quando MCP_ENABLED=true).
  mcpClient?: McpClient;
  // Restringe quais servidores MCP podem ser usados (padrão: todos os habilitados).
  mcpAllowedServers?: string[];
  // Progresso de chamadas MCP longas (notificações do servidor).
  onMcpProgress?: (event: McpProgressEvent) => void;
  // Confirmação da UI. Obrigatória para ações irreversíveis.
  confirmAction?: (pending: PendingConfirm) => Promise<boolean>;
  // Execução no PTY interativo do Electron, sempre aprovada pela UI.
  terminalExec?: TerminalExec;
  // Cancelamento vindo da UI; ferramentas longas devem interromper na hora.
  signal?: AbortSignal;
  // Permissões escolhidas pelo usuário (Ctrl+O). Ausente = comportamento legado.
  permissions?: ToolPermissions;
  // Modelo ativo, usado por ferramentas que decidem entre visão e OCR.
  activeModel?: string;
}

export interface ToolSpec {
  name: string;
  description: string;
  // Nome do parâmetro -> descrição curta. Renderizado no system prompt.
  parameters: Record<string, string>;
  destructive: boolean;
  serial?: boolean;
  timeoutMs?: number;
  run: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult> | ToolResult;
}
