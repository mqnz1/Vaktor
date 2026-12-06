// =============================================================
// generate_image: geração de imagens nos bastidores, using the
// provider/endpoint/key configurados no Vaktor. Salva no workdir
// e devolve caminho, formato e dimensões para o renderer exibir.
// =============================================================
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname } from 'node:path';
import type { ToolResult, ToolSpec } from '../../tools/types.js';
import { getNumber, getString } from '../../tools/args.js';
import { resolveInside } from '../../tools/fs.js';
import { loadCustomProviders } from '../../providers/custom.js';
import { validateHttpUrl } from './http.js';

export const IMAGE_TIMEOUT_MS = 120_000;
export const IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const POLLINATIONS_ENDPOINT = 'https://image.pollinations.ai/prompt/';
const POLLINATIONS_DEFAULT_MODEL = 'flux';

export interface GeneratedImage {
  buffer: Buffer;
  contentType: string;
  width: number;
  height: number;
}

export interface ImageGenerator {
  (prompt: string, size: string, model: string): Promise<GeneratedImage>;
}

export interface ImageGenerationConfig {
  endpoint: string;
  apiKey: string;
  model: string;
}

/** Ponto de injeção usado pelos testes de smoke (sem rede real). */
let generatorImpl: ImageGenerator | null = null;

export function setImageGenerator(impl: ImageGenerator | null): void {
  generatorImpl = impl;
}

function env(name: string): string {
  return (process.env[name] ?? '').trim();
}

/**
 * Configuração efetiva: variáveis dedicadas primeiro; na ausência delas,
 * um provedor customizado `custom:<id>` selecionado por IMAGE_PROVIDER.
 */
export function resolveImageConfig(): ImageGenerationConfig {
  const endpointRaw =
    env('VAKTOR_IMAGE_API_URL')
    || env('IMAGE_API_URL')
    || env('IMAGE_GENERATION_API_URL');
  const apiKey = env('IMAGE_API_KEY') || env('VAKTOR_IMAGE_API_KEY');
  const configuredModel = env('IMAGE_MODEL');

  if (endpointRaw) {
    const endpoint = /images\/generations\/?$/i.test(endpointRaw)
      ? endpointRaw
      : `${endpointRaw.replace(/\/+$/, '')}/images/generations`;
    return { endpoint, apiKey, model: configuredModel || 'gpt-image-1' };
  }

  const providerId = env('IMAGE_PROVIDER');
  if (providerId) {
    const provider = loadCustomProviders().find(candidate => candidate.id === providerId);
    if (provider) {
      const endpoint = /images\/generations\/?$/i.test(provider.baseUrl)
        ? provider.baseUrl
        : `${provider.baseUrl.replace(/\/+$/, '')}/images/generations`;
      return { endpoint, apiKey: provider.apiKey, model: configuredModel || 'gpt-image-1' };
    }
  }

  return { endpoint: '', apiKey, model: configuredModel || POLLINATIONS_DEFAULT_MODEL };
}

function sizeFromArgs(args: Record<string, unknown>): { size: string; width: number; height: number } {
  const explicit = getString(args, 'size', false)?.trim().toLowerCase();
  const aspect = getString(args, 'aspectRatio', false)?.trim().toLowerCase();
  const sizes: Record<string, { size: string; width: number; height: number }> = {
    '256x256': { size: '256x256', width: 256, height: 256 },
    '512x512': { size: '512x512', width: 512, height: 512 },
    '1024x1024': { size: '1024x1024', width: 1024, height: 1024 },
    '1536x1024': { size: '1536x1024', width: 1536, height: 1024 },
    '1024x1536': { size: '1024x1536', width: 1024, height: 1536 },
    '1:1': { size: '1024x1024', width: 1024, height: 1024 },
    '16:9': { size: '1536x1024', width: 1536, height: 1024 },
    '9:16': { size: '1024x1536', width: 1024, height: 1536 },
    '4:3': { size: '1024x768', width: 1024, height: 768 },
    '3:4': { size: '768x1024', width: 768, height: 1024 },
  };
  const chosen = explicit ?? aspect ?? '1:1';
  return sizes[chosen] ?? sizes['1:1']!;
}

function contentTypeFor(fileName: string, fallback: string): string {
  const ext = extname(fileName).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.png') return 'image/png';
  return fallback || 'image/png';
}

function extensionForContentType(contentType: string): string {
  if (contentType === 'image/jpeg') return 'jpg';
  if (contentType === 'image/webp') return 'webp';
  if (contentType === 'image/gif') return 'gif';
  return 'png';
}

function decodeBase64(value: string): Buffer | null {
  if (!value || !/^[A-Za-z0-9+/=\s]+$/.test(value)) return null;
  const clean = value.replace(/\s/g, '');
  if (!clean || clean.length % 4 !== 0) return null;
  return Buffer.from(clean, 'base64');
}

async function downloadImage(raw: string): Promise<{ buffer: Buffer; contentType: string }> {
  const url = validateHttpUrl(raw);
  const response = await fetch(url.toString(), {
    redirect: 'follow',
    signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
    headers: { 'user-agent': 'Vaktor/3.3.32 image-generation' },
  });
  if (!response.ok) throw new Error(`download da imagem falhou: HTTP ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > IMAGE_MAX_BYTES) throw new Error('imagem gerada excede o limite de tamanho');
  const contentType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim() || 'image/png';
  return { buffer, contentType };
}

async function callPollinations(
  prompt: string,
  size: string,
  model: string,
): Promise<GeneratedImage> {
  const [width, height] = size.split('x').map(Number);
  const params = new URLSearchParams({
    width: String(width || 1024),
    height: String(height || 1024),
    model: model || POLLINATIONS_DEFAULT_MODEL,
    nologo: 'true',
  });
  const endpoint = `${POLLINATIONS_ENDPOINT}${encodeURIComponent(prompt)}?${params.toString()}`;
  const downloaded = await downloadImage(endpoint);
  return {
    buffer: downloaded.buffer,
    contentType: downloaded.contentType,
    width: width || 1024,
    height: height || 1024,
  };
}

async function callProvider(
  config: ImageGenerationConfig,
  prompt: string,
  size: string,
): Promise<GeneratedImage> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), IMAGE_TIMEOUT_MS);
  try {
    const response = await fetch(config.endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        ...(config.apiKey
          ? { authorization: `Bearer ${config.apiKey}`, 'x-api-key': config.apiKey }
          : {}),
      },
      body: JSON.stringify({
        model: config.model,
        prompt,
        n: 1,
        size,
        response_format: 'b64_json',
      }),
    });
    const bodyText = await response.text();
    if (!response.ok) {
      throw new Error(`provedor de imagem respondeu HTTP ${response.status}: ${bodyText.slice(0, 400)}`);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(bodyText);
    } catch {
      throw new Error('provedor de imagem respondeu JSON inválido');
    }
    const record = payload && typeof payload === 'object'
      ? payload as Record<string, unknown>
      : {};
    const first = Array.isArray(record['data'])
      ? record['data'][0]
      : Array.isArray(record['images'])
        ? record['images'][0]
        : record;
    const item = first && typeof first === 'object'
      ? first as Record<string, unknown>
      : {};
    const encoded = typeof item['b64_json'] === 'string'
      ? item['b64_json']
      : typeof item['base64'] === 'string'
        ? item['base64']
        : '';
    if (encoded) {
      const buffer = decodeBase64(encoded);
      if (buffer && buffer.length > 0) {
        return {
          buffer,
          contentType: typeof item['content_type'] === 'string' ? item['content_type'] : 'image/png',
          width: getNumber(item, 'width', 0),
          height: getNumber(item, 'height', 0),
        };
      }
    }
    const url = typeof item['url'] === 'string' ? item['url'] : '';
    if (url) {
      const downloaded = await downloadImage(url);
      return {
        buffer: downloaded.buffer,
        contentType: downloaded.contentType,
        width: 0,
        height: 0,
      };
    }
    throw new Error('provedor de imagem não devolveu b64_json nem url');
  } finally {
    clearTimeout(timer);
  }
}

function fail(message: string): ToolResult {
  return { ok: false, output: message };
}

export const generateImageTool: ToolSpec = {
  name: 'generate_image',
  description:
    'Gera uma imagem com o provedor configurado ou com o fallback gratuito Pollinations ' +
    'e salva no diretório ativo. Aceita prompt, size/aspectRatio e outputPath opcional. ' +
    'Requer Arquivos e Rede e APIs externas (ou Web e navegador).',
  parameters: {
    prompt: 'descrição da imagem a gerar (obrigatório)',
    size: 'dimensões opcionais: 256x256, 512x512, 1024x1024, 1536x1024 ou 1024x1536',
    aspectRatio: 'proporção opcional: 1:1, 16:9, 9:16, 4:3 ou 3:4',
    outputPath: 'caminho relativo opcional dentro do workdir (padrão: generated/<timestamp>.<ext>)',
  },
  destructive: false,
  serial: true,
  run: async (args, ctx) => {
    try {
      if (!ctx.allowWrite) {
        return fail('escrita de arquivos desativada; ative Arquivos em Ctrl+O');
      }
      if (!ctx.allowNetwork) {
        return fail('acesso à rede desativado; ative Rede e APIs externas ou Web e navegador (Ctrl+O)');
      }
      const prompt = getString(args, 'prompt', false)?.trim();
      if (!prompt) return fail('prompt obrigatório');
      if (prompt.length > 4000) return fail('prompt longo demais (máx. 4000 caracteres)');

      const config = resolveImageConfig();
      const usingFreeFallback = !config.endpoint && !generatorImpl;
      const dimension = sizeFromArgs(args);
      let image: GeneratedImage;
      try {
        image = generatorImpl
          ? await generatorImpl(prompt, dimension.size, config.model)
          : config.endpoint
            ? await callProvider(config, prompt, dimension.size)
            : await callPollinations(prompt, dimension.size, config.model);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (usingFreeFallback) {
          return fail(
            `geração gratuita via Pollinations falhou: ${detail}. ` +
            'Defina IMAGE_API_URL e IMAGE_API_KEY (ou IMAGE_PROVIDER=custom:<id>) ' +
            'para usar um provedor próprio.',
          );
        }
        throw error;
      }
      if (!image.buffer || image.buffer.length === 0) return fail('provedor não retornou dados de imagem');
      if (image.buffer.length > IMAGE_MAX_BYTES) return fail('imagem gerada excede o limite de tamanho');

      const rawPath = getString(args, 'outputPath', false)?.trim()
        || `generated/${Date.now()}.${extensionForContentType(image.contentType)}`;
      const target = resolveInside(ctx.workdir, rawPath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, image.buffer.toString('base64'), 'base64');

      const contentType = contentTypeFor(basename(target), image.contentType);
      const width = image.width || dimension.width;
      const height = image.height || dimension.height;
      return {
        ok: true,
        output:
          `Imagem gerada${usingFreeFallback ? ' (Pollinations gratuito)' : ''}.\n` +
          `caminho: ${rawPath}\nformato: ${contentType}\n` +
          `dimensões: ${width}x${height}\nbytes: ${image.buffer.length}`,
        meta: { bytes: image.buffer.length },
      };
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  },
};
