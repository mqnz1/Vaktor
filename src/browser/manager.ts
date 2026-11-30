import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type {
  Browser,
  BrowserContext,
  ConsoleMessage,
  Page,
  Request,
  Response,
} from 'playwright-core';

export interface BrowserElement {
  index: number;
  tag: string;
  role: string;
  type: string;
  label: string;
  selector: string;
  href?: string;
  checked?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
}

export interface BrowserSnapshot {
  url: string;
  title: string;
  text: string;
  elements: BrowserElement[];
}

export interface NetworkLog {
  at: number;
  method: string;
  url: string;
  resourceType: string;
  status?: number;
  ok?: boolean;
  failure?: string;
  durationMs?: number;
}

export interface ConsoleLog {
  at: number;
  type: string;
  text: string;
  url?: string;
  line?: number;
}

export interface PageErrorLog {
  at: number;
  message: string;
  stack?: string;
}

export interface BrowserLogs {
  network: NetworkLog[];
  console: ConsoleLog[];
  errors: PageErrorLog[];
}

const MAX_LOGS = 300;
const MAX_PAGE_ELEMENTS = 200;

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}â€¦`;
}

function candidateBrowserPaths(): string[] {
  const env = process.env;
  const paths: string[] = [];
  const add = (base: string | undefined, ...parts: string[]): void => {
    if (!base) return;
    paths.push(join(base, ...parts));
  };

  if (process.platform === 'win32') {
    for (const base of [env['PROGRAMFILES'], env['PROGRAMFILES(X86)'], env.LOCALAPPDATA]) {
      add(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
      add(base, 'Google', 'Chrome', 'Application', 'chrome.exe');
    }
    paths.push('C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe');
    paths.push('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe');
    paths.push('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
    paths.push('C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe');
  } else if (process.platform === 'darwin') {
    paths.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
    paths.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    paths.push('/Applications/Chromium.app/Contents/MacOS/Chromium');
  } else {
    paths.push('/usr/bin/microsoft-edge');
    paths.push('/usr/bin/google-chrome');
    paths.push('/usr/bin/google-chrome-stable');
    paths.push('/usr/bin/chromium');
    paths.push('/usr/bin/chromium-browser');
  }

  return [...new Set(paths)];
}

function validateNavigationUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`URL invÃ¡lida: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('apenas http:// e https:// sÃ£o permitidos');
  }
  if (url.username || url.password) {
    throw new Error('URL com credenciais Ã© proibida');
  }
  const host = url.hostname.toLowerCase();
  if (
    host === '169.254.169.254'
    || host === 'metadata.google.internal'
    || host.endsWith('.metadata.google.internal')
  ) {
    throw new Error(`host de metadados bloqueado: ${host}`);
  }
  return url;
}

export class BrowserSessionManager {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private browserName = '';
  private headless = true;
  private queue: Promise<unknown> = Promise.resolve();
  private wired = new WeakSet<Page>();
  private requests = new WeakMap<Request, NetworkLog>();
  private network: NetworkLog[] = [];
  private consoleLogs: ConsoleLog[] = [];
  private errors: PageErrorLog[] = [];
  private closing: Promise<void> | null = null;

  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async getPage(headless = true, timeout = 30_000): Promise<Page> {
    if (
      this.browser
      && this.context
      && this.page
      && !this.page.isClosed()
      && this.headless === headless
    ) {
      return this.page;
    }

    if (this.browser && this.headless !== headless) {
      await this.close();
    }

    if (!this.browser || !this.context) {
      const launched = await this.launch(headless, timeout);
      this.browser = launched.browser;
      this.browserName = launched.name;
      this.headless = headless;
      this.context = await this.browser.newContext({
        viewport: { width: 1280, height: 900 },
        locale: 'pt-BR',
        acceptDownloads: false,
      });
      this.context.setDefaultTimeout(timeout);
      this.context.setDefaultNavigationTimeout(timeout);
      this.context.on('page', nextPage => {
        this.wirePage(nextPage);
        this.page = nextPage;
      });
    }

    if (!this.page || this.page.isClosed()) {
      const pages = this.context.pages();
      this.page = pages[pages.length - 1] ?? await this.context.newPage();
      this.wirePage(this.page);
    }

    return this.page;
  }

  async ensurePage(timeout = 30_000, headless?: boolean): Promise<Page> {
    const desired = headless ?? (this.browser ? this.headless : true);
    return this.getPage(desired, timeout);
  }

  async navigate(
    rawUrl: string,
    headless: boolean,
    timeout: number,
  ): Promise<{ page: Page; status: number | null; snapshot: BrowserSnapshot }> {
    const target = validateNavigationUrl(rawUrl);
    const page = await this.getPage(headless, timeout);
    const response = await page.goto(target.toString(), {
      waitUntil: 'domcontentloaded',
      timeout,
    });
    await this.settle(page, timeout);
    return {
      page,
      status: response?.status() ?? null,
      snapshot: await this.snapshot(page),
    };
  }

  async settle(page: Page, timeout: number): Promise<void> {
    await page.waitForLoadState('domcontentloaded', {
      timeout: Math.min(3_000, timeout),
    }).catch(() => undefined);
    await page.waitForLoadState('networkidle', {
      timeout: Math.min(4_000, timeout),
    }).catch(() => undefined);
  }

  async snapshot(
    page: Page,
    maxElements = 80,
    maxText = 600,
  ): Promise<BrowserSnapshot> {
    const payload = JSON.stringify({
      elementLimit: Math.max(1, Math.min(MAX_PAGE_ELEMENTS, maxElements)),
      textLimit: maxText,
    });
    const script = [
      '(() => {',
      `const args = ${payload};`,
      'const doc = globalThis.document;',
      "if (!doc) return { url: '', title: '', text: '', elements: [] };",
      "const clean = (value) => String(value == null ? '' : value).replace(/\\s+/g, ' ').trim();",
      'const cut = (value, max) => value.length <= max ? value : value.slice(0, max - 1) + "...";',
      'const visible = (element) => {',
      '  const style = globalThis.getComputedStyle(element);',
      "  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;",
      '  const rect = element.getBoundingClientRect();',
      '  return rect.width > 0 && rect.height > 0;',
      '};',
      "const defaultRole = (tag) => tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag === 'select' ? 'combobox' : tag === 'textarea' ? 'textbox' : tag === 'summary' ? 'button' : '';",
      'const labelOf = (element, tag) => {',
      "  const aria = element.getAttribute('aria-label') || element.getAttribute('title') || element.getAttribute('placeholder') || element.getAttribute('alt');",
      '  if (aria) return cut(clean(aria), 160);',
      '  const text = clean(element.innerText || element.textContent);',
      '  if (text) return cut(text, 160);',
      "  const name = element.getAttribute('name');",
      '  if (name) return cut(clean(name), 160);',
      "  return tag === 'input' ? cut(clean(element.value), 80) : '';",
      '};',
      'const nodes = doc.querySelectorAll(\'a[href],button,input,select,textarea,summary,[role],[contenteditable="true"],[tabindex]:not([tabindex="-1"])\');',
      'const elements = [];',
      'let index = 0;',
      'for (const element of Array.from(nodes)) {',
      '  if (elements.length >= args.elementLimit) break;',
      '  if (!visible(element)) continue;',
      '  const tag = clean(element.tagName).toLowerCase();',
      '  if (!tag) continue;',
      '  index += 1;',
      "  element.setAttribute('data-vaktor-ref', String(index));",
      '  const item = {',
      '    index: index,',
      '    tag: tag,',
      "    role: clean(element.getAttribute('role')) || defaultRole(tag),",
      "    type: clean(element.getAttribute('type')).toLowerCase(),",
      '    label: labelOf(element, tag),',
      '    selector: \'[data-vaktor-ref="\' + index + \'"]\',',
      '  };',
      "  const href = tag === 'a' ? clean(element.href) : '';",
      '  if (href) item.href = cut(href, 300);',
      '  if (element.disabled) item.disabled = true;',
      '  if (element.readOnly) item.readOnly = true;',
      "  if (item.type === 'checkbox' || item.type === 'radio') item.checked = Boolean(element.checked);",
      '  elements.push(item);',
      '}',
      'const body = doc.body;',
      'const text = args.textLimit > 0 ? cut(clean(body && (body.innerText || body.textContent)), args.textLimit) : "";',
      "return { url: clean(doc.location && doc.location.href), title: clean(doc.title), text: text, elements: elements };",
      '})()',
    ].join('\n');
    const raw = await page.evaluate(script) as {
      url?: unknown;
      title?: unknown;
      text?: unknown;
      elements?: unknown;
    };

    return {
      url: typeof raw.url === 'string' ? raw.url : '',
      title: typeof raw.title === 'string' ? raw.title : '',
      text: typeof raw.text === 'string' ? raw.text : '',
      elements: Array.isArray(raw.elements) ? raw.elements as BrowserElement[] : [],
    };
  }

  async extractText(page: Page, selector: string | undefined, maxChars: number): Promise<string> {
    if (selector) {
      const locator = page.locator(selector).first();
      const text = await locator.innerText({ timeout: 5_000 });
      return truncate(text, maxChars);
    }
    const text = await page.evaluate(
      '(() => { const doc = globalThis.document; const body = doc && doc.body; return String((body && (body.innerText || body.textContent)) || ""); })()',
    ) as string;
    return truncate(text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim(), maxChars);
  }

  async extractHtml(page: Page, selector: string | undefined, maxChars: number): Promise<string> {
    const html = selector
      ? await page.locator(selector).first().innerHTML({ timeout: 5_000 })
      : await page.content();
    return truncate(html, maxChars);
  }

  async extractLinks(
    page: Page,
    selector: string | undefined,
    limit: number,
  ): Promise<Array<{ text: string; href: string }>> {
    const payload = JSON.stringify({
      rootSelector: selector ?? null,
      maxItems: Math.max(1, Math.min(500, limit)),
    });
    const script = [
      '(() => {',
      `const args = ${payload};`,
      'const doc = globalThis.document;',
      'if (!doc) return [];',
      'const root = args.rootSelector ? doc.querySelector(args.rootSelector) : doc;',
      'if (!root) return [];',
      "return Array.from(root.querySelectorAll('a[href]')).slice(0, args.maxItems).map(anchor => ({",
      "  text: String(anchor.innerText || anchor.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 200),",
      "  href: String(anchor.href || '').slice(0, 500),",
      '}));',
      '})()',
    ].join('\n');
    return await page.evaluate(script) as Array<{ text: string; href: string }>;
  }

  async extractTables(
    page: Page,
    selector: string | undefined,
    limit: number,
  ): Promise<Array<{ caption: string; rows: string[][] }>> {
    const payload = JSON.stringify({
      rootSelector: selector ?? null,
      maxTables: Math.max(1, Math.min(20, limit)),
    });
    const script = [
      '(() => {',
      `const args = ${payload};`,
      'const doc = globalThis.document;',
      'if (!doc) return [];',
      'const root = args.rootSelector ? doc.querySelector(args.rootSelector) : doc;',
      'if (!root) return [];',
      "const clean = (value) => String(value == null ? '' : value).replace(/\\s+/g, ' ').trim();",
      "return Array.from(root.querySelectorAll('table')).slice(0, args.maxTables).map(table => ({",
      "  caption: clean((table.querySelector('caption') || {}).innerText || table.getAttribute('aria-label') || ''),",
      "  rows: Array.from(table.querySelectorAll('tr')).slice(0, 80).map(row => Array.from(row.querySelectorAll('th,td')).slice(0, 16).map(cell => clean(cell.innerText || cell.textContent).slice(0, 500))),",
      '}));',
      '})()',
    ].join('\n');
    return await page.evaluate(script) as Array<{ caption: string; rows: string[][] }>;
  }

  getLogs(): BrowserLogs {
    return {
      network: [...this.network],
      console: [...this.consoleLogs],
      errors: [...this.errors],
    };
  }

  clearLogs(type: 'network' | 'console' | 'errors' | 'all'): void {
    if (type === 'all' || type === 'network') this.network = [];
    if (type === 'all' || type === 'console') this.consoleLogs = [];
    if (type === 'all' || type === 'errors') this.errors = [];
  }

  status(): {
    active: boolean;
    browser: string;
    headless: boolean;
    pages: number;
    url: string;
  } {
    return {
      active: this.browser !== null && this.page !== null && !this.page.isClosed(),
      browser: this.browserName,
      headless: this.headless,
      pages: this.context?.pages().length ?? 0,
      url: this.page && !this.page.isClosed() ? this.page.url() : '',
    };
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing;

    const browser = this.browser;
    this.browser = null;
    this.context = null;
    this.page = null;
    this.browserName = '';
    this.headless = true;
    this.wired = new WeakSet<Page>();
    this.requests = new WeakMap<Request, NetworkLog>();
    this.network = [];
    this.consoleLogs = [];
    this.errors = [];

    if (!browser) return;

    this.closing = Promise.race([
      browser.close().catch(() => undefined),
      new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 5_000);
        timer.unref?.();
      }),
    ]).then(() => {
      this.closing = null;
    });
    return this.closing;
  }

  private async launch(
    headless: boolean,
    timeout: number,
  ): Promise<{ browser: Browser; name: string }> {
    const { chromium } = await import('playwright-core');
    const errors: string[] = [];
    const args = [
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
    ];

    for (const channel of ['msedge', 'chrome'] as const) {
      try {
        const browser = await chromium.launch({ channel, headless, timeout, args });
        return {
          browser,
          name: channel === 'msedge' ? 'Microsoft Edge' : 'Google Chrome',
        };
      } catch (error) {
        errors.push(`${channel}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    for (const executablePath of candidateBrowserPaths()) {
      if (!existsSync(executablePath)) continue;
      try {
        const browser = await chromium.launch({
          executablePath,
          headless,
          timeout,
          args,
        });
        return { browser, name: executablePath };
      } catch (error) {
        errors.push(`${executablePath}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    throw new Error(
      'NÃ£o foi possÃ­vel iniciar Microsoft Edge ou Google Chrome. '
      + 'Instale um deles ou defina um navegador compatÃ­vel. '
      + errors.slice(-2).join(' | '),
    );
  }

  private wirePage(page: Page): void {
    if (this.wired.has(page)) return;
    this.wired.add(page);

    page.on('console', (message: ConsoleMessage) => {
      const location = message.location();
      const entry: ConsoleLog = {
        at: Date.now(),
        type: message.type(),
        text: truncate(message.text(), 4_000),
      };
      if (location.url) entry.url = truncate(location.url, 1_000);
      if (typeof location.lineNumber === 'number') entry.line = location.lineNumber;
      this.push(this.consoleLogs, entry);
      if (message.type() === 'error') {
        this.push(this.errors, {
          at: entry.at,
          message: entry.text,
          ...(entry.url ? { stack: `${entry.url}:${entry.line ?? 0}` } : {}),
        });
      }
    });

    page.on('pageerror', error => {
      this.push(this.errors, {
        at: Date.now(),
        message: truncate(error.message, 4_000),
        ...(error.stack ? { stack: truncate(error.stack, 6_000) } : {}),
      });
    });

    page.on('request', request => {
      const entry: NetworkLog = {
        at: Date.now(),
        method: request.method(),
        url: truncate(request.url(), 2_000),
        resourceType: request.resourceType(),
      };
      this.requests.set(request, entry);
      this.push(this.network, entry);
    });

    page.on('response', (response: Response) => {
      const request = response.request();
      let entry = this.requests.get(request);
      if (!entry) {
        entry = {
          at: Date.now(),
          method: request.method(),
          url: truncate(request.url(), 2_000),
          resourceType: request.resourceType(),
        };
        this.requests.set(request, entry);
        this.push(this.network, entry);
      }
      entry.status = response.status();
      entry.ok = response.ok();
      entry.durationMs = Date.now() - entry.at;
    });

    page.on('requestfailed', request => {
      const entry = this.requests.get(request);
      if (!entry) return;
      entry.failure = request.failure()?.errorText ?? 'falhou';
      entry.durationMs = Date.now() - entry.at;
    });

    page.on('close', () => {
      if (this.page !== page) return;
      const open = this.context?.pages().filter(candidate => !candidate.isClosed()) ?? [];
      this.page = open[open.length - 1] ?? null;
    });
  }

  private push<T>(list: T[], item: T): void {
    list.push(item);
    if (list.length > MAX_LOGS) list.splice(0, list.length - MAX_LOGS);
  }
}

let manager: BrowserSessionManager | null = null;

export function getBrowserManager(): BrowserSessionManager {
  manager ??= new BrowserSessionManager();
  return manager;
}

export async function closeBrowser(): Promise<void> {
  const current = manager;
  if (!current) return;
  await current.run(() => current.close());
  if (manager === current) manager = null;
}

