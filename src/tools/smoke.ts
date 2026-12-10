// Smoke das ferramentas do agente.
// Executar: npx tsx src/tools/smoke.ts
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeTool, TOOLS } from './index.js';
import { DEFAULT_ALLOWED_COMMANDS } from './allowlist.js';
import { isPrivateHost } from './web.js';
import type { ToolContext } from './types.js';

let failures = 0;

function check(label: string, condition: boolean): void {
  if (condition) {
    console.log(`OK   ${label}`);
  } else {
    failures++;
    console.error(`FALHOU ${label}`);
  }
}

const root = mkdtempSync(join(tmpdir(), 'vaktor-tools-'));

function makeContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    workdir: root,
    allowWrite: true,
    autoApprove: true,
    maxFileBytes: 200000,
    maxOutputChars: 4000,
    commandTimeoutMs: 10000,
    allowedCommands: DEFAULT_ALLOWED_COMMANDS.map(command => ({
      label: command.label,
      bin: command.bin,
      args: [...command.args],
    })),
    allowNetwork: false,
    allowInstall: false,
    allowGitWrite: false,
    allowedDomains: [],
    readPaths: new Set<string>(),
    ...overrides,
  };
}

async function main(): Promise<void> {
  try {
    const ctx = makeContext();

    // 1. write_file cria arquivo
    const created = await executeTool('write_file', { path: 'a.txt', content: 'hello\nworld' }, ctx);
    check('escreve arquivo novo', created.ok && readFileSync(join(root, 'a.txt'), 'utf8').startsWith('hello'));
    check(
      'write_file expõe resumo de alteração',
      created.meta?.path === 'a.txt'
      && created.meta?.change === 'create'
      && created.meta?.added === 2
      && created.meta?.removed === 0
      && Boolean(created.meta?.diff?.includes('+++ b/a.txt')),
    );

    // 2. read_file numera linhas
    const read = await executeTool('read_file', { path: 'a.txt' }, ctx);
    check('lê com numeração', read.ok && read.output.includes('1: hello') && read.output.includes('2: world'));

    // 3. list_dir ignora node_modules
    mkdirSync(join(root, 'node_modules'), { recursive: true });
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'node_modules', 'x.js'), 'x', 'utf8');
    writeFileSync(join(root, 'src', 'index.ts'), 'export const x = 1;', 'utf8');
    const listing = await executeTool('list_dir', { path: '.' }, ctx);
    check('lista ignora node_modules', listing.ok && listing.output.includes('src/') && !listing.output.includes('node_modules'));

    // 4. search literal
    writeFileSync(join(root, 'src', 'needle.ts'), 'const needle = 1;\nconst other = 2;\n', 'utf8');
    const search = await executeTool('search', { query: 'needle' }, ctx);
    check('busca literal', search.ok && search.output.includes('src/needle.ts:1'));
    const limitedSearch = await executeTool('search', { query: 'const', maxResults: 1 }, ctx);
    check('respeita maxResults', limitedSearch.meta?.matches === 1 && limitedSearch.meta.total !== undefined && limitedSearch.meta.total >= 1);

    const largePath = join(root, 'src', 'large.txt');
    const largeLines = Array.from({ length: 90000 }, (_, index) => `linha ${index + 1} ${index === 89998 ? 'PE_NEEDLE' : 'texto comum'}`).join('\n');
    writeFileSync(largePath, largeLines, 'utf8');
    const largeCtx = makeContext({ maxFileBytes: 200000 });
    const ranged = await executeTool('read_file', { path: 'src/large.txt', startLine: 89998, endLine: 90000 }, largeCtx);
    check('read_file pagina arquivo maior que limite antigo', ranged.ok && ranged.output.includes('89998:') && ranged.meta?.total === 90000);
    const largeSearch = await executeTool('search_code', { query: 'PE_NEEDLE', path: 'src/large.txt', contextLines: 1 }, largeCtx);
    check('search_code busca arquivo maior que 1 MB', largeSearch.ok && largeSearch.output.includes('89999') && largeSearch.meta?.total === 1);

    const pe = Buffer.alloc(0x240);
    pe.writeUInt16LE(0x5a4d, 0);
    pe.writeUInt32LE(0x80, 0x3c);
    pe.writeUInt32LE(0x00004550, 0x80);
    pe.writeUInt16LE(0x8664, 0x84);
    pe.writeUInt16LE(1, 0x86);
    pe.writeUInt16LE(240, 0x94);
    pe.writeUInt16LE(0x20b, 0x98);
    pe.writeBigUInt64LE(0x140000000n, 0x98 + 24);
    pe.writeUInt32LE(16, 0x98 + 108);
    const section = 0x98 + 240;
    pe.write('.text', section, 'ascii');
    pe.writeUInt32LE(16, section + 8);
    pe.writeUInt32LE(0x1000, section + 12);
    pe.writeUInt32LE(16, section + 16);
    pe.writeUInt32LE(0x200, section + 20);
    pe.set([0x48, 0x89, 0xd8, 0xc3], 0x200);
    writeFileSync(join(root, 'sample.dll'), new Uint8Array(pe.buffer as ArrayBuffer, pe.byteOffset, pe.byteLength));
    const inspected = await executeTool('inspect_pe', { path: 'sample.dll', rva: '0x1000' }, ctx);
    check('inspect_pe mapeia headers e RVA', inspected.ok && inspected.output.includes('PE64') && inspected.output.includes('fileOffset=0x200'));
    const disassembled = await executeTool('disassemble_pe', { path: 'sample.dll', rva: '0x1000', maxInstructions: 2 }, ctx);
    check('disassemble_pe decodifica x64', disassembled.ok && disassembled.output.includes('mov') && disassembled.output.includes('ret'));
    const badRva = await executeTool('disassemble_pe', { path: 'sample.dll', rva: '0x9000' }, ctx);
    check('disassemble_pe recusa RVA fora da seção', !badRva.ok && badRva.meta?.errorCode === 'DISASSEMBLY_FAILED');

    // 5. apply_patch único
    const patched = await executeTool(
      'apply_patch',
      { path: 'a.txt', search: 'world', replace: 'mundo' },
      makeContext({ readPaths: new Set([join(root, 'a.txt')]) }),
    );
    check('apply_patch único', patched.ok && readFileSync(join(root, 'a.txt'), 'utf8').includes('mundo'));
    check(
      'apply_patch expõe resumo de alteração',
      patched.meta?.path === 'a.txt'
      && patched.meta?.change === 'patch'
      && patched.meta?.added === 1
      && patched.meta?.removed === 1
      && Boolean(patched.meta?.diff?.includes('-world') && patched.meta?.diff?.includes('+mundo')),
    );

    // 6. apply_patch com 0 e 2 ocorrências
    writeFileSync(join(root, 'b.txt'), 'foo foo\n', 'utf8');
    const twice = await executeTool(
      'apply_patch',
      { path: 'b.txt', search: 'foo', replace: 'bar' },
      makeContext({ readPaths: new Set([join(root, 'b.txt')]) }),
    );
    check('apply_patch recusa múltiplas', !twice.ok);
    const none = await executeTool(
      'apply_patch',
      { path: 'b.txt', search: 'inexistente', replace: 'x' },
      makeContext({ readPaths: new Set([join(root, 'b.txt')]) }),
    );
    check('apply_patch recusa ausente', !none.ok);

    // 6.1 aliases e edição com old_string/new_string
    const listedAlias = await executeTool('list_files', { path: '.' }, ctx);
    check('list_files é alias de list_dir', listedAlias.ok && listedAlias.output.includes('src/'));
    const searchedAlias = await executeTool('search_code', { pattern: 'needle' }, ctx);
    check('search_code aceita pattern', searchedAlias.ok && searchedAlias.output.includes('src/needle.ts:1'));
    const editedAlias = await executeTool(
      'edit_file',
      { file_path: 'a.txt', old_string: 'mundo', new_string: 'planeta' },
      makeContext({ readPaths: new Set([join(root, 'a.txt')]) }),
    );
    check('edit_file aceita old_string/new_string', editedAlias.ok && readFileSync(join(root, 'a.txt'), 'utf8').includes('planeta'));

    // 7. path fora do workdir
    const escape = await executeTool('read_file', { path: '../fora.txt' }, ctx);
    check('bloqueia path fora do workdir', !escape.ok);

    // 8. .env bloqueado
    writeFileSync(join(root, '.env'), 'SECRET=1\n', 'utf8');
    const env = await executeTool('read_file', { path: '.env' }, ctx);
    check('bloqueia leitura de .env', !env.ok);

    // 9. escrita desabilitada
    const noWrite = await executeTool(
      'write_file',
      { path: 'c.txt', content: 'x' },
      makeContext({ allowWrite: false }),
    );
    check('bloqueia escrita quando allowWrite=false', !noWrite.ok);

    // 10. binário recusado
    writeFileSync(join(root, 'bin.dat'), 'abc\u0000def', 'utf8');
    const binary = await executeTool('read_file', { path: 'bin.dat' }, ctx);
    check('recusa binário', !binary.ok);

    // 11. truncamento de saída
    writeFileSync(join(root, 'long.txt'), 'linha\n'.repeat(2000), 'utf8');
    const longRead = await executeTool(
      'read_file',
      { path: 'long.txt' },
      makeContext({ maxOutputChars: 200 }),
    );
    check('trunca saída', longRead.output.length <= 260 && longRead.output.includes('truncado'));

    // 12. run_command fora da allowlist
    const badCommand = await executeTool('run_command', { label: 'rm-rf' }, ctx);
    check('recusa comando fora da allowlist', !badCommand.ok);

    check('catálogo tem 25 ferramentas', TOOLS.length === 25);
    check('catálogo inclui ferramentas PE/DLL', TOOLS.some(tool => tool.name === 'inspect_pe') && TOOLS.some(tool => tool.name === 'disassemble_pe'));
    check('write_file exige leitura prévia', !(await executeTool(
      'write_file',
      { path: 'a.txt', content: 'sem leitura' },
      makeContext({ readPaths: new Set() }),
    )).ok);

    const createdForDelete = await executeTool('write_file', { path: 'del.txt', content: 'x' }, ctx);
    const unreadDelete = await executeTool('delete_file', { path: 'del.txt' }, makeContext());
    const deleted = await executeTool('delete_file', { path: 'del.txt' }, ctx);
    check(
      'delete_file exige leitura e remove',
      createdForDelete.ok && !unreadDelete.ok && deleted.ok && !existsSync(join(root, 'del.txt')),
    );
    check(
      'delete_file expõe resumo de alteração',
      deleted.meta?.path === 'del.txt'
      && deleted.meta?.change === 'delete'
      && deleted.meta?.added === 0
      && deleted.meta?.removed === 1
      && Boolean(deleted.meta?.diff?.includes('+++ /dev/null')),
    );

    // 13. ferramentas de rede/instalação/git desligadas por padrão
    const webOff = await executeTool('web_fetch', { url: 'https://example.com' }, ctx);
    check('web_fetch bloqueado com rede desligada', !webOff.ok && webOff.output.includes('desabilitado'));
    const browserOff = await executeTool('browser_navigate', { url: 'https://example.com' }, ctx);
    check('browser_navigate bloqueado com rede desligada', !browserOff.ok && browserOff.output.includes('desabilitado'));
    check(
      'catálogo inclui ferramentas de browser',
      ['browser_navigate', 'browser_act', 'browser_extract', 'browser_inspect', 'browser_close']
        .every(name => TOOLS.some(tool => tool.name === name)),
    );
    const instOff = await executeTool('npm_install', { packages: 'zod' }, ctx);
    check('npm_install bloqueado por padrão', !instOff.ok && instOff.output.includes('desabilitada'));
    const commitOff = await executeTool('git_commit', { message: 'x' }, ctx);
    check('git_commit bloqueado por padrão', !commitOff.ok);
    const prOff = await executeTool('create_pr', { title: 'x' }, ctx);
    check('create_pr bloqueado por padrão', !prOff.ok);

    // 14. política de rede: só https, sem hosts privados (não toca a rede)
    const netCtx = makeContext({ allowNetwork: true });
    const httpRes = await executeTool('web_fetch', { url: 'http://example.com' }, netCtx);
    check('web_fetch recusa http', !httpRes.ok && httpRes.output.includes('https'));
    const localhostRes = await executeTool('web_fetch', { url: 'https://localhost/x' }, netCtx);
    check('web_fetch recusa localhost', !localhostRes.ok);
    const privRes = await executeTool('web_fetch', { url: 'https://192.168.0.1/x' }, netCtx);
    check('web_fetch recusa IP privado', !privRes.ok);
    const restrictedCtx = makeContext({ allowNetwork: true, allowedDomains: ['example.com'] });
    const offDomain = await executeTool('web_fetch', { url: 'https://example.org/x' }, restrictedCtx);
    check('web_fetch respeita allowlist de domínio', !offDomain.ok && offDomain.output.includes('allowlist'));
    check(
      'isPrivateHost reconhece faixas internas',
      isPrivateHost('10.0.0.1')
        && isPrivateHost('127.0.0.1')
        && isPrivateHost('169.254.169.254')
        && isPrivateHost('intranet')
        && !isPrivateHost('example.com'),
    );

    // 15. install valida spec e exige confirmação (mesmo com autoApprove)
    const instCtx = makeContext({ allowInstall: true });
    const badPkg = await executeTool('npm_install', { packages: 'file:/etc/passwd' }, instCtx);
    check('npm_install recusa spec perigosa', !badPkg.ok);
    const noConfirm = await executeTool('npm_install', { packages: 'zod' }, instCtx);
    check('npm_install exige confirmação', !noConfirm.ok && noConfirm.output.includes('confirmação'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  if (failures > 0) {
    console.error(`\n${failures} verificação(ões) falharam.`);
    process.exitCode = 1;
  } else {
    console.log('\nTools smoke OK.');
  }
}

void main();
