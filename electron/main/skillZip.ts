// =============================================================
// Importacao segura de pacotes de skills em .zip (EOCD parser
// proprio + zlib nativo do Node). Sem dependencias externas:
// funciona no bundle do Electron sem require de modulos ausentes.
// Busca skill.md case-insensitive em qualquer profundidade
// (ignorando __MACOSX/ e .DS_Store) e normaliza o pacote para
// <destino>/<nome-da-skill>/SKILL.md. Valida zip-slip e limites.
// =============================================================
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

function sanitizeSkillId(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9-_]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
}

function isIgnoredEntry(entryPath: string): boolean {
  const parts = entryPath.replace(/\\/g, '/').split('/');
  if (parts.includes('__MACOSX')) return true;
  const base = parts[parts.length - 1] ?? '';
  return base === '.DS_Store';
}

function entryBasename(entryPath: string): string {
  const parts = entryPath.replace(/\\/g, '/').split('/');
  return parts[parts.length - 1] ?? '';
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

function frontmatterId(markdown: string): string | null {
  const match = /^---[\s\S]*?^id:\s*(.+)$/m.exec(markdown);
  if (!match?.[1]) return null;
  return sanitizeSkillId(match[1].replace(/^["']|["']$/g, '')) || null;
}

const MISSING_SKILL_MESSAGE =
  'Nenhum SKILL.md encontrado no pacote. Estrutura esperada: uma pasta da skill contendo SKILL.md ' +
  '(na raiz do pacote ou em subpasta, ex.: nome-da-skill/SKILL.md), acompanhado de CREDITOS.md, ' +
  'README.md e das pastas engine/, example/, tools/ e vendor/ quando aplicável.';

/**
 * Extrai um .zip de skill para destDir/<nome-da-skill>/ com validacao de
 * caminho, normalizando o SKILL.md (qualquer caixa/profundidade) para a
 * raiz do pacote instalado. Lanca erro preciso se nao houver skill.md.
 */
export async function importSkillZip(zipPath: string, destDir: string): Promise<{ dir: string; id: string }> {
  if (!existsSync(zipPath)) throw new Error('Arquivo .zip nao encontrado.');
  const buffer = new Uint8Array(readFileSync(zipPath));
  if (buffer.length > MAX_TOTAL_BYTES * 2) throw new Error('Pacote .zip excede o limite de tamanho.');
  const entries = parseCentralDirectory(buffer);
  if (entries.length > MAX_FILES) throw new Error('Pacote .zip excede o limite de arquivos.');

  // Busca case-insensitive e recursiva controlada pelo skill.md.
  const skillEntries = entries.filter(entry =>
    !entry.isDirectory
    && !isIgnoredEntry(entry.name)
    && entryBasename(entry.name).toLowerCase() === 'skill.md',
  );
  if (skillEntries.length === 0) throw new Error(MISSING_SKILL_MESSAGE);
  skillEntries.sort((a, b) => {
    const depthA = a.name.split('/').length;
    const depthB = b.name.split('/').length;
    return depthA - depthB || a.name.length - b.name.length;
  });
  const skillEntry = skillEntries[0]!;
  const normalizedSkillPath = skillEntry.name.replace(/\\/g, '/');
  const slash = normalizedSkillPath.lastIndexOf('/');
  const packagePrefix = slash >= 0 ? normalizedSkillPath.slice(0, slash + 1) : '';
  const folderName = packagePrefix ? packagePrefix.replace(/\/$/, '').split('/').pop() ?? '' : '';

  const skillMarkdown = extractEntry(buffer, skillEntry).toString('utf8');
  const id = frontmatterId(skillMarkdown) || sanitizeSkillId(folderName) || skillIdFromZipName(zipPath);
  const targetRoot = resolve(destDir, id);
  mkdirSync(targetRoot, { recursive: true });

  let totalBytes = 0;
  for (const entry of entries) {
    if (isIgnoredEntry(entry.name)) continue;
    const normalized = entry.name.replace(/\\/g, '/');
    const relative = packagePrefix && normalized.startsWith(packagePrefix)
      ? normalized.slice(packagePrefix.length)
      : normalized;
    if (!relative) continue;
    const isSkillFile = relative.toLowerCase() === 'skill.md';
    const destinationRel = isSkillFile ? 'SKILL.md' : relative;
    const target = safeJoin(targetRoot, destinationRel);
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
    const data = entry === skillEntry ? extractEntry(buffer, entry) : extractEntry(buffer, entry);
    if (data.length > MAX_FILE_BYTES) throw new Error('Pacote .zip excede o limite de tamanho por arquivo.');
    writeFileSync(target, data as Uint8Array);
  }

  // Garante SKILL.md na raiz mesmo se o pacote trouxer outra caixa de nome.
  const installedSkill = join(targetRoot, 'SKILL.md');
  if (!existsSync(installedSkill)) {
    writeFileSync(installedSkill, extractEntry(buffer, skillEntry) as Uint8Array);
  }
  return { dir: targetRoot, id };
}
