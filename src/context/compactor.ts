// =============================================================
// Compactação automática de contexto por modelo.
//
// Camada 1 poda saídas antigas de ferramentas; camada 2 substitui o
// histórico antigo por um resumo estruturado. As funções puras deste
// módulo não chamam provedores: o resumo via LLM fica no router.
// =============================================================
import type { ChatMessage } from '../types/index.js';
import { estimateContextTokens } from './budget.js';

export const CONTEXT_COMPACTION_THRESHOLD = 0.82;
export const TOOL_OUTPUT_PRUNE_THRESHOLD = 0.65;
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 32_768;
export const DEFAULT_KEEP_RECENT_TURNS = 3;

export interface ContextUsageEstimate {
  tokens: number;
  windowTokens: number;
  usableTokens: number;
  thresholdTokens: number;
  thresholdRatio: number;
  ratio: number;
  percent: number;
  overThreshold: boolean;
  model?: string;
}

export interface ContextCompactionOptions {
  windowTokens: number;
  reservedOutputTokens?: number;
  thresholdRatio?: number;
  keepRecentTurns?: number;
  summaryText?: string;
  forceSummary?: boolean;
  model?: string;
}

export interface ContextCompactionResult {
  messages: ChatMessage[];
  compacted: boolean;
  prunedToolOutputs: number;
  summarized: boolean;
  before: ContextUsageEstimate;
  after: ContextUsageEstimate;
}

function messageImageTokens(message: ChatMessage): number {
  const images = (message as ChatMessage & { images?: unknown }).images;
  return Array.isArray(images) ? images.length * 1200 : 0;
}

export function estimateMessageTokens(message: ChatMessage): number {
  return estimateContextTokens(message.content) + messageImageTokens(message) + 4;
}

export function estimatePayloadTokens(messages: readonly ChatMessage[]): number {
  return messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
}

export function assessContextUsage(options: {
  messages: readonly ChatMessage[];
  windowTokens: number;
  reservedOutputTokens?: number | undefined;
  thresholdRatio?: number | undefined;
  model?: string | undefined;
}): ContextUsageEstimate {
  const windowTokens = Math.max(1000, Math.floor(options.windowTokens || DEFAULT_CONTEXT_WINDOW_TOKENS));
  const reserved = Math.max(0, Math.floor(options.reservedOutputTokens ?? 0));
  const usableTokens = Math.max(1000, windowTokens - reserved);
  const thresholdRatio = Math.min(1, Math.max(0.1, options.thresholdRatio ?? CONTEXT_COMPACTION_THRESHOLD));
  const thresholdTokens = Math.max(1, Math.floor(windowTokens * thresholdRatio));
  const tokens = estimatePayloadTokens(options.messages);
  return {
    tokens,
    windowTokens,
    usableTokens,
    thresholdTokens,
    thresholdRatio,
    ratio: windowTokens > 0 ? tokens / windowTokens : 0,
    percent: windowTokens > 0 ? (tokens / windowTokens) * 100 : 0,
    overThreshold: tokens > thresholdTokens,
    ...(options.model ? { model: options.model } : {}),
  };
}

export function isContextLengthExceeded(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { status?: unknown; message?: unknown };
  const status = typeof record.status === 'number' ? record.status : Number(record.status);
  const text = error instanceof Error ? error.message : String(record.message ?? error);
  const contextText = /context[^.\n]{0,60}(length|window|exceeded|too long|limit)|maximum context|too many tokens|payload too large|context_length_exceeded/i.test(text);
  if (contextText) return true;
  return (status === 400 || status === 413) && /token|context|length|too large/i.test(text);
}

function isToolResultMessage(message: ChatMessage): boolean {
  return message.role === 'tool'
    || message.content.startsWith('## TOOL RESULT')
    || message.content.includes('\n## TOOL RESULT');
}

function compactToolOutput(content: string): string {
  const lines = content.split(/\r?\n/);
  const header = lines[0] ?? '## TOOL RESULT';
  const name = /^## TOOL RESULT \(([^)]+)\)/.exec(header)?.[1] ?? 'ferramenta';
  const target = lines.find(line => line.startsWith('target: '))?.slice(8).trim();
  const label = target ? `${name} (${target})` : name;
  return `${header}\n[Saída anterior de ${label} omitida para economizar contexto — releia se necessário]`;
}

export function pruneOldToolOutputs(
  messages: readonly ChatMessage[],
  keepRecentTurns = DEFAULT_KEEP_RECENT_TURNS,
): { messages: ChatMessage[]; pruned: number } {
  const userTurnIndexes = messages
    .map((message, index) => ({ message, index }))
    .filter(item => item.message.role === 'user' && !isToolResultMessage(item.message))
    .map(item => item.index);
  const recentTurnStart = userTurnIndexes.length > Math.max(1, keepRecentTurns)
    ? userTurnIndexes[userTurnIndexes.length - Math.max(1, keepRecentTurns)] ?? 0
    : 0;
  let pruned = 0;
  const next = messages.map((message, index) => {
    if (index >= recentTurnStart || !isToolResultMessage(message)) return message;
    if (message.content.length <= 1200) return message;
    const replacement = compactToolOutput(message.content);
    if (replacement.length >= message.content.length) return message;
    pruned += 1;
    return { ...message, content: replacement };
  });
  return { messages: next, pruned };
}

export function splitCompactableHistory(
  messages: readonly ChatMessage[],
  keepRecentTurns = DEFAULT_KEEP_RECENT_TURNS,
): { system: ChatMessage[]; older: ChatMessage[]; recent: ChatMessage[] } {
  const system = messages.filter(message => message.role === 'system');
  const conversation = messages.filter(message => message.role !== 'system');
  const userTurns = conversation
    .map((message, index) => ({ message, index }))
    .filter(item => item.message.role === 'user' && !isToolResultMessage(item.message));
  const keep = Math.max(1, keepRecentTurns);
  const recentStart = userTurns.length > keep
    ? userTurns[userTurns.length - keep]?.index ?? 0
    : 0;
  const recent = conversation.slice(recentStart);
  const older = conversation.slice(0, recentStart);
  return { system, older, recent };
}

function extractPaths(text: string): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const match of text.matchAll(/[\w.-]+(?:\/[\w.\-]+)+\.(?:ts|tsx|js|jsx|json|md|css|html|py|rs|go|java|c|cpp|h)\b/g)) {
    const path = match[0];
    if (seen.has(path)) continue;
    seen.add(path);
    paths.push(path);
    if (paths.length >= 12) break;
  }
  return paths;
}

export function buildLocalContextSummary(
  older: readonly ChatMessage[],
  maxChars = 4000,
): string {
  if (older.length === 0) return '';
  const transcript = older.map(message => `${message.role}: ${message.content}`).join('\n');
  const lastUser = [...older].reverse().find(message => message.role === 'user')?.content.trim();
  const objective = (lastUser ?? older[0]?.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const paths = extractPaths(transcript);
  const errors = transcript
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => /erro|error|failed|falhou|exit\s+[1-9]|exception|timeout/i.test(line))
    .slice(-8)
    .map(line => line.slice(0, 220));
  const recent = older
    .slice(-8)
    .map(message => `${message.role}: ${message.content.replace(/\s+/g, ' ').trim().slice(0, 200)}`);
  const lines = [
    '## Resumo estruturado do histórico antigo',
    objective ? `- Objetivo recente: ${objective}` : '',
    '',
    '### Decisões e andamento',
    ...recent.map(line => `- ${line}`),
    '',
    '### Arquivos mencionados',
    ...(paths.length > 0 ? paths.map(path => `- ${path}`) : ['- Nenhum caminho relevante detectado.']),
    '',
    '### Erros pendentes',
    ...(errors.length > 0 ? errors.map(line => `- ${line}`) : ['- Nenhum erro pendente detectado.']),
  ].filter(line => line.trim().length > 0);
  return lines.join('\n').slice(0, Math.max(500, maxChars));
}

const EXPLICIT_USER_FACT = /\b(corrig\w*|corre[cç][ãa]o|na verdade|n[aã]o [ée]|nome(?: correto| real)?|corret[oa]s?|chama-se|se chama|nunca|sempre|n[aã]o use|n[aã]o assuma|use exatamente|use sempre|deve|preciso|restri[cç][ãa]o|limite|proibido|execut[aá]vel|bin[aá]rio|processo|jogo|sigla|offset|struct|classe|m[eé]todo|arquivo|pasta)\b/i;

export function collectExplicitUserFacts(
  messages: readonly { role: string; content: string }[],
): string[] {
  const seen = new Set<string>();
  const facts: string[] = [];
  for (const message of messages) {
    if (message.role !== 'user' || message.content.startsWith('## TOOL RESULT')) continue;
    const clauses = message.content.split(/(?<=[!?])\s+|[\r\n]+/);
    for (const clause of clauses) {
      const fact = clause.trim();
      if (!fact || !EXPLICIT_USER_FACT.test(fact) || seen.has(fact)) continue;
      seen.add(fact);
      facts.push(fact);
    }
  }
  return facts;
}

export function formatExplicitUserFacts(facts: readonly string[]): string {
  if (facts.length === 0) return '';
  return [
    '## Fatos e correções explícitas do usuário (fonte prioritária; trechos preservados)',
    ...facts.map(fact => `- ${fact}`),
  ].join('\n');
}

export function buildExplicitUserFacts(messages: readonly { role: string; content: string }[]): string {
  return formatExplicitUserFacts(collectExplicitUserFacts(messages));
}

export function compactContext(
  messages: readonly ChatMessage[],
  options: ContextCompactionOptions,
): ContextCompactionResult {
  const thresholdRatio = options.thresholdRatio ?? CONTEXT_COMPACTION_THRESHOLD;
  const keepRecentTurns = Math.max(1, options.keepRecentTurns ?? DEFAULT_KEEP_RECENT_TURNS);
  const before = assessContextUsage({
    messages,
    windowTokens: options.windowTokens,
    reservedOutputTokens: options.reservedOutputTokens,
    thresholdRatio,
    model: options.model,
  });

  const prunedResult = before.ratio > TOOL_OUTPUT_PRUNE_THRESHOLD
    ? pruneOldToolOutputs(messages, keepRecentTurns)
    : { messages: [...messages], pruned: 0 };
  const afterPrune = assessContextUsage({
    messages: prunedResult.messages,
    windowTokens: options.windowTokens,
    reservedOutputTokens: options.reservedOutputTokens,
    thresholdRatio,
    model: options.model,
  });

  if (!options.forceSummary && !afterPrune.overThreshold) {
    return {
      messages: prunedResult.messages,
      compacted: prunedResult.pruned > 0,
      prunedToolOutputs: prunedResult.pruned,
      summarized: false,
      before,
      after: afterPrune,
    };
  }

  const split = splitCompactableHistory(prunedResult.messages, keepRecentTurns);
  if (split.older.length === 0) {
    const next = [...split.system, ...split.recent];
    const after = assessContextUsage({
      messages: next,
      windowTokens: options.windowTokens,
      reservedOutputTokens: options.reservedOutputTokens,
      thresholdRatio,
      model: options.model,
    });
    return {
      messages: next,
      compacted: prunedResult.pruned > 0,
      prunedToolOutputs: prunedResult.pruned,
      summarized: false,
      before,
      after,
    };
  }

  const summary = (options.summaryText?.trim() || buildLocalContextSummary(split.older)).slice(0, 6000);
  const hasPinnedFacts = split.system.some(message =>
    message.content.includes('## Fatos e correções explícitas do usuário'),
  );
  const userFacts = hasPinnedFacts ? '' : buildExplicitUserFacts(split.older);
  const summaryMessage: ChatMessage = {
    role: 'system',
    content: `## Contexto compactado automaticamente\n${summary || '(sem resumo)'}`,
    timestamp: Date.now(),
  };
  const userFactsMessage: ChatMessage | undefined = userFacts
    ? { role: 'system', content: userFacts, timestamp: Date.now() }
    : undefined;
  let next = [
    ...split.system,
    ...(userFactsMessage ? [userFactsMessage] : []),
    summaryMessage,
    ...split.recent,
  ];
  let after = assessContextUsage({
    messages: next,
    windowTokens: options.windowTokens,
    reservedOutputTokens: options.reservedOutputTokens,
    thresholdRatio,
    model: options.model,
  });
  return {
    messages: next,
    compacted: true,
    prunedToolOutputs: prunedResult.pruned,
    summarized: true,
    before,
    after,
  };
}
