// =============================================================
// Ferramentas nativas do runtime do agente: busca/leitura web e
// geração de imagens. Substituem as versões legadas no loop,
// preservando os nomes do protocolo de tool calls.
// =============================================================
import type { ToolSpec } from '../../tools/types.js';
import { generateImageTool } from './image.js';
import { webFetchTool } from './web-fetch.js';
import { webSearchTool } from './web-search.js';

export { webFetchTool } from './web-fetch.js';
export { webSearchTool } from './web-search.js';
export { generateImageTool, resolveImageConfig, setImageGenerator } from './image.js';
export type { GeneratedImage, ImageGenerationConfig, ImageGenerator } from './image.js';
export type { WebSearchResult } from './web-search.js';
export { decodeSearchUrl, htmlToMarkdown, htmlToPlainText } from './html.js';
export { isBlockedWebHost, setHttpFetch, validateHttpUrl } from './http.js';
export { setHeadlessRenderer } from './headless.js';

export const AGENT_WEB_TOOLS: readonly ToolSpec[] = [webFetchTool, webSearchTool];
export const AGENT_NATIVE_TOOLS: readonly ToolSpec[] = [...AGENT_WEB_TOOLS, generateImageTool];

// Ferramentas liberadas no Modo Chat: pesquisa e geração de imagens.
// Escrita de código continua restrita ao Modo Code.
export const CHAT_TOOL_NAMES = ['web_search', 'web_fetch', 'generate_image'] as const;

export function isChatTool(name: string): boolean {
  return (CHAT_TOOL_NAMES as readonly string[]).includes(name);
}

// Ferramentas que criam, editam ou apagam arquivos. No modo chat elas não
// executam: o loop responde orientando a ativar `/mode code`.
const CODE_WRITE_TOOLS = new Set([
  'create_file',
  'write_file',
  'edit_file',
  'apply_patch',
  'delete_file',
  'move_file',
  'rename_file',
  'mkdir',
  'create_directory',
]);

export function isCodeWriteTool(name: string): boolean {
  return CODE_WRITE_TOOLS.has(name);
}

const NATIVE_TOOL_NAMES = new Set(AGENT_NATIVE_TOOLS.map(tool => tool.name));

/** Troca as ferramentas legadas pelas nativas, preservando a ordem. */
export function withAgentTools(tools: readonly ToolSpec[]): ToolSpec[] {
  const output: ToolSpec[] = [];
  let inserted = false;
  for (const tool of tools) {
    if (NATIVE_TOOL_NAMES.has(tool.name)) {
      if (!inserted) {
        output.push(...AGENT_NATIVE_TOOLS);
        inserted = true;
      }
      continue;
    }
    output.push(tool);
  }
  if (!inserted) output.push(...AGENT_NATIVE_TOOLS);
  return output;
}

/** Compatibilidade com chamadores anteriores. */
export function withAgentWebTools(tools: readonly ToolSpec[]): ToolSpec[] {
  return withAgentTools(tools);
}
