/**
 * Conversão de imagens anexadas (data URL) para os formatos multimodais
 * dos provedores. Mantém compatibilidade total: mensagens sem imagem
 * continuam sendo enviadas como string simples.
 */

import type { ChatImage, ChatMessage } from '../types/index.js';

export interface ParsedDataUrl {
  mediaType: ChatImage['mediaType'];
  base64: string;
}

const DATA_URL_PATTERN = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/;

export function parseImageDataUrl(dataUrl: string): ParsedDataUrl | null {
  const match = DATA_URL_PATTERN.exec(dataUrl.trim());
  if (!match) return null;
  return {
    mediaType: match[1] as ChatImage['mediaType'],
    base64: match[2] as string,
  };
}

export function normalizeImages(images: readonly ChatImage[] | undefined): ChatImage[] {
  if (!images || images.length === 0) return [];
  return images
    .map(image => {
      const parsed = parseImageDataUrl(image.dataUrl);
      if (!parsed) return null;
      return {
        mediaType: parsed.mediaType,
        dataUrl: `data:${parsed.mediaType};base64,${parsed.base64}`,
        ...(image.name ? { name: image.name } : {}),
      } satisfies ChatImage;
    })
    .filter((image): image is ChatImage => image !== null);
}

/** Conteúdo no formato OpenAI/OpenRouter (string ou array de blocos). */
export function openAiContent(
  message: Pick<ChatMessage, 'content' | 'images'>,
): string | Array<Record<string, unknown>> {
  const images = normalizeImages(message.images);
  if (images.length === 0) return message.content;
  const parts: Array<Record<string, unknown>> = [];
  if (message.content.trim().length > 0) {
    parts.push({ type: 'text', text: message.content });
  }
  for (const image of images) {
    parts.push({ type: 'image_url', image_url: { url: image.dataUrl } });
  }
  return parts;
}

/** Conteúdo no formato Anthropic (string ou array de blocos). */
export function anthropicContent(
  message: Pick<ChatMessage, 'content' | 'images'>,
): string | Array<Record<string, unknown>> {
  const images = normalizeImages(message.images);
  if (images.length === 0) return message.content;
  const parts: Array<Record<string, unknown>> = [];
  for (const image of images) {
    const parsed = parseImageDataUrl(image.dataUrl);
    if (!parsed) continue;
    parts.push({
      type: 'image',
      source: {
        type: 'base64',
        media_type: parsed.mediaType,
        data: parsed.base64,
      },
    });
  }
  if (message.content.trim().length > 0) {
    parts.push({ type: 'text', text: message.content });
  }
  return parts;
}

/** Partes no formato Gemini nativo (text + inline_data). */
export function geminiParts(
  message: Pick<ChatMessage, 'content' | 'images'>,
): Array<Record<string, unknown>> {
  const images = normalizeImages(message.images);
  const parts: Array<Record<string, unknown>> = [];
  if (message.content.trim().length > 0) {
    parts.push({ text: message.content });
  }
  for (const image of images) {
    const parsed = parseImageDataUrl(image.dataUrl);
    if (!parsed) continue;
    parts.push({
      inline_data: {
        mime_type: parsed.mediaType,
        data: parsed.base64,
      },
    });
  }
  return parts.length > 0 ? parts : [{ text: message.content }];
}

/** Conteúdo no formato Responses API da OpenAI. */
export function responsesContent(
  message: Pick<ChatMessage, 'content' | 'images'>,
): string | Array<Record<string, unknown>> {
  const images = normalizeImages(message.images);
  if (images.length === 0) return message.content;
  const parts: Array<Record<string, unknown>> = [];
  if (message.content.trim().length > 0) {
    parts.push({ type: 'input_text', text: message.content });
  }
  for (const image of images) {
    parts.push({ type: 'input_image', image_url: image.dataUrl });
  }
  return parts;
}
