import { EdgeTTS } from 'node-edge-tts';
import { speechFriendlyText } from '../shared/speech.js';
import type { SpeechRequest, SpeechResult } from '../shared/contract.js';

const VOICE = 'pt-BR-ThalitaMultilingualNeural';
const VOICE_LANG = 'pt-BR';
const OUTPUT_FORMAT = 'audio-24khz-96kbitrate-mono-mp3';
const TIMEOUT_MS = 20_000;
const CHUNK_CHARS = 2_400;
const MAX_INPUT_CHARS = 80_000;

function splitForSpeech(text: string): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > CHUNK_CHARS) {
    const window = rest.slice(0, CHUNK_CHARS);
    const cut = Math.max(
      window.lastIndexOf('. '),
      window.lastIndexOf('! '),
      window.lastIndexOf('? '),
      window.lastIndexOf('; '),
      window.lastIndexOf(': '),
    );
    const end = cut >= CHUNK_CHARS * 0.5 ? cut + 1 : CHUNK_CHARS;
    chunks.push(rest.slice(0, end).trim());
    rest = rest.slice(end).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

function mergeAudio(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  return merged;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export async function synthesizeSpeech(request: SpeechRequest): Promise<SpeechResult> {
  const raw = typeof request.text === 'string' ? request.text.slice(0, MAX_INPUT_CHARS) : '';
  const text = speechFriendlyText(raw);
  if (!text) return { ok: false, text: '', error: 'Não há texto para ler.' };

  try {
    const tts = new EdgeTTS({
      voice: VOICE,
      lang: VOICE_LANG,
      outputFormat: OUTPUT_FORMAT,
      rate: '-4%',
      pitch: '+0Hz',
      volume: '+0%',
      timeout: TIMEOUT_MS,
    });
    const audio: Uint8Array[] = [];
    for (const chunk of splitForSpeech(text)) {
      const parts: Uint8Array[] = [];
      for await (const part of tts.streamAudio(chunk)) {
        if (Buffer.isBuffer(part)) parts.push(new Uint8Array(part));
      }
      if (parts.length === 0) throw new Error('a voz neural não retornou áudio');
      audio.push(mergeAudio(parts));
    }
    if (audio.length === 0) throw new Error('a voz neural não retornou áudio');
    return {
      ok: true,
      text,
      audio: toArrayBuffer(mergeAudio(audio)),
      mimeType: 'audio/mpeg',
      provider: `edge:${VOICE}`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      text,
      error: message.slice(0, 300) || 'falha ao gerar voz neural',
    };
  }
}
