// =============================================================
// Fallback headless INVISÍVEL para páginas que exigem JavaScript.
// Ordem: playwright-core (Chrome/Edge do sistema) -> Chrome/Edge
// instalado no Windows via `--headless --dump-dom`. Nenhuma janela
// gráfica é exibida (headless + windowsHide).
// =============================================================
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';

const HEADLESS_TIMEOUT_MS = 15_000;
const MAX_DOM_BYTES = 3_000_000;

export type HeadlessRenderer = (url: string) => Promise<string | null>;

/** Ponto de injeção usado pelos testes de smoke (sem navegador real). */
let rendererOverride: HeadlessRenderer | null = null;

export function setHeadlessRenderer(renderer: HeadlessRenderer | null): void {
  rendererOverride = renderer;
}

function browserCandidates(): string[] {
  const configured = process.env.VAKTOR_CHROME_PATH?.trim();
  if (configured) return [configured];

  const pf = process.env.PROGRAMFILES ?? 'C:\\Program Files';
  const pf86 = process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)';
  return [
    join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
}

function findBrowserExecutable(): string | null {
  return browserCandidates().find(candidate => existsSync(candidate)) ?? null;
}

async function renderWithPlaywright(url: string): Promise<string | null> {
  try {
    const { chromium } = await import('playwright-core');
    const base = {
      headless: true,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    };
    const executablePath = findBrowserExecutable();
    let browser;
    if (executablePath) {
      browser = await chromium.launch({ ...base, executablePath });
    } else {
      try {
        browser = await chromium.launch({ ...base, channel: 'msedge' });
      } catch {
        browser = await chromium.launch({ ...base, channel: 'chrome' });
      }
    }

    try {
      const page = await browser.newPage();
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: HEADLESS_TIMEOUT_MS });
      await page.waitForTimeout(700);
      const html = await page.content();
      return html && html.length > 0 ? html.slice(0, MAX_DOM_BYTES) : null;
    } finally {
      await browser.close().catch(() => undefined);
    }
  } catch {
    return null;
  }
}

function renderWithBrowserCli(url: string, signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) return Promise.resolve(null);
  const executable = findBrowserExecutable();
  if (!executable) return Promise.resolve(null);

  return new Promise<string | null>(resolve => {
    let settled = false;
    const done = (value: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const child = spawn(
      executable,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--disable-extensions',
        '--hide-scrollbars',
        '--virtual-time-budget=4000',
        '--dump-dom',
        url,
      ],
      { windowsHide: true, cwd: process.cwd(), stdio: ['ignore', 'pipe', 'ignore'] },
    );

    const onAbort = (): void => {
      try { child.kill(); } catch { /* ignore */ }
      done(null);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    let output = '';
    const timer = setTimeout(() => {
      child.kill();
      done(output.trim() ? output : null);
    }, HEADLESS_TIMEOUT_MS);

    child.stdout?.on('data', (chunk: Buffer | string) => {
      output += String(chunk);
      if (output.length >= MAX_DOM_BYTES) child.kill();
    });
    child.on('error', () => done(null));
    child.on('close', () => done(output.trim() ? output.slice(0, MAX_DOM_BYTES) : null));
  });
}

/** Renderiza a página em segundo plano; retorna null se nenhum motor estiver disponível. */
export async function renderDomHeadless(url: string, signal?: AbortSignal): Promise<string | null> {
  if (rendererOverride) {
    try {
      return await rendererOverride(url);
    } catch {
      return null;
    }
  }
  const dom = await renderWithPlaywright(url);
  if (dom) return dom;
  return renderWithBrowserCli(url, signal);
}
