// =============================================================
// Permissões do agente.
//
// O escopo `all` libera tudo (global, sem confirmações repetitivas).
// O escopo `project` isola as operações no diretório ativo e respeita
// os toggles individuais escolhidos pelo usuário na interface.
// =============================================================

export type PermissionScope = 'all' | 'project';

export interface ToolPermissions {
  scope: PermissionScope;
  files: boolean;
  terminal: boolean;
  web: boolean;
  network: boolean;
  admin: boolean;
}

export const DEFAULT_TOOL_PERMISSIONS: ToolPermissions = {
  scope: 'project',
  files: true,
  terminal: true,
  web: true,
  network: true,
  admin: false,
};

export function normalizeToolPermissions(
  input?: Partial<ToolPermissions> | null,
): ToolPermissions {
  const source = input ?? {};
  return {
    scope: source.scope === 'all' ? 'all' : 'project',
    files: source.files !== false,
    terminal: source.terminal !== false,
    web: source.web !== false,
    network: source.network !== false,
    admin: source.admin === true,
  };
}

export function isAllPermissions(permissions?: ToolPermissions | null): boolean {
  return permissions?.scope === 'all';
}

const FILE_TOOLS = new Set([
  'list_dir',
  'list_files',
  'read_file',
  'write_file',
  'edit_file',
  'apply_patch',
  'delete_file',
  'search',
  'search_code',
  'inspect_pe',
  'disassemble_pe',
]);

const TERMINAL_TOOLS = new Set([
  'run_command',
  'git_status',
  'git_diff',
  'npm_install',
  'git_commit',
  'create_pr',
  'cmd_exec',
  'terminal_exec',
]);

const WEB_TOOLS = new Set([
  'web_fetch',
  'web_search',
  'browser_navigate',
  'browser_act',
  'browser_extract',
  'browser_inspect',
  'browser_close',
]);

export type ToolPermissionKey = 'files' | 'terminal' | 'web' | 'network';

export function toolPermissionKey(name: string): ToolPermissionKey | null {
  if (FILE_TOOLS.has(name)) return 'files';
  if (TERMINAL_TOOLS.has(name)) return 'terminal';
  if (WEB_TOOLS.has(name)) return 'web';
  return null;
}

function labelFor(key: ToolPermissionKey): string {
  switch (key) {
    case 'files':
      return 'leitura/escrita de arquivos';
    case 'terminal':
      return 'execução de terminal/comandos';
    case 'web':
      return 'navegação web/browser';
    case 'network':
      return 'acesso à rede/APIs externas';
    default:
      return key;
  }
}

/**
 * Retorna o motivo da recusa quando a ferramenta está bloqueada pelas
 * permissões atuais. `null` significa liberado.
 */
export function permissionDeniedReason(
  name: string,
  permissions?: ToolPermissions | null,
): string | null {
  if (!permissions || permissions.scope === 'all') return null;

  // Geração de imagens grava no disco E usa rede: exige as duas permissões.
  if (name === 'generate_image') {
    if (!permissions.files) {
      return 'permissão de Arquivos desativada (Ctrl+O)';
    }
    if (!permissions.web && !permissions.network) {
      return 'permissão de Rede e APIs externas ou Web e navegador desativada (Ctrl+O)';
    }
    return null;
  }

  // Pesquisa e leitura aberta na internet exigem UMA das duas permissões,
  // não as duas ao mesmo tempo.
  if (WEB_TOOLS.has(name)) {
    if (!permissions.web && !permissions.network) {
      return 'permissão de Web e navegador ou Rede e APIs externas desativada (Ctrl+O)';
    }
    return null;
  }

  const key = toolPermissionKey(name);
  if (key && !permissions[key]) {
    return `permissão de ${labelFor(key)} desativada (Ctrl+O)`;
  }

  return null;
}

export function filterToolsByPermissions<T extends { name: string }>(
  tools: readonly T[],
  permissions?: ToolPermissions | null,
): readonly T[] {
  if (!permissions || permissions.scope === 'all') return tools;
  return tools.filter(tool => permissionDeniedReason(tool.name, permissions) === null);
}
