// =============================================================
// Abertura de aplicativos locais no Windows sem PowerShell:
// URI -> .lnk do Menu Iniciar -> .exe instalado -> PowerShell (último recurso).
// =============================================================
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { shell } from 'electron';

export interface OpenAppResult {
  ok: boolean;
  error?: string;
  path?: string;
  method?: 'uri' | 'shortcut' | 'executable' | 'powershell';
}

interface AppDefinition {
  keys: readonly string[];
  uri?: string;
  files: readonly string[];
  directories?: readonly string[];
}

const APPS: readonly AppDefinition[] = [
  { keys: ['discord'], uri: 'discord://', files: ['discord.exe'] },
  { keys: ['whatsapp'], uri: 'whatsapp://', files: ['whatsapp.exe'] },
  { keys: ['spotify'], uri: 'spotify://', files: ['spotify.exe'] },
  {
    keys: ['chrome', 'google chrome'],
    files: ['chrome.exe'],
    directories: [join('Google', 'Chrome', 'Application')],
  },
  {
    keys: ['code', 'vscode', 'visual studio code'],
    files: ['code.exe'],
    directories: [join('Microsoft VS Code'), join('Microsoft VS Code', 'bin')],
  },
  { keys: ['explorer', 'file explorer', 'explorador de arquivos'], files: ['explorer.exe'] },
];

const MAX_ENTRIES = 12000;
const SKIP_DIRS = new Set(['node_modules', '$recycle.bin', 'windowsapps', '.git', 'temp']);

function envPath(name: string): string {
  return process.env[name]?.trim() ?? '';
}

function searchRoots(): string[] {
  const roots = [
    envPath('APPDATA') ? join(envPath('APPDATA'), 'Microsoft', 'Windows', 'Start Menu', 'Programs') : '',
    envPath('PROGRAMDATA') ? join(envPath('PROGRAMDATA'), 'Microsoft', 'Windows', 'Start Menu', 'Programs') : '',
    envPath('LOCALAPPDATA') ? join(envPath('LOCALAPPDATA'), 'Programs') : '',
    envPath('LOCALAPPDATA'),
    envPath('PROGRAMFILES'),
    envPath('PROGRAMFILES(X86)'),
    envPath('WINDIR'),
  ].filter(Boolean);
  return [...new Set(roots)];
}

function walk(root: string, depth: number, visited: { count: number }): string[] {
  if (depth > 4 || visited.count > MAX_ENTRIES) return [];
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const entry of entries) {
    if (++visited.count > MAX_ENTRIES) break;
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name.toLowerCase())) continue;
      found.push(...walk(path, depth + 1, visited));
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      found.push(path);
    }
  }
  return found;
}

function findInstalledFile(name: string, definition: AppDefinition | null): string | null {
  const keys = definition?.keys ?? [name.trim().toLowerCase().replace(/[^a-z0-9]/g, '')];
  const files = definition?.files ?? [`${keys[0] ?? ''}.exe`];
  const wanted = files.map(file => file.toLowerCase());
  const extraDirs = definition?.directories ?? [];
  const roots = [...searchRoots()];
  for (const extra of extraDirs) {
    for (const base of [envPath('PROGRAMFILES'), envPath('PROGRAMFILES(X86)'), envPath('LOCALAPPDATA')]) {
      if (base) roots.push(join(base, extra));
    }
  }

  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const root of [...new Set(roots)]) {
    if (seen.has(root)) continue;
    seen.add(root);
    if (!existsSync(root)) continue;
    candidates.push(...walk(root, 0, { count: 0 }));
  }

  const score = (path: string): number => {
    const file = basename(path).toLowerCase();
    if (!wanted.some(wantedFile => file === wantedFile || file.endsWith(`.lnk`) && file.replace(/\.lnk$/, '') === wantedFile.replace(/\.exe$/, ''))) {
      return -1;
    }
    const lower = path.toLowerCase();
    if (lower.includes('start menu')) return 3;
    if (extraDirs.some(dir => lower.includes(dir.toLowerCase()))) return 2;
    return 1;
  };
  return candidates
    .map(path => ({ path, rank: score(path) }))
    .filter(candidate => candidate.rank >= 0)
    .sort((a, b) => b.rank - a.rank)[0]?.path ?? null;
}

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

async function openWithUri(uri: string): Promise<boolean> {
  try {
    await shell.openExternal(uri);
    return true;
  } catch {
    return false;
  }
}

function openWithFallback(name: string): OpenAppResult {
  const command = [
    "try { Start-Process -FilePath " + psQuote(name) + " -ErrorAction Stop; Write-Output 'VAKTOR_APP_OK' }",
    "catch { Write-Output ('VAKTOR_APP_ERR: ' + $_.Exception.Message); exit 1 }",
  ].join(' ');
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', command],
    { windowsHide: true, encoding: 'utf8', timeout: 20_000 },
  );
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
  if (result.status === 0 && output.includes('VAKTOR_APP_OK')) {
    return { ok: true, method: 'powershell' };
  }
  const detail = output.split('\n').find(line => line.includes('VAKTOR_APP_ERR'))?.replace('VAKTOR_APP_ERR:', '').trim();
  return {
    ok: false,
    error: `Aplicativo "${name}" não encontrado nesta máquina${detail ? `: ${detail}` : '. Verifique o nome ou instale o aplicativo.'}`,
  };
}

export async function openLocalApp(input: string): Promise<OpenAppResult> {
  const name = input.trim();
  if (!name) return { ok: false, error: 'Informe o nome do aplicativo.' };
  if (process.platform !== 'win32') {
    return { ok: false, error: 'Abertura de aplicativos locais só é suportada no Windows.' };
  }

  const normalized = name.toLowerCase();
  const definition = APPS.find(app => app.keys.some(key => normalized === key || normalized.includes(key))) ?? null;

  if (definition?.uri && await openWithUri(definition.uri)) {
    return { ok: true, method: 'uri' };
  }

  const path = findInstalledFile(name, definition);
  if (path) {
    if (path.toLowerCase().endsWith('.lnk')) {
      try {
        const error = await shell.openPath(path);
        if (!error) return { ok: true, path, method: 'shortcut' };
      } catch {
        // tenta o executável abaixo
      }
    } else {
      try {
        const child = spawn(path, [], { detached: true, stdio: 'ignore', windowsHide: true });
        child.unref();
        return { ok: true, path, method: 'executable' };
      } catch {
        // fallback abaixo
      }
    }
  }

  return openWithFallback(name);
}
