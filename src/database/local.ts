/* eslint-disable @typescript-eslint/no-explicit-any */
import { join, resolve } from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

export interface SessionRecord {
  id: string;
  timestamp: number;
  ip: string;
  machineId: string;
  guid: string;
  hwid: string;
  sessionData: string;
}

export interface ConversationRecord {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  model: string | null;
  messageCount: number;
}

export interface StoredImageAttachment {
  id: string;
  name: string;
  mediaType: string;
  dataUrl: string;
  size?: number;
}

export interface ConversationMessageRecord {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  createdAt: number;
  model: string | null;
  reasoning: string | null;
  error: number;
  kind: 'text' | 'command';
  command: string | null;
  exitCode: number | null;
  durationMs: number | null;
  images: StoredImageAttachment[];
}

export function resolveVaktorDataDir(): string {
  const explicit = process.env.VAKTOR_DATA_DIR?.trim();
  if (explicit) return resolve(explicit);
  if (process.platform === 'win32' && process.env.LOCALAPPDATA?.trim()) {
    return join(process.env.LOCALAPPDATA.trim(), 'Vaktor');
  }
  return join(homedir(), '.local', 'share', 'vaktor');
}

let dbInstance: any = null;
let dbPath: string | null = null;

/**
 * Inicializa a conexão com o banco de dados local
 * Cria o diretório .local e o arquivo vaktor.db se não existirem
 */
export async function initializeDatabase(): Promise<any> {
  if (dbInstance) return dbInstance;

  // Utiliza dynamic import para obter sql.js
  let initSqlJs: any;
  let SQL: any;

  try {
    // @ts-ignore - sql.js não tem tipos confiáveis
    initSqlJs = (await import('sql.js')).default;
    SQL = await initSqlJs();
  } catch (err) {
    console.warn('Failed to load sql.js:', err);
    throw new Error('Could not initialize database: sql.js not found');
  }

  const localDir = resolveVaktorDataDir();
  if (!existsSync(localDir)) {
    mkdirSync(localDir, { recursive: true });
  }

  dbPath = resolve(localDir, 'local.db');

  // Tenta carregar banco existente, caso contrário cria um novo
  let data: any;
  if (existsSync(dbPath)) {
    try {
      data = readFileSync(dbPath);
    } catch {
      // Se não conseguir ler, cria um novo
    }
  }

  dbInstance = new SQL.Database(data);

  // Cria a tabela de sessões se não existir
  try {
    dbInstance.run(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        ip TEXT,
        machineId TEXT,
        guid TEXT,
        hwid TEXT,
        sessionData TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_timestamp ON sessions(timestamp);
      CREATE INDEX IF NOT EXISTS idx_sessions_machineId ON sessions(machineId);

      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        model TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations(updated_at);

      CREATE TABLE IF NOT EXISTS conversation_messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        model TEXT,
        reasoning TEXT,
        error INTEGER DEFAULT 0,
        kind TEXT DEFAULT 'text',
        command TEXT,
        exit_code INTEGER,
        duration_ms INTEGER,
        images TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_messages_conversation
        ON conversation_messages(conversation_id, created_at);
    `);
    // Migração para bancos criados antes do suporte a imagens.
    try {
      dbInstance.run('ALTER TABLE conversation_messages ADD COLUMN images TEXT');
    } catch {
      // coluna já existe
    }
  } catch {
    // Tabelas podem já existir
  }

  // Salva o banco de dados inicial
  saveDatabase();

  return dbInstance;
}

/**
 * Salva o banco de dados em disco
 */
function saveDatabase(): void {
  if (!dbInstance || !dbPath) return;

  const data = dbInstance.export();
  const buffer = Buffer.from(data);
  writeFileSync(dbPath, buffer as any);
}

/**
 * Fecha a conexão com o banco de dados
 */
export function closeDatabase(): void {
  if (dbInstance) {
    saveDatabase();
    dbInstance.close();
    dbInstance = null;
  }
  dbPath = null;
}

/**
 * Obtém a instância do banco de dados
 */
export function getDatabase(): any {
  if (!dbInstance) {
    throw new Error('Database not initialized. Call initializeDatabase() first.');
  }
  return dbInstance;
}

/**
 * Obtém o IP local da máquina
 * Retorna o primeiro IPv4 que não seja loopback
 */
function getLocalIp(): string {
  const interfaces = networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    const ifaces = interfaces[name];
    if (!ifaces) continue;
    for (const iface of ifaces) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return '127.0.0.1';
}

/**
 * Obtém o Machine ID do sistema
 * No Windows: obtém via registry (MachineGuid)
 * No macOS: obtém via system_profiler
 * No Linux: obtém de /etc/machine-id ou /var/lib/dbus/machine-id
 */
function getMachineId(): string {
  try {
    const platform = process.platform;

    if (platform === 'win32') {
      // Windows: Get MachineGuid from registry
      try {
        const output = execSync(
          'reg query "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography" /v MachineGuid',
          { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'ignore'] }
        );
        const match = output.match(/MachineGuid\s+REG_SZ\s+(.+)/);
        if (match) return match[1].trim();
      } catch {
        // Fallback
      }
    } else if (platform === 'darwin') {
      // macOS: Get Serial Number
      try {
        const output = execSync('system_profiler SPHardwareDataType | grep "Serial Number" | awk \'{print $NF}\'', {
          encoding: 'utf-8',
          stdio: ['pipe', 'pipe', 'ignore'],
        });
        if (output.trim()) return output.trim();
      } catch {
        // Fallback
      }
    } else if (platform === 'linux') {
      // Linux: Try /etc/machine-id first, then /var/lib/dbus/machine-id
      try {
        try {
          const content = readFileSync('/etc/machine-id', 'utf-8');
          if (content.trim()) return content.trim();
        } catch {
          const content = readFileSync('/var/lib/dbus/machine-id', 'utf-8');
          if (content.trim()) return content.trim();
        }
      } catch {
        // Fallback
      }
    }
  } catch {
    // Fallback abaixo
  }

  // Fallback: usar plataforma
  return `${process.platform}-machine`;
}

/**
 * Obtém o GUID da máquina
 * No Windows: similar ao MachineId
 * Em outros SOs: gera um baseado em informações do sistema
 */
function getMachineGuid(): string {
  try {
    if (process.platform === 'win32') {
      try {
        const output = execSync(
          'reg query "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography" /v MachineGuid',
          { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'ignore'] }
        );
        const match = output.match(/MachineGuid\s+REG_SZ\s+(.+)/);
        if (match) return match[1].trim();
      } catch {
        // Fallback
      }
    }
  } catch {
    // Fallback abaixo
  }

  // Fallback: usar uma combinação de hostname + plataforma
  return `${process.platform}-node`;
}

/**
 * Obtém o HWID (Hardware ID)
 * Tenta obter informações de CPU/Motherboard
 */
function getHwid(): string {
  try {
    if (process.platform === 'win32') {
      // Windows: Get CPU Serial Number
      try {
        const output = execSync('wmic csproduct get uuid', {
          encoding: 'utf-8',
          stdio: ['pipe', 'pipe', 'ignore'],
        });
        const lines = output.split('\n').filter(l => l.trim());
        if (lines.length > 1) return lines[1].trim();
      } catch {
        // Fallback
      }
    } else if (process.platform === 'darwin') {
      // macOS: Get System Serial Number
      try {
        const output = execSync('ioreg -rd1 -c IOPlatformExpertDevice | grep "IOPlatformSerialNumber" | sed -e \'s/^.*"IOPlatformSerialNumber" = "\\(.\\+\\)".*$/\\1/\'', {
          encoding: 'utf-8',
          stdio: ['pipe', 'pipe', 'ignore'],
        });
        if (output.trim()) return output.trim();
      } catch {
        // Fallback
      }
    } else if (process.platform === 'linux') {
      // Linux: Try /sys/class/dmi/id/system-uuid
      try {
        try {
          return readFileSync('/sys/class/dmi/id/system-uuid', 'utf-8').trim();
        } catch {
          // Fallback
        }
      } catch {
        // Fallback
      }
    }
  } catch {
    // Fallback abaixo
  }

  // Fallback: usar hostname + plataforma
  return `${process.platform}-hw`;
}

/**
 * Salva uma nova sessão no banco de dados
 */
export function saveSession(sessionId: string, sessionData?: Record<string, unknown>): SessionRecord {
  const db = getDatabase();

  const record: SessionRecord = {
    id: sessionId,
    timestamp: Date.now(),
    ip: getLocalIp(),
    machineId: getMachineId(),
    guid: getMachineGuid(),
    hwid: getHwid(),
    sessionData: JSON.stringify(sessionData || {}),
  };

  try {
    db.run(
      `INSERT OR REPLACE INTO sessions (id, timestamp, ip, machineId, guid, hwid, sessionData)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        record.id,
        record.timestamp,
        record.ip,
        record.machineId,
        record.guid,
        record.hwid,
        record.sessionData
      ]
    );
    saveDatabase();
  } catch (err) {
    console.warn('Failed to save session:', err);
  }

  return record;
}

/**
 * Recupera uma sessão pelo ID
 */
export function getSession(sessionId: string): SessionRecord | null {
  const db = getDatabase();
  try {
    const stmt = db.prepare('SELECT * FROM sessions WHERE id = ?');
    stmt.bind([sessionId]);
    if (stmt.step()) {
      const row = stmt.getAsObject();
      stmt.free();
      return row as SessionRecord;
    }
    stmt.free();
  } catch (err) {
    console.warn('Failed to get session:', err);
  }
  return null;
}

/**
 * Lista todas as sessões
 */
export function listSessions(limit: number = 100): SessionRecord[] {
  const db = getDatabase();
  const sessions: SessionRecord[] = [];

  try {
    const stmt = db.prepare('SELECT * FROM sessions ORDER BY timestamp DESC LIMIT ?');
    stmt.bind([limit]);
    while (stmt.step()) {
      sessions.push(stmt.getAsObject() as SessionRecord);
    }
    stmt.free();
  } catch (err) {
    console.warn('Failed to list sessions:', err);
  }

  return sessions;
}

/**
 * Lista sessões da máquina atual
 */
export function listSessionsForMachine(machineId: string, limit: number = 50): SessionRecord[] {
  const db = getDatabase();
  const sessions: SessionRecord[] = [];

  try {
    const stmt = db.prepare(
      'SELECT * FROM sessions WHERE machineId = ? ORDER BY timestamp DESC LIMIT ?'
    );
    stmt.bind([machineId, limit]);
    while (stmt.step()) {
      sessions.push(stmt.getAsObject() as SessionRecord);
    }
    stmt.free();
  } catch (err) {
    console.warn('Failed to list sessions for machine:', err);
  }

  return sessions;
}

/**
 * Obtém estatísticas do banco de dados
 */
export function getDatabaseStats(): {
  totalSessions: number;
  uniqueMachines: number;
  uniqueIps: number;
  oldestSession: number | null;
  newestSession: number | null;
} {
  const db = getDatabase();

  const stats = {
    totalSessions: 0,
    uniqueMachines: 0,
    uniqueIps: 0,
    oldestSession: null as number | null,
    newestSession: null as number | null,
  };

  try {
    // Total
    const stmt1 = db.prepare('SELECT COUNT(*) as count FROM sessions');
    if (stmt1.step()) {
      const row = stmt1.getAsObject();
      stats.totalSessions = (row.count as number) || 0;
    }
    stmt1.free();

    // Máquinas únicas
    const stmt2 = db.prepare('SELECT COUNT(DISTINCT machineId) as count FROM sessions');
    if (stmt2.step()) {
      const row = stmt2.getAsObject();
      stats.uniqueMachines = (row.count as number) || 0;
    }
    stmt2.free();

    // IPs únicos
    const stmt3 = db.prepare('SELECT COUNT(DISTINCT ip) as count FROM sessions');
    if (stmt3.step()) {
      const row = stmt3.getAsObject();
      stats.uniqueIps = (row.count as number) || 0;
    }
    stmt3.free();

    // Sessão mais antiga
    const stmt4 = db.prepare('SELECT MIN(timestamp) as ts FROM sessions');
    if (stmt4.step()) {
      const row = stmt4.getAsObject();
      stats.oldestSession = (row.ts as number) || null;
    }
    stmt4.free();

    // Sessão mais recente
    const stmt5 = db.prepare('SELECT MAX(timestamp) as ts FROM sessions');
    if (stmt5.step()) {
      const row = stmt5.getAsObject();
      stats.newestSession = (row.ts as number) || null;
    }
    stmt5.free();
  } catch (err) {
    console.warn('Failed to get database stats:', err);
  }

  return stats;
}

/**
 * Limpa sessões antigas (mais de N dias)
 */
export function cleanupOldSessions(daysOld: number = 30): number {
  const db = getDatabase();
  const cutoffTime = Date.now() - daysOld * 24 * 60 * 60 * 1000;

  try {
    const stmt = db.prepare('DELETE FROM sessions WHERE timestamp < ?');
    stmt.bind([cutoffTime]);
    stmt.step();
    stmt.free();
    saveDatabase();
    return 1; // sql.js doesn't easily expose the change count
  } catch (err) {
    console.warn('Failed to cleanup old sessions:', err);
    return 0;
  }
}

export function createConversation(title: string, model: string | null = null): ConversationRecord {
  const db = getDatabase();
  const now = Date.now();
  const record: ConversationRecord = {
    id: randomUUID(),
    title: (title.trim() || 'Nova conversa').slice(0, 80),
    createdAt: now,
    updatedAt: now,
    model,
    messageCount: 0,
  };
  db.run(
    'INSERT INTO conversations (id, title, created_at, updated_at, model) VALUES (?, ?, ?, ?, ?)',
    [record.id, record.title, record.createdAt, record.updatedAt, record.model],
  );
  saveDatabase();
  return record;
}

export function listConversations(limit = 60): ConversationRecord[] {
  const db = getDatabase();
  const rows: ConversationRecord[] = [];
  try {
    const stmt = db.prepare(`
      SELECT c.id, c.title, c.created_at, c.updated_at, c.model,
             (SELECT COUNT(*) FROM conversation_messages m WHERE m.conversation_id = c.id) AS message_count
      FROM conversations c
      ORDER BY c.updated_at DESC
      LIMIT ?
    `);
    stmt.bind([Math.max(1, Math.min(200, limit))]);
    while (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>;
      rows.push({
        id: String(row.id),
        title: String(row.title ?? 'Nova conversa'),
        createdAt: Number(row.created_at ?? 0),
        updatedAt: Number(row.updated_at ?? 0),
        model: row.model === null || row.model === undefined ? null : String(row.model),
        messageCount: Number(row.message_count ?? 0),
      });
    }
    stmt.free();
  } catch (error) {
    console.warn('Failed to list conversations:', error);
  }
  return rows;
}

function parseStoredImages(raw: unknown): StoredImageAttachment[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Record<string, unknown> =>
        Boolean(item && typeof item === 'object' && !Array.isArray(item)))
      .map(item => ({
        id: typeof item['id'] === 'string' ? item['id'] : randomUUID(),
        name: typeof item['name'] === 'string' ? item['name'] : 'imagem',
        mediaType: typeof item['mediaType'] === 'string' ? item['mediaType'] : 'image/png',
        dataUrl: typeof item['dataUrl'] === 'string' ? item['dataUrl'] : '',
        ...(typeof item['size'] === 'number' ? { size: item['size'] } : {}),
      }))
      .filter(item => item.dataUrl.startsWith('data:image/'));
  } catch {
    return [];
  }
}

export function getConversationMessages(conversationId: string): ConversationMessageRecord[] {
  const db = getDatabase();
  const messages: ConversationMessageRecord[] = [];
  try {
    const stmt = db.prepare(`
      SELECT id, conversation_id, role, content, created_at, model, reasoning, error,
             kind, command, exit_code, duration_ms, images
      FROM conversation_messages
      WHERE conversation_id = ?
      ORDER BY created_at ASC, rowid ASC
    `);
    stmt.bind([conversationId]);
    while (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>;
      const role = row.role === 'assistant' || row.role === 'system' ? row.role : 'user';
      messages.push({
        id: String(row.id),
        conversationId: String(row.conversation_id),
        role,
        content: String(row.content ?? ''),
        createdAt: Number(row.created_at ?? Date.now()),
        model: row.model === null || row.model === undefined ? null : String(row.model),
        reasoning: row.reasoning === null || row.reasoning === undefined ? null : String(row.reasoning),
        error: Number(row.error ?? 0),
        kind: row.kind === 'command' ? 'command' : 'text',
        command: row.command === null || row.command === undefined ? null : String(row.command),
        exitCode: row.exit_code === null || row.exit_code === undefined ? null : Number(row.exit_code),
        durationMs: row.duration_ms === null || row.duration_ms === undefined ? null : Number(row.duration_ms),
        images: parseStoredImages(row.images),
      });
    }
    stmt.free();
  } catch (error) {
    console.warn('Failed to load conversation messages:', error);
  }
  return messages;
}

export function appendConversationMessage(input: {
  id?: string;
  conversationId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  createdAt?: number;
  model?: string | null;
  reasoning?: string | null;
  error?: boolean;
  kind?: 'text' | 'command';
  command?: string | null;
  exitCode?: number | null;
  durationMs?: number | null;
  images?: StoredImageAttachment[];
}): void {
  const db = getDatabase();
  const now = input.createdAt ?? Date.now();
  const id = input.id ?? randomUUID();
  db.run(
    `INSERT INTO conversation_messages
      (id, conversation_id, role, content, created_at, model, reasoning, error, kind, command, exit_code, duration_ms, images)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.conversationId,
      input.role,
      input.content.slice(0, 500_000),
      now,
      input.model ?? null,
      input.reasoning ?? null,
      input.error ? 1 : 0,
      input.kind ?? 'text',
      input.command ?? null,
      input.exitCode ?? null,
      input.durationMs ?? null,
      input.images && input.images.length > 0 ? JSON.stringify(input.images) : null,
    ],
  );
  db.run('UPDATE conversations SET updated_at = ?, model = COALESCE(?, model) WHERE id = ?', [
    now,
    input.model ?? null,
    input.conversationId,
  ]);
  saveDatabase();
}

export function truncateConversationFromMessage(
  conversationId: string,
  messageId: string,
): boolean {
  const db = getDatabase();
  try {
    const stmt = db.prepare(
      'SELECT rowid FROM conversation_messages WHERE conversation_id = ? AND id = ? LIMIT 1',
    );
    stmt.bind([conversationId, messageId]);
    const found = stmt.step();
    const row = found ? stmt.getAsObject() as Record<string, unknown> : null;
    stmt.free();
    if (!row) return false;

    const rowid = Number(row.rowid);
    if (!Number.isFinite(rowid)) return false;

    db.run('DELETE FROM conversation_messages WHERE conversation_id = ? AND rowid >= ?', [
      conversationId,
      rowid,
    ]);
    db.run('UPDATE conversations SET updated_at = ? WHERE id = ?', [Date.now(), conversationId]);
    saveDatabase();
    return true;
  } catch (error) {
    console.warn('Failed to revert conversation:', error);
    return false;
  }
}

export function renameConversation(conversationId: string, title: string): void {
  const db = getDatabase();
  db.run('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?', [
    title.trim().slice(0, 80) || 'Nova conversa',
    Date.now(),
    conversationId,
  ]);
  saveDatabase();
}

export function deleteConversation(conversationId: string): void {
  const db = getDatabase();
  db.run('DELETE FROM conversation_messages WHERE conversation_id = ?', [conversationId]);
  db.run('DELETE FROM conversations WHERE id = ?', [conversationId]);
  saveDatabase();
}

export function getLatestConversation(): ConversationRecord | null {
  return listConversations(1)[0] ?? null;
}
