// =============================================================
// Importacao segura de pacotes de skills em .zip (EOCD parser
// proprio + zlib nativo do Node). Sem dependencias externas:
// funciona no bundle do Electron sem require de modulos ausentes.
// Valida path traversal (zip-slip) e limites de tamanho/arquivos.
// =============================================================
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { inflateRawSync } from 'node:zlib';

const MAX_FILES = 200;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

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

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
  isDirectory: boolean;
}

function parseCentralDirectory(input: Uint8Array): ZipEntry[] {
  const buffer = Buffer.from(input.buffer, input.byteOffset, input.byteLength) as Buffer;
  if (buffer.length < 22) throw new Error('Arquivo .zip invalido.');
  // Localiza o EOCD varrendo o fim do arquivo (comentario max 64KiB).
  let eocd = -1;
  const minPos = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= minPos; i -= 1) {
    if (buffer.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new Error('Arquivo .zip invalido (EOCD nao encontrado).');
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (cdOffset + cdSize > buffer.length) throw new Error('Arquivo .zip invalido (diretorio central).');

  const entries: ZipEntry[] = [];
  let pos = cdOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== CENTRAL_SIGNATURE) {
      throw new Error('Arquivo .zip invalido (cabecalho central).');
    }
    const method = buffer.readUInt16LE(pos + 10);
    const compressedSize = buffer.readUInt32LE(pos + 20);
    const uncompressedSize = buffer.readUInt32LE(pos + 24);
    const nameLength = buffer.readUInt16LE(pos + 28);
    const extraLength = buffer.readUInt16LE(pos + 30);
    const commentLength = buffer.readUInt16LE(pos + 32);
    const localOffset = buffer.readUInt32LE(pos + 42);
    const nameStart = pos + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd > buffer.length) throw new Error('Arquivo .zip invalido (nome).');
    const name = new TextDecoder().decode(buffer.subarray(nameStart, nameEnd) as Uint8Array);
    entries.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      localOffset,
      isDirectory: name.endsWith('/') || name.endsWith('\\'),
    });
    pos = nameEnd + extraLength + commentLength;
  }
  return entries;
}

function extractEntry(input: Uint8Array, entry: ZipEntry): Buffer {
  const buffer = Buffer.from(input.buffer, input.byteOffset, input.byteLength) as Buffer;
  const pos = entry.localOffset;
  if (pos + 30 > buffer.length || buffer.readUInt32LE(pos) !== LOCAL_SIGNATURE) {
    throw new Error('Arquivo .zip invalido (cabecalho local).');
  }
  const nameLength = buffer.readUInt16LE(pos + 26);
  const extraLength = buffer.readUInt16LE(pos + 28);
  const dataStart = pos + 30 + nameLength + extraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buffer.length) throw new Error('Arquivo .zip invalido (dados).');
  const compressed: Uint8Array = buffer.subarray(dataStart, dataEnd) as unknown as Uint8Array;
  if (entry.method === 0) return Buffer.from(compressed as Uint8Array);
  if (entry.method === 8) return inflateRawSync(compressed as Uint8Array);
  throw new Error(`Metodo de compressao nao suportado no .zip: ${entry.method}`);
}

/**
 * Extrai um .zip de skill para destDir/<skillId> com validacao de caminho.
 * Retorna o diretorio da skill importada.
 */
export async function importSkillZip(zipPath: string, destDir: string): Promise<{ dir: string; id: string }> {
  if (!existsSync(zipPath)) throw new Error('Arquivo .zip nao encontrado.');
  const id = skillIdFromZipName(zipPath);
  const targetRoot = resolve(destDir, id);
  mkdirSync(targetRoot, { recursive: true });

  const buffer = new Uint8Array(readFileSync(zipPath));
  if (buffer.length > MAX_TOTAL_BYTES * 2) throw new Error('Pacote .zip excede o limite de tamanho.');
  const entries = parseCentralDirectory(buffer);
  if (entries.length > MAX_FILES) throw new Error('Pacote .zip excede o limite de arquivos.');

  let totalBytes = 0;
  for (const entry of entries) {
    const target = safeJoin(targetRoot, entry.name);
    if (!target) continue;
    if (entry.isDirectory) {
      mkdirSync(target, { recursive: true });
      continue;
    }
    if (entry.uncompressedSize > MAX_FILE_BYTES) {
      throw new Error('Pacote .zip excede o limite de tamanho por arquivo.');
    }
    totalBytes += entry.uncompressedSize;
    if (totalBytes > MAX_TOTAL_BYTES) throw new Error('Pacote .zip excede o limite de tamanho.');
    mkdirSync(dirname(target), { recursive: true });
    const data = extractEntry(buffer, entry);
    if (data.length > MAX_FILE_BYTES) throw new Error('Pacote .zip excede o limite de tamanho por arquivo.');
    writeFileSync(target, data as Uint8Array);
  }

  const skillMdAt = (dir: string): string | null => {
    const direct = join(dir, 'SKILL.md');
    if (existsSync(direct)) return direct;
    try {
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
  return { dir: dirname(skillMd), id };
}
