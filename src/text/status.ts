// Microatualizações de andamento emitidas pelo modelo como <status>...</status>.
// O parser precisa esconder a tag já durante o streaming, inclusive quando ela
// chega partida entre chunks, e manter o texto da resposta separado.

const STATUS_BLOCK_RE = /<status\b[^>]*>([\s\S]*?)<\/status\s*>/gi;
const STATUS_OPEN_RE = /<status\b[^>]*>/i;
const STATUS_TAG_RE = /<\/?status\b[^>]*>/gi;
const MAX_STATUS_CHARS = 110;

export interface StatusRead {
  /** Texto visível, sem as tags de andamento. */
  text: string;
  /** Microatualizações completas encontradas, na ordem em que apareceram. */
  statuses: string[];
}

function normalizeStatus(value: string): string {
  return value
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/<[^>]*>/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[*_#>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function formatProgressStatus(value: string): string {
  const text = normalizeStatus(value);
  if (!text) return '';
  const chars = Array.from(text);
  const firstLetter = chars.findIndex(char => /\p{L}/u.test(char));
  if (firstLetter >= 0) chars[firstLetter] = chars[firstLetter]!.toLocaleUpperCase('pt-BR');
  return chars.join('');
}

function limitStatus(value: string, limit = MAX_STATUS_CHARS): string {
  const text = normalizeStatus(value);
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(1, limit - 3)).trimEnd()}...`;
}

function cutOpenStatus(text: string): string {
  const open = STATUS_OPEN_RE.exec(text);
  if (!open || open.index === undefined) return text;
  const lineEnd = text.indexOf('\n', open.index);
  if (lineEnd === -1) return text.slice(0, open.index);
  return text.slice(0, open.index) + text.slice(lineEnd);
}

/**
 * Separa o texto visível das microatualizações. Durante o streaming, um
 * `<status>` ainda aberto fica oculto até a linha terminar, como já acontece
 * com blocos de tool call incompletos.
 */
export function readStatusTags(source: string): StatusRead {
  if (!source) return { text: '', statuses: [] };

  const statuses: string[] = [];
  let text = source.replace(STATUS_BLOCK_RE, (_match, raw: string) => {
    const status = formatProgressStatus(limitStatus(raw));
    if (status) statuses.push(status);
    return '';
  });

  text = cutOpenStatus(text).replace(STATUS_TAG_RE, '');

  // Uma tag parcial no fim do stream (`<sta`, `<status`) também precisa sumir.
  const last = text.lastIndexOf('<');
  if (last !== -1) {
    const tail = text.slice(last).toLowerCase();
    if (tail.startsWith('<status') || '<status'.startsWith(tail)) {
      text = text.slice(0, last);
    }
  }

  return { text: text.replace(/\n{3,}/g, '\n\n'), statuses };
}

export function stripStatusTags(source: string): string {
  return readStatusTags(source).text;
}

/**
 * Fallback quando o provedor não emite <status> mas entrega reasoning em
 * streaming: usa a última ideia concreta do raciocínio como andamento curto.
 */
export function deriveStatusFromReasoning(source: string): string {
  const clean = normalizeStatus(source);
  if (!clean) return '';

  const sentences = clean
    .split(/(?<=[.!?;:])\s+/)
    .map(part => part.trim())
    .filter(Boolean);
  let tail = sentences.at(-1) ?? clean;
  if (tail.length < 12 && sentences.length > 1) {
    tail = `${sentences.at(-2) ?? ''} ${tail}`.trim();
  }
  return tail ? formatProgressStatus(limitStatus(tail, 96)) : '';
}
