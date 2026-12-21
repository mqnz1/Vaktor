// =============================================================
// Extracao de texto de documentos anexados no chat.
// Suporta PDF (streams FlateDecode com Tj/TJ) e documentos de
// texto puro (.txt/.md/.csv/.json/.log/.xml/.html/.rtf/.docx via
// XML interno). Sem dependencias externas; limites rigidos de
// tamanho/arquivos; nunca lanca para fora do IPC (retorna erro).
// =============================================================
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { inflateRawSync, inflateSync } from 'node:zlib';

export interface DocumentExtraction {
  name: string;
  kind: 'pdf' | 'text' | 'docx' | 'rtf';
  text: string;
  chars: number;
  truncated: boolean;
  notes: string[];
}

const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024;
const MAX_EXTRACTED_CHARS = 60_000;

function decodePdfString(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[i + 1] ?? '';
    if (next === 'n') { out += '\n'; i += 1; }
    else if (next === 'r') { out += '\r'; i += 1; }
    else if (next === 't') { out += '\t'; i += 1; }
    else if (next === '(' || next === ')' || next === '\\') { out += next; i += 1; }
    else if (/[0-7]/.test(next)) {
      let octal = next;
      let j = i + 2;
      while (j < raw.length && octal.length < 3 && /[0-7]/.test(raw[j] ?? '')) {
        octal += raw[j];
        j += 1;
      }
      out += String.fromCharCode(parseInt(octal, 8) & 0xff);
      i = j - 1;
    } else {
      out += next;
      i += 1;
    }
  }
  return out;
}

function inflateRawOrZlib(data: Uint8Array): Buffer {
  const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  try {
    return inflateSync(bytes as Uint8Array);
  } catch {
    return inflateRawSync(bytes as Uint8Array);
  }
}

function extractPdfText(buffer: Buffer): string {
  const pages: string[] = [];
  let searchFrom = 0;
  while (searchFrom < buffer.length) {
    const streamIndex = buffer.indexOf('stream', searchFrom);
    if (streamIndex === -1) break;
    const dictStart = Math.max(0, streamIndex - 512);
    const header = buffer.subarray(dictStart, streamIndex).toString('latin1');
    if (!header.includes('FlateDecode')) {
      searchFrom = streamIndex + 6;
      continue;
    }
    let dataStart = streamIndex + 6;
    if (buffer[dataStart] === 13) dataStart += 1;
    if (buffer[dataStart] === 10) dataStart += 1;
    const streamEnd = buffer.indexOf('endstream', dataStart);
    if (streamEnd === -1) break;
    let dataEnd = streamEnd;
    while (dataEnd > dataStart && (buffer[dataEnd - 1] === 10 || buffer[dataEnd - 1] === 13)) dataEnd -= 1;
    let content = '';
    try {
      content = inflateRawOrZlib(buffer.subarray(dataStart, dataEnd) as Uint8Array).toString('latin1');
    } catch {
      searchFrom = streamEnd + 9;
      continue;
    }
    const textParts: string[] = [];
    const stringRe = /\((?:\\.|[^()\\])*\)\s*(?:Tj|TJ|'|")/g;
    let match: RegExpExecArray | null;
    while ((match = stringRe.exec(content)) !== null) {
      const literal = match[0].slice(1, match[0].lastIndexOf(')'));
      textParts.push(decodePdfString(literal));
    }
    const hexRe = /<([0-9a-fA-F\s]+)>\s*(?:Tj|TJ|'|")/g;
    while ((match = hexRe.exec(content)) !== null) {
      const hex = (match[1] ?? '').replace(/\s/g, '');
      let decoded = '';
      for (let i = 0; i + 1 < hex.length; i += 2) {
        decoded += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
      }
      textParts.push(decoded);
    }
    if (textParts.length > 0) pages.push(textParts.join(' '));
    searchFrom = streamEnd + 9;
  }
  return pages.join('\n\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

function stripXmlText(xml: string): string {
  return xml
    .replace(/<w:tab[^>]*\/>/g, '\t')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

interface ZipEntryLite {
  name: string;
  method: number;
  compressedSize: number;
  localOffset: number;
}

function parseZipEntries(buffer: Buffer): ZipEntryLite[] {
  if (buffer.length < 22) throw new Error('Arquivo .docx invalido.');
  let eocd = -1;
  const minPos = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= minPos; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd === -1) throw new Error('Arquivo .docx invalido (EOCD).');
  const total = buffer.readUInt16LE(eocd + 10);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  const entries: ZipEntryLite[] = [];
  let pos = cdOffset;
  for (let index = 0; index < total; index += 1) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== 0x02014b50) throw new Error('Arquivo .docx invalido.');
    const method = buffer.readUInt16LE(pos + 10);
    const compressedSize = buffer.readUInt32LE(pos + 20);
    const nameLength = buffer.readUInt16LE(pos + 28);
    const extraLength = buffer.readUInt16LE(pos + 30);
    const commentLength = buffer.readUInt16LE(pos + 32);
    const localOffset = buffer.readUInt32LE(pos + 42);
    const name = buffer.subarray(pos + 46, pos + 46 + nameLength).toString('utf8');
    entries.push({ name, method, compressedSize, localOffset });
    pos = pos + 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function extractZipEntry(buffer: Buffer, entry: ZipEntryLite): Buffer {
  const pos = entry.localOffset;
  if (pos + 30 > buffer.length || buffer.readUInt32LE(pos) !== 0x04034b50) throw new Error('Arquivo .docx invalido (local).');
  const nameLength = buffer.readUInt16LE(pos + 26);
  const extraLength = buffer.readUInt16LE(pos + 28);
  const start = pos + 30 + nameLength + extraLength;
  const compressed: Uint8Array = buffer.subarray(start, start + entry.compressedSize) as unknown as Uint8Array;
  if (entry.method === 0) return Buffer.from(compressed as Uint8Array);
  if (entry.method === 8) return inflateRawSync(Buffer.from(compressed.buffer, compressed.byteOffset, compressed.byteLength) as Uint8Array);
  throw new Error('Metodo de compressao do .docx nao suportado.');
}

function extractDocxText(buffer: Buffer): string {
  const entries = parseZipEntries(buffer);
  const documentEntry = entries.find(entry => entry.name === 'word/document.xml');
  if (!documentEntry) throw new Error('Documento .docx sem word/document.xml.');
  const xml = extractZipEntry(buffer, documentEntry).toString('utf8');
  return stripXmlText(xml);
}

function extractRtfText(raw: string): string {
  return raw
    .replace(/\\par[d]?/g, '\n')
    .replace(/\\tab/g, '\t')
    .replace(/\\'([0-9a-fA-F]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\[a-zA-Z]+-?[0-9]* ?/g, '')
    .replace(/[{}]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'csv', 'tsv', 'json', 'log', 'xml', 'html', 'htm', 'rtf',
  'js', 'ts', 'tsx', 'jsx', 'py', 'java', 'c', 'cpp', 'h', 'css', 'yml', 'yaml', 'ini', 'toml',
]);

export function documentKindOf(fileName: string, mimeType?: string): DocumentExtraction['kind'] | null {
  const ext = basename(fileName).split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'pdf' || mimeType === 'application/pdf') return 'pdf';
  if (ext === 'docx' || mimeType?.includes('wordprocessingml')) return 'docx';
  if (ext === 'rtf' || mimeType === 'application/rtf' || mimeType === 'text/rtf') return 'rtf';
  if (TEXT_EXTENSIONS.has(ext) || (mimeType?.startsWith('text/') ?? false)) return 'text';
  return null;
}

export function extractDocumentFile(filePath: string): DocumentExtraction {
  const name = basename(filePath);
  const kind = documentKindOf(name);
  if (!kind) throw new Error(`Formato de documento nao suportado: ${name}`);
  const absolute = resolve(filePath);
  if (!existsSync(absolute)) throw new Error(`Arquivo nao encontrado: ${name}`);
  const stat = statSync(absolute);
  if (!stat.isFile()) throw new Error(`Nao e um arquivo: ${name}`);
  if (stat.size > MAX_DOCUMENT_BYTES) {
    throw new Error(`Documento muito grande (max. ${Math.round(MAX_DOCUMENT_BYTES / 1024 / 1024)} MB): ${name}`);
  }
  const buffer = readFileSync(absolute);
  const notes: string[] = [];
  let text = '';
  if (kind === 'pdf') {
    text = extractPdfText(buffer);
    if (!text) notes.push('Nenhum texto extraivel do PDF (pode ser apenas imagem ou PDF protegido).');
  } else if (kind === 'docx') {
    text = extractDocxText(buffer);
  } else if (kind === 'rtf') {
    text = extractRtfText(buffer.toString('utf8'));
  } else {
    if (buffer.includes(0)) throw new Error(`Arquivo binario nao suportado como documento: ${name}`);
    text = buffer.toString('utf8').replace(/^\uFEFF/, '');
  }
  text = text.replace(/\r\n?/g, '\n').trim();
  const truncated = text.length > MAX_EXTRACTED_CHARS;
  if (truncated) {
    text = text.slice(0, MAX_EXTRACTED_CHARS);
    notes.push(`Texto truncado em ${MAX_EXTRACTED_CHARS} caracteres para caber no contexto.`);
  }
  return { name, kind, text, chars: text.length, truncated, notes };
}
