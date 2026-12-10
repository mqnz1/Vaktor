import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { Decoder, DecoderOptions, FastFormatter } from 'iced-x86';
import { getNumber, getString, clamp } from './args.js';
import { isBlockedRead, relativeToWorkdir, resolveToolPath, truncateOutput } from './fs.js';
import type { ToolResult, ToolSpec } from './types.js';

interface PeSection { name: string; virtualAddress: number; virtualSize: number; rawOffset: number; rawSize: number; }
interface PeImage { fd: number; size: number; bits: 32 | 64; machine: number; imageBase: bigint; sections: PeSection[]; exportRva: number; exportSize: number; }

function error(code: string, message: string): ToolResult { return { ok: false, output: `${code}: ${message}`, meta: { errorCode: code } }; }

function readAt(fd: number, size: number, offset: number, length: number): Buffer {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > size) throw new Error('intervalo fora do arquivo');
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const count = readSync(fd, buffer as unknown as Uint8Array<ArrayBuffer>, done, length - done, offset + done);
    if (!count) throw new Error('arquivo truncado');
    done += count;
  }
  return buffer;
}

function u16(fd: number, size: number, offset: number): number { return readAt(fd, size, offset, 2).readUInt16LE(0); }
function u32(fd: number, size: number, offset: number): number { return readAt(fd, size, offset, 4).readUInt32LE(0); }

function parsePe(path: string): PeImage {
  if (!existsSync(path)) throw Object.assign(new Error('arquivo não encontrado'), { code: 'FILE_NOT_FOUND' });
  const stat = statSync(path);
  if (!stat.isFile()) throw Object.assign(new Error('não é arquivo regular'), { code: 'INVALID_FILE' });
  const fd = openSync(path, 'r');
  try {
    if (stat.size < 64 || u16(fd, stat.size, 0) !== 0x5a4d) throw Object.assign(new Error('assinatura DOS MZ inválida'), { code: 'INVALID_PE' });
    const peOffset = u32(fd, stat.size, 0x3c);
    if (u32(fd, stat.size, peOffset) !== 0x00004550) throw Object.assign(new Error('assinatura PE inválida'), { code: 'INVALID_PE' });
    const machine = u16(fd, stat.size, peOffset + 4);
    if (machine !== 0x14c && machine !== 0x8664) throw Object.assign(new Error(`arquitetura PE não suportada (machine=0x${machine.toString(16)})`), { code: 'UNSUPPORTED_ARCHITECTURE' });
    const sectionCount = u16(fd, stat.size, peOffset + 6);
    const optionalSize = u16(fd, stat.size, peOffset + 20);
    const optional = peOffset + 24;
    const magic = u16(fd, stat.size, optional);
    if (magic !== 0x20b && magic !== 0x10b) throw Object.assign(new Error('OptionalHeader inválido'), { code: 'INVALID_PE' });
    const bits = magic === 0x20b ? 64 : 32;
    const imageBase = bits === 64 ? readAt(fd, stat.size, optional + 24, 8).readBigUInt64LE(0) : BigInt(u32(fd, stat.size, optional + 28));
    const directoryOffset = optional + (bits === 64 ? 112 : 96);
    const exportRva = optionalSize >= (bits === 64 ? 120 : 104) ? u32(fd, stat.size, directoryOffset) : 0;
    const exportSize = optionalSize >= (bits === 64 ? 120 : 104) ? u32(fd, stat.size, directoryOffset + 4) : 0;
    if (sectionCount > 96) throw Object.assign(new Error('quantidade inválida de seções'), { code: 'INVALID_PE' });
    const sections: PeSection[] = [];
    const sectionTable = optional + optionalSize;
    for (let i = 0; i < sectionCount; i++) {
      const offset = sectionTable + i * 40;
      const rawName = readAt(fd, stat.size, offset, 8);
      sections.push({ name: rawName.toString('ascii').replace(/\0.*$/, ''), virtualSize: u32(fd, stat.size, offset + 8), virtualAddress: u32(fd, stat.size, offset + 12), rawSize: u32(fd, stat.size, offset + 16), rawOffset: u32(fd, stat.size, offset + 20) });
    }
    return { fd, size: stat.size, bits: machine === 0x14c ? 32 : bits, machine, imageBase, sections, exportRva, exportSize };
  } catch (cause) {
    closeSync(fd);
    throw cause;
  }
}

function mapRva(image: PeImage, rva: number, length = 1): { offset: number; section: string } {
  if (!Number.isSafeInteger(rva) || rva < 0 || rva > 0xffffffff) throw new Error('RVA inválido');
  const section = image.sections.find(item => rva >= item.virtualAddress && rva + length <= item.virtualAddress + item.rawSize);
  if (!section) throw new Error('RVA fora das seções ou sem dados no arquivo');
  const offset = section.rawOffset + rva - section.virtualAddress;
  if (offset + length > image.size) throw new Error('RVA aponta além do arquivo');
  return { offset, section: section.name };
}

function cString(image: PeImage, rva: number): string {
  const { offset } = mapRva(image, rva);
  const bytes = readAt(image.fd, image.size, offset, Math.min(512, image.size - offset));
  const end = bytes.indexOf(0);
  return bytes.subarray(0, end < 0 ? bytes.length : end).toString('ascii');
}

function findExport(image: PeImage, name: string): number | undefined {
  if (!image.exportRva || image.exportSize < 40) return undefined;
  const { offset } = mapRva(image, image.exportRva, 40);
  const directory = readAt(image.fd, image.size, offset, 40);
  const count = Math.min(directory.readUInt32LE(24), 100000);
  const namesRva = directory.readUInt32LE(32);
  const ordinalsRva = directory.readUInt32LE(36);
  const functionsRva = directory.readUInt32LE(28);
  const names = mapRva(image, namesRva, count * 4);
  for (let i = 0; i < count; i++) {
    const candidate = u32(image.fd, image.size, names.offset + i * 4);
    if (cString(image, candidate) !== name) continue;
    const ordinalOffset = mapRva(image, ordinalsRva + i * 2, 2).offset;
    const ordinal = u16(image.fd, image.size, ordinalOffset);
    return u32(image.fd, image.size, mapRva(image, functionsRva + ordinal * 4, 4).offset);
  }
  return undefined;
}

function resolveTarget(image: PeImage, args: Record<string, unknown>): { rva: number; source: string } {
  const rawRva = args['rva'];
  const rvaText = typeof rawRva === 'number' ? `0x${Math.floor(rawRva).toString(16)}` : getString(args, 'rva', false);
  const symbol = getString(args, 'symbol', false);
  if (rvaText && symbol) throw new Error('informe rva ou symbol, não ambos');
  if (symbol) {
    const rva = findExport(image, symbol);
    if (rva === undefined) throw Object.assign(new Error(`export não encontrado: ${symbol}`), { code: 'SYMBOL_NOT_FOUND' });
    return { rva, source: symbol };
  }
  const parsed = rvaText ? Number(rvaText) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error('rva hexadecimal obrigatório (ex.: 0x1234)');
  return { rva: parsed, source: `RVA 0x${parsed.toString(16)}` };
}

export const inspectPeTool: ToolSpec = {
  name: 'inspect_pe',
  description: 'Inspeciona cabeçalhos PE, seções, exports e conversões RVA/VA/file offset sem carregar o binário inteiro.',
  parameters: { path: 'caminho do executável ou DLL', rva: 'RVA opcional para mapear', va: 'VA opcional para mapear', exportOffset: 'índice inicial da página de exports', maxExports: 'exports por página, até 100' },
  destructive: false,
  run: (args, ctx) => {
    let image: PeImage | undefined;
    try {
      const input = getString(args, 'path', false);
      if (!input) return error('PATH_REQUIRED', 'path obrigatório');
      const path = resolveToolPath(ctx, input);
      const rel = relativeToWorkdir(ctx.workdir, path);
      if (isBlockedRead(rel)) return error('READ_BLOCKED', 'leitura bloqueada por segurança');
      image = parsePe(path);
      const lines = [`PE${image.bits} ImageBase=0x${image.imageBase.toString(16)} tamanho=${image.size} bytes`, 'Seções:'];
      for (const section of image.sections) lines.push(`  ${section.name} RVA=0x${section.virtualAddress.toString(16)} virtual=0x${section.virtualSize.toString(16)} offset=0x${section.rawOffset.toString(16)} tamanho=0x${section.rawSize.toString(16)}`);
      const rawRva = args['rva'];
      const rvaArg = typeof rawRva === 'number' ? `0x${Math.floor(rawRva).toString(16)}` : getString(args, 'rva', false);
      const vaArg = getString(args, 'va', false);
      if (rvaArg || vaArg) {
        const rva = rvaArg ? Number(rvaArg) : Number(BigInt(vaArg!) - image.imageBase);
        const mapped = mapRva(image, rva);
        lines.push(`Mapeamento RVA=0x${rva.toString(16)} VA=0x${(image.imageBase + BigInt(rva)).toString(16)} fileOffset=0x${mapped.offset.toString(16)} seção=${mapped.section}`);
      }
      let totalExports = 0;
      let nextOffset: number | undefined;
      if (image.exportRva && image.exportSize >= 40) {
        const dirOffset = mapRva(image, image.exportRva, 40).offset;
        const dir = readAt(image.fd, image.size, dirOffset, 40);
        totalExports = Math.min(dir.readUInt32LE(24), 100000);
        const start = clamp(Math.floor(getNumber(args, 'exportOffset', 0)), 0, totalExports);
        const count = clamp(Math.floor(getNumber(args, 'maxExports', 40)), 1, 100);
        for (let i = start; i < Math.min(start + count, totalExports); i++) {
          const nrva = u32(image.fd, image.size, mapRva(image, dir.readUInt32LE(32) + i * 4, 4).offset);
          const ordinal = u16(image.fd, image.size, mapRva(image, dir.readUInt32LE(36) + i * 2, 2).offset);
          const frva = u32(image.fd, image.size, mapRva(image, dir.readUInt32LE(28) + ordinal * 4, 4).offset);
          lines.push(`Export ${i}: ${cString(image, nrva)} RVA=0x${frva.toString(16)}`);
        }
        if (start + count < totalExports) { nextOffset = start + count; lines.push(`Próxima página: exportOffset=${nextOffset}; total=${totalExports}`); }
      } else lines.push('Tabela de exports ausente.');
      return { ok: true, output: truncateOutput(lines.join('\n'), ctx.maxOutputChars), meta: { path: rel, matches: totalExports, total: totalExports, ...(nextOffset !== undefined ? { nextOffset } : {}) } };
    } catch (cause) {
      const e = cause as Error & { code?: string };
      return error(e.code ?? 'PE_INSPECTION_FAILED', e.message);
    } finally { if (image) closeSync(image.fd); }
  },
};

export const disassemblePeTool: ToolSpec = {
  name: 'disassemble_pe',
  description: 'Desmonta instruções x86/x64 em um RVA ou export de PE/DLL, com limite explícito de bytes e instruções.',
  parameters: { path: 'caminho da DLL', rva: 'RVA hexadecimal inicial', symbol: 'nome exato de export presente no binário', maxInstructions: 'instruções, máximo 200', byteLength: 'bytes, máximo 4096' },
  destructive: false,
  run: (args, ctx) => {
    let image: PeImage | undefined;
    let decoder: Decoder | undefined;
    let formatter: FastFormatter | undefined;
    try {
      const input = getString(args, 'path', false);
      if (!input) return error('PATH_REQUIRED', 'path obrigatório');
      const path = resolveToolPath(ctx, input);
      const rel = relativeToWorkdir(ctx.workdir, path);
      if (isBlockedRead(rel)) return error('READ_BLOCKED', 'leitura bloqueada por segurança');
      image = parsePe(path);
      const target = resolveTarget(image, args);
      const requestedBytes = clamp(Math.floor(getNumber(args, 'byteLength', 256)), 1, 4096);
      const requestedInstructions = clamp(Math.floor(getNumber(args, 'maxInstructions', 64)), 1, 200);
      const mapped = mapRva(image, target.rva);
      const bytes = readAt(image.fd, image.size, mapped.offset, Math.min(requestedBytes, image.size - mapped.offset, 4096));
      const decoderBytes = new Uint8Array(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength);
      decoder = new Decoder(image.bits, decoderBytes, DecoderOptions.None);
      const startVa = image.imageBase + BigInt(target.rva);
      decoder.ip = startVa;
      formatter = new FastFormatter();
      const lines: string[] = [`${target.source} em ${rel}, seção ${mapped.section}`];
      let count = 0;
      while (decoder.canDecode && count < requestedInstructions) {
        const instruction = decoder.decode();
        const ip = instruction.ip;
        const instructionBytes = bytes.subarray(Number(ip - startVa), Number(ip - startVa) + instruction.length);
        const raw = Array.from(instructionBytes, byte => byte.toString(16).padStart(2, '0')).join(' ');
        const rva = ip - image.imageBase;
        lines.push(`VA=0x${ip.toString(16)} RVA=0x${rva.toString(16)} +0x${(mapped.offset + Number(ip - startVa)).toString(16)}  ${raw.padEnd(32)} ${formatter.format(instruction)}`);
        count++;
      }
      return { ok: true, output: truncateOutput(lines.join('\n'), ctx.maxOutputChars), meta: { path: rel, matches: count, total: count, rva: target.rva, va: startVa.toString(), fileOffset: mapped.offset, section: mapped.section } };
    } catch (cause) {
      const e = cause as Error & { code?: string };
      return error(e.code ?? 'DISASSEMBLY_FAILED', e.message);
    } finally { decoder?.free(); formatter?.free(); if (image) closeSync(image.fd); }
  },
};
