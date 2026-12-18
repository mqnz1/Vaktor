// =============================================================
// Importação segura de pacotes de skills em .zip.
// Valida path traversal (zip-slip), limites de tamanho/arquivos
// e identifica SKILL.md no destino escolhido (Global/Projeto).
// =============================================================
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';

const MAX_FILES = 200;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;

function safeJoin(baseDir: string, entryPath: string): string | null {
  const normalized = entryPath.replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return null;
  if (normalized.split('/').includes('..')) return null;
  const target = resolve(baseDir, normalized);
  const base = resolve(baseDir);
  if (target !== base && !target.startsWith(`${base}${sep}`)) return null;
  return target;
}

export function skillIdFromZipName(zipPath: string): string {
  const stem = basename(zipPath).replace(/\.zip$/i, '');
  return stem.toLowerCase().replace(/[^a-z0-9-_]+/g, '-').replace(/^-+|-+$/g, '') || 'skill-importada';
}

/**
 * Extrai um .zip de skill para destDir/<skillId> com validacao de caminho.
 * Retorna o diretorio da skill importada.
 */
export async function importSkillZip(zipPath: string, destDir: string): Promise<{ dir: string; id: string }> {
  if (!existsSync(zipPath)) throw new Error('Arquivo .zip não encontrado.');
  const id = skillIdFromZipName(zipPath);
  const targetRoot = resolve(destDir, id);
  mkdirSync(targetRoot, { recursive: true });

  // unzipper e dependencia transitiva presente no bundle do Electron;
  // carregamento dinamico mantem compatibilidade com o esbuild do main.
  const unzipper = await import('unzipper' as string).catch(() => null) as unknown as {
    Parse?: new () => import('node:stream').Transform;
  } | null;
  if (!unzipper?.Parse) {
    throw new Error('Extrator de .zip indisponível nesta build.');
  }

  const parser = new unzipper.Parse();
  const stream = createReadStream(zipPath);
  let fileCount = 0;
  let totalBytes = 0;
  const pending: Array<Promise<void>> = [];

  await new Promise<void>((resolvePromise, rejectPromise) => {
    parser.on('entry', entry => {
      const rawPath = String((entry as { path?: unknown }).path ?? '');
      const isDirectory = rawPath.endsWith('/') || rawPath.endsWith('\\');
      const target = safeJoin(targetRoot, rawPath);
      if (!target) {
        entry.autodrain();
        return;
      }
      fileCount += 1;
      if (fileCount > MAX_FILES) {
        rejectPromise(new Error('Pacote .zip excede o limite de arquivos.'));
        return;
      }
      if (isDirectory) {
        mkdirSync(target, { recursive: true });
        entry.autodrain();
        return;
      }
      mkdirSync(dirname(target), { recursive: true });
      const out = createWriteStream(target);
      let written = 0;
      const task = pipeline(entry as never, out).then(async () => {
        totalBytes += written;
        if (written > MAX_FILE_BYTES || totalBytes > MAX_TOTAL_BYTES) {
          throw new Error('Pacote .zip excede o limite de tamanho.');
        }
      }).catch((error: unknown) => {
        rejectPromise(error instanceof Error ? error : new Error(String(error)));
      });
      (entry as unknown as { on: (event: string, cb: (chunk: Buffer) => void) => void }).on('data', (chunk: Buffer) => {
        written += chunk.length;
      });
      pending.push(task);
    });
    parser.on('error', rejectPromise);
    parser.on('close', () => resolvePromise());
    stream.on('error', rejectPromise);
    stream.pipe(parser as never);
  });

  await Promise.all(pending);

  // O unzipper pode expor SKILL.md na raiz ou em subpasta unica.
  const skillMdAt = (dir: string): string | null => {
    const direct = join(dir, 'SKILL.md');
    if (existsSync(direct)) return direct;
    try {
      const { readdirSync } = requireFs();
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          const nested = join(dir, entry.name, 'SKILL.md');
          if (existsSync(nested)) return nested;
        }
      }
    } catch {
      // sem subpastas
    }
    return null;
  };
  const skillMd = skillMdAt(targetRoot);
  if (!skillMd) {
    // Fallback: cria um SKILL.md minimo a partir do nome do pacote.
    const fallback = join(targetRoot, 'SKILL.md');
    const readme = join(targetRoot, 'README.md');
    const readmeText = existsSync(readme) ? readFileSync(readme, 'utf8').slice(0, 4000) : '';
    writeFileSync(fallback, [
      '---',
      `id: ${id}`,
      `name: ${id}`,
      'description: Skill importada de pacote .zip.',
      'category: code',
      'appliesTo: chat, code',
      `triggers: ${id}`,
      'priority: 50',
      '---',
      '',
      readmeText || `Skill ${id} importada de ${basename(zipPath)}.`,
      '',
    ].join('\n'), 'utf8');
    return { dir: targetRoot, id };
  }
  const nestedDir = dirname(skillMd);
  return { dir: nestedDir, id };
}

function requireFs(): typeof import('node:fs') { return { readdirSync } as unknown as typeof import('node:fs'); }
