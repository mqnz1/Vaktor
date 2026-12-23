// =============================================================
// Busca textual no projeto — implementação recursiva em TypeScript puro,
// sem ripgrep e sem dependências externas.
// =============================================================
import { createReadStream, readdirSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { basename, resolve } from 'node:path';
import type { ToolResult, ToolSpec } from './types.js';
import { clamp, getBoolean, getNumber, getString } from './args.js';
import { isBlockedRead, relativeToWorkdir, resolveToolPath, truncateOutput } from './fs.js';

const IGNORED_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'coverage', '.next', '.nuxt',
  '.cache', '.turbo', '.vaktor', '.idea', '.vscode', 'out', '.output',
]);

function fail(message: string): ToolResult {
  return { ok: false, output: message };
}

function globToRegExp(glob: string): RegExp {
  let source = '^';
  let i = 0;
  while (i < glob.length) {
    const char = glob[i];
    if (char === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        source += '(?:.*/)?';
        i += 3;
        continue;
      }
      source += '.*';
      i += 2;
      continue;
    }
    if (char === '*') {
      source += '[^/]*';
      i++;
      continue;
    }
    if (char === '?') {
      source += '[^/]';
      i++;
      continue;
    }
    source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    i++;
  }
  source += '$';
  return new RegExp(source, 'i');
}

interface SearchHit {
  file: string;
  line: number;
  text: string;
  context: string[];
}

export const searchTool: ToolSpec = {
  name: 'search',
  description: 'Busca texto ou regex nos arquivos do projeto.',
  parameters: {
    query: 'texto procurado (máx. 200 chars)',
    path: 'diretório/arquivo inicial (padrão: ".")',
    glob: 'filtro de arquivos, ex.: "**/*.ts" (padrão)',
    regex: 'true para tratar query como regex',
    maxResults: 'máximo de resultados (1-100, padrão: 100)',
    maxMatches: 'alias de maxResults para limitar cada página',
    contextLines: 'linhas anteriores de contexto (0-5)',
    matchOffset: 'posição inicial para paginação, 0-based',
  },
  destructive: false,
  run: async (args, ctx) => {
    try {
      const query = getString(args, 'query', false)
        ?? getString(args, 'pattern', false)
        ?? getString(args, 'term', false);
      if (!query) return fail('query obrigatória');
      if (query.length > 200) return fail('query longa demais (máx. 200 chars)');

      const input = getString(args, 'path', false)
        ?? getString(args, 'file_path', false)
        ?? getString(args, 'file', false)
        ?? '.';
      const glob = getString(args, 'glob', false) ?? getString(args, 'include', false) ?? '**/*';
      const useRegex = getBoolean(args, 'regex', false);
      const maxResults = clamp(
        Math.floor(getNumber(args, 'maxMatches', getNumber(args, 'maxResults', getNumber(args, 'max_results', getNumber(args, 'limit', 100))))),
        1,
        100,
      );
      const contextLines = clamp(Math.floor(getNumber(args, 'contextLines', 0)), 0, 5);
      const matchOffset = Math.max(0, Math.floor(getNumber(args, 'matchOffset', 0)));

      let matcher: RegExp;
      if (useRegex) {
        try {
          matcher = new RegExp(query, 'i');
        } catch (error) {
          return fail(`regex inválida: ${error instanceof Error ? error.message : String(error)}`);
        }
      } else {
        matcher = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      }

      const globMatcher = globToRegExp(glob);
      const globHasSlash = glob.includes('/');
      const root = resolveToolPath(ctx, input);
      const rootStat = statSync(root);

      const hits: SearchHit[] = [];
      let totalMatches = 0;
      let filesScanned = 0;
      const maxFiles = 5000;

      const inspectFile = async (absolute: string): Promise<void> => {
        if (filesScanned >= maxFiles) return;

        const rel = relativeToWorkdir(ctx.workdir, absolute);
        if (isBlockedRead(rel)) return;
        const candidate = globHasSlash ? rel : basename(rel);
        if (!globMatcher.test(candidate)) return;

        let stat;
        try {
          stat = statSync(absolute);
        } catch {
          return;
        }
        if (!stat.isFile()) return;

        filesScanned++;
        const fd = createReadStream(absolute);
        const probe = new Uint8Array(new ArrayBuffer(4096));
        let probeLength = 0;
        const iterator = createInterface({ input: fd, crlfDelay: Infinity });
        let index = 0;
        const previous: string[] = [];
        for await (const line of iterator) {
          index++;
          if (probeLength < probe.length) {
            const sample = new TextEncoder().encode(line).subarray(0, probe.length - probeLength);
            probe.set(sample, probeLength);
            probeLength += sample.length;
            if (probe.subarray(0, probeLength).includes(0)) { iterator.close(); return; }
          }
          matcher.lastIndex = 0;
          if (matcher.test(line)) {
            if (totalMatches >= matchOffset && hits.length < maxResults) {
              hits.push({ file: rel, line: index, text: line.trim().slice(0, 240), context: contextLines > 0 ? previous.slice(-contextLines) : [] });
            }
            totalMatches++;
          }
          if (contextLines > 0) { previous.push(line.trim().slice(0, 240)); if (previous.length > contextLines) previous.shift(); }
        }
      };

      const walk = async (absolute: string): Promise<void> => {
        if (filesScanned >= maxFiles) return;
        const entries = readdirSync(absolute, { withFileTypes: true })
          .filter(entry => !entry.isSymbolicLink())
          .sort((a, b) => a.name.localeCompare(b.name));

        for (const entry of entries) {
          if (filesScanned >= maxFiles) return;
          const full = resolve(absolute, entry.name);
          if (entry.isDirectory()) {
            if (IGNORED_DIRS.has(entry.name.toLowerCase())) continue;
            await walk(full);
          } else if (entry.isFile()) {
            await inspectFile(full);
          }
        }
      };

      if (rootStat.isDirectory()) await walk(root);
      else await inspectFile(root);

      const output = hits.map(hit => `${hit.context.map(line => `  ${line}`).join('\n')}${hit.context.length ? '\n' : ''}${hit.file}:${hit.line}: ${hit.text}`).join('\n');
      const nextOffset = matchOffset + hits.length < totalMatches ? matchOffset + hits.length : undefined;
      return {
        ok: true,
        output: truncateOutput(`Correspondências ${matchOffset + 1}-${matchOffset + hits.length} de ${totalMatches}${nextOffset !== undefined ? `; próxima página: matchOffset=${nextOffset}` : ''}\n${output || '(nenhum resultado)'}`, Math.min(ctx.maxOutputChars, 24000), 'start'),
        meta: { matches: hits.length, total: totalMatches, ...(nextOffset !== undefined ? { nextOffset } : {}) },
      };
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  },
};

export const searchCodeTool: ToolSpec = {
  ...searchTool,
  name: 'search_code',
  description: 'Alias de search: busca texto ou regex nos arquivos do projeto.',
};
