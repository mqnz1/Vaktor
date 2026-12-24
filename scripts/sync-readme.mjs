#!/usr/bin/env node
// Sincroniza o bloco dinamico do README entre marcadores.
// Deterministico, UTF-8 sem BOM, LF. Sem janelas visiveis.
import { readFileSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const readmePath = join(root, 'README.md');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const startMarker = '<!-- VAKTOR:AUTO_CHANGELOG:START -->';
const endMarker = '<!-- VAKTOR:AUTO_CHANGELOG:END -->';

function gitHead() {
  try {
    return execSync('git rev-parse --short HEAD', { cwd: root, encoding: 'utf8' }).trim();
  } catch {
    return 'sem-commit';
  }
}

function changedFiles() {
  try {
    const out = execSync('git status --porcelain', { cwd: root, encoding: 'utf8' });
    return out.split('\n').map(line => line.trim()).filter(Boolean).length;
  } catch {
    return 0;
  }
}

const raw = readFileSync(readmePath, 'utf8');
const start = raw.indexOf(startMarker);
const end = raw.indexOf(endMarker);
if (start === -1 || end === -1 || end < start) {
  console.error('Marcadores VAKTOR:AUTO_CHANGELOG nao encontrados no README.md.');
  process.exit(1);
}

const now = new Date().toISOString();
const block = [
  startMarker,
  '',
  `Atualizado em ${now} — Vaktor v${pkg.version} (HEAD ${gitHead()}, ${changedFiles()} alteracoes na arvore).`,
  '',
  '- Teste de modelos por provedor com timeout/cancelamento, backup e restauracao do providers.json.',
  '- Teste de chaves/modelos do Echo Free e pool de chaves com rotacao e cooldown.',
  '- Ferramentas de desktop (apps, OCR, captura de janela), MCP, orquestrador e anexos de PDF/documentos.',
  '- Memoria continua com /memory e /remember; interface enxuta com medidor de contexto.',
  '- Otimizacoes de empacotamento (asar) e sincronizacao automatica deste README no build.',
  '',
  endMarker,
].join('\n');

const before = raw.slice(0, start);
const after = raw.slice(end + endMarker.length);
const next = `${before}${block}${after}`.replace(/\r\n?/g, '\n');
if (next !== raw) {
  writeFileSync(readmePath, next, 'utf8');
}
