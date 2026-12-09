import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CmdResult } from '../shared/contract.js';

export interface AdminStatus {
  elevated: boolean;
  platform: string;
  label: 'Admin Ativo' | 'Modo Padrão';
}

const ADMIN_COMMAND =
  /(^|[\s;&|()])(net\s+(session|user|localgroup|share|start|stop)|sc(\.exe)?\s|reg\s+(add|delete|import|load|restore|save|unload)|regedit|takeown|icacls|netsh|dism|bcdedit|bootrec|sfc|chkdsk|powercfg|wmic|diskpart|vssadmin|wevtutil|certutil|mklink|fsutil|auditpol|gpupdate|gpresult|shutdown|Restart-Service|Stop-Service|Start-Service|Set-Service|New-Service|Set-ExecutionPolicy|Set-MpPreference|Install-WindowsFeature|Enable-WindowsOptionalFeature|Disable-WindowsOptionalFeature|runas)\b/i;

export function requiresElevation(command: string): boolean {
  if (process.platform !== 'win32') return false;
  const value = command.trim();
  if (!value) return false;
  if (ADMIN_COMMAND.test(value)) return true;
  // Escritas em áreas protegidas do Windows normalmente exigem UAC.
  if (/(?:^|[\s"'=])(?:[a-z]:\\)?(?:windows|program files|program files \(x86\)|programdata)\\/i.test(value)) {
    return true;
  }
  return false;
}

export async function detectAdminStatus(): Promise<AdminStatus> {
  if (process.platform !== 'win32') {
    const elevated = typeof process.getuid === 'function' && process.getuid() === 0;
    return {
      elevated,
      platform: process.platform,
      label: elevated ? 'Admin Ativo' : 'Modo Padrão',
    };
  }

  const elevated = await new Promise<boolean>(resolvePromise => {
    execFile(
      'net',
      ['session'],
      { windowsHide: true, timeout: 5_000 },
      error => {
        if (!error) {
          resolvePromise(true);
          return;
        }
        execFile(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
          ],
          { windowsHide: true, timeout: 5_000 },
          (psError, stdout) => {
            resolvePromise(!psError && String(stdout ?? '').trim().toLowerCase() === 'true');
          },
        );
      },
    );
  });

  return {
    elevated,
    platform: process.platform,
    label: elevated ? 'Admin Ativo' : 'Modo Padrão',
  };
}

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function runPowerShell(script: string, timeoutMs: number): Promise<{ code: number | null; stderr: string }> {
  return new Promise(resolvePromise => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (error, _stdout, stderr) => {
        const code = error && typeof (error as { code?: unknown }).code === 'number'
          ? Number((error as { code?: number }).code)
          : error
            ? 1
            : 0;
        resolvePromise({ code, stderr: String(stderr ?? '') });
      },
    );
  });
}

/**
 * Executa um comando elevado via UAC (Start-Process -Verb RunAs) e captura
 * stdout/stderr/exit code em arquivos temporários, para o agente não perder
 * o retorno.
 */
export async function runElevatedCommand(
  command: string,
  cwd: string,
  timeoutMs = 180_000,
): Promise<CmdResult> {
  const started = Date.now();
  const trimmed = command.trim();
  const base = {
    ok: false,
    output: '',
    exitCode: null as number | null,
    cwd,
    durationMs: 0,
    command: trimmed,
  };

  if (process.platform !== 'win32') {
    return { ...base, output: 'elevação de administrador disponível apenas no Windows', exitCode: 1 };
  }
  if (!trimmed) {
    return { ...base, output: 'comando vazio', exitCode: 1 };
  }

  const dir = join(tmpdir(), `vaktor-admin-${process.pid}-${randomBytes(4).toString('hex')}`);
  const outputPath = join(dir, 'output.txt');
  const exitPath = join(dir, 'exit.txt');
  mkdirSync(dir, { recursive: true });

  const inner = [
    "$ErrorActionPreference = 'Continue'",
    "$ProgressPreference = 'SilentlyContinue'",
    `try { Set-Location -LiteralPath ${psQuote(cwd)} } catch { }`,
    `$vaktorCommand = ${psQuote(trimmed)}`,
    '$vaktorOutput = & $env:ComSpec /d /s /c $vaktorCommand 2>&1 | Out-String',
    '$vaktorCode = $LASTEXITCODE',
    `[System.IO.File]::WriteAllText(${psQuote(outputPath)}, [string]$vaktorOutput, (New-Object System.Text.UTF8Encoding($false)))`,
    `[System.IO.File]::WriteAllText(${psQuote(exitPath)}, [string]$vaktorCode, [System.Text.Encoding]::ASCII)`,
    'exit $vaktorCode',
  ].join('\n');

  const encoded = encodePowerShell(inner);
  const outer = [
    `$vaktorProcess = Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList ${psQuote(
      `-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encoded}`,
    )} -Wait -PassThru`,
    'if ($null -eq $vaktorProcess) { exit 1 }',
    'exit $vaktorProcess.ExitCode',
  ].join('\n');

  try {
    const launched = await runPowerShell(outer, Math.max(30_000, timeoutMs + 60_000));
    let output = '';
    try {
      output = readFileSync(outputPath, 'utf8').trim();
    } catch {
      output = '';
    }
    let exitCode: number | null = null;
    try {
      const parsed = Number(readFileSync(exitPath, 'utf8').trim());
      if (Number.isFinite(parsed)) exitCode = parsed;
    } catch {
      exitCode = launched.code;
    }

    if (!output && launched.stderr.trim()) output = launched.stderr.trim();
    if (!output && exitCode !== 0) {
      output = 'elevação cancelada ou bloqueada pelo UAC';
    }

    return {
      ok: exitCode === 0,
      output: output || (exitCode === 0 ? '(sem saída)' : '(sem saída)'),
      exitCode,
      cwd,
      durationMs: Date.now() - started,
      command: trimmed,
      ...(exitCode === null ? { canceled: true } : {}),
    };
  } catch (error) {
    return {
      ...base,
      output: `falha na elevação: ${error instanceof Error ? error.message : String(error)}`,
      exitCode: 1,
      durationMs: Date.now() - started,
    };
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // limpeza best effort
    }
  }
}

/**
 * Relança o executável do Vaktor com UAC preservando diretório e sessão.
 * Só retorna `ok: true` depois que o processo elevado for iniciado com sucesso.
 */
export async function restartAsAdmin(
  execPath: string,
  args: readonly string[],
  cwd: string,
): Promise<{ ok: boolean; error?: string }> {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'reinício elevado disponível apenas no Windows' };
  }

  const quotedArgs = args.map(arg => psQuote(`"${arg.replace(/"/g, '\\"')}"`));
  const argList = quotedArgs.length > 0
    ? ` -ArgumentList @(${quotedArgs.join(', ')})`
    : '';
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$proc = Start-Process -FilePath ${psQuote(execPath)}${argList} -WorkingDirectory ${psQuote(cwd)} -Verb RunAs -PassThru`,
    'if ($null -eq $proc) { exit 1 }',
  ].join('\n');

  return new Promise(resolvePromise => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowerShell(script)],
      { windowsHide: true, timeout: 120_000, maxBuffer: 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (!error) {
          resolvePromise({ ok: true });
          return;
        }
        const detail = `${stderr ?? ''} ${error.message ?? ''}`.trim();
        const cancelled = /cancelad|canceled|cancelled|1223/i.test(detail);
        resolvePromise({
          ok: false,
          error: cancelled
            ? 'Elevação UAC cancelada pelo usuário.'
            : (detail || 'Não foi possível iniciar o Vaktor como Administrador.'),
        });
      },
    );
  });
}

/** Utilitário para testes/smoke: grava um marcador e confirma a escrita. */
export function writeElevationProbe(path: string, content: string): void {
  writeFileSync(path, content, 'utf8');
}
