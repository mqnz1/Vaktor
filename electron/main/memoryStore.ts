// =============================================================
// Aprendizado contínuo: memória estruturada persistida em
// %LOCALAPPDATA%\Vaktor\memory-store.json (escrita atômica),
// com regras globais, perfil por projeto e lições de reforço.
// =============================================================
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export interface MemoryStoreItem {
  id: string;
  text: string;
  updatedAt: number;
  hits: number;
}

export interface ProjectMemoryProfile {
  stack?: string;
  commands: string[];
  conventions: string[];
  resolvedIssues: string[];
  updatedAt: number;
}

export interface MemoryStoreData {
  version: 1;
  autoLearn: boolean;
  globalRules: MemoryStoreItem[];
  projects: Record<string, ProjectMemoryProfile>;
  lessons: MemoryStoreItem[];
}

const MAX_GLOBAL = 40;
const MAX_LESSONS = 60;
const MAX_PROJECT_COMMANDS = 12;

function normalizeKey(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 160);
}

function emptyStore(): MemoryStoreData {
  return { version: 1, autoLearn: true, globalRules: [], projects: {}, lessons: [] };
}

function asItems(value: unknown): MemoryStoreItem[] {
  if (!Array.isArray(value)) return [];
  const out: MemoryStoreItem[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    if (typeof record['id'] !== 'string' || typeof record['text'] !== 'string') continue;
    out.push({
      id: record['id'],
      text: record['text'],
      updatedAt: typeof record['updatedAt'] === 'number' ? record['updatedAt'] : 0,
      hits: typeof record['hits'] === 'number' ? record['hits'] : 1,
    });
  }
  return out;
}

function sanitizeStore(parsed: unknown): MemoryStoreData {
  const store = emptyStore();
  if (!parsed || typeof parsed !== 'object') return store;
  const record = parsed as Record<string, unknown>;
  store.autoLearn = record['autoLearn'] !== false;
  store.globalRules = asItems(record['globalRules']).slice(0, MAX_GLOBAL);
  store.lessons = asItems(record['lessons']).slice(0, MAX_LESSONS);
  const projects = record['projects'];
  if (projects && typeof projects === 'object') {
    for (const [key, value] of Object.entries(projects as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const profile = value as Partial<ProjectMemoryProfile>;
      store.projects[key] = {
        ...(typeof profile.stack === 'string' ? { stack: profile.stack } : {}),
        commands: Array.isArray(profile.commands) ? profile.commands.filter(item => typeof item === 'string').slice(0, MAX_PROJECT_COMMANDS) : [],
        conventions: Array.isArray(profile.conventions) ? profile.conventions.filter(item => typeof item === 'string').slice(0, 20) : [],
        resolvedIssues: Array.isArray(profile.resolvedIssues) ? profile.resolvedIssues.filter(item => typeof item === 'string').slice(0, 20) : [],
        updatedAt: typeof profile.updatedAt === 'number' ? profile.updatedAt : 0,
      };
    }
  }
  return store;
}

export class MemoryStore {
  private data: MemoryStoreData;

  constructor(private readonly filePath: string) {
    this.data = this.load();
  }

  static normalizeWorkdir(workdir: string): string {
    return resolve(workdir).replace(/\\/g, '/').toLowerCase();
  }

  snapshot(): MemoryStoreData {
    return JSON.parse(JSON.stringify(this.data)) as MemoryStoreData;
  }

  setAutoLearn(enabled: boolean): void {
    this.data.autoLearn = enabled;
    this.save();
  }

  clearProjectLessons(workdir: string): void {
    delete this.data.projects[MemoryStore.normalizeWorkdir(workdir)];
    this.save();
  }

  clearAll(): void {
    this.data = emptyStore();
    this.save();
  }

  upsertGlobalRule(text: string): MemoryStoreItem | null {
    return this.upsert(this.data.globalRules, text, MAX_GLOBAL);
  }

  upsertLesson(text: string): MemoryStoreItem | null {
    return this.upsert(this.data.lessons, text, MAX_LESSONS);
  }

  updateItem(category: 'global' | 'lesson', id: string, text: string): boolean {
    const list = category === 'global' ? this.data.globalRules : this.data.lessons;
    const item = list.find(entry => entry.id === id);
    if (!item || !text.trim()) return false;
    item.text = text.trim().slice(0, 500);
    item.updatedAt = Date.now();
    this.save();
    return true;
  }

  removeItem(category: 'global' | 'lesson', id: string): boolean {
    const list = category === 'global' ? this.data.globalRules : this.data.lessons;
    const before = list.length;
    const kept = list.filter(entry => entry.id !== id);
    if (kept.length === before) return false;
    if (category === 'global') this.data.globalRules = kept;
    else this.data.lessons = kept;
    this.save();
    return true;
  }

  rememberProjectCommand(workdir: string, command: string): void {
    const profile = this.profileFor(workdir);
    const clean = command.trim().slice(0, 200);
    if (!clean || profile.commands.includes(clean)) return;
    profile.commands = [...profile.commands, clean].slice(-MAX_PROJECT_COMMANDS);
    profile.updatedAt = Date.now();
    this.save();
  }

  rememberStack(workdir: string, stack: string): void {
    const profile = this.profileFor(workdir);
    if (profile.stack === stack) return;
    profile.stack = stack;
    profile.updatedAt = Date.now();
    this.save();
  }

  private profileFor(workdir: string): ProjectMemoryProfile {
    const key = MemoryStore.normalizeWorkdir(workdir);
    const existing = this.data.projects[key];
    if (existing) return existing;
    const created: ProjectMemoryProfile = { commands: [], conventions: [], resolvedIssues: [], updatedAt: 0 };
    this.data.projects[key] = created;
    return created;
  }

  private upsert(list: MemoryStoreItem[], text: string, max: number): MemoryStoreItem | null {
    const clean = text.replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!clean) return null;
    const key = normalizeKey(clean);
    const existing = list.find(item => normalizeKey(item.text) === key);
    if (existing) {
      existing.hits += 1;
      existing.updatedAt = Date.now();
      this.save();
      return existing;
    }
    const item: MemoryStoreItem = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      text: clean,
      updatedAt: Date.now(),
      hits: 1,
    };
    list.push(item);
    while (list.length > max) list.shift();
    this.save();
    return item;
  }

  private load(): MemoryStoreData {
    try {
      if (!existsSync(this.filePath)) return emptyStore();
      return sanitizeStore(JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown);
    } catch {
      return emptyStore();
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const temp = `${this.filePath}.${process.pid}.tmp`;
      writeFileSync(temp, `${JSON.stringify(this.data, null, 2)}\n`, 'utf8');
      renameSync(temp, this.filePath);
    } catch {
      // Memória é best-effort: nunca derruba a conversa.
    }
  }
}

const EXPLICIT_RULE_PATTERNS: RegExp[] = [
  /\b(?:não|nao|nunca)\s+(?:faça|faca|use|cries|coloques)\b[^.\n]{0,140}/i,
  /\b(?:usa|sempre usa|utiliza)\s+sempre\b[^.\n]{0,140}/i,
  /\bcoloca\s+(?:os\s+)?(?:ficheiros|arquivos)\s+em\b[^.\n]{0,140}/i,
  /\bprefiro\s+(?:que\s+)?(?:respondas|us[ae]s?)\b[^.\n]{0,140}/i,
  /\b(?:regra|lembra(?:-te)?|guarda)\s*[:\-]\s*[^.\n]{1,160}/i,
];

const COMMAND_LABELS = ['typecheck', 'build', 'test', 'lint', 'smoke', 'electron:dist'];

export function extractLearnableRules(userText: string): string[] {
  const rules: string[] = [];
  for (const pattern of EXPLICIT_RULE_PATTERNS) {
    const match = pattern.exec(userText);
    if (match?.[0]) rules.push(match[0].trim());
  }
  return [...new Set(rules)].slice(0, 3);
}

export function detectProjectStack(workdir: string): string | undefined {
  try {
    const marker = (file: string): boolean => existsSync(`${workdir}/${file}`);
    if (marker('package.json')) return 'Node/TypeScript (package.json)';
    if (marker('Cargo.toml')) return 'Rust (Cargo.toml)';
    if (marker('pyproject.toml') || marker('requirements.txt')) return 'Python';
    if (marker('go.mod')) return 'Go';
  } catch {
    return undefined;
  }
  return undefined;
}

export function successfulCommandLabels(
  tools: Array<{ name: string; args: Record<string, unknown>; ok: boolean }>,
): string[] {
  const labels: string[] = [];
  for (const tool of tools) {
    if (!tool.ok || tool.name !== 'run_command') continue;
    const label = typeof tool.args['label'] === 'string' ? tool.args['label'] : '';
    if (label && COMMAND_LABELS.some(item => label.toLowerCase().includes(item))) {
      labels.push(label.trim());
    }
  }
  return [...new Set(labels)].slice(0, 3);
}

export function relevantLessons(data: MemoryStoreData, prompt: string, maxItems = 4): MemoryStoreItem[] {
  const tokens = prompt.toLowerCase().split(/[^a-z0-9]+/).filter(token => token.length >= 4);
  const scored = data.lessons.map(item => {
    const haystack = item.text.toLowerCase();
    const score = tokens.reduce((sum, token) => sum + (haystack.includes(token) ? 1 : 0), 0) + Math.min(2, item.hits);
    return { item, score };
  });
  return scored
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score || b.item.updatedAt - a.item.updatedAt)
    .slice(0, maxItems)
    .map(entry => entry.item);
}

export function buildLearnedMemoryBlock(
  data: MemoryStoreData,
  workdir: string,
  prompt: string,
  maxChars = 1800,
): string {
  if (!data.autoLearn && data.globalRules.length === 0 && data.lessons.length === 0) return '';
  const lines: string[] = [];
  if (data.globalRules.length > 0) {
    lines.push('Regras globais do usuário:');
    for (const rule of data.globalRules.slice(-8)) lines.push(`- ${rule.text}`);
  }
  const profile = data.projects[MemoryStore.normalizeWorkdir(workdir)];
  if (profile) {
    const parts: string[] = [];
    if (profile.stack) parts.push(`stack: ${profile.stack}`);
    if (profile.commands.length > 0) parts.push(`comandos validados: ${profile.commands.join(', ')}`);
    if (parts.length > 0) lines.push(`Projeto atual: ${parts.join('; ')}`);
  }
  const lessons = relevantLessons(data, prompt);
  if (lessons.length > 0) {
    lines.push('Lições relevantes:');
    for (const lesson of lessons) lines.push(`- ${lesson.text}`);
  }
  if (lines.length === 0) return '';
  return `## MEMÓRIA APRENDIDA\n${lines.join('\n')}`.slice(0, maxChars);
}
