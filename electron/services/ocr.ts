// =============================================================
// OCR local para capturas de tela: Windows Media OCR (WinRT) por padrão,
// com opção de usar o binário tesseract configurado em VAKTOR_TESSERACT_PATH.
// =============================================================
import { spawnSync } from 'node:child_process';
import { mkdtempSync, unlinkSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WINDOWS_OCR_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
  '$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]',
  '$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]',
  '$null = [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType = WindowsRuntime]',
  "$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation*' } | Select-Object -First 1)",
  'if ($null -eq $asTask) { throw "AsTask indisponível" }',
  'function Await($operation, $resultType) {',
  '  $task = $asTask.MakeGenericMethod($resultType).Invoke($null, @($operation))',
  '  $task.GetAwaiter().GetResult()',
  '}',
  '$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:VAKTOR_OCR_FILE)) ([Windows.Storage.StorageFile])',
  '$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])',
  '$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])',
  '$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])',
  '$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()',
  'if ($null -eq $engine) { throw "Windows OCR indisponível para o idioma do perfil" }',
  '$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])',
  'Write-Output $result.Text',
].join('\n');

function recognizeWithTesseract(binary: string, imagePath: string): string | null {
  const result = spawnSync(binary, [imagePath, 'stdout', '-l', 'eng+por'], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (result.error || result.status !== 0) return null;
  return result.stdout?.trim() || null;
}

function recognizeWithWindowsOcr(imagePath: string): string | null {
  const dir = mkdtempSync(join(tmpdir(), 'vaktor-ocr-'));
  const scriptPath = join(dir, 'ocr.ps1');
  try {
    writeFileSync(scriptPath, WINDOWS_OCR_SCRIPT, 'utf8');
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath,
      ],
      {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 60_000,
        env: { ...process.env, VAKTOR_OCR_FILE: imagePath },
      },
    );
    if (result.error || result.status !== 0) return null;
    return result.stdout?.trim() || null;
  } finally {
    try { unlinkSync(scriptPath); } catch { /* best effort */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

/** Reconhece texto de um arquivo PNG. Retorna null quando nenhum OCR está disponível. */
export function recognizeText(imagePath: string): string | null {
  const configured = process.env.VAKTOR_TESSERACT_PATH?.trim();
  if (configured) {
    const fromTesseract = recognizeWithTesseract(configured, imagePath);
    if (fromTesseract) return fromTesseract;
  }
  if (process.platform !== 'win32') return null;
  return recognizeWithWindowsOcr(imagePath);
}
