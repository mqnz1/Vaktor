import { stripStatusTags } from './status.js';

const HR_LINE = /^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const FRONTMATTER_LINE = /^---[ \t]*$/;
const INTERNAL_TAGS = 'think|thinking|voice_note';
const INTERNAL_BLOCK_RE = new RegExp(`<(${INTERNAL_TAGS})\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*>`, 'gi');
const INTERNAL_UNCLOSED_RE = new RegExp(`<(${INTERNAL_TAGS})\\b[^>]*>[\\s\\S]*$`, 'gi');
const INTERNAL_TAG_RE = new RegExp(`<\\/?(${INTERNAL_TAGS})\\b[^>]*>`, 'gi');

function placeholder(index: number): string {
  return `\u0000VAKTOR_PROTECTED_${index}\u0000`;
}

function startsFrontmatter(line: string): boolean {
  return line === '---' || /^[A-Za-z0-9_.-]+:[ \t]*/.test(line);
}

function protectBlocks(source: string): { text: string; blocks: string[] } {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  const blocks: string[] = [];
  let index = 0;

  const first = (lines[0] ?? '').replace(/^\uFEFF/, '');
  if (FRONTMATTER_LINE.test(first) && startsFrontmatter(lines[1] ?? '')) {
    let end = -1;
    for (let i = 1; i < lines.length; i++) {
      if (FRONTMATTER_LINE.test(lines[i] ?? '')) {
        end = i;
        break;
      }
    }
    if (end !== -1) {
      blocks.push(lines.slice(0, end + 1).join('\n'));
      out.push(placeholder(blocks.length - 1));
      index = end + 1;
    }
  }

  while (index < lines.length) {
    const line = lines[index] ?? '';
    const open = line.match(FENCE_OPEN);
    if (!open) {
      out.push(line);
      index += 1;
      continue;
    }

    const marker = open[1] ?? '';
    let end = -1;
    for (let i = index + 1; i < lines.length; i++) {
      const close = (lines[i] ?? '').match(FENCE_CLOSE);
      if (
        close
        && close[1]?.[0] === marker[0]
        && (close[1]?.length ?? 0) >= marker.length
      ) {
        end = i;
        break;
      }
    }

    const last = end === -1 ? lines.length - 1 : end;
    blocks.push(lines.slice(index, last + 1).join('\n'));
    out.push(placeholder(blocks.length - 1));
    index = last + 1;
  }

  return { text: out.join('\n'), blocks };
}

const TOOL_BLOCK_RE = /```(?:[a-zA-Z0-9_-]+)?[ \t]*(?:\r?\n[ \t]*)?\s*<tool_call[^>]*>[\s\S]*?<\/tool_call>\s*```|<tool_call[^>]*>[\s\S]*?<\/tool_call>/gi;
const DSML_BLOCK_RE = /<[｜|]+\s*DSML\s*[｜|]+\s*(?:tool[\s_-]?calls?|calls|tools|function[\s_-]?calls?)\s*>[\s\S]*?<\/[｜|]+\s*DSML\s*[｜|]+\s*(?:tool[\s_-]?calls?|calls|tools|function[\s_-]?calls?)\s*>/gi;
const TOOL_TAG_LEFTOVER_RE = /<\/tool_call[^>]*>/gi;
const DSML_TAG_LEFTOVER_RE = /<\/?[｜|]+\s*DSML\s*[｜|]+[^>\r\n]*>/gi;
const TOOL_OPENERS = ['<tool_call', '<|dsml|', '<｜dsml｜', '<|dsml', '<｜dsml'] as const;

/**
 * Remove blocos de tool call do texto exibido. Também esconde um bloco ainda
 * aberto no fim do stream para o JSON parcial nunca piscar no chat.
 */
export function stripToolCallMarkup(source: string): string {
  if (!source) return source;

  let clean = source
    .replace(TOOL_BLOCK_RE, '')
    .replace(DSML_BLOCK_RE, '')
    .replace(TOOL_TAG_LEFTOVER_RE, '')
    .replace(DSML_TAG_LEFTOVER_RE, '');

  const lower = clean.toLowerCase();
  let cut = -1;
  for (const opener of TOOL_OPENERS) {
    const index = lower.indexOf(opener);
    if (index !== -1 && (cut === -1 || index < cut)) cut = index;
  }

  const last = lower.lastIndexOf('<');
  if (last !== -1) {
    const tail = lower.slice(last);
    if (TOOL_OPENERS.some(opener => opener.startsWith(tail))) {
      cut = cut === -1 ? last : Math.min(cut, last);
    }
  }

  if (cut !== -1) clean = clean.slice(0, cut);
  return clean.replace(/\n{3,}/g, '\n\n');
}

function stripInternalTags(source: string): string {
  return source
    .replace(INTERNAL_BLOCK_RE, '')
    .replace(INTERNAL_UNCLOSED_RE, '')
    .replace(INTERNAL_TAG_RE, '');
}

export function sanitizeMarkdownText(source: string): string {
  if (!source) return source;

  const protectedText = protectBlocks(source);
  let clean = stripStatusTags(stripInternalTags(protectedText.text))
    .split('\n')
    .filter(line => !HR_LINE.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');

  protectedText.blocks.forEach((block, index) => {
    clean = clean.replace(placeholder(index), () => block);
  });

  return clean.replace(/\u0000VAKTOR_PROTECTED_\d+\u0000/g, '').replace(/\u0000/g, '');
}

/**
 * Sanitizador central de segredos para logs e mensagens de erro:
 * mascara tokens/chaves conhecidos antes de gravar ou exibir.
 */
export function redactSecretText(text: string): string {
  if (!text) return text;
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/(Authorization|x-api-key|api[-_]?key|token|secret|password)\s*[:=]\s*["']?[^\s"',}\]]+/gi, '$1=***')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{8,}/g, '***')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{8,}/g, '***')
    .replace(/\bAIza[0-9A-Za-z_-]{8,}/g, '***')
    .replace(/\becho_[A-Za-z0-9_-]{8,}/g, 'echo_***')
    .replace(/\bgm_live_[A-Za-z0-9_-]{6,}/g, 'gm_live_***')
    .replace(/\bthk_live_[A-Za-z0-9_-]{6,}/g, 'thk_live_***')
    .replace(/\bAKIA[A-Z0-9]{16}\b/g, '***');
}
