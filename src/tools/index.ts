// =============================================================
// Registro central de ferramentas do agente
// =============================================================
import type { ToolContext, ToolResult, ToolSpec } from './types.js';
import {
  applyPatchTool,
  deleteFileTool,
  editFileTool,
  listDirTool,
  listFilesTool,
  readFileTool,
  writeFileTool,
} from './fs.js';
import { searchCodeTool, searchTool } from './search.js';
import { disassemblePeTool, inspectPeTool } from './pe.js';
import { gitDiffTool, gitStatusTool, runCommandTool } from './shell.js';
import { webFetchTool, webSearchTool } from './web.js';
import { npmInstallTool } from './packages.js';
import { createPrTool, gitCommitTool } from './git.js';
import { mcpCallTool } from '../mcp/bridge.js';
import { BROWSER_TOOLS } from '../browser/index.js';
import { truncateOutput } from './fs.js';
import { permissionDeniedReason } from './permissions.js';

export type { ToolContext, ToolResult, ToolSpec } from './types.js';

export const TOOLS: readonly ToolSpec[] = [
  listDirTool,
  listFilesTool,
  readFileTool,
  writeFileTool,
  editFileTool,
  applyPatchTool,
  deleteFileTool,
  searchTool,
  searchCodeTool,
  inspectPeTool,
  disassemblePeTool,
  runCommandTool,
  gitStatusTool,
  gitDiffTool,
  webFetchTool,
  webSearchTool,
  npmInstallTool,
  gitCommitTool,
  createPrTool,
  mcpCallTool,
  ...BROWSER_TOOLS,
];

export function getTool(name: string): ToolSpec | undefined {
  return TOOLS.find(tool => tool.name === name);
}

export function getToolSpecs(): readonly ToolSpec[] {
  return TOOLS;
}

export function isToolAllowed(name: string, allowed?: readonly string[]): boolean {
  return allowed === undefined || allowed.includes(name);
}

export function getAllowedToolSpecs(
  allowed?: readonly string[],
  tools: readonly ToolSpec[] = TOOLS,
): readonly ToolSpec[] {
  if (allowed === undefined) return tools;
  const set = new Set(allowed);
  return tools.filter(tool => set.has(tool.name));
}

const DEFAULT_TOOL_TIMEOUT_MS = 30_000;
const LONG_TOOL_MIN_TIMEOUTS: Record<string, number> = {
  npm_install: 300_000,
  run_command: 120_000,
  git_commit: 120_000,
  create_pr: 120_000,
};

function resolveToolTimeout(tool: ToolSpec, ctx: ToolContext): number {
  const configured = Math.min(
    tool.timeoutMs ?? Number.POSITIVE_INFINITY,
    ctx.toolTimeoutMs ?? Number.POSITIVE_INFINITY,
  );
  if (Number.isFinite(configured)) return Math.max(1, Math.floor(configured));
  const base = Number.isFinite(ctx.commandTimeoutMs) ? Math.max(0, ctx.commandTimeoutMs) : 0;
  const longMinimum = LONG_TOOL_MIN_TIMEOUTS[tool.name];
  if (longMinimum !== undefined) return Math.max(base, longMinimum) + 5_000;
  return Math.max(1_000, Math.min(DEFAULT_TOOL_TIMEOUT_MS, base || DEFAULT_TOOL_TIMEOUT_MS));
}

export async function executeTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
  tools: readonly ToolSpec[] = TOOLS,
): Promise<ToolResult> {
  const tool = tools.find(candidate => candidate.name === name);
  if (!tool) {
    return { ok: false, output: `ferramenta desconhecida: ${name}` };
  }

  const denied = permissionDeniedReason(name, ctx.permissions);
  if (denied) return { ok: false, output: denied };
  if (ctx.signal?.aborted) return { ok: false, output: `ferramenta ${name} cancelada` };

  const timeoutMs = resolveToolTimeout(tool, ctx);
  try {
    const result = await new Promise<ToolResult>(resolve => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: () => void = () => undefined;
      const finish = (value: ToolResult): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        ctx.signal?.removeEventListener('abort', onAbort);
        resolve(value);
      };
      onAbort = (): void => finish({ ok: false, output: `ferramenta ${name} cancelada` });
      timer = setTimeout(() => {
        finish({
          ok: false,
          output: `tempo limite da ferramenta ${name} excedido (${timeoutMs}ms)`,
        });
      }, timeoutMs);
      ctx.signal?.addEventListener('abort', onAbort, { once: true });
      Promise.resolve()
        .then(() => tool.run(args, ctx))
        .then(
          value => finish(value),
          error => finish({
            ok: false,
            output: `erro na ferramenta ${name}: ${error instanceof Error ? error.message : String(error)}`,
          }),
        );
    });
    return {
      ...result,
      output: truncateOutput(result.output, ctx.maxOutputChars, 'start'),
    };
  } catch (error) {
    return {
      ok: false,
      output: `erro na ferramenta ${name}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export function formatToolCatalog(
  allowed?: readonly string[],
  tools: readonly ToolSpec[] = TOOLS,
): string {
  return getAllowedToolSpecs(allowed, tools).map(tool => {
    const params = Object.entries(tool.parameters)
      .map(([key, description]) => `${key}: ${description}`)
      .join('; ');
    return `### ${tool.name}\n${tool.description}\nargs: ${params || '(nenhum)'}`;
  }).join('\n');
}

export function toolsSummary(): string {
  return `${TOOLS.length} ferramentas: ${TOOLS.map(tool => tool.name).join(', ')}`;
}

export function describeTools(): string[] {
  return TOOLS.map(tool => `${tool.name}${tool.destructive ? ' [escrita]' : ''} — ${tool.description}`);
}
