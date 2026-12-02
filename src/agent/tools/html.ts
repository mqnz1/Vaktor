// =============================================================
// Limpeza e conversão de HTML para texto/Markdown estruturado.
// Usado por web_fetch (conteúdo lido) e web_search (snippets).
// Todo conteúdo processado aqui é DADO NÃO CONFIÁVEL.
// =============================================================

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '-',
  mdash: '-',
  hellip: '...',
  laquo: '"',
  raquo: '"',
  lsquo: "'",
  rsquo: "'",
  ldquo: '"',
  rdquo: '"',
  bull: '*',
  middot: '.',
  copy: '(c)',
  reg: '(r)',
  trade: '(tm)',
  eacute: 'é',
  eaacute: 'á',
  iacute: 'í',
  oacute: 'ó',
  uacute: 'ú',
  ccedil: 'ç',
  atilde: 'ã',
  otilde: 'õ',
};

function fromCodePoint(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return '';
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

export function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_all, hex: string) => fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_all, decimal: string) => fromCodePoint(Number(decimal)))
    .replace(/&([a-z][a-z0-9]+);/gi, (all, name: string) => ENTITIES[name.toLowerCase()] ?? all);
}

/** Remove ruído que nunca deve aparecer no conteúdo entregue ao agente. */
function stripNoise(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|iframe|nav|header|footer|aside|form|button|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(script|style|noscript|svg|iframe|nav|header|footer|aside|form|button|template)\b[^>]*\/?>/gi, ' ');
}

function collapse(value: string): string {
  return value
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function inlineText(value: string): string {
  return collapse(decodeEntities(value.replace(/<[^>]+>/g, ' ')));
}

function markdownLink(attrs: string, inner: string): string {
  const href = decodeEntities(attrs.match(/href\s*=\s*["']([^"']*)["']/i)?.[1] ?? '').trim();
  const label = inlineText(inner);
  if (!href || /^(?:javascript|data|mailto|#)/i.test(href)) return label || '';
  if (!label || label === href || /^https?:\/\//i.test(label)) return href;
  return `[${label}](${href})`;
}

/**
 * Converte HTML em Markdown simples: títulos, parágrafos, listas e links úteis.
 * Mantém a estrutura sem arrastar menus, scripts ou estilos.
 */
export function htmlToMarkdown(html: string): string {
  let text = stripNoise(html);
  for (let level = 1; level <= 6; level++) {
    const hashes = '#'.repeat(level);
    text = text.replace(
      new RegExp(`<h${level}\\b[^>]*>([\\s\\S]*?)<\\/h${level}>`, 'gi'),
      (_all, inner: string) => `\n\n${hashes} ${inlineText(inner)}\n\n`,
    );
  }
  text = text
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_all, inner: string) => `\n- ${inlineText(inner)}`)
    .replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_all, attrs: string, inner: string) => markdownLink(attrs, inner))
    .replace(/<(br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|tr|table|ul|ol|blockquote|pre)>/gi, '\n\n')
    .replace(/<[^>]+>/g, ' ');
  return collapse(decodeEntities(text));
}

/** Texto corrido, usado para títulos e snippets de resultados de busca. */
export function htmlToPlainText(html: string): string {
  const text = stripNoise(html)
    .replace(/<(br|hr)\s*\/?>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|td|tr|section|article)>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  return collapse(decodeEntities(text));
}

/**
 * Decodifica URLs de redirecionamento dos motores (DDG `uddg`, Bing `u=a1...`,
 * `//host/...`) para devolver a URL real do resultado.
 */
export function decodeSearchUrl(raw: string): string {
  let href = decodeEntities(raw.trim());

  const uddg = href.match(/[?&]uddg=([^&]+)/);
  if (uddg) {
    try {
      href = decodeURIComponent(uddg[1] ?? '');
    } catch {
      // mantém o valor original
    }
  } else {
    const bing = href.match(/[?&]u=a1([A-Za-z0-9_-]+)/);
    if (bing) {
      try {
        const decoded = Buffer.from(
          (bing[1] ?? '').replace(/-/g, '+').replace(/_/g, '/'),
          'base64',
        ).toString('utf8');
        if (/^https?:\/\//i.test(decoded)) href = decoded;
      } catch {
        // mantém o valor original
      }
    }
  }

  if (href.startsWith('//')) href = `https:${href}`;

  const wrapper = href.match(/^https?:\/\/[^/]+\/(?:url|link|redirect)\?[^#]*[?&](?:url|u|q|target)=([^&]+)/i);
  if (wrapper) {
    try {
      const target = decodeURIComponent(wrapper[1] ?? '');
      if (/^https?:\/\//i.test(target)) href = target;
    } catch {
      // mantém o wrapper
    }
  }

  return href;
}

export function isHttpUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname.length > 0;
  } catch {
    return false;
  }
}
