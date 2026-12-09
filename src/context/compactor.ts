// =============================================================
// Compactação automática de contexto por modelo.
//
// Camada 1 poda saídas antigas de ferramentas; camada 2 substitui o
// histórico antigo por um resumo estruturado. As funções puras deste
// módulo não chamam provedores: o resumo via LLM fica no router.
// =============================================================
import type { ChatMessage } from '../types/index.js';
import { estimateContextTokens, trimMessagesToBudget } from './budget.js';

export const CONTEXT_COMPACTION_THRESHOLD = 0.8;
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 32_768;
export const DEFAULT_KEEP_RECENT_TURNS = 6;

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
  aggressive?: boolean;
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
  const thresholdTokens = Math.max(1000, Math.floor(usableTokens * thresholdRatio));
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
  const critical = content
    .split(/\r?\n/)
    .filter(line => /erro|error|failed|falhou|exit\s+[1-9]|^diff --git|^\+\+\+|^---|^@@|^\+|^-|caminho|path|arquivo|file/i.test(line))
    .slice(0, 30)
    .join('\n')
    .slice(0, 1800);
  return critical
    ? `## TOOL RESULT\n[saída antiga compactada; trechos críticos preservados. Para detalhes atuais, releia o arquivo com read_file/search_code/list_files.]\n${critical}`
    : '## TOOL RESULT\n[saída antiga compactada para economizar contexto. Para detalhes atuais, releia o arquivo com read_file/search_code/list_files.]';
}

export function pruneOldToolOutputs(
  messages: readonly ChatMessage[],
  keepRecentMessages = DEFAULT_KEEP_RECENT_TURNS * 2,
): { messages: ChatMessage[]; pruned: number } {
  const conversationIndexes = messages
    .map((message, index) => ({ message, index }))
    .filter(item => item.message.role !== 'system');
  const keepFromConversationIndex = Math.max(0, conversationIndexes.length - Math.max(1, keepRecentMessages));
  const cutoffIndex = conversationIndexes[keepFromConversationIndex]?.index ?? messages.length;
  const conversationPositionByIndex = new Map<number, number>();
  conversationIndexes.forEach((item, position) => conversationPositionByIndex.set(item.index, position));
  const protectedToolIndexes = new Set(
    messages
      .map((message, index) => ({ message, index }))
      .filter(item => isToolResultMessage(item.message))
      .slice(-4)
      .filter(item => {
        const position = conversationPositionByIndex.get(item.index) ?? 0;
        return conversationIndexes.length - position <= 12;
      })
      .map(item => item.index),
  );
  let pruned = 0;
  const next = messages.map((message, index) => {
    if (index >= cutoffIndex || protectedToolIndexes.has(index) || !isToolResultMessage(message)) return message;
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
  keepRecentMessages = DEFAULT_KEEP_RECENT_TURNS * 2,
): { system: ChatMessage[]; older: ChatMessage[]; recent: ChatMessage[] } {
  const system = messages.filter(message => message.role === 'system');
  const conversation = messages.filter(message => message.role !== 'system');
  const keep = Math.max(1, keepRecentMessages);
  const recent = conversation.slice(-keep);
  const older = conversation.slice(0, Math.max(0, conversation.length - recent.length));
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

export function compactContext(
  messages: readonly ChatMessage[],
  options: ContextCompactionOptions,
): ContextCompactionResult {
  const thresholdRatio = options.aggressive ? 0.6 : options.thresholdRatio ?? CONTEXT_COMPACTION_THRESHOLD;
  const keepRecentTurns = Math.max(1, options.keepRecentTurns ?? (options.aggressive ? 3 : DEFAULT_KEEP_RECENT_TURNS));
  const keepRecentMessages = keepRecentTurns * 2;
  const before = assessContextUsage({
    messages,
    windowTokens: options.windowTokens,
    reservedOutputTokens: options.reservedOutputTokens,
    thresholdRatio,
    model: options.model,
  });

  const prunedResult = pruneOldToolOutputs(messages, keepRecentMessages);
  const afterPrune = assessContextUsage({
    messages: prunedResult.messages,
    windowTokens: options.windowTokens,
    reservedOutputTokens: options.reservedOutputTokens,
    thresholdRatio,
    model: options.model,
  });

  if (!options.forceSummary && !options.aggressive && !afterPrune.overThreshold) {
    return {
      messages: prunedResult.messages,
      compacted: prunedResult.pruned > 0,
      prunedToolOutputs: prunedResult.pruned,
      summarized: false,
      before,
      after: afterPrune,
    };
  }

  const split = splitCompactableHistory(prunedResult.messages, keepRecentMessages);
  if (split.older.length === 0) {
    const budget = Math.max(1000, afterPrune.usableTokens);
    const trimmedRecent = trimMessagesToBudget(split.recent, budget);
    const next = [...split.system, ...trimmedRecent];
    const after = assessContextUsage({
      messages: next,
      windowTokens: options.windowTokens,
      reservedOutputTokens: options.reservedOutputTokens,
      thresholdRatio,
      model: options.model,
    });
    return {
      messages: next,
      compacted: prunedResult.pruned > 0 || trimmedRecent.length !== split.recent.length,
      prunedToolOutputs: prunedResult.pruned,
      summarized: false,
      before,
      after,
    };
  }

  const summary = (options.summaryText?.trim() || buildLocalContextSummary(split.older)).slice(0, 6000);
  const summaryMessage: ChatMessage = {
    role: 'system',
    content: `## Contexto compactado automaticamente\n${summary || '(sem resumo)'}`,
    timestamp: Date.now(),
  };
  let next = [...split.system, summaryMessage, ...split.recent];
  let after = assessContextUsage({
    messages: next,
    windowTokens: options.windowTokens,
    reservedOutputTokens: options.reservedOutputTokens,
    thresholdRatio,
    model: options.model,
  });
  if (after.tokens > after.usableTokens) {
    const summaryTokens = estimateMessageTokens(summaryMessage);
    const recentBudget = Math.max(1000, after.usableTokens - summaryTokens);
    const trimmedRecent = trimMessagesToBudget(split.recent, recentBudget);
    next = [...split.system, summaryMessage, ...trimmedRecent];
    after = assessContextUsage({
      messages: next,
      windowTokens: options.windowTokens,
      reservedOutputTokens: options.reservedOutputTokens,
      thresholdRatio,
      model: options.model,
    });
  }

  return {
    messages: next,
    compacted: true,
    prunedToolOutputs: prunedResult.pruned,
    summarized: true,
    before,
    after,
  };
}
