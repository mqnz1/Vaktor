// =============================================================
// Ferramentas de arquivo: list_dir, read_file, write_file, apply_patch
//
// Segurança:
//  - todo path é resolvido com realpath e confinado ao workdir;
//  - .env/chaves/.git/config nunca são lidos;
//  - escrita exige leitura prévia (arquivo existente) e confirmação;
//  - conteúdo binário e arquivos grandes são recusados.
// =============================================================
import {
  existsSync,
  createReadStream,
  mkdirSync,
  openSync,
  closeSync,
  readSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createInterface } from 'node:readline';
import { readdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { ToolContext, ToolResult, ToolSpec } from './types.js';
import type { PendingConfirm } from '../agent/types.js';
import { clamp, getNumber } from './args.js';

const IGNORED_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'coverage', '.next', '.nuxt',
  '.cache', '.turbo', '.vaktor', '.idea', '.vscode', 'out', '.output',
]);

function fail(message: string): ToolResult {
  return { ok: false, output: message };
}

function ok(output: string, meta?: ToolResult['meta']): ToolResult {
  return meta ? { ok: true, output, meta } : { ok: true, output };
}

function normalizeLfForWrite(content: string): string {
  return content.replace(/\\r\\n?/g, '\\n');
}

export function truncateOutput(text: string, max: number, mode: 'start' | 'end' = 'end'): string {
  if (text.length <= max) return text;
  const removed = text.length - max;
  const marker = `\n[... truncado: ${removed} caracteres ...]\n`;
  const budget = Math.max(0, max - marker.length);
  return mode === 'start'
    ? text.slice(0, budget) + marker
    : marker + text.slice(-budget);
}

export function preview(text: string, max = 160): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

const PATH_KEYS = ['path', 'file_path', 'filepath', 'file', 'filename'] as const;
const CONTENT_KEYS = ['content', 'contents', 'text', 'data'] as const;
const SEARCH_KEYS = ['search', 'old_string', 'oldString', 'old_text', 'oldText', 'old', 'find', 'pattern', 'from'] as const;
const REPLACE_KEYS = ['replace', 'new_string', 'newString', 'new_text', 'newText', 'new', 'replacement', 'to', 'with'] as const;

function firstString(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

function pathArg(args: Record<string, unknown>): string | undefined {
  return firstString(args, PATH_KEYS);
}

function normalizeRel(path: string): string {
  return path.replace(/\\/g, '/');
}

function within(base: string, target: string): boolean {
  const b = process.platform === 'win32' ? base.toLowerCase() : base;
  const t = process.platform === 'win32' ? target.toLowerCase() : target;
  return t === b || t.startsWith(b + sep);
}

/**
 * Resolve um path relativo ao workdir e garante que o alvo real (seguindo
 * symlinks) continua dentro dele. Também funciona para arquivos que ainda
 * não existem, resolvendo o ancestral existente mais próximo.
 */
export function resolveInside(workdir: string, input: string): string {
  if (input.length === 0) throw new Error('path vazio');
  if (input.includes('\0')) throw new Error('path contém byte nulo');

  const base = realpathSync(workdir);
  const normalizedInput = process.platform === 'win32' && /^[\\/](?![\\/])/.test(input)
    ? input.slice(1)
    : input;
  const target = resolve(base, normalizedInput);

  let realTarget: string;
  if (existsSync(target)) {
    realTarget = realpathSync(target);
  } else {
    let parent = dirname(target);
    while (!existsSync(parent) && parent !== dirname(parent)) {
      parent = dirname(parent);
    }
    const realParent = realpathSync(parent);
    realTarget = resolve(realParent, relative(parent, target));
  }

  if (!within(base, realTarget)) {
    throw new Error(`path fora do diretório de trabalho: ${input}`);
  }
  return realTarget;
}

/**
 * Resolve um path respeitando o escopo das permissões:
 *  - `project`: confinado ao workdir (comportamento padrão/seguro);
 *  - `all`: permite caminhos absolutos e fora do workdir.
 */
export function resolveToolPath(ctx: ToolContext, input: string): string {
  if (ctx.permissions?.scope !== 'all') return resolveInside(ctx.workdir, input);

  if (input.length === 0) throw new Error('path vazio');
  if (input.includes('\0')) throw new Error('path contém byte nulo');

  const base = realpathSync(ctx.workdir);
  const target = isAbsolute(input) ? resolve(input) : resolve(base, input);

  if (existsSync(target)) return realpathSync(target);

  let parent = dirname(target);
  while (!existsSync(parent) && parent !== dirname(parent)) {
    parent = dirname(parent);
  }
  const realParent = realpathSync(parent);
  return resolve(realParent, relative(parent, target));
}

export function relativeToWorkdir(workdir: string, absolute: string): string {
  return normalizeRel(relative(realpathSync(workdir), absolute));
}

export function isBlockedRead(relPath: string): boolean {
  const rel = normalizeRel(relPath).toLowerCase();
  const name = basename(rel);
  if (name === '.env' || name.startsWith('.env.')) return true;
  if (name === '.key' || name.endsWith('.pem') || name.endsWith('.key')) return true;
  if (name.startsWith('id_rsa') || name.startsWith('id_ed25519')) return true;
  if (name === '.npmrc' || name === '.git-credentials') return true;
  if (rel === '.git/config' || rel.endsWith('/.git/config')) return true;
  return false;
}

export function isBlockedWrite(relPath: string): boolean {
  const rel = normalizeRel(relPath).toLowerCase();
  if (isBlockedRead(rel)) return true;
  if (rel === '.git' || rel.startsWith('.git/')) return true;
  if (rel === 'node_modules' || rel.startsWith('node_modules/')) return true;
  if (rel === '.vaktor' || rel.startsWith('.vaktor/')) return true;
  return false;
}

function readTextFile(absolute: string, maxBytes: number): string {
  const stat = statSync(absolute);
  if (!stat.isFile()) throw new Error('não é um arquivo regular');
  if (stat.size > maxBytes) {
    throw new Error(`arquivo grande demais (${stat.size} > ${maxBytes} bytes)`);
  }
  const buffer = readFileSync(absolute);
  const probe = buffer.subarray(0, Math.min(8192, buffer.length));
  if (probe.includes(0)) throw new Error('arquivo binário; leitura recusada');
  return buffer.toString('utf8');
}

function countLines(text: string): Map<string, number> {
  const map = new Map<string, number>();
  for (const line of text.split(/\r?\n/)) {
    map.set(line, (map.get(line) ?? 0) + 1);
  }
  return map;
}

function lineTotal(text: string): number {
  return text.length === 0 ? 0 : text.split(/\r?\n/).length;
}

function diffStats(oldText: string, newText: string): { added: number; removed: number } {
  if (oldText.length === 0) {
    return { added: lineTotal(newText), removed: 0 };
  }
  if (newText.length === 0) {
    return { added: 0, removed: lineTotal(oldText) };
  }
  const oldCounts = countLines(oldText);
  const newCounts = countLines(newText);
  let added = 0;
  let removed = 0;

  for (const [line, count] of oldCounts) {
    const inNew = newCounts.get(line) ?? 0;
    if (inNew < count) removed += count - inNew;
  }
  for (const [line, count] of newCounts) {
    const inOld = oldCounts.get(line) ?? 0;
    if (inOld < count) added += count - inOld;
  }
  return { added, removed };
}

interface FileDiff {
  diff: string;
  added: number;
  removed: number;
}

function buildWriteDiff(path: string, oldText: string, newText: string): FileDiff {
  const { added, removed } = diffStats(oldText, newText);
  const previewLines = newText.length === 0
    ? []
    : newText.split(/\r?\n/).slice(0, 12).map(line => `+${line}`);
  return {
    diff: [`--- a/${path}`, `+++ b/${path}`, `+${added} -${removed}`, ...previewLines].join('\n'),
    added,
    removed,
  };
}

function buildPatchDiff(path: string, search: string, replacement: string): FileDiff {
  const minus = search.length === 0
    ? []
    : search.split(/\r?\n/).slice(0, 12).map(line => `-${line}`);
  const plus = replacement.length === 0
    ? []
    : replacement.split(/\r?\n/).slice(0, 12).map(line => `+${line}`);
  return {
    diff: [
      `--- a/${path}`,
      `+++ b/${path}`,
      `+${plus.length} -${minus.length}`,
      ...minus,
      ...plus,
    ].join('\n'),
    added: plus.length,
    removed: minus.length,
  };
}

// Confirmação obrigatória: usada por TODA ação irreversível (install, commit,
// push, pr). Diferente de escrita de arquivo, aqui `autoApprove` NÃO pula.
export async function requireConfirm(
  ctx: ToolContext,
  pending: PendingConfirm,
): Promise<boolean> {
  // Escopo global "Tudo liberado": nenhuma confirmação bloqueia o agente.
  if (ctx.permissions?.scope === 'all') return true;
  if (!ctx.confirmAction) {
    throw new Error('confirmação indisponível nesta sessão; rode pela TUI');
  }
  return ctx.confirmAction(pending);
}

export async function confirmWrite(
  ctx: ToolContext,
  path: string,
  kind: 'create' | 'overwrite' | 'patch' | 'delete',
  diff: string,
): Promise<boolean> {
  if (ctx.autoApprove) return true;
  return requireConfirm(ctx, {
    kind,
    title: `Confirmar ${kind} em ${path}`,
    detail: diff,
    path,
  });
}

export const listDirTool: ToolSpec = {
  name: 'list_dir',
  description: 'Lista arquivos e diretórios dentro do projeto.',
  parameters: {
    path: 'diretório relativo ao projeto (padrão: ".")',
    depth: 'profundidade 1-3 (padrão: 1)',
  },
  destructive: false,
  timeoutMs: 3000,
  run: async (args, ctx) => {
    try {
      const input = pathArg(args) ?? '.';
      const maxDepth = clamp(Math.floor(getNumber(args, 'depth', 1)), 1, 3);
      const absolute = resolveToolPath(ctx, input);
      const stat = statSync(absolute);
      if (!stat.isDirectory()) return fail(`${input} não é um diretório`);

      const lines: string[] = [];
      let count = 0;
      const maxEntries = 200;
      const timeoutMs = Math.max(1, Math.min(ctx.toolTimeoutMs ?? 3000, 3000));
      const deadline = Date.now() + timeoutMs;

      const walk = async (dir: string, depth: number, prefix: string): Promise<void> => {
        if (count >= maxEntries) return;
        if (Date.now() > deadline) throw new Error(`tempo limite ao listar diretório (${timeoutMs}ms)`);
        if (ctx.signal?.aborted) throw new Error('listagem cancelada');
        const entries = (await readdir(dir, { withFileTypes: true }))
          .filter(entry => !entry.isSymbolicLink())
          .sort((a, b) => {
            if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
            return a.name.localeCompare(b.name);
          });

        for (const entry of entries) {
          if (count >= maxEntries) {
            lines.push('... (truncado em 200 entradas)');
            return;
          }
          if (Date.now() > deadline) throw new Error(`tempo limite ao listar diretório (${timeoutMs}ms)`);
          if (ctx.signal?.aborted) throw new Error('listagem cancelada');
          if (entry.isDirectory() && IGNORED_DIRS.has(entry.name.toLowerCase())) continue;

          const full = resolve(dir, entry.name);
          const rel = relativeToWorkdir(ctx.workdir, full);
          if (isBlockedRead(rel)) continue;

          const suffix = entry.isDirectory() ? '/' : '';
          lines.push(`${prefix}${entry.name}${suffix}`);
          count++;
          if (entry.isDirectory() && depth < maxDepth) {
            await walk(full, depth + 1, `${prefix}  `);
          }
        }
      };

      await walk(absolute, 1, '');
      const output = truncateOutput(lines.join('\n') || '(vazio)', ctx.maxOutputChars, 'start');
      return ok(output, { matches: count });
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  },
};

export const readFileTool: ToolSpec = {
  name: 'read_file',
  description: 'Lê arquivos de texto por faixa numerada, inclusive arquivos grandes; informe startLine/endLine para páginas.',
  parameters: {
    path: 'arquivo relativo ao projeto',
    start: 'linha inicial 1-based (opcional)',
    end: 'linha final 1-based (opcional)',
    startLine: 'alias de start para leitura paginada',
    endLine: 'alias de end para leitura paginada',
    byteOffset: 'posição inicial em bytes para arquivos minificados ou linhas gigantes',
    byteLength: 'quantidade máxima de bytes a ler, limitada a 65536',
  },
  destructive: false,
  run: async (args, ctx) => {
    try {
      const input = pathArg(args);
      if (!input) return fail('path obrigatório');
      const absolute = resolveToolPath(ctx, input);
      const rel = relativeToWorkdir(ctx.workdir, absolute);
      if (isBlockedRead(rel)) return fail(`leitura bloqueada por segurança: ${rel}`);

      const info = statSync(absolute);
      if (!info.isFile()) return fail('não é um arquivo regular');
      const fd = openSync(absolute, 'r');
      const probe = new Uint8Array(new ArrayBuffer(Math.min(8192, info.size)));
      try { readSync(fd, probe, 0, probe.length, 0); } finally { closeSync(fd); }
      if (probe.includes(0)) return fail('arquivo binário; use inspect_pe para binários PE');
      const byteOffset = Math.floor(getNumber(args, 'byteOffset', -1));
      if (byteOffset >= 0) {
        const offset = Math.min(byteOffset, info.size);
        const length = Math.min(
          Math.floor(getNumber(args, 'byteLength', 16000)),
          65536,
          info.size - offset,
          Math.max(1000, ctx.maxOutputChars),
        );
        const byteFd = openSync(absolute, 'r');
        const bytes = new Uint8Array(new ArrayBuffer(length));
        try { readSync(byteFd, bytes, 0, length, offset); } finally { closeSync(byteFd); }
        const nextOffset = offset + length < info.size ? offset + length : undefined;
        ctx.readPaths.add(absolute);
        return ok(
          `Bytes ${offset}-${offset + length} de ${info.size}${nextOffset !== undefined ? `; próxima página: byteOffset=${nextOffset}` : ''}\n${Buffer.from(bytes).toString('utf8')}`,
          { bytes: length, total: info.size, ...(nextOffset !== undefined ? { nextOffset } : {}) },
        );
      }
      const requestedStart = Math.max(1, Math.floor(getNumber(args, 'startLine', getNumber(args, 'start', 1))));
      const requestedEnd = Math.max(requestedStart, Math.floor(getNumber(args, 'endLine', getNumber(args, 'end', requestedStart + 199))));
      const start = Math.min(requestedStart, requestedStart + 199);
      const end = Math.min(requestedEnd, start + 199);
      const selected: string[] = [];
      let totalLines = 0;
      const lines = createInterface({ input: createReadStream(absolute, { encoding: 'utf8' }), crlfDelay: Infinity });
      for await (const line of lines) {
        totalLines++;
        if (totalLines >= start && totalLines <= end) {
          const safeLine = line.length > 1200 ? `${line.slice(0, 1200)} [linha longa truncada]` : line;
          selected.push(`${String(totalLines).padStart(6, ' ')}: ${safeLine}`);
        }
      }
      const nextLine = end < totalLines ? end + 1 : undefined;
      const output = truncateOutput(
        `Linhas ${start}-${Math.min(end, totalLines)} de ${totalLines}${nextLine ? `; próxima faixa: startLine=${nextLine}` : ''}\n${selected.join('\n')}`,
        Math.min(ctx.maxOutputChars, 24000),
        'start',
      );
      ctx.readPaths.add(absolute);
      return ok(output, { bytes: info.size, matches: selected.length, total: totalLines, ...(nextLine !== undefined ? { nextOffset: nextLine } : {}) });
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  },
};

export const writeFileTool: ToolSpec = {
  name: 'write_file',
  description: 'Cria ou sobrescreve arquivo de texto (requer confirmação); use nome limpo sem _ inicial por padrão e remova scripts temporários descartáveis ao concluir.',
  parameters: {
    path: 'arquivo relativo ao projeto',
    content: 'conteúdo completo do arquivo',
  },
  destructive: true,
  run: async (args, ctx) => {
    try {
      const input = pathArg(args);
      const content = firstString(args, CONTENT_KEYS);
      if (!input || content === undefined) return fail('path e content são obrigatórios');
      if (!ctx.allowWrite) return fail('escrita desabilitada (TOOLS_ALLOW_WRITE=false)');
      if (Buffer.byteLength(content, 'utf8') > ctx.maxFileBytes) {
        return fail(`conteúdo grande demais (limite ${ctx.maxFileBytes} bytes)`);
      }

      const absolute = resolveToolPath(ctx, input);
      const rel = relativeToWorkdir(ctx.workdir, absolute);
      if (isBlockedWrite(rel)) return fail(`escrita bloqueada por segurança: ${rel}`);

      const exists = existsSync(absolute);
      if (exists && !ctx.readPaths.has(absolute)) {
        return fail(`leia o arquivo antes de sobrescrever: ${rel}`);
      }
      const oldText = exists ? readTextFile(absolute, ctx.maxFileBytes) : '';
      const kind = exists ? 'overwrite' : 'create';
      const change = buildWriteDiff(rel, oldText, content);

      const approved = await confirmWrite(ctx, rel, kind, change.diff);
      if (!approved) return fail(`escrita recusada pelo usuário: ${rel}`);

      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, normalizeLfForWrite(content), 'utf8');
      ctx.readPaths.add(absolute);

      return ok(`${kind === 'create' ? 'criado' : 'sobrescrito'}: ${rel}`, {
        bytes: Buffer.byteLength(content, 'utf8'),
        path: rel,
        change: kind,
        added: change.added,
        removed: change.removed,
        diff: change.diff,
      });
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  },
};

export const applyPatchTool: ToolSpec = {
  name: 'apply_patch',
  description: 'Substitui um trecho único de um arquivo existente (requer confirmação).',
  parameters: {
    path: 'arquivo relativo ao projeto',
    search: 'trecho exato a substituir (deve ocorrer 1 vez)',
    replace: 'novo trecho',
  },
  destructive: true,
  run: async (args, ctx) => {
    try {
      const input = pathArg(args);
      const search = firstString(args, SEARCH_KEYS);
      const replacement = firstString(args, REPLACE_KEYS);
      if (!input || search === undefined || replacement === undefined) {
        return fail('path, search e replace são obrigatórios');
      }
      if (search.length === 0) return fail('search não pode ser vazio');
      if (!ctx.allowWrite) return fail('escrita desabilitada (TOOLS_ALLOW_WRITE=false)');

      const absolute = resolveToolPath(ctx, input);
      const rel = relativeToWorkdir(ctx.workdir, absolute);
      if (isBlockedWrite(rel)) return fail(`escrita bloqueada por segurança: ${rel}`);
      if (!existsSync(absolute)) return fail(`arquivo não existe: ${rel}`);
      if (!ctx.readPaths.has(absolute)) {
        return fail(`leia o arquivo antes de editar: ${rel}`);
      }

      const oldText = readTextFile(absolute, ctx.maxFileBytes);
      const eol = oldText.includes('\r\n') ? '\r\n' : '\n';
      const normalizedSearch = search.replace(/\r\n/g, '\n').replace(/\n/g, eol);
      const normalizedReplace = replacement.replace(/\r\n/g, '\n').replace(/\n/g, eol);

      const occurrences = oldText.split(normalizedSearch).length - 1;
      if (occurrences === 0) return fail('search não encontrado no arquivo');
      if (occurrences > 1) return fail(`search ocorre ${occurrences} vezes; precisa ser único`);

      const newText = oldText.replace(normalizedSearch, normalizedReplace);
      if (newText === oldText) return fail('patches sem efeito: replace é igual a search');
      if (Buffer.byteLength(newText, 'utf8') > ctx.maxFileBytes) {
        return fail(`resultado grande demais (limite ${ctx.maxFileBytes} bytes)`);
      }

      const change = buildPatchDiff(rel, normalizedSearch, normalizedReplace);
      const approved = await confirmWrite(ctx, rel, 'patch', change.diff);
      if (!approved) return fail(`edição recusada pelo usuário: ${rel}`);

      writeFileSync(absolute, normalizeLfForWrite(newText), 'utf8');
      return ok(`editado: ${rel}`, {
        bytes: Buffer.byteLength(newText, 'utf8'),
        path: rel,
        change: 'patch',
        added: change.added,
        removed: change.removed,
        diff: change.diff,
      });
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  },
};

function buildDeleteDiff(path: string, oldText: string): FileDiff {
  const lines = oldText.length === 0 ? [] : oldText.split(/\r?\n/);
  const preview = lines.slice(0, 12).map(line => `-${line}`);
  return {
    diff: [`--- a/${path}`, '+++ /dev/null', `+0 -${lines.length}`, ...preview].join('\n'),
    added: 0,
    removed: lines.length,
  };
}

export const deleteFileTool: ToolSpec = {
  name: 'delete_file',
  description: 'Remove um arquivo existente (requer confirmação e leitura prévia).',
  parameters: {
    path: 'arquivo relativo ao projeto',
  },
  destructive: true,
  run: async (args, ctx) => {
    try {
      const input = pathArg(args);
      if (!input) return fail('path obrigatório');
      if (!ctx.allowWrite) return fail('escrita desabilitada (TOOLS_ALLOW_WRITE=false)');

      const absolute = resolveToolPath(ctx, input);
      const rel = relativeToWorkdir(ctx.workdir, absolute);
      if (isBlockedWrite(rel)) return fail(`remoção bloqueada por segurança: ${rel}`);
      if (!existsSync(absolute)) return fail(`arquivo não existe: ${rel}`);
      if (!statSync(absolute).isFile()) return fail(`apenas arquivos podem ser removidos: ${rel}`);
      if (!ctx.readPaths.has(absolute)) {
        return fail(`leia o arquivo antes de remover: ${rel}`);
      }

      const oldText = readTextFile(absolute, ctx.maxFileBytes);
      const change = buildDeleteDiff(rel, oldText);
      const approved = await confirmWrite(ctx, rel, 'delete', change.diff);
      if (!approved) return fail(`remoção recusada pelo usuário: ${rel}`);

      unlinkSync(absolute);
      ctx.readPaths.delete(absolute);
      return ok(`removido: ${rel}`, {
        bytes: Buffer.byteLength(oldText, 'utf8'),
        path: rel,
        change: 'delete',
        added: change.added,
        removed: change.removed,
        diff: change.diff,
      });
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  },
};

export const listFilesTool: ToolSpec = {
  ...listDirTool,
  name: 'list_files',
  description: 'Alias de list_dir: lista arquivos e diretórios do projeto.',
};

export const editFileTool: ToolSpec = {
  ...applyPatchTool,
  name: 'edit_file',
  description: 'Substitui um trecho único de um arquivo existente (aceita old_string/new_string e old_text/new_text).',
  parameters: {
    path: 'arquivo relativo ao projeto',
    old_string: 'trecho exato a substituir (deve ocorrer 1 vez)',
    new_string: 'novo trecho',
  },
};
