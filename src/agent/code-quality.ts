// =============================================================
// Revisão automática de código gerado/gravado pelo agente.
//
// Valida sintaxe estrutural, correspondência entre linguagem e
// extensão, delimitadores e caracteres de arte/caixa em código
// executável. Quando o runtime correspondente está disponível,
// também executa um parser real (node --check, ast.parse, bash -n)
// para detectar SyntaxError antes de entregar a resposta.
// =============================================================
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';

export type CodeLanguage =
  | 'ts'
  | 'tsx'
  | 'js'
  | 'jsx'
  | 'python'
  | 'json'
  | 'html'
  | 'css'
  | 'shell'
  | 'sql'
  | 'go'
  | 'rust'
  | 'java'
  | 'c'
  | 'cpp'
  | 'cs'
  | 'php'
  | 'ruby'
  | 'yaml'
  | 'toml'
  | 'text';

export type CodeIssueKind = 'syntax' | 'language' | 'style' | 'runtime';

export interface CodeIssue {
  file: string;
  line: number;
  kind: CodeIssueKind;
  message: string;
}

interface ScanIssue {
  line: number;
  kind: CodeIssueKind;
  message: string;
}

interface ScanResult {
  code: string;
  issues: ScanIssue[];
}

const EXTENSIONS: Record<string, CodeLanguage> = {
  '.ts': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.tsx': 'tsx',
  '.js': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.jsx': 'jsx',
  '.py': 'python',
  '.pyw': 'python',
  '.json': 'json',
  '.html': 'html',
  '.htm': 'html',
  '.xml': 'html',
  '.svg': 'html',
  '.css': 'css',
  '.scss': 'css',
  '.sass': 'css',
  '.less': 'css',
  '.sh': 'shell',
  '.bash': 'shell',
  '.zsh': 'shell',
  '.ps1': 'shell',
  '.sql': 'sql',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.c': 'c',
  '.h': 'c',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.cs': 'cs',
  '.php': 'php',
  '.rb': 'ruby',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.toml': 'toml',
  '.md': 'text',
  '.txt': 'text',
  '.log': 'text',
  '.diff': 'text',
  '.patch': 'text',
  '.env': 'text',
  '.ini': 'text',
  '.cfg': 'text',
  '.conf': 'text',
};

const LABELS: Record<string, CodeLanguage> = {
  ts: 'ts',
  typescript: 'ts',
  tsx: 'tsx',
  js: 'js',
  javascript: 'js',
  mjs: 'js',
  cjs: 'js',
  jsx: 'jsx',
  py: 'python',
  python: 'python',
  python3: 'python',
  json: 'json',
  html: 'html',
  xml: 'html',
  svg: 'html',
  css: 'css',
  scss: 'css',
  sass: 'css',
  less: 'css',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  shell: 'shell',
  powershell: 'shell',
  ps1: 'shell',
  sql: 'sql',
  go: 'go',
  golang: 'go',
  rs: 'rust',
  rust: 'rust',
  java: 'java',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  'c++': 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  cs: 'cs',
  csharp: 'cs',
  'c#': 'cs',
  php: 'php',
  rb: 'ruby',
  ruby: 'ruby',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'toml',
  md: 'text',
  markdown: 'text',
  text: 'text',
  txt: 'text',
  plaintext: 'text',
  console: 'text',
  output: 'text',
  log: 'text',
  diff: 'text',
  patch: 'text',
  env: 'text',
};

const FAMILY: Record<CodeLanguage, string> = {
  ts: 'js',
  tsx: 'js',
  js: 'js',
  jsx: 'js',
  python: 'python',
  json: 'json',
  html: 'markup',
  css: 'css',
  shell: 'shell',
  sql: 'sql',
  go: 'go',
  rust: 'rust',
  java: 'managed',
  c: 'c',
  cpp: 'c',
  cs: 'managed',
  php: 'php',
  ruby: 'ruby',
  yaml: 'config',
  toml: 'config',
  text: 'text',
};

const BOX_DRAWING = /[\u2500-\u257f\u2580-\u259f]/;
const BALANCE_LANGUAGES = new Set<CodeLanguage>([
  'ts', 'tsx', 'js', 'jsx', 'python', 'json', 'css', 'go', 'rust',
  'java', 'c', 'cpp', 'cs', 'php', 'sql',
]);

function issue(line: number, message: string, kind: CodeIssueKind = 'syntax'): ScanIssue {
  return { line: Math.max(1, line), kind, message };
}

function startsAt(source: string, token: string, index: number): boolean {
  return source.startsWith(token, index);
}

function lineComments(language: CodeLanguage): string[] {
  switch (language) {
    case 'python':
    case 'ruby':
    case 'yaml':
    case 'toml':
      return ['#'];
    case 'shell':
      return ['#'];
    case 'sql':
      return ['--'];
    case 'php':
      return ['//', '#'];
    case 'json':
    case 'css':
      return [];
    default:
      return ['//'];
  }
}

function blockComments(language: CodeLanguage): Array<[string, string]> {
  if (language === 'html') return [['<!--', '-->']];
  if (language === 'ruby') return [['=begin', '=end']];
  if (language === 'json' || language === 'yaml' || language === 'toml') return [];
  return [['/*', '*/']];
}

function quoteChars(language: CodeLanguage): string {
  switch (language) {
    case 'python':
    case 'ruby':
    case 'shell':
    case 'php':
    case 'sql':
      return '\'"`';
    case 'yaml':
    case 'toml':
      return '\'"';
    case 'json':
      return '"';
    default:
      return '\'"`';
  }
}

function isRegexStart(source: string, index: number): boolean {
  let cursor = index - 1;
  while (cursor >= 0 && /\s/.test(source[cursor]!)) cursor -= 1;
  if (cursor < 0) return true;
  const previous = source[cursor]!;
  if ('(,=:[!&|?{};+-*%~^'.includes(previous)) return true;
  const before = source.slice(Math.max(0, cursor - 24), cursor + 1);
  return /\b(?:return|case|typeof|instanceof|in|of|new|delete|void|yield|await)\s*$/.test(before);
}

/** Troca comentários e strings por espaços, preservando linhas e o código real. */
function scanSource(source: string, language: CodeLanguage): ScanResult {
  const chars = source.split('');
  const issues: ScanIssue[] = [];
  const delimiters: Array<{ char: string; line: number }> = [];
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const comments = lineComments(language);
  const blocks = blockComments(language);
  const quotes = quoteChars(language);
  const balance = BALANCE_LANGUAGES.has(language);
  const lineTokens = language !== 'json' && language !== 'html';

  let state: 'code' | 'line' | 'block' | 'string' = 'code';
  let quote = '';
  let triple = false;
  let blockEnd = '';
  let escaped = false;
  let line = 1;
  let index = 0;

  const blank = (from: number, to: number): void => {
    for (let cursor = from; cursor < to && cursor < chars.length; cursor += 1) {
      if (source[cursor] !== '\n') chars[cursor] = ' ';
    }
  };

  while (index < source.length) {
    const char = source[index]!;

    if (char === '\n') {
      if (state === 'line') state = 'code';
      if (state === 'string' && !triple && quote !== '`') {
        issues.push(issue(line, 'string não terminada antes da quebra de linha'));
        state = 'code';
        quote = '';
        escaped = false;
      }
      line += 1;
      index += 1;
      continue;
    }

    if (state === 'line') {
      chars[index] = ' ';
      index += 1;
      continue;
    }

    if (state === 'block') {
      chars[index] = ' ';
      if (startsAt(source, blockEnd, index)) {
        blank(index, index + blockEnd.length);
        index += blockEnd.length;
        state = 'code';
        continue;
      }
      index += 1;
      continue;
    }

    if (state === 'string') {
      chars[index] = ' ';
      if (escaped) {
        escaped = false;
        index += 1;
        continue;
      }
      if (char === '\\') {
        escaped = true;
        index += 1;
        continue;
      }
      if (triple) {
        if (startsAt(source, quote, index)) {
          blank(index, index + quote.length);
          index += quote.length;
          state = 'code';
          triple = false;
          quote = '';
          continue;
        }
        index += 1;
        continue;
      }
      if (char === quote) {
        state = 'code';
        quote = '';
        index += 1;
        continue;
      }
      index += 1;
      continue;
    }

    if (language !== 'html' && BOX_DRAWING.test(char)) {
      issues.push(issue(
        line,
        `caractere de caixa/arte "${char}" em código executável (use apenas em comentário ou string)`,
        'style',
      ));
    }

    if (lineTokens) {
      const lineToken = comments.find(token => startsAt(source, token, index));
      if (lineToken) {
        blank(index, index + lineToken.length);
        index += lineToken.length;
        state = 'line';
        continue;
      }
    }

    const block = blocks.find(([open]) => startsAt(source, open, index));
    if (block) {
      blank(index, index + block[0].length);
      index += block[0].length;
      state = 'block';
      blockEnd = block[1];
      continue;
    }

    if (quotes.includes(char)) {
      if (language === 'python' && char !== '`'
        && (startsAt(source, char.repeat(3), index))) {
        quote = char.repeat(3);
        triple = true;
        blank(index, index + 3);
        index += 3;
        state = 'string';
        continue;
      }
      quote = char;
      triple = false;
      escaped = false;
      chars[index] = ' ';
      index += 1;
      state = 'string';
      continue;
    }

    if ((language === 'js' || language === 'ts' || language === 'jsx' || language === 'tsx')
      && char === '/' && isRegexStart(source, index)) {
      let cursor = index + 1;
      let inClass = false;
      let closed = false;
      while (cursor < source.length) {
        const current = source[cursor]!;
        if (current === '\\') {
          cursor += 2;
          continue;
        }
        if (current === '\n') break;
        if (current === '[') inClass = true;
        else if (current === ']') inClass = false;
        else if (current === '/' && !inClass) {
          cursor += 1;
          while (cursor < source.length && /[a-z]/i.test(source[cursor]!)) cursor += 1;
          closed = true;
          break;
        }
        cursor += 1;
      }
      if (closed) {
        blank(index, cursor);
        index = cursor;
        continue;
      }
    }

    if (balance) {
      if ('([{'.includes(char)) {
        delimiters.push({ char, line });
      } else if (')]}'.includes(char)) {
        const opening = delimiters.pop();
        if (!opening) {
          issues.push(issue(line, `delimitador de fechamento "${char}" sem abertura correspondente`));
        } else if (pairs[opening.char] !== char) {
          issues.push(issue(line, `delimitador "${char}" não corresponde a "${opening.char}" aberto na linha ${opening.line}`));
        }
      }
    }

    chars[index] = char;
    index += 1;
  }

  if (state === 'string') {
    issues.push(issue(line, `string iniciada com ${quote || 'aspas'} e não terminada`));
  }
  if (state === 'block') {
    issues.push(issue(line, `comentário de bloco sem fechamento (${blockEnd})`));
  }
  for (const opening of delimiters.slice(-4)) {
    issues.push(issue(opening.line, `delimitador "${opening.char}" aberto e não fechado`));
  }

  return { code: chars.join(''), issues };
}

interface ForeignSignal {
  language: CodeLanguage;
  label: string;
  pattern: RegExp;
}

const FOREIGN_SIGNALS: ForeignSignal[] = [
  { language: 'php', label: 'PHP', pattern: /<\?php\b/i },
  {
    language: 'python',
    label: 'Python',
    pattern: /^\s*(?:def|class)\s+[A-Za-z_]\w*\s*(?:\(|:)/m,
  },
  { language: 'python', label: 'Python', pattern: /^\s*from\s+[\w.]+\s+import\s+/m },
  { language: 'python', label: 'Python', pattern: /^\s*import\s+[\w.]+\s*$/m },
  { language: 'python', label: 'Python', pattern: /^\s*if\s+__name__\s*==\s*['"]__main__['"]\s*:/m },
  { language: 'js', label: 'JavaScript/TypeScript', pattern: /=>/m },
  { language: 'js', label: 'JavaScript/TypeScript', pattern: /^\s*(?:export\s+)?(?:async\s+)?function\s+/m },
  { language: 'js', label: 'JavaScript/TypeScript', pattern: /^\s*import\s+.+\s+from\s+['"]/m },
  { language: 'js', label: 'JavaScript/TypeScript', pattern: /^\s*export\s+(?:default|const|function|class)\b/m },
  { language: 'go', label: 'Go', pattern: /^\s*package\s+[a-z]\w*\s*$/m },
  { language: 'go', label: 'Go', pattern: /^\s*func\s+(?:\([^)]*\)\s*)?[A-Za-z_]\w*\s*\(/m },
  { language: 'rust', label: 'Rust', pattern: /^\s*fn\s+[a-z_]\w*\s*\(/m },
  { language: 'rust', label: 'Rust', pattern: /^\s*(?:let\s+mut|use\s+(?:std|crate|super)::)/m },
  { language: 'c', label: 'C/C++', pattern: /^\s*#include\s*[<"]/m },
  { language: 'c', label: 'C/C++', pattern: /^\s*(?:int|void)\s+main\s*\(/m },
  {
    language: 'java',
    label: 'Java/C#',
    pattern: /^\s*(?:public|private|protected)\s+(?:static\s+)?(?:class|interface|void|int|String)\b/m,
  },
  {
    language: 'sql',
    label: 'SQL',
    pattern: /^\s*(?:SELECT\s+[\s\S]{0,200}?\s+FROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|CREATE\s+TABLE)\b/im,
  },
  { language: 'html', label: 'HTML', pattern: /^\s*(?:<!DOCTYPE\s+html|<html[\s>])/im },
  { language: 'shell', label: 'Shell', pattern: /^#!\s*\/(?:usr\/bin\/env\s+)?(?:ba|z)?sh\b/m },
];

function foreignLanguageIssues(
  code: string,
  expected: CodeLanguage | undefined,
  file: string,
): ScanIssue[] {
  if (!expected || expected === 'text') return [];
  const expectedFamily = FAMILY[expected];
  const issues: ScanIssue[] = [];
  for (const signal of FOREIGN_SIGNALS) {
    if (FAMILY[signal.language] === expectedFamily) continue;
    const match = signal.pattern.exec(code);
    if (!match) continue;
    const line = code.slice(0, match.index).split('\n').length;
    issues.push(issue(
      line,
      `sintaxe de ${signal.label} detectada em ${file}; o conteúdo não corresponde à linguagem/extensão esperada`,
      'language',
    ));
    if (issues.length >= 3) break;
  }

  // Declarações const/let/var também existem em Go, Java e C#, então só
  // são tratadas como sinal de JavaScript em linguagens que nunca as usam.
  if (['python', 'php', 'ruby', 'shell', 'sql', 'config', 'json'].includes(expectedFamily)) {
    const declaration = /^\s*(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=/m.exec(code);
    if (declaration && !issues.some(item => item.message.includes('JavaScript/TypeScript'))) {
      issues.push(issue(
        code.slice(0, declaration.index).split('\n').length,
        `sintaxe de JavaScript/TypeScript detectada em ${file}; o conteúdo não corresponde à linguagem/extensão esperada`,
        'language',
      ));
    }
  }
  return issues;
}

function looksPartial(source: string): boolean {
  return /(?:^|\n)\s*(?:\.\.\.|…)/.test(source)
    || /^\s*[)\]}]+/.test(source)
    || /<\.\.\.>|TODO|FIXME|placeholder/i.test(source)
    || /\\\s*\n/.test(source);
}

/**
 * JSX quebra a análise de strings/delimitadores (texto como "Don't" e
 * parênteses soltos). Nesses arquivos mantemos só as checagens seguras:
 * caracteres de arte, mistura de linguagem e extensão.
 */
function looksLikeJsx(source: string): boolean {
  return /<[A-Za-z][\w.:-]*(?:\s|\/?>)/.test(source)
    || /<\/[A-Za-z][\w.:-]*\s*>/.test(source);
}

function parseLineFromPosition(source: string, position: number): number {
  return source.slice(0, Math.max(0, position)).split('\n').length;
}

function runNodeCheck(source: string): ScanIssue[] {
  const dir = mkdtempSync(join(tmpdir(), 'vaktor-syntax-'));
  const moduleSyntax = /(^|\n)\s*(?:import|export)\s/m.test(source);
  const file = join(dir, moduleSyntax ? 'snippet.mjs' : 'snippet.cjs');
  try {
    writeFileSync(file, source, 'utf8');
    const result = spawnSync('node', ['--check', file], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    if (result.error) return [];
    if (result.status === 0) return [];
    const output = `${result.stderr ?? ''}\n${result.stdout ?? ''}`.trim();
    const lineMatch = output.match(/snippet\.(?:mjs|cjs):(\d+)/);
    const messageMatch = output.match(/SyntaxError:\s*(.+)/);
    return [issue(
      lineMatch ? Number(lineMatch[1]) : 1,
      `SyntaxError validado pelo Node: ${(messageMatch?.[1] ?? output).slice(0, 300)}`,
      'runtime',
    )];
  } catch {
    return [];
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // limpeza best-effort
    }
  }
}

function runPythonCheck(source: string): ScanIssue[] {
  const dir = mkdtempSync(join(tmpdir(), 'vaktor-syntax-'));
  const file = join(dir, 'snippet.py');
  const script = 'import ast,sys; ast.parse(open(sys.argv[1], encoding="utf-8").read())';
  try {
    writeFileSync(file, source, 'utf8');
    let result = spawnSync('python', ['-c', script, file], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    if (result.error) {
      result = spawnSync('python3', ['-c', script, file], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      });
    }
    if (result.error || result.status === 0) return [];
    const output = `${result.stderr ?? ''}\n${result.stdout ?? ''}`.trim();
    const lineMatch = output.match(/line\s+(\d+)/i);
    const errorMatch = output.match(/(?:SyntaxError|IndentationError|TabError):\s*(.+)/);
    return [issue(
      lineMatch ? Number(lineMatch[1]) : 1,
      `SyntaxError validado pelo Python: ${(errorMatch?.[1] ?? output).slice(0, 300)}`,
      'runtime',
    )];
  } catch {
    return [];
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // limpeza best-effort
    }
  }
}

function runBashCheck(source: string): ScanIssue[] {
  const dir = mkdtempSync(join(tmpdir(), 'vaktor-syntax-'));
  const file = join(dir, 'snippet.sh');
  try {
    writeFileSync(file, source, 'utf8');
    const result = spawnSync('bash', ['-n', file], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    if (result.error || result.status === 0) return [];
    const output = `${result.stderr ?? ''}\n${result.stdout ?? ''}`.trim();
    const lineMatch = output.match(/snippet\.sh:\s*line\s+(\d+)/i);
    return [issue(
      lineMatch ? Number(lineMatch[1]) : 1,
      `erro de sintaxe validado pelo bash: ${output.slice(0, 300)}`,
      'runtime',
    )];
  } catch {
    return [];
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // limpeza best-effort
    }
  }
}

function runtimeIssues(source: string, language: CodeLanguage): ScanIssue[] {
  switch (language) {
    case 'json': {
      try {
        JSON.parse(source);
        return [];
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const position = Number((message.match(/position\s+(\d+)/i))?.[1] ?? 0);
        return [issue(
          parseLineFromPosition(source, position),
          `JSON inválido: ${message.slice(0, 300)}`,
          'runtime',
        )];
      }
    }
    case 'js':
      return runNodeCheck(source);
    case 'python':
      return runPythonCheck(source);
    case 'shell':
      return runBashCheck(source);
    default:
      return [];
  }
}

function validateSource(
  source: string,
  expected: CodeLanguage | undefined,
  file: string,
  options: { runtime: boolean },
): ScanIssue[] {
  const partial = looksPartial(source);
  const jsx = expected !== undefined
    && ['js', 'jsx', 'ts', 'tsx'].includes(expected)
    && looksLikeJsx(source);
  const scanned = scanSource(source, expected ?? 'text');
  const scannedIssues = jsx
    ? scanned.issues.filter(item => item.kind !== 'syntax')
    : scanned.issues;
  const issues = partial
    ? scannedIssues.filter(item => item.kind !== 'syntax')
    : [...scannedIssues, ...foreignLanguageIssues(scanned.code, expected, file)];
  if (options.runtime && expected && !jsx) {
    issues.push(...runtimeIssues(source, expected));
  }
  const seen = new Set<string>();
  return issues.filter(item => {
    const key = `${item.line}:${item.kind}:${item.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function languageFromPath(path: string): CodeLanguage {
  return EXTENSIONS[extname(path).toLowerCase()] ?? 'text';
}

export function languageFromLabel(label: string): CodeLanguage | undefined {
  const clean = label.trim().toLowerCase().replace(/^language-/, '').split(/\s+/)[0] ?? '';
  return LABELS[clean];
}

function toIssues(file: string, items: readonly ScanIssue[]): CodeIssue[] {
  return items.map(item => ({
    file,
    line: item.line,
    kind: item.kind,
    message: item.message,
  }));
}

export function validateCodeText(text: string): CodeIssue[] {
  const issues: CodeIssue[] = [];
  const fence = /```([^\n`]*)\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  let block = 0;
  while ((match = fence.exec(text)) !== null) {
    block += 1;
    const label = (match[1] ?? '').trim();
    const source = (match[2] ?? '').replace(/\r\n/g, '\n');
    const language = languageFromLabel(label);
    if (!language || language === 'text' || source.trim().length === 0) continue;
    const file = `resposta (bloco ${block}${label ? `, ${label}` : ''})`;
    issues.push(...toIssues(file, validateSource(source, language, file, { runtime: false })));
    if (issues.length >= 20) break;
  }
  return issues.slice(0, 20);
}

export function validateWorkspaceFiles(
  workdir: string,
  files: readonly string[],
): CodeIssue[] {
  const root = resolve(workdir);
  const issues: CodeIssue[] = [];
  const seen = new Set<string>();

  for (const raw of files) {
    const file = raw.trim().replace(/\\/g, '/');
    if (!file || seen.has(file)) continue;
    seen.add(file);
    const absolute = isAbsolute(file) ? resolve(file) : resolve(root, file);
    const relativePath = relative(root, absolute);
    if (relativePath.startsWith('..') || isAbsolute(relativePath)) continue;
    if (!existsSync(absolute)) continue;
    const language = languageFromPath(absolute);
    if (language === 'text') continue;

    let source = '';
    try {
      source = readFileSync(absolute, 'utf8');
    } catch {
      continue;
    }
    if (source.length > 400_000) continue;

    issues.push(...toIssues(
      relativePath.replace(/\\/g, '/'),
      validateSource(source, language, relativePath.replace(/\\/g, '/'), { runtime: true }),
    ));
    if (issues.length >= 20) break;
  }

  return issues.slice(0, 20);
}

export function formatCodeQualityFeedback(issues: readonly CodeIssue[]): string {
  const lines = issues.slice(0, 16).map(item =>
    `- ${item.file}:${item.line} [${item.kind}] ${item.message}`);
  return [
    '## REVISÃO AUTOMÁTICA DE CÓDIGO FALHOU',
    lines.join('\n'),
    '',
    'Corrija os problemas acima antes de concluir. Regras obrigatórias:',
    '- A linguagem e a sintaxe devem corresponder à extensão do arquivo.',
    '- Não misture sintaxe de outra linguagem no mesmo arquivo.',
    '- Não use caracteres de caixa/arte (╔, ═, ║, ┌, ─) em código executável fora de comentário ou string.',
    '- Use write_file ou apply_patch para aplicar a correção e depois valide novamente.',
  ].join('\n');
}
