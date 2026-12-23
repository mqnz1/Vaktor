// =============================================================
// Ferramentas de desktop do main process: abrir apps, listar janelas
// e capturar janela/tela com visão ou OCR local.
// =============================================================
import { desktopCapturer } from 'electron';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolSpec } from '../../src/tools/types.js';
import { getBoolean, getString } from '../../src/tools/args.js';
import { supportsVision } from '../../src/vision/chat-integration.js';
import { openLocalApp } from '../services/apps.js';
import { recognizeText } from '../services/ocr.js';

const THUMBNAIL_SIZE = { width: 1280, height: 720 };

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 60) || 'captura';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const openAppTool: ToolSpec = {
  name: 'open_app',
  description:
    'Abre um aplicativo local no Windows (Discord, Spotify, WhatsApp, Chrome, VS Code, Explorer). ' +
    'Tenta protocolo URI atalhos do Menu Iniciar e executáveis antes de qualquer fallback; ' +
    'não abre PowerShell visível.',
  parameters: {
    name: 'nome do aplicativo a abrir',
  },
  destructive: false,
  run: async args => {
    try {
      const name = (getString(args, 'name') ?? '').trim();
      const result = await openLocalApp(name);
      if (!result.ok) {
        return { ok: false, output: result.error ?? `Não foi possível abrir "${name}".` };
      }
      const detail = result.path ? ` (${result.method}: ${result.path})` : ` (${result.method})`;
      return { ok: true, output: `Aplicativo "${name}" aberto${detail}.` };
    } catch (error) {
      return { ok: false, output: `Falha ao abrir aplicativo: ${errorMessage(error)}` };
    }
  },
};

export const listWindowsTool: ToolSpec = {
  name: 'list_windows',
  description:
    'Lista as janelas abertas no Windows com título e ID. ' +
    'Use antes de capture_window quando o título exato da janela for desconhecido.',
  parameters: {},
  destructive: false,
  run: async () => {
    try {
      const sources = await desktopCapturer.getSources({
        types: ['window'],
        thumbnailSize: THUMBNAIL_SIZE,
      });
      if (sources.length === 0) return { ok: true, output: 'Nenhuma janela aberta encontrada.' };
      return {
        ok: true,
        output: sources
          .map((source, index) => `${index + 1}. ${source.name} [${source.id}]`)
          .join('\n'),
      };
    } catch (error) {
      return { ok: false, output: `Falha ao listar janelas: ${errorMessage(error)}` };
    }
  },
};

export const captureWindowTool: ToolSpec = {
  name: 'capture_window',
  description:
    'Captura uma janela aberta pelo título ou a tela inteira (título vazio/"tela"). ' +
    'Com modelo de visão anexa a imagem; com modelo de texto devolve o texto extraído por OCR local. ' +
    'Use o argumento ocr=true para forçar a extração de texto.',
  parameters: {
    title: 'título da janela (opcional; vazio ou "tela" captura a tela inteira)',
    ocr: 'true para forçar OCR mesmo em modelos com visão (opcional)',
  },
  destructive: false,
  run: async (args, ctx) => {
    try {
      const title = getString(args, 'title', false)?.trim() ?? '';
      const forceOcr = getBoolean(args, 'ocr', false);
      const wantsScreen = !title || /^(tela|screen|desktop|área de trabalho)$/i.test(title);

      let source: Electron.DesktopCapturerSource | undefined;
      let kind = 'janela';
      if (wantsScreen) {
        kind = 'tela';
        const screens = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: THUMBNAIL_SIZE,
        });
        source = screens[0];
      } else {
        const windows = await desktopCapturer.getSources({
          types: ['window'],
          thumbnailSize: THUMBNAIL_SIZE,
        });
        const wanted = title.toLowerCase();
        source = windows.find(window => window.name.toLowerCase() === wanted)
          ?? windows.find(window => window.name.toLowerCase().includes(wanted));
      }

      if (!source) {
        return {
          ok: false,
          output: `Janela "${title}" não encontrada. Use list_windows para descobrir o título exato.`,
        };
      }

      const dataUrl = source.thumbnail.toDataURL();
      if (!dataUrl.startsWith('data:image/png;base64,')) {
        return { ok: false, output: 'Não foi possível gerar a captura em PNG.' };
      }

      if (supportsVision(ctx.activeModel ?? '') && !forceOcr) {
        return {
          ok: true,
          output: `Captura da ${kind} "${source.name}" anexada como imagem.`,
          images: [{ mediaType: 'image/png', dataUrl, name: `${safeName(source.name)}.png` }],
        };
      }

      const dir = mkdtempSync(join(tmpdir(), 'vaktor-capture-'));
      try {
        const imagePath = join(dir, 'capture.png');
        writeFileSync(imagePath, Uint8Array.from(Buffer.from(dataUrl.slice('data:image/png;base64,'.length), 'base64')));
        const text = recognizeText(imagePath);
        if (!text) {
          return {
            ok: false,
            output:
              'Modelo sem visão e OCR local indisponível. Configure VAKTOR_TESSERACT_PATH ou use um modelo com visão.',
          };
        }
        return { ok: true, output: `Texto extraído (OCR) da ${kind} "${source.name}":\n${text}` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } catch (error) {
      return { ok: false, output: `Falha ao capturar janela: ${errorMessage(error)}` };
    }
  },
};

export const DESKTOP_TOOLS: readonly ToolSpec[] = [openAppTool, listWindowsTool, captureWindowTool];
