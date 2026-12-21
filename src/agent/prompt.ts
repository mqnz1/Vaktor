import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { platform as osPlatform, release as osRelease } from 'node:os';
import { formatToolCatalog, TOOLS } from '../tools/index.js';
import { isChatTool, withAgentTools } from './tools/index.js';
import type { ToolPermissions } from '../tools/permissions.js';
import type { ToolSpec } from '../tools/types.js';

export const MAX_AGENT_SYSTEM_CHARS = 12000;
export const MAX_CODE_SYSTEM_CHARS = 24000;
export const CHAT_SYSTEM_MARKER = '[Vaktor chat mode]';
export const CODE_SYSTEM_MARKER = '[Vaktor code mode]';

const SYSTEM_PROMPT_FILE = 'VAKTOR_SYSTEM_PROMPT.md';
const LEGACY_SYSTEM_PROMPT_FILE = 'SYSP.md';
const SYSTEM_PROMPT_ENV = 'VAKTOR_SYSTEM_PROMPT_PATH';
const LEGACY_SYSTEM_PROMPT_ENV = 'VAKTOR_SYSP_PATH';
const SECTION_NAMES = ['BASE', 'CHAT', 'CODE'] as const;
type PromptSection = typeof SECTION_NAMES[number];

interface LoadedTemplate {
  content: string;
  source: string;
}

export interface PromptTemplates {
  base: string;
  chat: string;
  codeMode: string;
  baseSource: string;
  codeSource: string;
  warnings: string[];
}

export interface PromptContext {
  workdir?: string;
  model?: string;
  provider?: string;
  now?: Date;
  pinnedUserFacts?: string;
}

let cachedTemplates: PromptTemplates | undefined;
let pendingTemplates: Promise<PromptTemplates> | undefined;

function resourcesRoot(): string {
  return (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ?? '';
}

function promptCandidates(): string[] {
  const resources = resourcesRoot();
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  return [...new Set([
    process.env[SYSTEM_PROMPT_ENV] ?? process.env[LEGACY_SYSTEM_PROMPT_ENV] ?? '',
    resolve(moduleDir, '../../', SYSTEM_PROMPT_FILE),
    resources ? resolve(resources, 'defaults', SYSTEM_PROMPT_FILE) : '',
    resolve(process.cwd(), SYSTEM_PROMPT_FILE),
    resolve(moduleDir, '../../', LEGACY_SYSTEM_PROMPT_FILE),
    resources ? resolve(resources, 'defaults', LEGACY_SYSTEM_PROMPT_FILE) : '',
    resolve(process.cwd(), LEGACY_SYSTEM_PROMPT_FILE),
  ].filter(Boolean))];
}

function parsePromptSections(content: string): Record<PromptSection, string> {
  const sections: Partial<Record<PromptSection, string[]>> = {};
  let current: PromptSection | undefined;
  for (const line of content.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const marker = /^\[(BASE|CHAT|CODE)\]\s*$/.exec(line.trim());
    if (marker) {
      current = marker[1] as PromptSection;
      if (sections[current]) throw new Error(`Seção duplicada em ${SYSTEM_PROMPT_FILE}: ${current}`);
      sections[current] = [];
      continue;
    }
    if (current) sections[current]!.push(line);
  }
  for (const name of SECTION_NAMES) {
    if (!sections[name]?.join('\n').trim()) {
      throw new Error(`Seção ausente ou vazia em ${SYSTEM_PROMPT_FILE}: ${name}`);
    }
  }
  return {
    BASE: sections.BASE!.join('\n').trim(),
    CHAT: sections.CHAT!.join('\n').trim(),
    CODE: sections.CODE!.join('\n').trim(),
  };
}

async function readSystemPrompt(): Promise<LoadedTemplate> {
  const errors: string[] = [];
  for (const candidate of promptCandidates()) {
    try {
      return { content: await readFile(candidate, 'utf8'), source: candidate };
    } catch (error) {
      errors.push(`${candidate}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`${SYSTEM_PROMPT_FILE} não foi localizado. ${errors.join(' | ')}`);
}

async function readTemplates(): Promise<PromptTemplates> {
  const loaded = await readSystemPrompt();
  const sections = parsePromptSections(loaded.content);
  return {
    base: sections.BASE,
    chat: sections.CHAT,
    codeMode: sections.CODE,
    baseSource: loaded.source,
    codeSource: loaded.source,
    warnings: [],
  };
}

export async function loadPromptTemplates(): Promise<PromptTemplates> {
  if (cachedTemplates) return cachedTemplates;
  if (!pendingTemplates) {
    pendingTemplates = readTemplates()
      .then(templates => {
        cachedTemplates = templates;
        return templates;
      })
      .finally(() => {
        pendingTemplates = undefined;
      });
  }
  return pendingTemplates;
}

export const ensurePromptTemplatesLoaded = loadPromptTemplates;
export const preloadPromptTemplates = loadPromptTemplates;

export function getPromptTemplates(): PromptTemplates {
  return cachedTemplates ?? {
    base: '',
    chat: '',
    codeMode: '',
    baseSource: 'not-loaded',
    codeSource: 'not-loaded',
    warnings: [],
  };
}

function cleanValue(value: string | undefined, fallback = 'desconhecido'): string {
  const clean = value
    ?.replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\{\{|\}\}/g, '')
    .trim()
    .slice(0, 24000);
  return clean && clean.length > 0 ? clean : fallback;
}

function cleanPinnedFacts(value: string | undefined): string {
  const clean = value
    ?.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .trim();
  return clean || 'nenhum fato explícito fixado';
}

function formatCurrentDate(now: Date): string {
  try {
    const formatted = new Intl.DateTimeFormat('pt-BR', {
      dateStyle: 'full',
      timeStyle: 'short',
    }).format(now);
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return timeZone ? `${formatted} (${timeZone})` : formatted;
  } catch {
    return now.toISOString();
  }
}

function systemLabel(): string {
  const version = osRelease();
  const platform = osPlatform();
  if (platform === 'win32') {
    const build = Number(version.split('.')[2] ?? '0');
    return build >= 22000 ? `Windows 11 (${version})` : `Windows (${version})`;
  }
  if (platform === 'darwin') return `macOS (${version})`;
  if (platform === 'linux') return `Linux (${version})`;
  return `${platform} (${version})`;
}

function effectiveTools(options: AgentPromptOptions): readonly ToolSpec[] {
  if (options.tools) return options.tools;
  if (options.extraTools && options.extraTools.length > 0) {
    return withAgentTools([...TOOLS, ...options.extraTools]);
  }
  return withAgentTools(TOOLS);
}

function identityFor(options: AgentPromptOptions, chatMode: boolean): string {
  const custom = options.basePrompt?.trim();
  const templates = getPromptTemplates();
  if (custom) {
    const sharedToolProtocol = templates.base.split(/\r?\n/)
      .find(line => line.startsWith('Quando houver ferramentas no contexto'));
    return [custom, sharedToolProtocol].filter(Boolean).join('\n\n');
  }
  return [templates.base, chatMode ? templates.chat : options.codeMode ? templates.codeMode : '']
    .filter(part => part.trim().length > 0)
    .join('\n\n');
}

function promptValues(options: AgentPromptOptions, chatMode: boolean): Record<string, string> {
  const model = options.model?.trim() ?? '';
  const modelName = model
    ? options.provider ? `${model} via ${options.provider}` : model
    : 'desconhecido';
  return {
    WORKSPACE: chatMode ? 'indisponível no Modo Chat' : cleanValue(options.workdir),
    MODEL: cleanValue(modelName),
    OS: systemLabel(),
    DATE: formatCurrentDate(options.now ?? new Date()),
    PINNED_FACTS: cleanPinnedFacts(options.pinnedUserFacts),
  };
}

function replacePromptPlaceholders(template: string, values: Record<string, string>): string {
  return template
    .replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_match, key: string) => values[key.toUpperCase()] ?? 'desconhecido');
}

function contextBlocks(options: AgentPromptOptions, chatMode: boolean): string[] {
  const blocks: string[] = [];
  if (!chatMode && options.security?.trim()) {
    blocks.push(`## Perfil de segurança\n${options.security.trim()}`);
  }
  if (!chatMode && options.resources?.trim()) {
    blocks.push(`## Preferências do usuário\n${options.resources.trim()}`);
  }
  if (!chatMode && options.jailbreak?.trim()) {
    blocks.push(`## Instruções persistentes\n${options.jailbreak.trim()}`);
  }
  if (!chatMode && options.memory?.trim()) {
    blocks.push(`## Memória do projeto\n${options.memory.trim()}`);
  }
  if (!chatMode && options.repoMap?.trim()) {
    blocks.push(`## Mapa de arquivos (dados)\n${options.repoMap.trim()}`);
  }
  return blocks;
}

function composePrompt(options: AgentPromptOptions): string {
  const codeMode = options.codeMode === true;
  const chatMode = options.chatMode === true && !codeMode;
  const identity = replacePromptPlaceholders(identityFor(options, chatMode), promptValues(options, chatMode));
  const markedIdentity = chatMode
    ? `${CHAT_SYSTEM_MARKER}\n${identity}`
    : codeMode && !options.basePrompt?.trim()
      ? `${CODE_SYSTEM_MARKER}\n${identity}`
      : identity;
  const allowedChatTools = (options.allowedTools ?? []).filter(isChatTool);
  const hasChatTools = chatMode && allowedChatTools.length > 0;
  const hasCodeTools = !chatMode
    && (options.allowedTools === undefined || options.allowedTools.length > 0);
  const parts = [markedIdentity];
  if (hasChatTools) parts.push(formatToolCatalog(allowedChatTools, effectiveTools(options)));
  if (hasCodeTools) parts.push(formatToolCatalog(options.allowedTools, effectiveTools(options)));
  parts.push(...contextBlocks(options, chatMode));

  let prompt = parts.filter(Boolean).join('\n\n');
  const limit = codeMode ? MAX_CODE_SYSTEM_CHARS : (options.maxChars ?? MAX_AGENT_SYSTEM_CHARS);
  if (prompt.length > limit && !options.pinnedUserFacts) prompt = prompt.slice(0, limit);
  if (process.env['VAKTOR_DEBUG_PROMPTS'] === '1') {
    console.debug(`[Vaktor prompt] ${prompt.length} caracteres`);
  }
  return prompt;
}

export interface AgentPromptOptions extends PromptContext {
  workdir: string;
  repoMap?: string;
  memory?: string;
  security?: string;
  resources?: string;
  jailbreak?: string;
  maxIterations: number;
  maxToolCalls: number;
  basePrompt?: string;
  allowedTools?: string[];
  extraTools?: readonly ToolSpec[];
  tools?: readonly ToolSpec[];
  maxChars?: number;
  codeMode?: boolean;
  chatMode?: boolean;
  permissions?: ToolPermissions;
}

export function buildAgentSystemPrompt(options: AgentPromptOptions): string {
  return composePrompt(options);
}

export function buildChatSystemPrompt(context: PromptContext = {}): string {
  // Prompt único: não há mais system prompt separado de chat.
  return buildCodeSystemPrompt(context);
}

export function buildCodeSystemPrompt(context: PromptContext = {}): string {
  return composePrompt({
    workdir: context.workdir ?? process.cwd(),
    codeMode: true,
    allowedTools: [],
    tools: [],
    maxIterations: 0,
    maxToolCalls: 0,
    ...(context.model ? { model: context.model } : {}),
    ...(context.provider ? { provider: context.provider } : {}),
    ...(context.now ? { now: context.now } : {}),
    ...(context.pinnedUserFacts ? { pinnedUserFacts: context.pinnedUserFacts } : {}),
  });
}
