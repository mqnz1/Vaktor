import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { McpClient } from '../../src/mcp/client.js';
import { assertSafeMcpUrl } from '../../src/mcp/http.js';
import { redactSecrets, SERVER_NAME_RE } from '../../src/mcp/security.js';
import type { McpServerConfig } from '../../src/mcp/types.js';

export interface McpSecretStorage {
  encrypt(value: string): Promise<Buffer>;
  decrypt(value: Buffer): Promise<string>;
}

export interface McpServerInput {
  name: string;
  transport: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  url?: string;
  cwd?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  enabled?: boolean;
  timeoutMs?: number;
}

export class McpManager {
  private client = new McpClient({ clientInfo: { name: 'Vaktor', version: '4.1.0' } });
  private configs: McpServerConfig[] = [];
  private workdir = '';

  constructor(private readonly dataDir: string, private readonly secrets?: McpSecretStorage) {
    mkdirSync(dataDir, { recursive: true });
  }

  async setWorkdir(path: string, load = true): Promise<void> {
    const next = resolve(path);
    if (next === this.workdir) return;
    this.workdir = next;
    if (load) await this.load();
  }

  private configPath(): string {
    return join(this.dataDir, 'mcp.json');
  }

  private secretPath(): string {
    return join(this.dataDir, 'mcp-secrets.bin');
  }

  private async load(): Promise<void> {
    await this.client.closeAllAsync();
    this.client = new McpClient({ clientInfo: { name: 'Vaktor', version: '4.1.0' } });
    const projectFile = this.workdir ? join(this.workdir, '.vaktor', 'mcp.json') : '';
    const files = [this.configPath(), ...(projectFile ? [projectFile] : [])];
    const secretMap = await this.readSecrets();
    const all: McpServerConfig[] = [];
    for (const file of files) {
      if (!existsSync(file)) continue;
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
        if (!Array.isArray(parsed)) continue;
        for (const raw of parsed) {
          const config = this.validate(raw as McpServerInput, file === projectFile, secretMap);
          const index = all.findIndex(item => item.name === config.name);
          if (index >= 0) all[index] = config;
          else all.push(config);
        }
      } catch {
        // Invalid files are left untouched; no secret-bearing error is logged.
      }
    }
    this.configs = all;
    for (const config of all) {
      try { this.client.addServer(config); } catch { /* invalid individual entry remains unavailable */ }
    }
  }

  private async readSecrets(): Promise<Record<string, Record<string, string>>> {
    if (!this.secrets || !existsSync(this.secretPath())) return {};
    try {
      const decrypted = await this.secrets.decrypt(readFileSync(this.secretPath()));
      const parsed = JSON.parse(decrypted) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, Record<string, string>>
        : {};
    } catch { return {}; }
  }

  private validate(
    raw: McpServerInput,
    workspace: boolean,
    secretMap: Record<string, Record<string, string>>,
  ): McpServerConfig {
    if (!raw || typeof raw !== 'object' || !SERVER_NAME_RE.test(raw.name)) throw new Error('Nome de servidor inválido.');
    if (!['stdio', 'http', 'sse'].includes(raw.transport)) throw new Error('Transporte inválido.');
    const secrets = secretMap[`${workspace ? 'workspace' : 'global'}:${raw.name}`] ?? {};
    const enabled = raw.enabled !== false;
    const timeoutMs = Number.isInteger(raw.timeoutMs) ? Math.max(1000, Math.min(120000, raw.timeoutMs!)) : 15000;
    if (raw.transport === 'stdio') {
      if (typeof raw.command !== 'string' || !raw.command.trim()) throw new Error('Comando stdio obrigatório.');
      const env = { ...secrets, ...(raw.env ?? {}) };
      if (Object.keys(env).length > 64 || Object.entries(env).some(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key) || typeof value !== 'string' || value.length > 8192)) throw new Error('Variáveis de ambiente inválidas.');
      return { name: raw.name, type: 'stdio', command: raw.command.trim(), args: (raw.args ?? []).filter(v => typeof v === 'string').slice(0, 64), cwd: raw.cwd?.trim() || undefined, env, enabled, timeoutMs };
    }
    const parsedUrl = assertSafeMcpUrl(raw.url ?? '');
    if (parsedUrl.search || parsedUrl.hash) throw new Error('Remova query e fragmento da URL; use headers para autenticação.');
    const headers = { ...secrets, ...(raw.headers ?? {}) };
    if (Object.keys(headers).length > 64 || Object.entries(headers).some(([key, value]) => !/^[A-Za-z0-9-]{1,128}$/.test(key) || typeof value !== 'string' || value.length > 8192 || /[\r\n\0]/.test(value))) throw new Error('Headers inválidos.');
    return { name: raw.name, type: 'http', url: parsedUrl.toString(), headers, enabled, timeoutMs };
  }

  list(): Array<Record<string, unknown>> {
    const statuses = new Map(this.client.listServers().map(status => [status.name, status]));
    return this.configs.map(config => {
      const status = statuses.get(config.name);
      return {
        name: config.name, transport: config.type, command: config.command,
        url: config.url ? (() => { const url = new URL(config.url!); return `${url.origin}${url.pathname}`; })() : undefined,
        cwd: config.cwd, enabled: config.enabled, timeoutMs: config.timeoutMs,
        args: config.args?.map(value => redactSecrets(value)),
        envNames: Object.keys(config.env ?? {}), headerNames: Object.keys(config.headers ?? {}),
        status: status?.state ?? 'disconnected', error: status?.error ? redactSecrets(status.error) : undefined, toolCount: status?.toolCount ?? 0,
        tools: this.client.getCachedTools(config.name)?.map(tool => ({
          name: tool.name, description: tool.description ?? '', inputSchema: tool.inputSchema,
        })) ?? [],
      };
    });
  }

  getClient(): McpClient { return this.client; }

  async connect(name: string): Promise<void> {
    await this.client.connect(name);
    await this.client.listTools(name);
  }

  async disconnect(name: string): Promise<void> { await this.client.closeAsync(name); }

  async connectEnabled(): Promise<void> {
    for (const config of this.configs.filter(item => item.enabled)) {
      try { await this.connect(config.name); } catch { /* status is available to the UI */ }
    }
  }

  async reload(): Promise<void> {
    await this.client.closeAllAsync();
    await this.load();
    await this.connectEnabled();
  }

  async save(input: McpServerInput, secretValues: Record<string, string> = {}): Promise<void> {
    const existing = this.configs.find(item => item.name === input.name);
    const cleanSecrets = Object.fromEntries(Object.entries(secretValues).filter(([key, value]) => /^[A-Za-z0-9_-]{1,80}$/.test(key) && typeof value === 'string' && value.length <= 8192));
    const secretMap = await this.readSecrets();
    const scope = this.workdir ? 'workspace' : 'global';
    const key = `${scope}:${input.name}`;
    const providedSecrets = { ...(input.transport === 'stdio' ? input.env : input.headers), ...cleanSecrets };
    secretMap[key] = { ...(secretMap[key] ?? {}), ...providedSecrets };
    const safeInput = { ...input };
    delete safeInput.env;
    delete safeInput.headers;
    this.validate(safeInput, scope === 'workspace', secretMap);
    const path = scope === 'workspace' ? join(this.workdir, '.vaktor', 'mcp.json') : this.configPath();
    mkdirSync(join(path, '..'), { recursive: true });
    let rows: McpServerInput[] = [];
    if (existsSync(path)) {
      try { rows = JSON.parse(readFileSync(path, 'utf8')) as McpServerInput[]; } catch { rows = []; }
    }
    const serializable = rows.filter(item => item.name !== input.name);
    serializable.push(safeInput);
    writeFileSync(path, `${JSON.stringify(serializable, null, 2)}\n`, 'utf8');
    if (Object.keys(secretMap).length) {
      if (!this.secrets) throw new Error('Armazenamento seguro de segredos indisponível.');
      const encrypted = await this.secrets.encrypt(JSON.stringify(secretMap));
      writeFileSync(this.secretPath(), Uint8Array.from(encrypted));
    }
    if (existing) await this.client.removeServer(input.name);
    await this.load();
  }

  async remove(name: string): Promise<void> {
    await this.client.removeServer(name);
    this.configs = this.configs.filter(config => config.name !== name);
    for (const file of [this.configPath(), ...(this.workdir ? [join(this.workdir, '.vaktor', 'mcp.json')] : [])]) {
      if (!existsSync(file)) continue;
      try {
        const rows = JSON.parse(readFileSync(file, 'utf8')) as McpServerInput[];
        writeFileSync(file, `${JSON.stringify(rows.filter(row => row.name !== name), null, 2)}\n`, 'utf8');
      } catch { /* preserve malformed file */ }
    }
    const secretMap = await this.readSecrets();
    delete secretMap[`global:${name}`];
    delete secretMap[`workspace:${name}`];
    if (this.secrets) {
      const encrypted = await this.secrets.encrypt(JSON.stringify(secretMap));
      writeFileSync(this.secretPath(), Uint8Array.from(encrypted));
    }
    await this.load();
  }

  async close(): Promise<void> { await this.client.closeAllAsync(); }
}
