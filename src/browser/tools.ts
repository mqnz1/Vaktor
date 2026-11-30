import type { Locator, Page } from 'playwright-core';
import type { ToolContext, ToolResult, ToolSpec } from '../tools/types.js';
import { clamp, getBoolean, getNumber, getString } from '../tools/args.js';
import {
  closeBrowser,
  getBrowserManager,
  type BrowserSnapshot,
  type ConsoleLog,
  type NetworkLog,
  type PageErrorLog,
} from './manager.js';

function fail(message: string): ToolResult {
  return { ok: false, output: message };
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function requireNetwork(ctx: ToolContext): ToolResult | null {
  if (!ctx.allowNetwork) {
    return fail('acesso à rede desabilitado (TOOLS_ALLOW_NETWORK=false)');
  }
  return null;
}

function formatSnapshot(snapshot: BrowserSnapshot, status?: number | null): string {
  const lines = [
    `URL: ${snapshot.url || '(vazia)'}`,
    `Título: ${snapshot.title || '(sem título)'}`,
  ];
  if (status !== undefined && status !== null) lines.push(`Status: ${status}`);
  if (snapshot.text) lines.push(`Texto visível: ${snapshot.text}`);
  lines.push(`Elementos interativos (${snapshot.elements.length}):`);
  for (const element of snapshot.elements) {
    const label = element.label ? `"${truncate(element.label, 100)}"` : '(sem rótulo)';
    const extras = [
      element.type ? `type=${element.type}` : '',
      element.href ? `href=${truncate(element.href, 120)}` : '',
      element.disabled ? 'disabled' : '',
      element.readOnly ? 'readonly' : '',
      element.checked ? 'checked' : '',
    ].filter(Boolean).join(' ');
    lines.push(
      `${element.index}. <${element.tag}> ${label} -> ${element.selector}`
      + (extras ? ` (${extras})` : ''),
    );
  }
  return lines.join('\n');
}

function formatNetwork(entries: readonly NetworkLog[]): string {
  if (entries.length === 0) return 'Nenhuma requisição registrada.';
  return entries.slice(-100).map(entry => {
    const state = entry.failure
      ? `FALHOU (${entry.failure})`
      : entry.status !== undefined
        ? String(entry.status)
        : 'pendente';
    const duration = entry.durationMs !== undefined ? ` ${entry.durationMs}ms` : '';
    return `${entry.method} ${truncate(entry.url, 300)} -> ${state}${duration} [${entry.resourceType}]`;
  }).join('\n');
}

function formatConsole(entries: readonly ConsoleLog[]): string {
  if (entries.length === 0) return 'Nenhuma mensagem de console registrada.';
  return entries.slice(-100).map(entry => {
    const location = entry.url ? ` (${truncate(entry.url, 240)}:${entry.line ?? 0})` : '';
    return `[${entry.type}] ${truncate(entry.text, 500)}${location}`;
  }).join('\n');
}

function formatErrors(entries: readonly PageErrorLog[]): string {
  if (entries.length === 0) return 'Nenhum erro de página registrado.';
  return entries.slice(-100).map(entry => {
    const firstStackLine = entry.stack?.split('\n')[0];
    return `- ${truncate(entry.message, 700)}${firstStackLine ? `\n  ${truncate(firstStackLine, 500)}` : ''}`;
  }).join('\n');
}

function argValue(args: Record<string, unknown>): string | undefined {
  const value = args['value'];
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

function selectValues(args: Record<string, unknown>): string[] {
  const value = args['value'];
  if (Array.isArray(value)) {
    return value
      .filter(item => typeof item === 'string' || typeof item === 'number')
      .map(item => String(item));
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed
            .filter(item => typeof item === 'string' || typeof item === 'number')
            .map(item => String(item));
        }
      } catch {
        return [value];
      }
    }
    return [value];
  }
  if (typeof value === 'number') return [String(value)];
  return [];
}

async function resolveLocator(
  page: Page,
  selector: string,
  timeout: number,
): Promise<Locator> {
  const raw = selector.trim();
  const candidates: Array<() => Locator> = [];

  if (/^@\d+$/.test(raw)) {
    candidates.push(() => page.locator(`[data-vaktor-ref="${raw.slice(1)}"]`));
  }
  if (raw.startsWith('//')) {
    candidates.push(() => page.locator(`xpath=${raw}`));
  }
  if (/^(css=|text=|role=|xpath=|data-testid=|id=|internal:)/.test(raw)) {
    candidates.push(() => page.locator(raw));
  }
  candidates.push(() => page.locator(raw));

  const roleMatch = /^role=([a-zA-Z]+)(?:\[name=(?:"([^"]*)"|'([^']*)'|([^\]]*))\])?$/.exec(raw);
  if (roleMatch) {
    const role = roleMatch[1] as Parameters<Page['getByRole']>[0];
    const name = roleMatch[2] ?? roleMatch[3] ?? roleMatch[4];
    candidates.push(() => (name
      ? page.getByRole(role, { name, exact: false })
      : page.getByRole(role)));
  }

  if (raw.startsWith('text=')) {
    candidates.push(() => page.getByText(raw.slice(5), { exact: false }));
  } else {
    candidates.push(() => page.getByText(raw, { exact: false }));
  }

  for (const create of candidates) {
    try {
      const locator = create().first();
      if (await locator.count() === 0) continue;
      await locator.waitFor({
        state: 'visible',
        timeout: Math.min(timeout, 5_000),
      }).catch(() => undefined);
      return locator;
    } catch {
      continue;
    }
  }

  throw new Error(`elemento não encontrado: ${selector}`);
}

async function snapshotPage(
  manager: ReturnType<typeof getBrowserManager>,
  timeout: number,
  maxElements = 80,
  maxText = 600,
): Promise<BrowserSnapshot> {
  const page = await manager.ensurePage(timeout);
  return manager.snapshot(page, maxElements, maxText);
}

export const browserNavigateTool: ToolSpec = {
  name: 'browser_navigate',
  description:
    'Abre uma URL http/https em Edge/Chrome e devolve título, status e elementos interativos. '
    + 'Mantém a sessão e as abas entre chamadas; use headless=false para abrir a janela visível.',
  parameters: {
    url: 'URL http/https (localhost e IPs privados são permitidos)',
    headless: 'true para navegador invisível (padrão), false para janela visível',
  },
  destructive: false,
  serial: true,
  run: async (args, ctx) => {
    const blocked = requireNetwork(ctx);
    if (blocked) return blocked;
    try {
      const url = getString(args, 'url');
      if (!url) return fail('url obrigatória');
      const manager = getBrowserManager();
      const status = manager.status();
      const headless = typeof args['headless'] === 'undefined'
        ? (status.active ? status.headless : true)
        : getBoolean(args, 'headless', true);

      return await manager.run(async () => {
        const result = await manager.navigate(url, headless, ctx.commandTimeoutMs);
        return {
          ok: true,
          output: [
            `Navegador: ${manager.status().browser || 'Edge/Chrome'} (${headless ? 'headless' : 'headed'})`,
            formatSnapshot(result.snapshot, result.status),
          ].join('\n'),
        };
      });
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  },
};

export const browserActTool: ToolSpec = {
  name: 'browser_act',
  description:
    'Interage com a página atual: click, fill, type, press, select, hover, scroll, wait_for, go_back, go_forward ou reload. '
    + 'Use o seletor retornado por browser_navigate/browser_extract (ex.: [data-vaktor-ref="3"]), CSS, texto ou role=.',
  parameters: {
    action: 'click | fill | type | press | select | hover | scroll | wait_for | go_back | go_forward | reload',
    selector: 'seletor do elemento (CSS, texto, role=button[name="Entrar"], //xpath ou [data-vaktor-ref="N"])',
    value: 'texto para fill/type, opção para select, quantidade para scroll ou ms para wait_for',
    key: 'tecla para press (ex.: Enter, Tab, Escape)',
    x: 'coordenada X para click sem seletor',
    y: 'coordenada Y para click sem seletor',
  },
  destructive: false,
  serial: true,
  run: async (args, ctx) => {
    const blocked = requireNetwork(ctx);
    if (blocked) return blocked;
    try {
      const action = (getString(args, 'action') ?? '').toLowerCase();
      if (!action) return fail('action obrigatória');
      const selector = getString(args, 'selector', false)?.trim();
      const value = argValue(args);
      const key = getString(args, 'key', false)?.trim();
      const x = getNumber(args, 'x', Number.NaN);
      const y = getNumber(args, 'y', Number.NaN);
      const timeout = ctx.commandTimeoutMs;
      const manager = getBrowserManager();

      return await manager.run(async () => {
        const page = await manager.ensurePage(timeout);
        let activePage = page;
        let detail = action;

        switch (action) {
          case 'click': {
            if (Number.isFinite(x) && Number.isFinite(y)) {
              await page.mouse.click(x, y);
              detail = `click(${x}, ${y})`;
            } else {
              if (!selector) return fail('selector ou x/y obrigatório para click');
              const locator = await resolveLocator(page, selector, timeout);
              const before = page.context().pages().length;
              await locator.click({ timeout });
              await page.waitForTimeout(300);
              const pages = page.context().pages();
              if (pages.length > before) activePage = pages[pages.length - 1] ?? page;
              detail = `click(${selector})`;
            }
            break;
          }
          case 'fill': {
            if (!selector) return fail('selector obrigatório para fill');
            if (value === undefined) return fail('value obrigatório para fill');
            const locator = await resolveLocator(page, selector, timeout);
            await locator.fill(value, { timeout });
            detail = `fill(${selector})`;
            break;
          }
          case 'type': {
            if (!selector) return fail('selector obrigatório para type');
            if (value === undefined) return fail('value obrigatório para type');
            const locator = await resolveLocator(page, selector, timeout);
            await locator.pressSequentially(value, { timeout });
            detail = `type(${selector})`;
            break;
          }
          case 'press': {
            if (!key) return fail('key obrigatório para press');
            if (selector) {
              const locator = await resolveLocator(page, selector, timeout);
              await locator.press(key, { timeout });
            } else {
              await page.keyboard.press(key);
            }
            detail = `press(${key})`;
            break;
          }
          case 'select': {
            if (!selector) return fail('selector obrigatório para select');
            const values = selectValues(args);
            if (values.length === 0) return fail('value obrigatório para select');
            const locator = await resolveLocator(page, selector, timeout);
            try {
              await locator.selectOption(values, { timeout });
            } catch {
              await locator.selectOption(values.map(label => ({ label })), { timeout });
            }
            detail = `select(${selector})`;
            break;
          }
          case 'hover': {
            if (!selector) return fail('selector obrigatório para hover');
            const locator = await resolveLocator(page, selector, timeout);
            await locator.hover({ timeout });
            detail = `hover(${selector})`;
            break;
          }
          case 'scroll': {
            if (selector) {
              const locator = await resolveLocator(page, selector, timeout);
              await locator.scrollIntoViewIfNeeded({ timeout });
              detail = `scroll(${selector})`;
            } else {
              const numeric = Number(value);
              const delta = Number.isFinite(numeric)
                ? numeric
                : value === 'up'
                  ? -600
                  : 600;
              await page.mouse.wheel(0, delta);
              detail = `scroll(${delta})`;
            }
            break;
          }
          case 'wait_for': {
            if (selector) {
              const locator = await resolveLocator(page, selector, timeout);
              await locator.waitFor({ state: 'visible', timeout });
              detail = `wait_for(${selector})`;
            } else if (value === 'networkidle') {
              await page.waitForLoadState('networkidle', { timeout });
              detail = 'wait_for(networkidle)';
            } else {
              const numeric = Number(value);
              const wait = clamp(
                Number.isFinite(numeric) ? Math.floor(numeric) : 2_000,
                100,
                15_000,
              );
              await page.waitForTimeout(wait);
              detail = `wait_for(${wait}ms)`;
            }
            break;
          }
          case 'go_back':
            await page.goBack({ waitUntil: 'domcontentloaded', timeout });
            detail = 'go_back';
            break;
          case 'go_forward':
            await page.goForward({ waitUntil: 'domcontentloaded', timeout });
            detail = 'go_forward';
            break;
          case 'reload':
            await page.reload({ waitUntil: 'domcontentloaded', timeout });
            detail = 'reload';
            break;
          default:
            return fail(`ação desconhecida: ${action}`);
        }

        await manager.settle(activePage, timeout);
        const snapshot = await manager.snapshot(activePage);
        return {
          ok: true,
          output: [`Ação: ${detail}`, formatSnapshot(snapshot)].join('\n'),
        };
      });
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  },
};

export const browserExtractTool: ToolSpec = {
  name: 'browser_extract',
  description:
    'Extrai conteúdo da página atual. Modos: text (texto visível), html, links, tables, forms e dom '
    + '(resumo dos elementos interativos). Use selector para limitar a extração a uma região.',
  parameters: {
    mode: 'text | html | links | tables | forms | dom (padrão: text)',
    selector: 'seletor CSS opcional para limitar a extração',
    maxChars: 'limite de caracteres para text/html',
    limit: 'limite de itens para links/tables/dom',
  },
  destructive: false,
  serial: true,
  run: async (args, ctx) => {
    const blocked = requireNetwork(ctx);
    if (blocked) return blocked;
    try {
      const mode = (getString(args, 'mode', false) ?? 'text').toLowerCase();
      const selector = getString(args, 'selector', false)?.trim() || undefined;
      const maxChars = clamp(
        Math.floor(getNumber(args, 'maxChars', ctx.maxOutputChars)),
        500,
        ctx.maxOutputChars,
      );
      const limit = clamp(Math.floor(getNumber(args, 'limit', 80)), 1, 200);
      const manager = getBrowserManager();

      return await manager.run(async () => {
        const page = await manager.ensurePage(ctx.commandTimeoutMs);

        if (mode === 'text') {
          return { ok: true, output: await manager.extractText(page, selector, maxChars) };
        }
        if (mode === 'html') {
          return { ok: true, output: await manager.extractHtml(page, selector, maxChars) };
        }
        if (mode === 'links') {
          const links = await manager.extractLinks(page, selector, limit);
          if (links.length === 0) return { ok: true, output: 'Nenhum link encontrado.' };
          return {
            ok: true,
            output: links
              .map((link, index) => `${index + 1}. ${link.text || '(sem texto)'} -> ${link.href}`)
              .join('\n'),
          };
        }
        if (mode === 'tables') {
          const tables = await manager.extractTables(page, selector, Math.min(limit, 20));
          if (tables.length === 0) return { ok: true, output: 'Nenhuma tabela encontrada.' };
          return {
            ok: true,
            output: tables.map((table, index) => [
              `Tabela ${index + 1}${table.caption ? `: ${table.caption}` : ''}`,
              ...table.rows.map(row => `| ${row.join(' | ')} |`),
            ].join('\n')).join('\n\n'),
          };
        }
        if (mode === 'forms') {
          const snapshot = await manager.snapshot(page, 200, 0);
          const fields = snapshot.elements.filter(element =>
            ['input', 'select', 'textarea', 'button'].includes(element.tag));
          if (fields.length === 0) return { ok: true, output: 'Nenhum campo de formulário encontrado.' };
          return {
            ok: true,
            output: fields.map(field => {
              const extras = [
                field.type ? `type=${field.type}` : '',
                field.disabled ? 'disabled' : '',
                field.readOnly ? 'readonly' : '',
                field.checked ? 'checked' : '',
              ].filter(Boolean).join(' ');
              return `${field.index}. <${field.tag}> "${field.label || '(sem rótulo)'}" -> ${field.selector}`
                + (extras ? ` (${extras})` : '');
            }).join('\n'),
          };
        }
        if (mode === 'dom') {
          const snapshot = await manager.snapshot(page, limit, Math.min(maxChars, 2_000));
          return { ok: true, output: formatSnapshot(snapshot) };
        }
        return fail(`modo desconhecido: ${mode}`);
      });
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  },
};

export const browserInspectTool: ToolSpec = {
  name: 'browser_inspect',
  description:
    'Inspeciona a sessão atual: network (requisições e status), console, errors (erros de página/console) '
    + 'ou dom (elementos interativos). Use clear=true para limpar os logs depois da leitura.',
  parameters: {
    type: 'network | console | errors | dom | all (padrão: network)',
    clear: 'true para limpar os logs após a leitura',
  },
  destructive: false,
  serial: true,
  run: async (args, ctx) => {
    const blocked = requireNetwork(ctx);
    if (blocked) return blocked;
    try {
      const type = (getString(args, 'type', false) ?? 'network').toLowerCase();
      const clear = getBoolean(args, 'clear', false);
      const manager = getBrowserManager();

      return await manager.run(async () => {
        let output: string;
        if (type === 'dom') {
          output = formatSnapshot(await snapshotPage(manager, ctx.commandTimeoutMs, 120, 800));
        } else if (type === 'network') {
          output = formatNetwork(manager.getLogs().network);
        } else if (type === 'console') {
          output = formatConsole(manager.getLogs().console);
        } else if (type === 'errors') {
          output = formatErrors(manager.getLogs().errors);
        } else if (type === 'all') {
          const logs = manager.getLogs();
          output = [
            '## NETWORK',
            formatNetwork(logs.network),
            '## CONSOLE',
            formatConsole(logs.console),
            '## ERRORS',
            formatErrors(logs.errors),
          ].join('\n');
        } else {
          return fail(`tipo de inspeção desconhecido: ${type}`);
        }

        if (clear && (type === 'network' || type === 'console' || type === 'errors' || type === 'all')) {
          manager.clearLogs(type);
        }

        return { ok: true, output };
      });
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  },
};

export const browserCloseTool: ToolSpec = {
  name: 'browser_close',
  description: 'Fecha o navegador e encerra a sessão atual (abas, cookies em memória e logs).',
  parameters: {},
  destructive: false,
  serial: true,
  run: async () => {
    try {
      await closeBrowser();
      return { ok: true, output: 'Navegador fechado.' };
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  },
};

export const BROWSER_TOOLS: readonly ToolSpec[] = [
  browserNavigateTool,
  browserActTool,
  browserExtractTool,
  browserInspectTool,
  browserCloseTool,
];
