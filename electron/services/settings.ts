import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { safeStorage } from 'electron';
import { normalizeToolPermissions, type ToolPermissions } from '../../src/tools/permissions.js';
import { redactSecretText } from '../../src/text/sanitize.js';
import type { ApiKeyEntry } from '../shared/contract.js';

const SECRET_SUFFIX = /(?:_API_KEY|_API_KEYS|_API_KEY_POOL|_TOKEN|_COOKIE)$/;
const ENV_KEY = /^[A-Z][A-Z0-9_]*$/;

export async function safeStorageEncryptionAvailable(): Promise<boolean> {
  try {
    return await safeStorage.isAsyncEncryptionAvailable();
  } catch {
    return false;
  }
}

export async function decryptSafeStorageString(encrypted: Buffer): Promise<string> {
  let decrypted = await safeStorage.decryptStringAsync(encrypted);
  if (decrypted.shouldReEncrypt) {
    decrypted = await safeStorage.decryptStringAsync(encrypted);
  }
  return decrypted.result;
}

const KNOWN_KEYS: ReadonlyArray<{ key: string; label: string; group: string }> = [
  { key: 'OPENROUTER_API_KEY', label: 'OpenRouter', group: 'Roteadores' },
  { key: 'GEMINI_API_KEY', label: 'Google Gemini', group: 'Provedores' },
  { key: 'GROQ_API_KEY', label: 'Groq', group: 'Provedores' },
  { key: 'OPENAI_API_KEY', label: 'OpenAI', group: 'Provedores' },
  { key: 'ANTHROPIC_API_KEY', label: 'Anthropic', group: 'Provedores' },
  { key: 'PUTER_API_KEY', label: 'Puter', group: 'Provedores' },
  { key: 'ECHO_API_KEY', label: 'Echo Free', group: 'Provedores' },
  { key: 'REQUESTY_API_KEY', label: 'Requesty', group: 'Roteadores' },
  { key: 'KILO_API_KEY', label: 'Kilo', group: 'Roteadores' },
  { key: 'FTAI_API_KEY', label: 'FT AI', group: 'Roteadores' },
  { key: 'NVIDIA_API_KEY', label: 'NVIDIA', group: 'Provedores' },
  { key: 'APINEX_API_KEY', label: 'APINEX', group: 'Provedores' },
  { key: 'OPENCODE_API_KEY', label: 'OpenCode', group: 'Roteadores' },
  { key: 'HARBOR_API_KEY', label: 'Harbor', group: 'Roteadores' },
  { key: 'AGENTROUTER_API_KEY', label: 'AgentRouter', group: 'Roteadores' },
  { key: 'NUMES_API_KEY', label: 'Numes', group: 'Roteadores' },
  { key: 'NIGHTROUTER_API_KEY', label: 'NightRouter', group: 'Roteadores' },
  { key: 'ITERACOMPUTE_API_KEY', label: 'Itera Compute', group: 'Provedores' },
  { key: 'QODER_API_KEY', label: 'Qoder', group: 'Provedores' },
  { key: 'QRONOS_API_KEY', label: 'Qronos AI', group: 'Provedores' },
  { key: 'ZRO_API_KEY', label: 'Zro', group: 'Provedores' },
  { key: 'UNOROUTER_API_KEY', label: 'UnoRouter', group: 'Provedores' },
  { key: 'DEEPAI_API_KEY', label: 'DeepAI', group: 'Provedores' },
  { key: 'VYCEAI_API_KEY', label: 'Vyce AI', group: 'Provedores' },
  { key: 'LLMSRELAY_API_KEY', label: 'LLMsRelay', group: 'Provedores' },
];

const KNOWN_KEY_NAMES = new Set(KNOWN_KEYS.map(entry => entry.key));

const DEFAULT_KEYS: ReadonlyArray<{ key: string; label: string; group: string }> = [
  { key: 'ECHO_API_KEY', label: 'Echo Free', group: 'Provedores' },
];

function poolKeyFor(key: string): string {
  return key.endsWith('_API_KEY') ? `${key.slice(0, -8)}_API_KEYS` : `${key}_POOL`;
}

function alternatePoolKeyFor(key: string): string | null {
  return key.endsWith('_API_KEY') ? `${key.slice(0, -8)}_API_KEY_POOL` : null;
}

function isPoolKey(key: string): boolean {
  return key.endsWith('_API_KEYS') || key.endsWith('_API_KEY_POOL');
}

function normalizePool(value: string): string {
  const keys: string[] = [];
  for (const part of value.split(/[,;\r\n]+/)) {
    const key = part.trim();
    if (key && !keys.includes(key)) keys.push(key);
  }
  return keys.join(',');
}

function storedPool(secrets: Record<string, string>, key: string): string {
  const canonical = secrets[poolKeyFor(key)] ?? '';
  const alternate = alternatePoolKeyFor(key);
  const legacy = alternate ? secrets[alternate] ?? '' : '';
  return normalizePool([canonical, legacy].filter(Boolean).join(','));
}

let appliedSecretKeys = new Set<string>();

function writeAtomic(path: string, data: string | Uint8Array | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomBytes(5).toString('hex')}.tmp`;
  writeFileSync(temp, typeof data === 'string' ? data : new Uint8Array(data));
  try {
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

export function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

export interface SettingsLine {
  key: string;
  value: string;
}

export function parseSettings(text: string): SettingsLine[] {
  const entries: SettingsLine[] = [];
  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    entries.push({
      key,
      value: line.slice(eq + 1).trim().replace(/^["']|["']$/g, ''),
    });
  }
  return entries;
}

export class SettingsStore {
  readonly settingsPath: string;
  readonly secretsPath: string;
  readonly legacySecretsPath: string;
  readonly providersPath: string;
  readonly runsDir: string;
  readonly logsDir: string;

  constructor(readonly dataDir: string) {
    this.settingsPath = join(dataDir, 'settings.ini');
    this.secretsPath = join(dataDir, 'secrets.bin');
    this.legacySecretsPath = join(dataDir, 'secrets.json');
    this.providersPath = join(dataDir, 'providers.json');
    this.runsDir = join(dataDir, 'runs');
    this.logsDir = join(dataDir, 'logs');
  }

  ensureLayout(templateCandidates: string[] = []): void {
    mkdirSync(this.dataDir, { recursive: true });
    mkdirSync(this.runsDir, { recursive: true });
    mkdirSync(this.logsDir, { recursive: true });
    for (const file of [join(this.logsDir, 'vaktor.log'), join(this.logsDir, 'error.log')]) {
      if (!existsSync(file)) writeFileSync(file, '', 'utf8');
    }
    // Remove o arquivo legado de edição externa. As chaves agora vivem
    // exclusivamente no armazenamento seguro interno do Vaktor.
    rmSync(join(this.dataDir, 'api-keys.txt'), { force: true });
    if (!existsSync(this.providersPath)) {
      const legacyProviders = join(homedir(), '.vaktor', 'providers.json');
      if (existsSync(legacyProviders)) {
        try {
          copyFileSync(legacyProviders, this.providersPath);
        } catch {
          // Migração best-effort; o arquivo legado continua no lugar antigo.
        }
      }
    }
    if (!existsSync(this.settingsPath)) {
      const template = templateCandidates.find(candidate => existsSync(candidate));
      if (template) {
        copyFileSync(template, this.settingsPath);
      } else {
        writeFileSync(
          this.settingsPath,
          [
            '# Vaktor - configuração',
            '# Chaves de API podem ser editadas dentro do aplicativo.',
            'DEFAULT_MODEL=auto',
            'CREDIT_BUDGET_USD=1.00',
            'ENABLE_AGENT=true',
            'PERMISSIONS_SCOPE=project',
            'PERMISSIONS_FILES=true',
            'PERMISSIONS_TERMINAL=true',
            'PERMISSIONS_WEB=true',
            'PERMISSIONS_NETWORK=true',
            'PERMISSIONS_ADMIN=false',
            '',
          ].join('\n'),
          'utf8',
        );
      }
    }
  }

  readSettings(): SettingsLine[] {
    return parseSettings(readText(this.settingsPath));
  }

  getSetting(key: string): string | undefined {
    return this.readSettings().find(entry => entry.key === key)?.value;
  }

  setSetting(key: string, value: string | null): void {
    const text = readText(this.settingsPath).replace(/\r\n/g, '\n');
    const lines = text.split('\n');
    const matcher = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`);
    const next = value === null ? [] : [`${key}=${value}`];
    let replaced = false;
    const output: string[] = [];
    for (const line of lines) {
      if (matcher.test(line)) {
        if (!replaced) {
          output.push(...next);
          replaced = true;
        }
        continue;
      }
      output.push(line);
    }
    if (!replaced && value !== null) output.push(...next);
    writeAtomic(this.settingsPath, `${output.join('\n').replace(/\n+$/, '')}\n`);
  }

  getPermissions(): ToolPermissions {
    const values = new Map(this.readSettings().map(entry => [entry.key, entry.value]));
    const bool = (key: string, fallback: boolean): boolean => {
      const raw = values.get(key);
      if (raw === undefined || raw.trim() === '') return fallback;
      return !/^(0|false|no|off|nao|não)$/i.test(raw.trim());
    };
    return normalizeToolPermissions({
      scope: values.get('PERMISSIONS_SCOPE') === 'all' ? 'all' : 'project',
      files: bool('PERMISSIONS_FILES', true),
      terminal: bool('PERMISSIONS_TERMINAL', true),
      web: bool('PERMISSIONS_WEB', true),
      network: bool('PERMISSIONS_NETWORK', true),
      admin: bool('PERMISSIONS_ADMIN', false),
    });
  }

  savePermissions(input: Partial<ToolPermissions> | null | undefined): ToolPermissions {
    const permissions = normalizeToolPermissions(input);
    this.setSetting('PERMISSIONS_SCOPE', permissions.scope);
    this.setSetting('PERMISSIONS_FILES', String(permissions.files));
    this.setSetting('PERMISSIONS_TERMINAL', String(permissions.terminal));
    this.setSetting('PERMISSIONS_WEB', String(permissions.web));
    this.setSetting('PERMISSIONS_NETWORK', String(permissions.network));
    this.setSetting('PERMISSIONS_ADMIN', String(permissions.admin));
    return permissions;
  }

  getActiveConversation(): string | null {
    const value = this.getSetting('ACTIVE_CONVERSATION');
    return value && value.trim() ? value.trim() : null;
  }

  setActiveConversation(id: string | null): void {
    try {
      this.setSetting('ACTIVE_CONVERSATION', id);
    } catch {
      // persistência best effort
    }
  }

  private secretMapFromSettings(): Record<string, string> {
    const map: Record<string, string> = {};
    for (const entry of this.readSettings()) {
      if (SECRET_SUFFIX.test(entry.key) && entry.value.trim()) {
        map[entry.key] = entry.value.trim();
      }
    }
    return map;
  }

  async readSecrets(): Promise<Record<string, string>> {
    if (existsSync(this.secretsPath)) {
      try {
        const encrypted = readFileSync(this.secretsPath);
        if (await safeStorageEncryptionAvailable()) {
          const raw = await decryptSafeStorageString(encrypted);
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          return Object.fromEntries(
            Object.entries(parsed)
              .filter(([key, value]) => ENV_KEY.test(key) && typeof value === 'string')
              .map(([key, value]) => [key, String(value)]),
          );
        }
      } catch {
        // arquivo ilegível ou criptografia indisponível
      }
    }
    if (existsSync(this.legacySecretsPath)) {
      try {
        const parsed = JSON.parse(readText(this.legacySecretsPath)) as Record<string, unknown>;
        return Object.fromEntries(
          Object.entries(parsed)
            .filter(([key, value]) => ENV_KEY.test(key) && typeof value === 'string')
            .map(([key, value]) => [key, String(value)]),
        );
      } catch {
        // arquivo corrompido
      }
    }
    return this.secretMapFromSettings();
  }

  private removeSecretLines(): void {
    if (!existsSync(this.settingsPath)) return;
    const text = readText(this.settingsPath).replace(/\r\n/g, '\n');
    const output = text.split('\n').filter(line => {
      const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
      return !match || !SECRET_SUFFIX.test(match[1]);
    });
    writeAtomic(this.settingsPath, `${output.join('\n').replace(/\n+$/, '')}\n`);
  }

  async saveSecrets(secrets: Record<string, string>): Promise<void> {
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(secrets)) {
      if (!ENV_KEY.test(key)) continue;
      const trimmed = String(value).trim();
      if (trimmed) clean[key] = trimmed;
    }
    if (await safeStorageEncryptionAvailable()) {
      const encrypted = await safeStorage.encryptStringAsync(JSON.stringify(clean));
      writeAtomic(this.secretsPath, encrypted);
      rmSync(this.legacySecretsPath, { force: true });
    } else {
      writeAtomic(this.legacySecretsPath, `${JSON.stringify(clean, null, 2)}\n`);
      rmSync(this.secretsPath, { force: true });
    }
    this.removeSecretLines();
    this.applySecrets(clean);
  }

  applySecrets(secrets: Record<string, string>): void {
    const next = new Set(Object.keys(secrets));
    for (const key of appliedSecretKeys) {
      if (!next.has(key)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(secrets)) {
      process.env[key] = value;
    }
    appliedSecretKeys = next;
  }

  async applyStoredSecrets(): Promise<Record<string, string>> {
    const secrets = await this.readSecrets();
    this.applySecrets(secrets);
    return secrets;
  }

  async listApiKeys(): Promise<ApiKeyEntry[]> {
    const secrets = await this.readSecrets();
    const cleared = this.getSetting('API_KEYS_CLEARED') === '1' && Object.keys(secrets).length === 0;
    if (cleared) return [];
    const custom = Object.keys(secrets)
      .filter(key => !KNOWN_KEY_NAMES.has(key) && !isPoolKey(key))
      .sort()
      .map(key => ({
        key,
        label: key,
        value: secrets[key] ?? '',
        group: 'Personalizadas',
        custom: true,
        pool: storedPool(secrets, key),
      }));
    const hasStore = existsSync(this.secretsPath) || existsSync(this.legacySecretsPath);
    const hasAnySecret = Object.keys(secrets).length > 0;
    if (!hasStore && !hasAnySecret) {
      return DEFAULT_KEYS.map(entry => ({ ...entry, value: '', pool: '' }));
    }
    const configured = KNOWN_KEYS
      .filter(entry => secrets[entry.key] || storedPool(secrets, entry.key))
      .map(entry => ({
        ...entry,
        value: secrets[entry.key] ?? '',
        pool: storedPool(secrets, entry.key),
      }));
    return [...configured, ...custom];
  }

  async restoreDefaultApiKeys(): Promise<ApiKeyEntry[]> {
    rmSync(this.secretsPath, { force: true });
    rmSync(this.legacySecretsPath, { force: true });
    this.removeSecretLines();
    this.setSetting('API_KEYS_CLEARED', null);
    this.applySecrets({});
    return this.listApiKeys();
  }

  async saveApiKeys(input: ApiKeyEntry[]): Promise<void> {
    const secrets: Record<string, string> = {};
    for (const entry of input) {
      const key = entry.key.trim().toUpperCase();
      if (!ENV_KEY.test(key)) continue;
      const value = entry.value.trim();
      if (value) secrets[key] = value;
      const pool = normalizePool(entry.pool ?? '');
      if (pool) secrets[poolKeyFor(key)] = pool;
    }
    await this.saveSecrets(secrets);
    this.setSetting('API_KEYS_CLEARED', Object.keys(secrets).length === 0 ? '1' : null);
  }

  appendLog(stream: 'vaktor' | 'error', message: string): void {
    try {
      mkdirSync(this.logsDir, { recursive: true });
      const line = `[${new Date().toISOString()}] ${redactSecretText(message).replace(/\r?\n/g, ' ')}\n`;
      const file = join(this.logsDir, stream === 'error' ? 'error.log' : 'vaktor.log');
      const existing = statSync(file).size > 2_000_000 ? '' : readText(file);
      writeFileSync(file, existing + line, 'utf8');
    } catch {
      // logging nunca deve derrubar o app
    }
  }
}
