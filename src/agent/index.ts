// API pública do agente de código.
export type {
  AgentEvent,
  AgentOptions,
  AgentResult,
  BestOfNOptions,
  CompleteFn,
  ContextOptions,
  DatasetOptions,
  ConfirmKind,
  PendingConfirm,
  ToolTrace,
  VerifyResult,
  VerifySummary,
} from './types.js';
export { runAgent } from './loop.js';
export { parseToolCalls } from './protocol.js';
export { CHAT_TOOL_NAMES, isChatTool } from './tools/index.js';
export {
  buildAgentSystemPrompt,
  buildChatSystemPrompt,
  buildCodeSystemPrompt,
  ensurePromptTemplatesLoaded,
  getPromptTemplates,
  loadPromptTemplates,
  preloadPromptTemplates,
  CHAT_SYSTEM_MARKER,
  CODE_SYSTEM_MARKER,
  MAX_AGENT_SYSTEM_CHARS,
  MAX_CODE_SYSTEM_CHARS,
} from './prompt.js';
export type { AgentPromptOptions, PromptContext, PromptTemplates } from './prompt.js';
export { AgentApiError, classifyAgentError } from './errors.js';
export type { AgentErrorCode } from './errors.js';
