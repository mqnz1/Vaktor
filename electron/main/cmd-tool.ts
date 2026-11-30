import type { ToolSpec } from '../../src/tools/types.js';
import { getString } from '../../src/tools/args.js';

export const cmdExecTool: ToolSpec = {
  name: 'cmd_exec',
  description:
    'Executa um comando no CMD do Windows dentro do diretório de trabalho atual. ' +
    'O usuário precisa aprovar o comando na interface antes da execução. ' +
    'Use para comandos que devem aparecer como bloco de saída; para verificações use run_command.',
  parameters: {
    command: 'comando CMD completo a executar no diretório de trabalho atual',
    reason: 'motivo curto e legível para o usuário (opcional)',
  },
  destructive: true,
  run: async (args, ctx) => {
    const exec = ctx.terminalExec;
    if (!exec) {
      return { ok: false, output: 'cmd_exec indisponível nesta interface' };
    }

    let command: string;
    try {
      const value = getString(args, 'command');
      if (!value) return { ok: false, output: 'comando obrigatório' };
      command = value.trim();
    } catch (error) {
      return {
        ok: false,
        output: error instanceof Error ? error.message : String(error),
      };
    }

    if (command.length === 0) return { ok: false, output: 'comando vazio' };
    if (command.length > 8000) return { ok: false, output: 'comando muito longo' };
    if (command.includes('\0')) return { ok: false, output: 'comando inválido' };

    let reason: string | undefined;
    try {
      reason = getString(args, 'reason', false)?.trim();
    } catch {
      reason = undefined;
    }

    try {
      return await exec({
        command,
        workdir: ctx.workdir,
        ...(reason ? { reason } : {}),
        ...(ctx.permissions?.admin === true || ctx.permissions?.scope === 'all'
          ? { adminAllowed: true }
          : {}),
      });
    } catch (error) {
      return {
        ok: false,
        output: `falha ao executar no CMD: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  },
};
