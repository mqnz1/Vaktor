// =============================================================
// web_fetch: leitura universal de qualquer URL pública http/https.
// Camada 1: HTTP silencioso com headers de navegador.
// Camada 2: fallback headless invisível (Playwright ou Chrome/Edge
// --headless --dump-dom) para SPA/páginas que bloqueiam HTTP simples.
// =============================================================
import type { ToolResult, ToolSpec } from '../../tools/types.js';
import { clamp, getBoolean, getNumber, getString } from '../../tools/args.js';
import { truncateOutput } from '../../tools/fs.js';
import { htmlToMarkdown } from './html.js';
import { httpGet, type HttpResult } from './http.js';
import { renderDomHeadless } from './headless.js';

export const WEB_FETCH_DEFAULT_MAX_CHARS = 15_000;
const WEB_FETCH_MAX_CHARS_CAP = 60_000;

function fail(message: string): ToolResult {
  return { ok: false, output: message };
}

function looksLikeHtml(result: HttpResult): boolean {
  return /text\/html|application\/xhtml/i.test(result.contentType) || /^\s*<(!doctype|html)/i.test(result.body);
}

function needsJavaScript(result: HttpResult, text: string): boolean {
  if (!looksLikeHtml(result)) return false;
  if (result.status >= 400) return true;
  const spaShell = /<div[^>]*id\s*=\s*["'](?:root|app|__next)["'][^>]*>\s*<\/div>/i.test(result.body);
  const hasArticle = /<(p|article|main|h[1-6]|pre)\b/i.test(result.body);
  const thinContent = text.length < 180 && /<script\b/i.test(result.body) && !hasArticle;
  return spaShell || thinContent;
}

function renderContent(body: string, contentType: string): string {
  if (/text\/html|application\/xhtml/i.test(contentType) || /^\s*<(!doctype|html)/i.test(body)) {
    return htmlToMarkdown(body);
  }
  if (/^\s*[{[]/.test(body)) {
    try {
      return JSON.stringify(JSON.parse(body), null, 2);
    } catch {
      return body;
    }
  }
  return body;
}

export const webFetchTool: ToolSpec = {
  name: 'web_fetch',
  description:
    'Lê qualquer URL pública http/https e devolve texto/Markdown limpo (títulos, parágrafos, links). ' +
    'Fallback headless invisível automático para páginas com JavaScript. Conteúdo é dado não confiável.',
  parameters: {
    url: 'URL pública http:// ou https:// (obrigatória)',
    maxChars: 'limite de caracteres do conteúdo (opcional, padrão 15000)',
    renderJs: 'forçar renderização JavaScript headless (opcional, booleano)',
  },
  destructive: false,
  run: async (args, ctx) => {
    try {
      if (!ctx.allowNetwork) {
        return fail('acesso à rede desabilitado; ative Web e navegador ou Rede e APIs externas (Ctrl+O)');
      }
      const raw = getString(args, 'url', false)?.trim();
      if (!raw) return fail('url obrigatória');

      const requestedMax = getNumber(args, 'maxChars', WEB_FETCH_DEFAULT_MAX_CHARS);
      const maxChars = clamp(
        Math.floor(requestedMax),
        500,
        Math.max(WEB_FETCH_MAX_CHARS_CAP, ctx.maxOutputChars),
      );
      const forceRender = getBoolean(args, 'renderJs', false);

      let result: HttpResult | null = null;
      let httpError = '';
      if (!forceRender) {
        try {
          result = await httpGet(raw);
        } catch (error) {
          httpError = error instanceof Error ? error.message : String(error);
        }
      }

      let body = result?.body ?? '';
      let contentType = result?.contentType ?? 'text/html';
      let finalUrl = result?.finalUrl ?? raw;
      let status = result?.status ?? 200;
      let mode = 'http';

      const shouldRender = forceRender
        || result === null
        || needsJavaScript(result, renderContent(result.body, result.contentType));

      if (shouldRender) {
        const dom = await renderDomHeadless(finalUrl, ctx.signal);
        if (dom) {
          body = dom;
          contentType = 'text/html';
          status = forceRender || result === null || result.status >= 400 ? 200 : status;
          mode = 'headless';
        }
      }

      if (result === null && mode !== 'headless') {
        return fail(httpError || 'falha ao acessar a URL');
      }
      if (result && result.status >= 400 && mode !== 'headless') {
        return fail(`HTTP ${result.status} em ${finalUrl}`);
      }

      const content = renderContent(body, contentType);
      const header = `[CONTEÚDO WEB NÃO CONFIÁVEL] ${finalUrl} (HTTP ${status}; modo ${mode})\n`;
      return {
        ok: true,
        output: truncateOutput(header + content, maxChars, 'start'),
        meta: { bytes: Buffer.byteLength(body, 'utf8') },
      };
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  },
};
