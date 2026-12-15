// =============================================================
// Pipeline de vídeo oculto (100% no processo principal):
// metadados, transcrição e frames com timestamps de .mp4 local
// ou link do YouTube via ffmpeg/yt-dlp quando disponíveis.
// Sem as ferramentas externas, degrada para metadados +
// miniatura (YouTube) sem quebrar, e sempre limpa temporários.
// =============================================================
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VideoAnalysis, VideoFrame } from '../shared/contract.js';

type TranscribeFn = (audio: Uint8Array, mimeType: string) => Promise<{ ok: boolean; text: string; error?: string }>;

const MAX_FRAMES = 12;
const PROBE_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;
const FRAMES_TIMEOUT_MS = 120_000;

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runHidden(command: string, args: string[], timeoutMs: number, cwd?: string): Promise<RunResult> {
  return new Promise(resolve => {
    const child = spawn(command, args, { windowsHide: true, cwd });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGKILL');
        resolve({ code: null, stdout, stderr: `${stderr}\ntimeout`.slice(-4000) });
      }
    }, timeoutMs);
    child.stdout?.on('data', chunk => { stdout = (stdout + String(chunk)).slice(-200_000); });
    child.stderr?.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-200_000); });
    child.on('error', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ code: null, stdout, stderr });
      }
    });
    child.on('close', code => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      }
    });
  });
}

function toolAvailable(command: string): boolean {
  try {
    const result = spawnSync(command, ['-version'], { windowsHide: true, timeout: 5000 });
    return result.status === 0;
  } catch {
    return false;
  }
}

function parseHms(text: string): number | undefined {
  const match = /(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(text);
  if (!match) return undefined;
  const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}

interface ProbeInfo {
  durationSeconds?: number;
  width?: number;
  height?: number;
  fps?: number;
}

async function probeWithFfmpeg(file: string): Promise<ProbeInfo> {
  const { stderr } = await runHidden('ffmpeg', ['-hide_banner', '-i', file], PROBE_TIMEOUT_MS);
  const info: ProbeInfo = {};
  const parsedDuration = parseHms(stderr);
  if (parsedDuration !== undefined) info.durationSeconds = parsedDuration;
  const videoLine = /Video:[^\n]*/.exec(stderr)?.[0] ?? '';
  const size = /(\d{2,5})x(\d{2,5})/.exec(videoLine);
  if (size) {
    info.width = Number(size[1]);
    info.height = Number(size[2]);
  }
  const fps = /(\d+(?:\.\d+)?)\s*fps/.exec(videoLine);
  if (fps) info.fps = Number(fps[1]);
  return info;
}

async function extractFrames(
  file: string,
  dir: string,
  durationSeconds: number | undefined,
): Promise<VideoFrame[]> {
  const duration = durationSeconds && durationSeconds > 0 ? durationSeconds : 60;
  const interval = Math.max(1, duration / MAX_FRAMES);
  const outPattern = join(dir, 'frame%02d.jpg');
  const { code } = await runHidden('ffmpeg', [
    '-hide_banner', '-y', '-i', file,
    '-vf', `fps=1/${interval.toFixed(3)},scale=min(640\\,iw):-2`,
    '-frames:v', String(MAX_FRAMES), '-q:v', '4', outPattern,
  ], FRAMES_TIMEOUT_MS);
  if (code !== 0) return [];
  const names = readdirSync(dir).filter(name => /^frame\d+\.jpg$/i.test(name)).sort();
  return names.slice(0, MAX_FRAMES).map((name, index) => {
    const bytes = readFileSync(join(dir, name));
    return {
      timestamp: Math.round(index * interval),
      dataUrl: `data:image/jpeg;base64,${bytes.toString('base64')}`,
    };
  });
}

async function transcribeFileAudio(
  file: string,
  dir: string,
  transcribe: TranscribeFn,
  notes: string[],
): Promise<string | undefined> {
  const wavPath = join(dir, 'audio.wav');
  const { code } = await runHidden('ffmpeg', [
    '-hide_banner', '-y', '-i', file, '-vn', '-ac', '1', '-ar', '16000', wavPath,
  ], FRAMES_TIMEOUT_MS);
  if (code !== 0 || !existsSync(wavPath)) {
    notes.push('Sem faixa de áudio extraível ou transcrição indisponível para este vídeo.');
    return undefined;
  }
  try {
    const audio = new Uint8Array(readFileSync(wavPath));
    const result = await transcribe(audio, 'audio/wav');
    if (result.ok && result.text.trim()) return result.text.trim();
    notes.push('A transcrição do áudio não retornou texto.');
    return undefined;
  } catch {
    notes.push('A transcrição do áudio falhou.');
    return undefined;
  }
}

function frameFiles(dir: string, prefix: string): string[] {
  try {
    return readdirSync(dir).filter(name => name.startsWith(prefix)).sort();
  } catch {
    return [];
  }
}

function parseVtt(raw: string): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const rawLine of raw.replace(/\r/g, '').split('\n')) {
    const line = rawLine.replace(/<[^>]+>/g, '').trim();
    if (!line || line === 'WEBVTT' || line.includes('-->') || /^\d+$/.test(line) || /^Kind:/.test(line) || /^Language:/.test(line)) {
      continue;
    }
    if (!seen.has(line)) {
      seen.add(line);
      lines.push(line);
    }
  }
  return lines.join(' ').replace(/\s+/g, ' ').trim();
}

export function youtubeVideoId(url: string): string | null {
  const match = /(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/)([\w-]{6,})/i.exec(url);
  return match?.[1] ?? null;
}

async function analyzeYouTubeWithTools(url: string, dir: string, transcribe: TranscribeFn): Promise<VideoAnalysis> {
  const notes: string[] = [];
  const analysis: VideoAnalysis = { frames: [], notes };
  const meta = await runHidden('yt-dlp', ['--dump-json', '--no-warnings', url], 60_000);
  if (meta.code === 0 && meta.stdout.trim()) {
    try {
      const parsed = JSON.parse(meta.stdout) as Record<string, unknown>;
      if (typeof parsed['title'] === 'string') analysis.title = parsed['title'];
      if (typeof parsed['duration'] === 'number') analysis.durationSeconds = parsed['duration'];
      if (typeof parsed['width'] === 'number') analysis.width = parsed['width'];
      if (typeof parsed['height'] === 'number') analysis.height = parsed['height'];
      if (typeof parsed['fps'] === 'number') analysis.fps = parsed['fps'];
    } catch {
      notes.push('Metadados do YouTube indisponíveis.');
    }
  }

  const subs = await runHidden('yt-dlp', [
    '--skip-download', '--write-auto-subs', '--write-subs',
    '--sub-langs', 'pt.*,en.*', '--sub-format', 'vtt', '--no-warnings',
    '-o', join(dir, 'subs.%(ext)s'), url,
  ], 90_000);
  if (subs.code === 0) {
    const vttPath = frameFiles(dir, 'subs.').find(name => name.endsWith('.vtt'));
    if (vttPath) {
      const text = parseVtt(readFileSync(join(dir, vttPath), 'utf8'));
      if (text) analysis.transcript = text;
    }
  }

  if (toolAvailable('ffmpeg')) {
    const videoPath = join(dir, 'video.mp4');
    const download = await runHidden('yt-dlp', [
      '-f', 'bv*[height<=360]+ba/b[height<=360]/worst',
      '--merge-output-format', 'mp4', '-o', videoPath, url,
    ], DOWNLOAD_TIMEOUT_MS);
    const downloaded = [videoPath, ...frameFiles(dir, 'video.').map(name => join(dir, name))]
      .find(candidate => existsSync(candidate));
    if (download.code === 0 && downloaded) {
      const probe = await probeWithFfmpeg(downloaded);
      if (analysis.durationSeconds === undefined && probe.durationSeconds !== undefined) analysis.durationSeconds = probe.durationSeconds;
      if (analysis.width === undefined && probe.width !== undefined) analysis.width = probe.width;
      if (analysis.height === undefined && probe.height !== undefined) analysis.height = probe.height;
      if (analysis.fps === undefined && probe.fps !== undefined) analysis.fps = probe.fps;
      analysis.frames = await extractFrames(downloaded, dir, analysis.durationSeconds);
      if (!analysis.transcript) {
        const downloadedTranscript = await transcribeFileAudio(downloaded, dir, transcribe, notes);
        if (downloadedTranscript !== undefined) analysis.transcript = downloadedTranscript;
      }
    } else {
      notes.push('Frames do vídeo indisponíveis para esta fonte.');
    }
  } else {
    notes.push('ffmpeg não encontrado: frames do vídeo indisponíveis.');
  }

  if (!analysis.transcript) notes.push('Transcrição indisponível para este vídeo do YouTube.');
  if (analysis.frames.length === 0) notes.push('Nenhum frame pôde ser extraído deste vídeo.');
  return analysis;
}

async function analyzeYouTubeFallback(url: string, videoId: string): Promise<VideoAnalysis> {
  const notes = [
    'yt-dlp/ffmpeg não encontrados no ambiente: análise limitada a metadados e miniatura.',
    'Transcrição e frames completos indisponíveis sem yt-dlp/ffmpeg.',
  ];
  const analysis: VideoAnalysis = { frames: [], notes };
  try {
    const oembed = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`);
    if (oembed.ok) {
      const parsed = await oembed.json() as Record<string, unknown>;
      if (typeof parsed['title'] === 'string') analysis.title = parsed['title'];
    }
  } catch {
    // Miniatura ainda pode funcionar abaixo.
  }
  try {
    const thumb = await fetch(`https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`);
    if (thumb.ok) {
      const bytes = new Uint8Array(await thumb.arrayBuffer());
      analysis.frames = [{ timestamp: 0, dataUrl: `data:image/jpeg;base64,${Buffer.from(bytes).toString('base64')}` }];
    }
  } catch {
    // Sem miniatura acessível.
  }
  return analysis;
}

export function cleanupStaleVideoTempDirs(): void {
  try {
    for (const entry of readdirSync(tmpdir())) {
      if (entry.startsWith('vaktor-video-')) {
        rmSync(join(tmpdir(), entry), { recursive: true, force: true });
      }
    }
  } catch {
    // Limpeza best-effort na inicialização.
  }
}

export async function analyzeVideoFile(
  filePath: string,
  transcribe: TranscribeFn,
): Promise<VideoAnalysis> {
  const notes: string[] = [];
  const analysis: VideoAnalysis = { frames: [], notes };
  const dir = mkdtempSync(join(tmpdir(), 'vaktor-video-'));
  try {
    if (!existsSync(filePath)) {
      notes.push('Arquivo de vídeo não encontrado.');
      return analysis;
    }
    if (!toolAvailable('ffmpeg')) {
      notes.push('ffmpeg não encontrado no ambiente: extração de frames/transcrição do arquivo indisponível no backend; a interface usa a leitura direta do vídeo quando possível.');
      return analysis;
    }
    const probe = await probeWithFfmpeg(filePath);
    if (probe.durationSeconds !== undefined) analysis.durationSeconds = probe.durationSeconds;
    if (probe.width !== undefined) analysis.width = probe.width;
    if (probe.height !== undefined) analysis.height = probe.height;
    if (probe.fps !== undefined) analysis.fps = probe.fps;
    analysis.frames = await extractFrames(filePath, dir, probe.durationSeconds);
    if (analysis.frames.length === 0) notes.push('Nenhum frame pôde ser extraído deste vídeo.');
    const transcript = await transcribeFileAudio(filePath, dir, transcribe, notes);
    if (transcript !== undefined) analysis.transcript = transcript;
    return analysis;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function analyzeYouTubeVideo(
  url: string,
  transcribe: TranscribeFn,
): Promise<VideoAnalysis> {
  const videoId = youtubeVideoId(url);
  if (!videoId) {
    return { frames: [], notes: ['Link do YouTube não reconhecido.'] };
  }
  const dir = mkdtempSync(join(tmpdir(), 'vaktor-video-'));
  try {
    if (toolAvailable('yt-dlp')) {
      return await analyzeYouTubeWithTools(url, dir, transcribe);
    }
    return await analyzeYouTubeFallback(url, videoId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
