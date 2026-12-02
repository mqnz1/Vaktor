// =============================================================
// web_search: busca web geral com cascata automática de motores.
// DuckDuckGo Lite (HTML) -> Bing (RSS) -> Mojeek (HTML) ->
// Brave (HTML) -> provedor com chave opcional (WEB_SEARCH_API_URL).
// Sem API key obrigatória. Resultados estruturados e limpos.
// =============================================================
import type { ToolResult, ToolSpec } from '../../tools/types.js';
import { clamp, getNumber, getString } from '../../tools/args.js';
import { truncateOutput } from '../../tools/fs.js';
import { decodeSearchUrl, htmlToPlainText, isHttpUrl } from './html.js';
import { httpGet } from './http.js';

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  source_engine: string;
}

interface SearchOutcome {
  results: WebSearchResult[];
  engines: string[];
  errors: string[];
}

interface SearchEngine {
  id: string;
  url: (query: string, limit: number) => string;
  parse: (body: string) => WebSearchResult[];
}

function oneLine(value: string, max: number): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, max);
}

function tagText(block: string, name: string): string {
  const match = block.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i'));
  return match ? htmlToPlainText(match[1] ?? '') : '';
}

function validResult(result: WebSearchResult): boolean {
  return isHttpUrl(result.url) && result.title.trim().length > 0;
}

function parseDdgLite(body: string): WebSearchResult[] {
  const links: Array<{ title: string; href: string }> = [];
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = anchorRe.exec(body)) !== null) {
    const attrs = match[1] ?? '';
    if (!/class\s*=\s*["'][^"']*result-link/i.test(attrs)) continue;
    const href = attrs.match(/href\s*=\s*["']([^"']*)["']/i)?.[1] ?? '';
    if (!href) continue;
    links.push({ href: decodeSearchUrl(href), title: htmlToPlainText(match[2] ?? '') });
  }

  if (links.length === 0) {
    while ((match = anchorRe.exec(body)) !== null) {
      const href = decodeSearchUrl(match[1]?.match(/href\s*=\s*["']([^"']*)["']/i)?.[1] ?? '');
      if (!/\?uddg=/.test(match[1] ?? '') || !isHttpUrl(href)) continue;
      links.push({ href, title: htmlToPlainText(match[2] ?? '') });
    }
  }

  const snippets = Array.from(
    body.matchAll(/<td[^>]*class\s*=\s*["'][^"']*result-snippet[^"']*["'][^>]*>([\s\S]*?)<\/td>/gi),
    item => htmlToPlainText(item[1] ?? ''),
  );

  return links.map((link, index) => ({
    title: oneLine(link.title, 280),
    url: link.href,
    snippet: oneLine(snippets[index] ?? '', 600),
    source_engine: 'duckduckgo-lite',
  })).filter(validResult);
}

function parseBingRss(body: string): WebSearchResult[] {
  return Array.from(body.matchAll(/<item>([\s\S]*?)<\/item>/gi), item => {
    const block = item[1] ?? '';
    return {
      title: oneLine(tagText(block, 'title'), 280),
      url: decodeSearchUrl(tagText(block, 'link')),
      snippet: oneLine(tagText(block, 'description'), 600),
      source_engine: 'bing-rss',
    };
  }).filter(validResult);
}

function snippetAfter(body: string, index: number): string {
  const rest = body.slice(index, index + 4000);
  const paragraph = rest.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i);
  return htmlToPlainText(paragraph?.[1] ?? '');
}

function parseMojeek(body: string): WebSearchResult[] {
  const blocks = Array.from(
    body.matchAll(/<(?:li|div)\b[^>]*class\s*=\s*["'][^"']*result[^"']*["'][^>]*>([\s\S]*?)<\/(?:li|div)>/gi),
    item => item[1] ?? '',
  );
  const results: WebSearchResult[] = [];
  for (const block of blocks) {
    const anchor = block.match(/<a\b([^>]*)>([\s\S]*?)<\/a>/i);
    if (!anchor) continue;
    const url = decodeSearchUrl(anchor[1]?.match(/href\s*=\s*["']([^"']*)["']/i)?.[1] ?? '');
    if (!isHttpUrl(url)) continue;
    const title = htmlToPlainText(anchor[2] ?? '');
    const snippet = htmlToPlainText(
      block.match(/<p\b[^>]*class\s*=\s*["'][^"']*s[^"']*["'][^>]*>([\s\S]*?)<\/p>/i)?.[1] ?? '',
    );
    const result: WebSearchResult = {
      title: oneLine(title, 280),
      url,
      snippet: oneLine(snippet || snippetAfter(block, 0), 600),
      source_engine: 'mojeek',
    };
    if (validResult(result)) results.push(result);
  }
  return results;
}

function parseBrave(body: string): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = anchorRe.exec(body)) !== null) {
    if (results.length >= 15) break;
    const rawHref = decodeSearchUrl(match[1]?.match(/href\s*=\s*["']([^"']*)["']/i)?.[1] ?? '');
    const title = htmlToPlainText(match[2] ?? '');
    if (!isHttpUrl(rawHref) || title.length < 8) continue;
    if (/search\.brave\.com|brave\.com\/(?:search|news)/i.test(rawHref)) continue;
    const result: WebSearchResult = {
      title: oneLine(title, 280),
      url: rawHref,
      snippet: oneLine(snippetAfter(body, match.index + match[0].length), 600),
      source_engine: 'brave',
    };
    if (validResult(result)) results.push(result);
  }
  return results;
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function parseApiResults(body: string): WebSearchResult[] {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return [];
  }
  if (!payload || typeof payload !== 'object') return [];
  const record = payload as Record<string, unknown>;
  for (const key of ['results', 'organic_results', 'data', 'items']) {
    const list = record[key];
    if (!Array.isArray(list)) continue;
    const results = list.map((entry: unknown): WebSearchResult => {
      const item = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
      return {
        title: oneLine(asText(item['title'] ?? item['name']), 280),
        url: decodeSearchUrl(asText(item['url'] ?? item['link'] ?? item['href'])),
        snippet: oneLine(asText(item['snippet'] ?? item['description'] ?? item['content'] ?? item['text']), 600),
        source_engine: 'api-key',
      };
    }).filter(validResult);
    if (results.length > 0) return results;
  }
  return [];
}

const ENGINES: SearchEngine[] = [
  {
    id: 'duckduckgo-lite',
    url: query => `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`,
    parse: parseDdgLite,
  },
  {
    id: 'bing-rss',
    url: (query, limit) =>
      `https://www.bing.com/search?q=${encodeURIComponent(query)}&format=rss&count=${Math.min(15, limit)}`,
    parse: parseBingRss,
  },
  {
    id: 'mojeek',
    url: query => `https://www.mojeek.com/search?q=${encodeURIComponent(query)}`,
    parse: parseMojeek,
  },
  {
    id: 'brave',
    url: query => `https://search.brave.com/search?q=${encodeURIComponent(query)}`,
    parse: parseBrave,
  },
];

async function configuredApi(query: string, limit: number): Promise<WebSearchResult[] | null> {
  const endpoint = process.env.WEB_SEARCH_API_URL?.trim();
  if (!endpoint) return null;
  const apiKey = process.env.WEB_SEARCH_API_KEY?.trim() ?? '';
  const separator = endpoint.includes('?') ? '&' : '?';
  const target = `${endpoint}${separator}q=${encodeURIComponent(query)}&limit=${Math.min(15, limit)}`;
  const res = await httpGet(target, {
    ...(apiKey
      ? { headers: { authorization: `Bearer ${apiKey}`, 'x-api-key': apiKey } }
      : {}),
  });
  if (res.status >= 400) return null;
  return parseApiResults(res.body);
}

export async function searchWeb(query: string, limit: number): Promise<SearchOutcome> {
  const engines: string[] = [];
  const errors: string[] = [];

  const apiResults = await configuredApi(query, limit).catch(error => {
    errors.push(`api-key: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  });
  if (apiResults && apiResults.length > 0) {
    engines.push('api-key');
    return { results: apiResults.slice(0, limit), engines, errors };
  }

  for (const engine of ENGINES) {
    engines.push(engine.id);
    try {
      const res = await httpGet(engine.url(query, limit));
      if (res.status === 429 || res.status >= 500) {
        errors.push(`${engine.id}: HTTP ${res.status}`);
        continue;
      }
      if (res.status >= 400) {
        errors.push(`${engine.id}: HTTP ${res.status}`);
        continue;
      }
      const parsed = engine.parse(res.body);
      if (parsed.length > 0) {
        return { results: parsed.slice(0, limit), engines, errors };
      }
    } catch (error) {
      errors.push(`${engine.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { results: [], engines, errors };
}

function fail(message: string): ToolResult {
  return { ok: false, output: message };
}

export const webSearchTool: ToolSpec = {
  name: 'web_search',
  description:
    'Busca em toda a internet aberta (notícias, sites, docs, fóruns, repositórios, preços). ' +
    'Cascata silenciosa: DuckDuckGo Lite, Bing, Mojeek, Brave e chave opcional. ' +
    'Retorna title, url, snippet e source_engine.',
  parameters: {
    query: 'termo de busca em linguagem natural (obrigatório)',
    limit: 'número máximo de resultados (opcional, padrão 8, máximo 15)',
  },
  destructive: false,
  run: async (args, ctx) => {
    try {
      if (!ctx.allowNetwork) {
        return fail('acesso à rede desabilitado; ative Web e navegador ou Rede e APIs externas (Ctrl+O)');
      }
      const query = getString(args, 'query', false)?.trim();
      if (!query) return fail('query obrigatória');
      if (query.length > 300) return fail('query longa demais (máx. 300 caracteres)');

      const requested = getNumber(args, 'limit', getNumber(args, 'maxResults', 8));
      const limit = clamp(Math.floor(requested), 1, 15);

      const { results, engines, errors } = await searchWeb(query, limit);
      if (results.length === 0 && errors.length > 0 && engines.length === errors.length) {
        return fail(`nenhum motor respondeu: ${errors.join('; ')}`);
      }

      const lines = [`[BUSCA WEB · dado não confiável] ${query}`];
      results.forEach((result, index) => {
        lines.push(`[${index + 1}] title: ${oneLine(result.title, 280) || '(sem título)'}`);
        lines.push(`    url: ${result.url}`);
        lines.push(`    snippet: ${oneLine(result.snippet, 600) || '(sem resumo)'}`);
        lines.push(`    source_engine: ${result.source_engine}`);
      });
      if (results.length === 0) lines.push('(sem resultados nos motores consultados)');

      return {
        ok: true,
        output: truncateOutput(lines.join('\n'), ctx.maxOutputChars, 'start'),
        meta: { matches: results.length },
      };
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  },
};

