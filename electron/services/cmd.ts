import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { CmdResult } from '../shared/contract.js';
import type { SettingsStore } from './settings.js';

const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const MAX_OUTPUT = 240_000;

function cleanOutput(value: string): string {
  return value
    .replace(ANSI, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(CONTROL, '')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

function stripQuotes(value: string): string {
  return value.trim().replace(/^["']|["']$/g, '').trim();
}

function expandEnv(value: string): string {
  if (process.platform !== 'win32') return value;
  return value.replace(/%([^%]+)%/g, (_match, name: string) => process.env[name] ?? '');
}

export class CmdRunner {
  private child: ChildProcess | null = null;
  private cancelCurrent: (() => void) | null = null;
  private cwd: string;

  constructor(
    cwd: string,
    private readonly settings: SettingsStore,
    private readonly onCwdChange: (cwd: string) => void,
  ) {
    this.cwd = cwd;
  }

  getCwd(): string {
    return this.cwd;
  }

  setCwd(cwd: string): void {
    this.cwd = cwd;
  }

  cancel(): void {
    this.cancelCurrent?.();
  }

  private tryChangeDirectory(command: string): CmdResult | null {
    const match = /^(?:cd|chdir)(?:\s+\/d)?(?:\s+(.+))?$/i.exec(command.trim());
    if (!match) return null;
    const target = stripQuotes(expandEnv(match[1] ?? ''));
    if (!target) {
      return {
        ok: true,
        output: this.cwd,
        exitCode: 0,
        cwd: this.cwd,
        durationMs: 0,
        command,
      };
    }
    const absolute = resolve(this.cwd, target);
    let isDirectory = false;
    try {
      isDirectory = existsSync(absolute) && statSync(absolute).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) {
      return {
        ok: false,
        output: `Diretório não encontrado: ${absolute}`,
        exitCode: 1,
        cwd: this.cwd,
        durationMs: 0,
        command,
      };
    }
    this.cwd = absolute;
    this.onCwdChange(absolute);
    return {
      ok: true,
      output: absolute,
      exitCode: 0,
      cwd: absolute,
      durationMs: 0,
      command,
    };
  }

  async run(command: string, timeoutMs = 120_000): Promise<CmdResult> {
    const trimmed = command.trim();
    const started = Date.now();
    if (!trimmed) {
      return {
        ok: false,
        output: 'Comando vazio.',
        exitCode: 1,
        cwd: this.cwd,
        durationMs: 0,
        command,
      };
    }
    if (trimmed.length > 8000) {
      return {
        ok: false,
        output: 'Comando muito longo.',
        exitCode: 1,
        cwd: this.cwd,
        durationMs: 0,
        command: trimmed.slice(0, 200),
      };
    }

    const directoryResult = this.tryChangeDirectory(trimmed);
    if (directoryResult) {
      this.persist(directoryResult);
      return directoryResult;
    }

    if (this.child) {
      return {
        ok: false,
        output: 'Já existe um comando em execução.',
        exitCode: 1,
        cwd: this.cwd,
        durationMs: 0,
        command: trimmed,
      };
    }

    const isWindows = process.platform === 'win32';
    const file = isWindows ? process.env.ComSpec || 'cmd.exe' : process.env.SHELL || '/bin/sh';
    const args = isWindows
      ? ['/d', '/s', '/c', `chcp 65001>nul & ${trimmed}`]
      : ['-lc', trimmed];

    return new Promise<CmdResult>(resolvePromise => {
      let output = '';
      let timedOut = false;
      let canceled = false;
      let settled = false;

      const child = spawn(file, args, {
        cwd: this.cwd,
        env: { ...process.env, CHCP: '65001' },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      this.child = child;

      const finish = (exitCode: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.child = null;
        this.cancelCurrent = null;
        const result: CmdResult = {
          ok: !timedOut && !canceled && exitCode === 0,
          output: cleanOutput(output) || (timedOut ? 'Tempo limite excedido.' : canceled ? 'Cancelado.' : '(sem saída)'),
          exitCode,
          cwd: this.cwd,
          durationMs: Date.now() - started,
          command: trimmed,
          ...(timedOut ? { timedOut: true } : {}),
          ...(canceled ? { canceled: true } : {}),
        };
        this.persist(result);
        resolvePromise(result);
      };

      const append = (chunk: Buffer): void => {
        if (output.length < MAX_OUTPUT) output += chunk.toString('utf8');
      };

      let streamsEnded = 0;

      const checkFinish = (): void => {
        if (streamsEnded === 2 && !settled && child.exitCode !== null) {
          finish(child.exitCode);
        }
      };

      child.stdout?.on('data', append);
      child.stdout?.on('end', () => {
        streamsEnded += 1;
        checkFinish();
      });

      child.stderr?.on('data', append);
      child.stderr?.on('end', () => {
        streamsEnded += 1;
        checkFinish();
      });

      const killTree = (): void => {
        if (!child.pid) return;
        if (isWindows) {
          try {
            const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
              windowsHide: true,
              stdio: 'ignore',
            });
            killer.unref();
          } catch {
            // fallback abaixo
          }
        }
        try {
          child.kill();
        } catch {
          // já encerrado
        }
      };

      this.cancelCurrent = () => {
        canceled = true;
        killTree();
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killTree();
      }, Math.max(5_000, Math.min(timeoutMs, 600_000)));

      child.on('error', error => {
        output += `\n${error.message}`;
        finish(1);
      });
      child.on('close', code => {
        if (streamsEnded === 2) {
          finish(code);
        }
      });
    });
  }

  private persist(result: CmdResult): void {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const id = randomBytes(3).toString('hex');
      const file = join(this.settings.runsDir, `${stamp}-${id}.log`);
      mkdirSync(this.settings.runsDir, { recursive: true });
      writeFileSync(
        file,
        [
          `command: ${result.command}`,
          `cwd: ${result.cwd}`,
          `exit: ${result.exitCode ?? '?'}`,
          `duration: ${result.durationMs}ms`,
          `ok: ${result.ok}`,
          '',
          result.output,
          '',
        ].join('\n'),
        'utf8',
      );
      this.settings.appendLog(
        'vaktor',
        `cmd exit=${result.exitCode ?? '?'} ${result.durationMs}ms cwd=${result.cwd} :: ${result.command.slice(0, 240)}`,
      );
      if (!result.ok) {
        this.settings.appendLog(
          'error',
          `cmd falhou exit=${result.exitCode ?? '?'} :: ${result.command.slice(0, 500)} :: ${result.output.slice(0, 1000)}`,
        );
      }
    } catch {
      // logs são best effort
    }
  }
}
