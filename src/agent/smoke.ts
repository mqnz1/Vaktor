// Smoke do agente com modelo falso (sem rede).
// Executar: npx tsx src/agent/smoke.ts
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatMessage, CompleteOptions, RouterResponse } from '../types/index.js';
import type { AgentEvent, AgentOptions, VerifyResult } from './types.js';
import type { ToolContext } from '../tools/types.js';
import {
  setHeadlessRenderer,
  setHttpFetch,
  webFetchTool,
  webSearchTool,
} from './tools/index.js';
import { buildExplicitUserFacts } from '../context/compactor.js';
import { runAgent } from './loop.js';
import {
  buildAgentSystemPrompt,
  buildChatSystemPrompt,
  buildCodeSystemPrompt,
  ensurePromptTemplatesLoaded,
  getPromptTemplates,
} from './prompt.js';
import { AIRouter } from '../router/index.js';
import { CreditManager } from '../router/creditManager.js';
import { loadConfig } from '../config/env.js';
import { listFreeModels } from '../providers/catalog.js';
import { ECHO_MODELS } from '../providers/echo.js';
import { dsmlCallToOpenAi, formatToolResult, parseToolCalls } from './protocol.js';
import { redactSecretText, sanitizeMarkdownText, stripToolCallMarkup } from '../text/sanitize.js';
import { deriveStatusFromReasoning, formatProgressStatus, readStatusTags, stripStatusTags } from '../text/status.js';
import { formatProviderHttpError } from '../providers/extract.js';
import { classifyAgentError } from './errors.js';
import { readStream, toOpenAiMessages } from '../providers/openaiCompat.js';
import {
  clearCustomProviderPoolCooldowns,
  deleteCustomProviderByRef,
  loadCustomProviders,
  saveCustomProvider,
  sendToCustomProvider,
  testCustomProviderPoolKeys,
  updateCustomProviderApiKey,
  updateCustomProviderPool,
} from '../providers/custom.js';

let failures = 0;

function check(label: string, condition: boolean): void {
  if (condition) {
    console.log(`OK   ${label}`);
  } else {
    failures++;
    console.error(`FALHOU ${label}`);
  }
}

function response(text: string): RouterResponse {
  return {
    text,
    model: 'fake-model',
    inputTokens: 10,
    outputTokens: 5,
    fromCache: false,
    estimatedCostUsd: 0.0001,
  };
}

function toolCall(name: string, args: Record<string, unknown>): string {
  return `<tool_call>${JSON.stringify({ name, args })}</tool_call>`;
}

function dsmlToolCall(name: string, args: Record<string, unknown>): string {
  const params = Object.entries(args)
    .map(([key, value]) => {
      const isString = typeof value === 'string';
      return `<|DSML|parameter name="${key}" string="${isString}">${
        isString ? value : JSON.stringify(value)
      }</|DSML|parameter>`;
    })
    .join('\n');
  return `<|DSML|tool_calls>\n<|DSML|invoke name="${name}">\n${params}\n</|DSML|invoke>\n</|DSML|tool_calls>`;
}

function baseOptions(
  workdir: string,
  onEvent: (event: AgentEvent) => void,
  overrides: Partial<AgentOptions> = {},
): AgentOptions {
  return {
    workdir,
    maxIterations: 5,
    maxToolCalls: 10,
    allowWrite: true,
    autoApprove: true,
    verify: false,
    verifyMaxAttempts: 3,
    onEvent,
    ...overrides,
  };
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'vaktor-agent-'));
  try {
    await ensurePromptTemplatesLoaded();
    writeFileSync(join(root, 'a.txt'), 'linha do arquivo\n', 'utf8');

    {
      const sanitized = sanitizeMarkdownText('A\n\n---\n\nB\n  ***  \nC\n___\nD\n\n\n\nE');
      check(
        '0.0 remove horizontal rules',
        !/^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/m.test(sanitized),
      );
      check('0.0 normaliza quebras de linha', !sanitized.includes('\n\n\n'));

      const fenced = sanitizeMarkdownText('A\n\n---\n\n```md\n---\n***\n___\n\n\n\nB\n```\n\n---\n\nC');
      check('0.0 preserva bloco de código cercado', fenced.includes('```md\n---\n***\n___\n\n\n\nB\n```'));

      const frontmatter = sanitizeMarkdownText('---\ntitle: Teste\n---\n\nA\n\n---\n\nB');
      check(
        '0.0 preserva frontmatter',
        frontmatter.startsWith('---\ntitle: Teste\n---') && !frontmatter.includes('\n\n---\n\n'),
      );

      const internal = sanitizeMarkdownText(
        'Antes\n<thinking>passo secreto</thinking>\nMeio\n<think>outro</think>\n'
        + '<voice_note>nota</voice_note>\nDepois\n<voice_note>aberto sem fim',
      );
      check(
        '0.0 remove tags internas think/thinking/voice_note',
        internal.includes('Antes')
        && internal.includes('Meio')
        && internal.includes('Depois')
        && !/<(?:think|thinking|voice_note)/i.test(internal)
        && !internal.includes('passo secreto'),
      );
      const internalFence = sanitizeMarkdownText('```html\n<thinking>exemplo</thinking>\n```');
      check('0.0 preserva tags internas dentro de code fence', internalFence.includes('<thinking>exemplo</thinking>'));

      const statusStream = readStatusTags(
        'Antes<status>analisando a página de login</status>Durante<sta',
      );
      check(
        '0.0 extrai status contextual',
        statusStream.statuses.join('|') === 'Analisando a página de login',
      );
      check('0.0 capitaliza status sem alterar acentos',
        formatProgressStatus('compactando contexto') === 'Compactando contexto'
        && formatProgressStatus('  /mode code') === '/Mode code');
      const toolResult = formatToolResult('read_file', { ok: true, output: 'conteúdo' }, { path: 'src/a.ts' });
      check('0.0b resultado de ferramenta preserva alvo para compactação',
        toolResult.includes('target: src/a.ts') && toolResult.includes('## TOOL RESULT (read_file)'));
      check(
        '0.0 esconde status completo e parcial',
        statusStream.text === 'AntesDurante'
        && !/<\/?status/i.test(statusStream.text)
        && !statusStream.text.includes('<sta'),
      );
      const statusFinal = sanitizeMarkdownText(
        '<status>validando o formulário</status>\nResposta final',
      );
      check(
        '0.0 remove status do texto final',
        statusFinal.includes('Resposta final') && !/<status/i.test(statusFinal),
      );
      const statusUnclosed = stripStatusTags(
        '<status>examinando o fluxo\nresposta preservada',
      );
      check(
        '0.0 status sem fechamento não engole a resposta',
        statusUnclosed.includes('resposta preservada') && !statusUnclosed.includes('examinando'),
      );
      const reasoningStatus = deriveStatusFromReasoning(
        'Primeiro leio o arquivo. Agora vou validar a página de login e o formulário.',
      );
      check(
        '0.0 deriva status do reasoning',
        reasoningStatus.startsWith('Agora')
        && reasoningStatus.includes('página de login') && reasoningStatus.length <= 96,
      );
    }

    // 0. prompt único e omissão de código
    {
      const codePromptForOmission = buildCodeSystemPrompt({ workdir: root });
      check('0.3 prompt do code proíbe colar manualmente', codePromptForOmission.includes('colar manualmente'));
      check('0.3 prompt do code manda gravar no disco', codePromptForOmission.includes('write_file') && codePromptForOmission.includes('edit_file'));
      check('0.4 prompt único de chat delega ao de código', buildChatSystemPrompt({ workdir: root }) === codePromptForOmission);
    }

    // 1. resposta final sem tools
    {
      const calls: ChatMessage[][] = [];
      const events: AgentEvent[] = [];
      const complete = async (messages: ChatMessage[], _options?: CompleteOptions): Promise<RouterResponse> => {
        calls.push(messages);
        return response('resposta final');
      };
      const result = await runAgent('oi', [], complete, baseOptions(root, event => events.push(event)));
      check('1.1 resposta final', result.text === 'resposta final');
      check('1.2 uma iteração', result.iterations === 1 && result.toolCalls === 0);
      check('1.3 evento done', events.some(event => event.type === 'done'));
    }

    // 2. tool call válida executa e continua
    {
      const calls: ChatMessage[][] = [];
      const events: AgentEvent[] = [];
      const complete = async (messages: ChatMessage[], _options?: CompleteOptions): Promise<RouterResponse> => {
        calls.push(messages);
        return calls.length === 1 ? response(toolCall('read_file', { path: 'a.txt' })) : response('feito');
      };
      const result = await runAgent('leia a.txt', [], complete, baseOptions(root, event => events.push(event)));
      check('2.1 executa read_file', result.tools.length === 1 && result.tools[0]?.name === 'read_file');
      check('2.2 toolCalls=1', result.toolCalls === 1);
      check('2.3 resultado chega ao modelo', (calls[1] ?? []).some(message => message.content.includes('## TOOL RESULT')));
      check('2.4 eventos de tool', events.some(event => event.type === 'tool_start') && events.some(event => event.type === 'tool_end'));
    }

    // 2.6 status contextual não interfere no histórico nem na resposta
    {
      const calls: ChatMessage[][] = [];
      const complete = async (messages: ChatMessage[], _options?: CompleteOptions): Promise<RouterResponse> => {
        calls.push(messages);
        return calls.length === 1
          ? response(`<status>examinando a página de login</status>${toolCall('read_file', { path: 'a.txt' })}`)
          : response('<status>validando o resultado</status>Resposta final');
      };
      const result = await runAgent('analise a página de login', [], complete, baseOptions(root, () => undefined));
      check('2.6 status não vaza na resposta', result.text === 'Resposta final');
      check(
        '2.6 status não entra no histórico',
        calls.every(messages =>
          messages
            .filter(message => message.role === 'assistant')
            .every(message => !message.content.includes('<status>'))),
      );
    }

    // 2.7 status contextual chega em streaming como evento próprio
    {
      const events: AgentEvent[] = [];
      const chunks = ['<sta', 'tus>lendo o ', 'arquivo</status>', 'ok'];
      const complete = async (
        _messages: ChatMessage[],
        opts?: CompleteOptions,
      ): Promise<RouterResponse> => {
        for (const chunk of chunks) opts?.onToken?.(chunk);
        return response('<status>lendo o arquivo</status>ok');
      };
      const result = await runAgent(
        'leia o arquivo',
        [],
        complete,
        baseOptions(root, event => events.push(event), { onToken: () => undefined }),
      );
      const statuses = events
        .filter((event): event is Extract<AgentEvent, { type: 'status' }> => event.type === 'status')
        .map(event => event.text)
        .filter(text => text === 'Lendo o arquivo');
      check(
        '2.7 status contextual vira evento sem duplicar',
        statuses.length === 1 && statuses[0] === 'Lendo o arquivo',
      );
      check('2.7 status não vaza na resposta final', result.text === 'ok');
    }

    // 2.5 tool_end carrega metadados de alteração de arquivo
    {
      const calls: ChatMessage[][] = [];
      const events: AgentEvent[] = [];
      const complete = async (messages: ChatMessage[], _options?: CompleteOptions): Promise<RouterResponse> => {
        calls.push(messages);
        return calls.length === 1
          ? response(toolCall('write_file', { path: 'meta.txt', content: 'linha 1\nlinha 2' }))
          : response('feito');
      };
      await runAgent('crie meta.txt', [], complete, baseOptions(root, event => events.push(event)));
      const change = events.find(
        event => event.type === 'tool_end' && event.name === 'write_file',
      );
      check(
        '2.5 tool_end carrega diff e contagem',
        change !== undefined
        && change.type === 'tool_end'
        && change.meta?.path === 'meta.txt'
        && change.meta?.change === 'create'
        && change.meta?.added === 2
        && change.meta?.removed === 0
        && Boolean(change.meta?.diff?.includes('+++ b/meta.txt')),
      );
    }

    // 3. ferramenta desconhecida → erro de protocolo, sem executar
    {
      const calls: ChatMessage[][] = [];
      const events: AgentEvent[] = [];
      const complete = async (messages: ChatMessage[], _options?: CompleteOptions): Promise<RouterResponse> => {
        calls.push(messages);
        return calls.length === 1 ? response(toolCall('nope', {})) : response('corrigido');
      };
      const result = await runAgent('x', [], complete, baseOptions(root, event => events.push(event)));
      check('3.1 não executa desconhecida', result.toolCalls === 0 && result.tools.length === 0);
      check('3.2 devolve erro ao modelo', (calls[1] ?? []).some(message => message.content.includes('PROTOCOL ERROR')));
      check('3.3 evento de erro', events.some(event => event.type === 'error'));
    }

    // 4. Modo Code ignora limites de iterações e chamadas por turno
    {
      let calls = 0;
      const complete = async (): Promise<RouterResponse> => {
        calls++;
        return calls <= 3
          ? response(toolCall('list_dir', { path: `iteration-${calls}` }))
          : response('tarefa concluída');
      };
      const result = await runAgent('loop', [], complete, baseOptions(root, () => undefined, {
        maxIterations: 2,
        maxToolCalls: 1,
        codeMode: true,
        cognition: 'off',
      }));
      check('4.1 modo Code ultrapassa limites configurados e responde',
        calls === 4 && result.iterations === 4 && result.text === 'tarefa concluída');
    }

    // 4.0 histórico anterior inteiro chega ao payload do agente
    {
      const history: ChatMessage[] = Array.from({ length: 50 }, (_item, index) => ({
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: `histórico preservado ${index}`,
        timestamp: index,
      }));
      let payload: ChatMessage[] = [];
      const complete = async (messages: ChatMessage[]): Promise<RouterResponse> => {
        payload = messages;
        return response('resposta concluída');
      };
      await runAgent('pedido atual', history, complete, baseOptions(root, () => undefined, {
        codeMode: true,
        cognition: 'off',
      }));
      check('4.0 início e fim do histórico antigo permanecem no payload',
        payload.some(message => message.content === 'histórico preservado 0')
        && payload.some(message => message.content === 'histórico preservado 49'));
    }

    // 4.1 teto finito explícito continua respeitado quando informado
    {
      let calls = 0;
      const complete = async (): Promise<RouterResponse> => {
        calls++;
        return response(toolCall('list_dir', { path: `missing-${calls}` }));
      };
      const result = await runAgent('loop', [], complete, baseOptions(root, () => undefined, {
        maxIterations: 100,
        maxToolCalls: 100,
        cognition: 'off',
      }));
      check('4.3 limite externo encerra sem fallback robótico',
        result.iterations === 100 && !result.text.includes('Resumo até aqui') && !result.text.includes('Pendente:'));
    }

    // 4.5 sem teto (0): turno longo conclui normalmente
    {
      let calls = 0;
      const complete = async (): Promise<RouterResponse> => {
        calls++;
        return calls <= 12
          ? response(toolCall('list_dir', { path: `missing-${calls}` }))
          : response('concluído');
      };
      const result = await runAgent('loop longo', [], complete, baseOptions(root, () => undefined, {
        maxIterations: 0,
        maxToolCalls: 0,
        cognition: 'off',
      }));
      check('4.5 turno longo sem limite conclui', result.text === 'concluído' && result.iterations === 13 && result.error === undefined);
    }

    // 4.6 mesma chamada repetida sem progresso encerra por travamento
    {
      const complete = async (): Promise<RouterResponse> => response(toolCall('read_file', { path: 'a.txt' }));
      const result = await runAgent('loop travado', [], complete, baseOptions(root, () => undefined, {
        maxIterations: 0,
        maxToolCalls: 0,
        cognition: 'off',
      }));
      check('4.6 trava repetição sem fallback robótico',
        (result.error ?? '').includes('Loop travado')
        && result.toolCalls === 1
        && !result.text.includes('Pendente:')
        && !result.text.includes('Resumo até aqui'));
    }

    // 4.2 cancelamento já sinalizado interrompe antes da primeira chamada
    {
      let called = false;
      const complete = async (): Promise<RouterResponse> => {
        called = true;
        return response('não deveria chamar');
      };
      let caughtName = '';
      try {
        await runAgent('cancelar', [], complete, baseOptions(root, () => undefined, {
          signal: AbortSignal.abort(),
        }));
      } catch (error) {
        caughtName = error instanceof Error ? error.name : '';
      }
      check('4.4 cancelamento interrompe sem chamar o modelo', !called && caughtName === 'AbortError');
    }

    // 5. chamada duplicada não executa de novo
    {
      const calls: ChatMessage[][] = [];
      const complete = async (messages: ChatMessage[], _options?: CompleteOptions): Promise<RouterResponse> => {
        calls.push(messages);
        if (calls.length <= 2) return response(toolCall('read_file', { path: 'a.txt' }));
        return response('fim');
      };
      const result = await runAgent('duplicado', [], complete, baseOptions(root, () => undefined));
      check('5.1 executa só uma vez', result.toolCalls === 1 && result.tools.length === 1);
      check('5.2 continua após aviso', result.text === 'fim' && calls.length === 3);
    }

    // 6/7. verificação
    {
      const events: AgentEvent[] = [];
      let calls = 0;
      const complete = async (): Promise<RouterResponse> => {
        calls++;
        return response(`final${calls}`);
      };
      let attempts = 0;
      const verifyRunner = async (attempt: number): Promise<VerifyResult> => {
        attempts = attempt;
        return attempt === 1
          ? { ran: true, ok: false, attempts: attempt, command: 'typecheck', output: 'TS1000: erro no tipo' }
          : { ran: true, ok: true, attempts: attempt, command: 'typecheck', output: 'sem erros' };
      };
      const result = await runAgent('verifique', [], complete, baseOptions(root, event => events.push(event), {
        verify: true,
        verifyRunner,
      }));
      check('6.1 verificação passou na 2ª', result.verify.ok && result.verify.attempts === 2);
      check('6.2 houve reparo', events.some(event => event.type === 'repair'));
      check('6.3 modelo foi chamado 2x', calls === 2 && attempts === 2);
    }

    {
      const events: AgentEvent[] = [];
      const complete = async (): Promise<RouterResponse> => response('final');
      const verifyRunner = async (attempt: number): Promise<VerifyResult> => ({
        ran: true,
        ok: false,
        attempts: attempt,
        command: 'test',
        output: `erro diferente ${attempt}`,
      });
      const result = await runAgent('falhe', [], complete, baseOptions(root, event => events.push(event), {
        verify: true,
        verifyMaxAttempts: 3,
        verifyRunner,
      }));
      check('7.1 tenta o máximo', result.verify.attempts === 3 && !result.verify.ok);
      check('7.2 erro final claro', events.some(event => event.type === 'error' && event.message.includes('Verificação falhou')));
    }

    // 8. Best-of-N escolhe maior score
    {
      const hard = 'refatore a arquitetura e a segurança do módulo de pagamentos com foco em performance';
      let counter = 0;
      const complete = async (messages: ChatMessage[], _options?: CompleteOptions): Promise<RouterResponse> => {
        counter++;
        if (counter === 1) return response('BASE');
        const last = [...messages].reverse().find(message => message.role === 'user')?.content ?? '';
        if (last.includes('Candidata')) {
          const candidate = last.match(/Candidata:\n([A-Z])/)?.[1] ?? '?';
          const score = candidate === 'B' ? 9 : candidate === 'C' ? 7 : 5;
          return response(JSON.stringify({ score, reason: 'fake', issues: [] }));
        }
        return response(['A', 'B', 'C'][counter - 2] ?? 'X');
      };
      const result = await runAgent(hard, [], complete, baseOptions(root, () => undefined, {
        bestOfN: { n: 3, maxCostUsd: 1 },
        estimateCost: () => 0.001,
        cognition: 'off',
      }));
      check('8.1 escolhe maior score', result.text === 'B');
      check('8.2 1 loop + 3 candidatas + 3 críticos', counter === 7);
      check('8.3 soma uso do Best-of-N', result.usage.costUsd >= 0.0007);
    }

    // 9. candidata que passa na verificação vence o score
    {
      const hard = 'otimize a arquitetura e a performance com segurança';
      let counter = 0;
      const complete = async (messages: ChatMessage[], _options?: CompleteOptions): Promise<RouterResponse> => {
        counter++;
        if (counter === 1) return response('BASE');
        const last = [...messages].reverse().find(message => message.role === 'user')?.content ?? '';
        if (last.includes('Candidata')) {
          const candidate = last.match(/Candidata:\n([A-Z])/)?.[1] ?? '?';
          return response(JSON.stringify({ score: candidate === 'B' ? 9 : 5, reason: 'fake', issues: [] }));
        }
        return response(['A', 'B', 'C'][counter - 2] ?? 'X');
      };
      const result = await runAgent(hard, [], complete, baseOptions(root, () => undefined, {
        bestOfN: {
          n: 3,
          maxCostUsd: 1,
          verifyCandidate: async text => text === 'A',
        },
        estimateCost: () => 0.001,
        cognition: 'off',
      }));
      check('9.1 verificação vence o crítico', result.text === 'A');
    }

    // 10. dataset local com redação de segredo
    {
      const dataRoot = mkdtempSync(join(tmpdir(), 'vaktor-dataset-'));
      try {
        const complete = async (): Promise<RouterResponse> => response('resposta com segredo');
        const result = await runAgent('minha chave sk-abcdef123456', [], complete, baseOptions(dataRoot, () => undefined, {
          dataset: { enabled: true },
        }));
        const logs = join(dataRoot, '.vaktor', 'logs', 'sessions');
        const files = readdirSync(logs);
        const line = readFileSync(join(logs, files[0] ?? ''), 'utf8').trim();
        const entry = JSON.parse(line) as Record<string, unknown>;
        check('10.1 grava sessão', files.length === 1 && entry['output'] === result.text);
        check('10.2 redige segredo', !line.includes('sk-abcdef123456') && line.includes('[REDACTED]'));
        check('10.3 rating nulo', entry['rating'] === null);
      } finally {
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }

    // 11. orçamento estourado aborta
    {
      const events: AgentEvent[] = [];
      const complete = async (): Promise<RouterResponse> => response('não deveria rodar');
      const result = await runAgent('x', [], complete, baseOptions(root, event => events.push(event), {
        isOverBudget: () => true,
      }));
      check('11.1 não chama modelo', result.text === '');
      check('11.2 erro de orçamento', events.some(event => event.type === 'error' && event.message.includes('Orçamento')));
    }

    // 12. path proibido vira resultado de erro, não crash
    {
      const calls: ChatMessage[][] = [];
      const complete = async (messages: ChatMessage[], _options?: CompleteOptions): Promise<RouterResponse> => {
        calls.push(messages);
        return calls.length === 1
          ? response(toolCall('read_file', { path: '.env' }))
          : response('ok');
      };
      const result = await runAgent('leia env', [], complete, baseOptions(root, () => undefined));
      check('12.1 tool falha sem derrubar', result.toolCalls === 1 && result.tools[0]?.ok === false);
      check('12.2 erro chega ao modelo', (calls[1] ?? []).some(message => message.content.includes('bloqueada')));
    }

    // 13. tool call no dialeto DSML (DeepSeek) executa normalmente
    {
      const calls: ChatMessage[][] = [];
      const complete = async (messages: ChatMessage[], _options?: CompleteOptions): Promise<RouterResponse> => {
        calls.push(messages);
        return calls.length === 1 ? response(dsmlToolCall('read_file', { path: 'a.txt' })) : response('feito via dialeto');
      };
      const result = await runAgent('leia a.txt', [], complete, baseOptions(root, () => undefined));
      check('13.1 DSML executa read_file', result.toolCalls === 1 && result.tools[0]?.name === 'read_file');
      check('13.2 DSML chega ao resultado', result.text === 'feito via dialeto');
      check('13.3 DSML não vaza no texto final', !/<\|?\s*DSML/i.test(result.text));
    }

    // 14. parser tolera variações de espaçamento e string="false"
    {
      const raw = [
        'Antes.',
        '< | DSM | calls>',
        '< | DSM | invoke name="bash">',
        '< | DSM | parameter name="command" string="true">echo oi</| DSM | parameter>',
        '< | DSM | parameter name="timeout" string="false">30</| DSM | parameter>',
        '</| DSM | invoke>',
        '</| DSM | calls>',
        'Depois.',
      ].join('\n');
      const parsed = parseToolCalls(raw);
      check('14.1 DSML variante detectada', parsed.calls.length === 1 && parsed.calls[0]?.name === 'bash');
      check('14.2 argumentos string/número', parsed.calls[0]?.args['command'] === 'echo oi' && parsed.calls[0]?.args['timeout'] === 30);
      check('14.3 sem erros', parsed.errors.length === 0);
      check('14.4 rest não contém DSML', parsed.rest === 'Antes.\n\nDepois.');
    }

    // 15. formato misto: <tool_call> com fechamento DSML e invoke DSML
    {
      const raw = [
        'Antes de implementar, preciso conferir o estado real do repositório.',
        '<tool_call>{"name":"list_dir","args":{"path":".","depth":2}}</|DSML|parameter>',
        '</|DSML|invoke>',
        '<|DSML|invoke name="read_file">',
        '<|DSML|parameter name="args" string="false">{"path": "README.md", "start": 1, "end": 60}</|DSML|parameter>',
        '</|DSML|invoke>',
        '</|DSML|tool_calls>',
      ].join('\n');
      const parsed = parseToolCalls(raw);
      check('15.1 recupera as duas chamadas', parsed.calls.length === 2);
      check('15.2 primeira é list_dir', parsed.calls[0]?.name === 'list_dir' && parsed.calls[0]?.args['depth'] === 2);
      check(
        '15.3 desembrulha args do read_file',
        parsed.calls[1]?.name === 'read_file' &&
          parsed.calls[1]?.args['path'] === 'README.md' &&
          parsed.calls[1]?.args['start'] === 1,
      );
      check('15.4 sem erros', parsed.errors.length === 0);
      check(
        '15.5 rest mantém só a prosa',
        parsed.rest.startsWith('Antes de implementar') && !/DSML|tool_call/i.test(parsed.rest),
      );
    }

    // 16. variante visual com pipes duplicados/espaçados
    {
      const raw = [
        '< | | DSM | | calls>',
        '< | | DSM | | invoke name="list_dir">',
        '< | | DSM | | parameter name="path" string="true">.</| | DSM | | parameter>',
        '</| | DSM | | invoke>',
        '</| | DSM | | calls>',
      ].join('\n');
      const parsed = parseToolCalls(raw);
      check('16.1 variante DSML espaçada', parsed.calls.length === 1 && parsed.calls[0]?.name === 'list_dir');
      check('16.2 argumento preservado', parsed.calls[0]?.args['path'] === '.');
      check('16.3 rest vazio', parsed.rest === '');
    }

    // 31. DSML exact example (Token Harbor/GenMagic fullwidth)
    {
      const fw = String.fromCharCode(0xff5c);
      const open = '<' + fw + fw + 'DSML' + fw + fw;
      const close = '</' + fw + fw + 'DSML' + fw + fw;
      const raw = [
        open + ' calls>',
        open + ' invoke name="list_files">',
        open + ' parameter name="path" string="true">.' + close + ' parameter>',
        open + ' parameter name="depth" string="false">2' + close + ' parameter>',
        close + ' invoke>',
        open + ' invoke name="search_code">',
        open + ' parameter name="query" string="true">hacking.py' + close + ' parameter>',
        open + ' parameter name="glob" string="true">**/*' + close + ' parameter>',
        open + ' parameter name="maxResults" string="false">20' + close + ' parameter>',
        close + ' invoke>',
        close + ' calls>',
      ].join('\n');
      const parsed = parseToolCalls(raw);
      check('31.1 DSML fullwidth extrai list_files com tipos', parsed.calls.length === 2 && parsed.calls[0]?.name === 'list_files' && parsed.calls[0]?.args['path'] === '.' && parsed.calls[0]?.args['depth'] === 2);
      check('31.2 DSML fullwidth extrai search_code com tipos', parsed.calls[1]?.name === 'search_code' && parsed.calls[1]?.args['query'] === 'hacking.py' && parsed.calls[1]?.args['glob'] === '**/*' && parsed.calls[1]?.args['maxResults'] === 20);
      check('31.3 DSML gera ids estaveis', !!parsed.calls[0]?.id?.startsWith('call_dsml_') && !!parsed.calls[1]?.id?.startsWith('call_dsml_'));
      check('31.4 streaming parcial nao vaza DSML', !stripToolCallMarkup('texto ' + open + ' calls>').includes('DSML'));
      const openAi = dsmlCallToOpenAi({ name: 'list_files', args: { path: '.', depth: 2 } });
      check('31.5 normaliza para OpenAI tool_call', openAi.type === 'function' && openAi.function.name === 'list_files' && JSON.parse(openAi.function.arguments)['depth'] === 2);
    }

    // 17. tool call emitida como JSON cru, sem <tool_call>
    {
      const oneLine = parseToolCalls('{"name":"read_file","args":{"path":"a.txt"}}');
      check('17.1 JSON cru de uma linha', oneLine.calls.length === 1 && oneLine.calls[0]?.name === 'read_file');
      check('17.2 JSON cru não vaza no rest', oneLine.rest === '' && oneLine.errors.length === 0);

      const fenced = parseToolCalls([
        'Vou conferir o arquivo.',
        '```json',
        '{"name":"read_file","args":{"path":"a.txt"}}',
        '```',
      ].join('\n'));
      check('17.3 JSON cru em bloco cercado', fenced.calls.length === 1 && fenced.calls[0]?.name === 'read_file');
      check('17.4 cerca removida do rest', fenced.rest === 'Vou conferir o arquivo.');

      const formatted = parseToolCalls([
        '{',
        '  "name": "list_dir",',
        '  "args": { "path": ".", "depth": 2 }',
        '}',
      ].join('\n'));
      check(
        '17.5 JSON cru formatado',
        formatted.calls.length === 1 &&
          formatted.calls[0]?.name === 'list_dir' &&
          formatted.calls[0]?.args['depth'] === 2,
      );
    }

    // 18. JSON cru inválido/desconhecido não vira execução silenciosa
    {
      const unknown = parseToolCalls('{"name":"ferramenta_inexistente","args":{}}');
      check('18.1 nome desconhecido não executa', unknown.calls.length === 0);
      check('18.2 nome desconhecido fica no texto', unknown.rest.includes('ferramenta_inexistente'));

      const truncated = parseToolCalls(
        '{"name":"write_file","args":{"path":"index.html","content":"<html>',
      );
      check('18.3 JSON truncado gera erro', truncated.calls.length === 0 && truncated.errors.length > 0);
      check('18.4 erro identifica truncamento', truncated.errors.some(error => error.includes('truncado')));
    }

    // 18.5 aliases, chaves alternativas e JSON inline
    {
      const aliases = parseToolCalls([
        '<tool_call>{"name":"edit_file","args":{"path":"a.txt","old_string":"a","new_string":"b"}}</tool_call>',
        '<tool_call>{"name":"list_files","args":{"file_path":"."}}</tool_call>',
        '<tool_call>{"name":"search_code","args":{"pattern":"needle"}}</tool_call>',
      ].join('\n'));
      check(
        '18.5 reconhece aliases de tools',
        aliases.calls.length === 3
          && aliases.calls.map(call => call.name).join(',') === 'edit_file,list_files,search_code',
      );

      const alt = parseToolCalls('{"tool":"list_files","parameters":{"file_path":"."}}');
      check('18.6 aceita tool/parameters', alt.calls.length === 1 && alt.calls[0]?.name === 'list_files');

      const fn = parseToolCalls('{"function":{"name":"search_code","arguments":{"pattern":"x"}}}');
      check(
        '18.7 aceita function.arguments',
        fn.calls.length === 1
          && fn.calls[0]?.name === 'search_code'
          && fn.calls[0]?.args['pattern'] === 'x',
      );

      const inline = parseToolCalls('Vou ler. {"name":"read_file","args":{"path":"a.txt"}}');
      check(
        '18.8 aceita JSON inline após prosa',
        inline.calls.length === 1 && inline.rest === 'Vou ler.',
      );
    }

    // 18.9 bloco de tool call nunca aparece no texto exibido
    {
      const dirty = 'Antes\n<tool_call>{"name":"read_file","args":{"path":"a.txt"}}</tool_call>\nDepois';
      check(
        '18.9 remove bloco completo',
        stripToolCallMarkup(dirty) === 'Antes\n\nDepois',
      );
      check(
        '18.10 esconde bloco parcial no streaming',
        stripToolCallMarkup('Antes<tool_call>{"name":"read_fi') === 'Antes',
      );
      check(
        '18.11 remove DSML e cerca',
        stripToolCallMarkup('A\n```json\n<tool_call>{"name":"list_dir","args":{}}</tool_call>\n```\nB')
          === 'A\n\nB',
      );
    }

    // 19. runAgent executa write_file emitido como JSON cru
    {
      const calls: ChatMessage[][] = [];
      const complete = async (messages: ChatMessage[], _options?: CompleteOptions): Promise<RouterResponse> => {
        calls.push(messages);
        return calls.length === 1
          ? response('{"name":"write_file","args":{"path":"novo.txt","content":"conteudo criado"}}')
          : response('arquivo criado');
      };
      const result = await runAgent('crie novo.txt', [], complete, baseOptions(root, () => undefined));
      check('19.1 JSON cru executa write_file', result.toolCalls === 1 && result.tools[0]?.name === 'write_file' && result.tools[0]?.ok === true);
      check('19.2 arquivo foi criado', readFileSync(join(root, 'novo.txt'), 'utf8') === 'conteudo criado');
      check('19.3 JSON cru não vaza na resposta', result.text === 'arquivo criado' && !result.text.includes('"name"'));
    }

    // 20. modo code explícito no system prompt
    {
      let system = '';
      const complete = async (messages: ChatMessage[], _options?: CompleteOptions): Promise<RouterResponse> => {
        system = messages[0]?.content ?? '';
        return response('ok');
      };
      await runAgent('crie o site', [], complete, baseOptions(root, () => undefined, {
        codeMode: true,
        cognition: 'off',
      }));
      const templates = getPromptTemplates();
      check('20.1 usa o prompt base novo', system.includes('Você é o Vaktor, assistente de desktop.'));
      check('20.2 inclui o adendo do Modo Code', system.includes('Para criar ou editar arquivos, use'));
      check('20.3 substitui placeholders e informa o workdir',
        !system.includes('{{') && !system.includes('}}') && system.includes(root));
      check('20.4 não injeta os blocos antigos de modo/cognição',
        !system.includes('## MODO ATUAL') && !system.includes('AMPLIFICADOR COGNITIVO'));
      check('20.5 ensina o status contextual no modo code',
        system.includes('## ANDAMENTO CONTEXTUAL') && system.includes('<status>')
        && system.includes('inicial maiúscula')
        && system.includes('dump.cs')
        && system.includes('std::optional<T>'));
      check('20.6 Chat e Code vêm do mesmo VAKTOR_SYSTEM_PROMPT.md',
        templates.baseSource === templates.codeSource
        && templates.baseSource.endsWith('VAKTOR_SYSTEM_PROMPT.md')
        && templates.chat.length > 0);
    }

    // 21. placeholders e separação entre Chat e Code
    {
      const prompt = buildAgentSystemPrompt({
        workdir: root,
        model: 'modelo-x',
        provider: 'provedor-y',
        maxIterations: 5,
        maxToolCalls: 10,
      });
      check('21.1 informa modelo e provedor', prompt.includes('modelo-x via provedor-y'));
      check('21.2 informa o diretório do projeto', prompt.includes(root));
      check('21.3 não deixa placeholders nem chaves', !prompt.includes('{{') && !prompt.includes('}}'));
      check('21.4 prompt custom não vaza o protocolo antigo', !prompt.includes('INTERNET LIVRE E SILENCIOSA'));
      const pinnedTail = '{{ÚLTIMA_CORREÇÃO_PRESERVADA}}';
      const longPinnedPrompt = buildCodeSystemPrompt({
        workdir: root,
        pinnedUserFacts: `${'fato confirmado '.repeat(2500)}${pinnedTail}`,
      });
      check('21.4b âncora extensa não é cortada do system prompt', longPinnedPrompt.includes(pinnedTail));

      const chatPrompt = buildChatSystemPrompt({
        workdir: root,
        model: 'modelo-chat',
        provider: 'provedor-chat',
      });
      check('21.5 Prompt único inclui workdir e modelo',
        chatPrompt.includes(root)
        && chatPrompt.includes('modelo-chat via provedor-chat'));
      check('21.6 Chat também ensina o status contextual',
        chatPrompt.includes('## ANDAMENTO CONTEXTUAL') && chatPrompt.includes('<status>'));
    }

    // 22. pipeline cognitivo completo com classificação automática
    {
      const events: AgentEvent[] = [];
      let mainCalls = 0;
      const plan = {
        intent: 'Corrigir erro de tipo no módulo de pagamentos',
        hypotheses: ['O tipo quebrado está no fluxo de pagamento'],
        inspection_targets: ['payments.ts'],
        atomic_steps: ['Inspecionar o módulo', 'Corrigir o tipo', 'Validar com comandos reais'],
        verification_criteria: ['Typecheck retorna código 0'],
      };
      const complete = async (messages: ChatMessage[], _options?: CompleteOptions): Promise<RouterResponse> => {
        const system = messages[0]?.content ?? '';
        if (system.includes('PLANEJADOR')) return response(JSON.stringify(plan));
        if (system.includes('Você é o CRITIC')) {
          return response(JSON.stringify({ verdict: 'approve', issues: [], revisedAnswer: '' }));
        }
        mainCalls++;
        return mainCalls === 1
          ? response(toolCall('write_file', { path: 'payments.ts', content: 'export const ok = true;\n' }))
          : response('corrigido e validado');
      };
      const result = await runAgent(
        'debug o erro de tipo no módulo de pagamentos',
        [],
        complete,
        baseOptions(root, event => events.push(event), {
          cognition: 'auto',
          verifyRunner: async attempt => ({
            ran: true,
            ok: true,
            attempts: attempt,
            command: 'fake verify',
            output: 'ok',
          }),
        }),
      );
      check(
        '22.1 auto ativa plano',
        events.some(event =>
          event.type === 'cognition'
          && event.phase === 'plan'
          && (event.plan?.atomic_steps.length ?? 0) > 0),
      );
      check(
        '22.2 executa etapa',
        events.some(event => event.type === 'cognition' && event.phase === 'execute'),
      );
      check(
        '22.3 crítico revisa',
        events.some(event => event.type === 'cognition' && event.phase === 'critic'),
      );
      check('22.4 verifica após escrita', result.verify.ran && result.verify.ok);
      check('22.5 resposta final limpa', result.text === 'corrigido e validado');
    }

    // 23. fast-path não aciona planejador
    {
      let calls = 0;
      const complete = async (): Promise<RouterResponse> => {
        calls++;
        return response('oi');
      };
      const result = await runAgent('oi', [], complete, baseOptions(root, () => undefined, {
        cognition: 'auto',
      }));
      check('23.1 fast-path sem planejador', calls === 1 && result.text === 'oi');
    }

    // 24. plano inválido cai em contingência sem quebrar a execução
    {
      const events: AgentEvent[] = [];
      const complete = async (messages: ChatMessage[], _options?: CompleteOptions): Promise<RouterResponse> => {
        const system = messages[0]?.content ?? '';
        if (system.includes('PLANEJADOR')) return response('não é json');
        if (system.includes('Você é o CRITIC')) {
          return response(JSON.stringify({ verdict: 'approve', issues: [], revisedAnswer: '' }));
        }
        return response('ok');
      };
      const result = await runAgent(
        'refatore o módulo de segurança',
        [],
        complete,
        baseOptions(root, event => events.push(event), { cognition: 'deep' }),
      );
      check(
        '24.1 plano de contingência usado',
        events.some(event =>
          event.type === 'cognition'
          && event.phase === 'plan'
          && (event.plan?.atomic_steps.length ?? 0) >= 4),
      );
      check('24.2 execução continua', result.ok && result.text === 'ok');
    }

    // 25. web_search / web_fetch: internet aberta, cascata e fallback invisível
    {
      const webCtx: ToolContext = {
        workdir: root,
        allowWrite: false,
        autoApprove: true,
        maxFileBytes: 1024,
        maxOutputChars: 20_000,
        commandTimeoutMs: 1000,
        allowedCommands: [],
        allowNetwork: true,
        allowInstall: false,
        allowGitWrite: false,
        allowedDomains: [],
        readPaths: new Set<string>(),
      };

      const ddgHtml = [
        '<html><body><table>',
        '<tr><td><a class="result-link" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnoticias.example.com%2Fa&amp;rut=x">Notícia sobre energia</a></td></tr>',
        '<tr><td class="result-snippet">Resumo da notícia sobre energia renovável.</td></tr>',
        '<tr><td><a class="result-link" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.org%2Fguide&amp;rut=y">Guia de API</a></td></tr>',
        '<tr><td class="result-snippet">Documentação oficial da API.</td></tr>',
        '</table></body></html>',
      ].join('');
      const bingXml = [
        '<rss><channel><item>',
        '<title>Resultado Bing</title>',
        '<link>https://bing-result.example.net/post</link>',
        '<description>Snippet do Bing.</description>',
        '</item></channel></rss>',
      ].join('');
      const pageHtml = [
        '<html><head><script>alert(1)</script><style>.x{color:red}</style></head>',
        '<body><nav>Menu ruidoso</nav><h1>Notícia importante</h1>',
        '<p>Texto principal com <a href="https://extra.example.com">link útil</a>.</p>',
        '</body></html>',
      ].join('');
      const spaHtml =
        '<html><body><div id="root"></div><script src="/app.js"></script></body></html>';

      let ddgStatus = 200;
      let ddgHtmlBody = ddgHtml;
      let fetchCalls = 0;
      const originalFetch = globalThis.fetch;
      setHttpFetch(null);
      // Evita iniciar um navegador real durante o smoke; os testes de
      // headless abaixo injetam um renderer determinístico.
      setHeadlessRenderer(async () => null);

      globalThis.fetch = (async (
        input: Parameters<typeof fetch>[0],
        _init?: Parameters<typeof fetch>[1],
      ) => {
        fetchCalls += 1;
        const url = String(input);
        if (url.includes('lite.duckduckgo.com')) {
          return new Response(ddgStatus === 200 ? ddgHtmlBody : 'rate limited', {
            status: ddgStatus,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (url.includes('bing.com/search')) {
          return new Response(bingXml, {
            status: 200,
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        if (url.includes('spa.example.com')) {
          return new Response(spaHtml, {
            status: 200,
            headers: { 'content-type': 'text/html' },
          });
        }
        if (url.includes('example.com')) {
          return new Response(pageHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch;

      try {
        const search = await webSearchTool.run({ query: 'energia renovável', limit: 8 }, webCtx);
        check('25.1 web_search retorna resultados estruturados',
          search.ok
          && search.output.includes('title: Notícia sobre energia')
          && search.output.includes('url: https://noticias.example.com/a')
          && search.output.includes('snippet: Resumo da notícia')
          && !search.output.includes('source_engine')
          && search.meta?.matches === 2);
        check('25.2 web_search limita a 15',
          (await webSearchTool.run({ query: 'x', limit: 99 }, webCtx)).meta?.matches === 2);

        ddgHtmlBody = '<html><body><table></table></body></html>';
        const emptyFallback = await webSearchTool.run({ query: 'bing', limit: 3 }, webCtx);
        check('25.3 fallback automático quando vazio',
          emptyFallback.ok
          && emptyFallback.output.includes('Resultado Bing')
          && !emptyFallback.output.includes('source_engine'));

        ddgStatus = 429;
        const rateFallback = await webSearchTool.run({ query: 'rate limit', limit: 3 }, webCtx);
        check('25.4 fallback automático quando rate-limit',
          rateFallback.ok
          && rateFallback.output.includes('Resultado Bing')
          && !rateFallback.output.includes('source_engine'));
        ddgStatus = 200;
        ddgHtmlBody = ddgHtml;

        const fetched = await webFetchTool.run(
          { url: 'http://example.com/noticia', maxChars: 4000 },
          webCtx,
        );
        check('25.5 web_fetch aceita http e limpa HTML',
          fetched.ok
          && fetched.output.includes('# Notícia importante')
          && fetched.output.includes('[link útil](https://extra.example.com)')
          && !fetched.output.includes('Menu ruidoso')
          && !fetched.output.includes('alert(1)'));
        check('25.6 web_fetch respeita maxChars',
          (await webFetchTool.run({ url: 'http://example.com/', maxChars: 500 }, webCtx)).output.length <= 600);

        const blockedHosts = await Promise.all([
          webFetchTool.run({ url: 'http://127.0.0.1:8080/x' }, webCtx),
          webFetchTool.run({ url: 'http://localhost/x' }, webCtx),
          webFetchTool.run({ url: 'http://169.254.169.254/latest/meta-data/' }, webCtx),
        ]);
        check('25.7 bloqueia apenas loopback/metadados',
          blockedHosts.every(item => !item.ok) && fetchCalls > 0);

        setHeadlessRenderer(async () =>
          '<html><body><div id="root"><h1>Conteúdo renderizado</h1></div></body></html>');
        const forced = await webFetchTool.run(
          { url: 'https://spa.example.com', renderJs: true },
          webCtx,
        );
        check('25.8 renderJs usa modo headless invisível',
          forced.ok
          && forced.output.includes('Conteúdo renderizado')
          && forced.output.includes('modo headless'));

        const spaFallback = await webFetchTool.run({ url: 'https://spa.example.com' }, webCtx);
        check('25.9 SPA vazia aciona fallback headless automático',
          spaFallback.ok && spaFallback.output.includes('Conteúdo renderizado'));
        setHeadlessRenderer(null);

        // Integração no loop: prompt, permissão OR e tool call real.
        let system = '';
        let calls = 0;
        const complete = async (messages: ChatMessage[]): Promise<RouterResponse> => {
          if (calls === 0) system = messages[0]?.content ?? '';
          calls += 1;
          return calls === 1
            ? response(toolCall('web_search', { query: 'energia', limit: 2 }))
            : response('resposta com fontes');
        };
        const integrated = await runAgent('pesquise na internet', [], complete, baseOptions(
          root,
          () => undefined,
          {
            allowNetwork: true,
            permissions: {
              scope: 'project',
              files: true,
              terminal: true,
              web: true,
              network: false,
              admin: false,
            },
          },
        ));
        check('25.10 prompt Code inclui as ferramentas web',
          system.includes('<tool_call>')
          && system.includes('web_search')
          && system.includes('web_fetch')
          && !system.includes('INTERNET LIVRE E SILENCIOSA'));
        check('25.11 web funciona só com Web e navegador ativa',
          integrated.tools.length === 1
          && integrated.tools[0]?.name === 'web_search'
          && integrated.tools[0]?.ok === true);
        check('25.12 formatação sem separadores e sem tabelas',
          !/^[ \t]*(?:---|\*\*\*|___)[ \t]*$/m.test(integrated.text)
          && !integrated.text.includes('|---'));

        // Configuração usada pelo chat: sem code mode, apenas ferramentas web.
        let chatCalls = 0;
        const chatComplete = async (): Promise<RouterResponse> => {
          chatCalls += 1;
          return chatCalls === 1
            ? response(toolCall('web_search', { query: 'energia', limit: 2 }))
            : response('fontes encontradas');
        };
        const chatAgent = await runAgent('pesquise notícias', [], chatComplete, baseOptions(
          root,
          () => undefined,
          {
            allowNetwork: true,
            codeMode: false,
            chatMode: true,
            allowedTools: ['web_search', 'web_fetch'],
            systemPrompt: 'Você é o Vaktor, assistente técnico direto.',
            permissions: {
              scope: 'project',
              files: true,
              terminal: true,
              web: true,
              network: false,
              admin: false,
            },
          },
        ));
        check('25.13 agente do chat executa web_search e responde',
          chatAgent.tools.length === 1
          && chatAgent.tools[0]?.name === 'web_search'
          && chatAgent.tools[0]?.ok === true
          && chatAgent.text === 'fontes encontradas');
      } finally {
        globalThis.fetch = originalFetch;
        setHttpFetch(null);
        setHeadlessRenderer(null);
      }
    }

    // 26. modo chat também recebe as ferramentas web (sem isso o modelo
    // responde que não tem internet fora do modo código).
    {
      const custom = buildAgentSystemPrompt({
        workdir: root,
        maxIterations: 5,
        maxToolCalls: 10,
        basePrompt: 'Você é um assistente técnico direto.',
        permissions: {
          scope: 'project',
          files: true,
          terminal: true,
          web: true,
          network: false,
          admin: false,
        },
      });
      check('26.1 prompt custom preserva as ferramentas web',
        custom.includes('<tool_call>')
        && custom.includes('web_search')
        && custom.includes('web_fetch')
        && !custom.includes('INTERNET LIVRE E SILENCIOSA'));

      const chatPrompt = buildAgentSystemPrompt({
        workdir: root,
        chatMode: true,
        maxIterations: 5,
        maxToolCalls: 10,
        allowedTools: ['web_search', 'web_fetch'],
        permissions: {
          scope: 'project',
          files: true,
          terminal: true,
          web: true,
          network: false,
          admin: false,
        },
      });
      check('26.2 prompt do chat não injeta contexto local',
        chatPrompt.includes('Você é o Vaktor, assistente de desktop.')
        && chatPrompt.includes('web_search')
        && !chatPrompt.includes(root)
        && !chatPrompt.includes('AMBIENTE LOCAL E PERMISSÕES')
        && !chatPrompt.includes('REPO MAP')
        && !chatPrompt.includes('MEMÓRIA DO PROJETO'));

      const router = new AIRouter(loadConfig().router);
      router.setWorkdir(root);
      const seen: CompleteOptions[] = [];
      router.complete = (async (_messages, options) => {
        seen.push(options ?? {});
        return response('ok');
      }) as typeof router.complete;

      await router.send(
        [{ role: 'user', content: 'pesquise notícias sobre energia', timestamp: Date.now() }],
        false,
        {
          permissions: {
            scope: 'project',
            files: true,
            terminal: true,
            web: true,
            network: false,
            admin: false,
          },
        },
      );
      check('26.3 envio único roteia para complete do agente',
        seen.length === 1 && seen[0] !== undefined);

      seen.length = 0;
      await router.send(
        [{ role: 'user', content: 'explique closures', timestamp: Date.now() }],
        false,
        {
          permissions: {
            scope: 'project',
            files: true,
            terminal: true,
            web: false,
            network: false,
            admin: false,
          },
        },
      );
      check('26.4 chat sem permissão web não ativa agente', seen[0]?.agentMode !== true);
    }

    // 28. Orçamento esgotado não pode bloquear modelos grátis.
    {
      // Catálogo atual só tem modelos com preço associado; injeta um
      // modelo grátis sintético apenas para exercitar o bypass.
      const mutableEchoModels = ECHO_MODELS as unknown as Array<(typeof ECHO_MODELS)[number]>;
      mutableEchoModels.push({
        ...ECHO_MODELS[0]!,
        id: 'free-test-model',
        costPer1kTokensInput: 0,
        costPer1kTokensOutput: 0,
      });
      const freeRef = listFreeModels().find(model => model.id === 'free-test-model') ?? listFreeModels()[0];
      const freeModel = freeRef?.qualifiedId;
      check('28.0 catálogo tem modelo grátis para o teste', Boolean(freeRef));
      if (freeRef && freeModel) {
        const budgetRouter = new AIRouter({
          ...loadConfig().router,
          enableCache: false,
        });
        budgetRouter.setModel(freeModel);
        // Semear 100%: cem registros pagos fora do catálogo/Echo.
        const seededManager = (budgetRouter as unknown as { creditManager: CreditManager }).creditManager;
        for (let index = 0; index < 100; index += 1) {
          seededManager.record({
            model: 'modelo-pago-fora-do-catalogo',
            inputTokens: 1,
            outputTokens: 1,
            estimatedCostUsd: 0.01,
            fromCache: false,
          });
        }
        let dispatches = 0;
        (budgetRouter as unknown as {
          dispatch: () => Promise<RouterResponse>;
        }).dispatch = async () => {
          dispatches += 1;
          return response('ok');
        };

        const freeResult = await budgetRouter.complete(
          [{ role: 'user', content: 'oi', timestamp: Date.now() }],
          { model: freeModel, agentMode: false, chatMode: true, bypassCache: true },
        );
        check('28.1 modelo grátis ignora orçamento esgotado',
          freeResult.text === 'ok' && dispatches === 1);

        let paidError = '';
        try {
          await budgetRouter.complete(
            [{ role: 'user', content: 'oi', timestamp: Date.now() }],
            {
              model: 'echo::claude-opus-4-8',
              agentMode: false,
              chatMode: true,
              bypassCache: true,
            },
          );
        } catch (error) {
          paidError = error instanceof Error ? error.message : String(error);
        }
        check('28.2 modelo pago bloqueado com mensagem acionável',
          paidError.includes('Créditos de Echo Free esgotados')
          && dispatches === 1);

        budgetRouter.setModel('echo::claude-opus-4-8');
        let agentError = '';
        try {
          await budgetRouter.complete(
            [{ role: 'user', content: 'crie um site simples', timestamp: Date.now() }],
            {
              agentMode: true,
              allowWrite: false,
              verify: false,
              maxIterations: 1,
              maxToolCalls: 1,
            },
          );
        } catch (error) {
          agentError = error instanceof Error ? error.message : String(error);
        }
        check('28.3 agente não troca modelo pago por grátis no orçamento esgotado',
          agentError.includes('Créditos de Echo Free esgotados')
          && dispatches === 1
          && budgetRouter.getState().activeModel === 'echo::claude-opus-4-8');

        const errorRouter = new AIRouter({
          ...loadConfig().router,
          enableCache: false,
        });
        errorRouter.setModel('echo::claude-opus-4-8');
        let errorDispatches = 0;
        (errorRouter as unknown as {
          dispatch: () => Promise<RouterResponse>;
        }).dispatch = async () => {
          errorDispatches += 1;
          throw new Error('429 rate limit');
        };
        let chatError = '';
        try {
          await errorRouter.complete(
            [{ role: 'user', content: 'oi', timestamp: Date.now() }],
            {
              agentMode: false,
              chatMode: true,
              bypassCache: true,
              thinking: false,
            },
          );
        } catch (error) {
          chatError = error instanceof Error ? error.message : String(error);
        }
        check('28.4 erro de API não troca o modelo escolhido',
          chatError.includes('429')
          && errorDispatches === 1
          && errorRouter.getState().activeModel === 'echo::claude-opus-4-8');
      }
      mutableEchoModels.pop();
    }

    // 29. foco persistente compartilhado e resumo de compactação preservado
    {
      const chatPrompt = buildChatSystemPrompt({ workdir: root });
      const codePrompt = buildCodeSystemPrompt({ workdir: root });
      const pinnedPrompt = buildCodeSystemPrompt({
        workdir: root,
        pinnedUserFacts: 'O nome real do jogo é MRRbr.exe.',
      });
      check(
        '29.1 prompts priorizam fatos explícitos do usuário',
        chatPrompt.includes('prioridade máxima')
        && codePrompt.includes('prioridade máxima')
        && codePrompt.includes('Nunca adivinhe nomes de jogos')
        && pinnedPrompt.includes('O nome real do jogo é MRRbr.exe.'),
      );
      const executableFact = buildExplicitUserFacts([
        { role: 'user', content: 'Correção: o executável correto é MRRbr.exe. Use esse nome.' },
      ]);
      check('29.1b fato fixado preserva extensão do executável',
        executableFact.includes('MRRbr.exe'));
      const calls: ChatMessage[][] = [];
      const complete = async (messages: ChatMessage[]): Promise<RouterResponse> => {
        calls.push(messages.map(message => ({ ...message })));
        return response('ok');
      };
      const history: ChatMessage[] = [
        { role: 'user', content: 'objetivo principal: montar a landing', timestamp: 1 },
        { role: 'system', content: '## Resumo da sessão (contexto base)\ndecisão: usar azul', timestamp: 2 },
        { role: 'assistant', content: 'ok', timestamp: 3 },
      ];
      await runAgent('continue a landing', history, complete, baseOptions(root, () => undefined, { chatMode: true }));
      check(
        '29.2 chat recebe foco com objetivo',
        calls.some(call => call.some(message =>
          message.content.includes('Foco ativo da sessão')
          && message.content.includes('montar a landing'))),
      );
      check(
        '29.3 resumo de compactação preservado',
        calls.some(call => call.some(message => message.content.includes('decisão: usar azul'))),
      );
    }

    // 30. sanitizador central e snapshot por turno
    {
      const redacted = redactSecretText('falha sk-1234567890 Bearer abcdefghij x-api-key: secret123');
      check(
        '30.1 sanitizador central mascara segredos',
        !redacted.includes('1234567890') && !redacted.includes('abcdefghij') && !redacted.includes('secret123'),
      );
      let step = 0;
      const complete = async (): Promise<RouterResponse> => {
        step += 1;
        if (step === 1) return response(toolCall('read_file', { path: 'a.txt' }));
        if (step === 2) return response(toolCall('edit_file', { path: 'a.txt', old_string: 'linha do arquivo', new_string: 'linha alterada' }));
        if (step === 3) return response(toolCall('write_file', { path: 'snapshot-novo.txt', content: 'conteudo novo' }));
        return response('ok');
      };
      const result = await runAgent('oi', [], complete, baseOptions(root, () => undefined));
      const editedEntry = result.turnSnapshot?.find(entry => entry.path === 'a.txt');
      const createdEntry = result.turnSnapshot?.find(entry => entry.path === 'snapshot-novo.txt');
      check(
        '30.2 snapshot guarda conteudo anterior de editado',
        editedEntry?.existed === true && (editedEntry.content ?? '').includes('linha do arquivo'),
      );
      check(
        '30.3 snapshot marca arquivo criado',
        createdEntry?.existed === false && createdEntry.content === undefined,
      );
    }

    // 31. orçamento: modelo grátis/Echo não debita; percentual seguro
    {
      const manager = new CreditManager();
      manager.record({
        model: 'echo::claude-haiku-4-5-20251001',
        inputTokens: 1000,
        outputTokens: 1000,
        estimatedCostUsd: 999,
        fromCache: false,
      });
      check('31.1 Echo Free nao debita creditos',
        manager.getStats().percentUsed === 0 && !manager.isOverBudget());
      const paidManager = new CreditManager();
      paidManager.record({
        model: 'echo::claude-opus-4-8',
        inputTokens: 10,
        outputTokens: 10,
        estimatedCostUsd: 0.5,
        fromCache: false,
      });
      check('31.2 percentual finito apos registro',
        Number.isFinite(paidManager.getStats().percentUsed));
      paidManager.record({
        model: 'modelo-pago-fora-do-catalogo',
        inputTokens: 10,
        outputTokens: 10,
        estimatedCostUsd: 0.5,
        fromCache: false,
      });
      check('31.3 modelo pago incrementa percentUsed',
        paidManager.getStats().percentUsed === 1);
    }

    // 32. auditoria geral: erros HTTP reais, mascara, 200 sem content, persona casual
    {
      const fakeKey = 'gm_live_fakefakefakefake123456';
      check('32.1 HTTP 401 mapeado',
        formatProviderHttpError('GenMagic', 401, '{"error":{"message":"invalid key"}}')
          .includes('Chave de API inválida ou revogada (HTTP 401)'));
      check('32.2 HTTP 402 mapeado',
        formatProviderHttpError('GenMagic', 402, '{"error":{"message":"no balance"}}')
          .includes('Saldo ou créditos insuficientes (HTTP 402)'));
      check('32.3 HTTP 404 mapeado',
        formatProviderHttpError('GenMagic', 404, '{"error":{"message":"missing"}}')
          .includes('Modelo ou endpoint não encontrado (HTTP 404)'));
      check('32.4 HTTP 429 mapeado',
        formatProviderHttpError('GenMagic', 429, '{"error":{"message":"slow down"}}')
          .includes('Limite de requisições/rate limit atingido (HTTP 429)'));
      const htmlError = formatProviderHttpError('GenMagic', 500, `<html><body>${'erro '.repeat(100)}</body></html>`);
      check('32.5 HTTP 500 detalhe curto sem HTML',
        htmlError.includes('Erro do provedor (HTTP 500)') && !htmlError.includes('<html>') && htmlError.length <= 220);
      const maskedError = formatProviderHttpError('GenMagic', 401, `{"error":{"message":"bad ${fakeKey} Bearer abcdefghijklmnop"}}`);
      check('32.6 mascara chaves no erro',
        !maskedError.includes(fakeKey) && !maskedError.includes('abcdefghijklmnop') && maskedError.includes('Bearer ***'));
      const classified = classifyAgentError(Object.assign(new Error(`falhou ${fakeKey}`), { status: 402 }));
      check('32.7 classify usa status tipado e redige',
        classified.code === 'quota_exceeded' && classified.status === 402 && !classified.message.includes(fakeKey));
      const openAiMessages = toOpenAiMessages([
        { role: 'system', content: 'sys', timestamp: 1 },
        { role: 'user', content: 'q', timestamp: 2 },
        { role: 'assistant', content: 'a', timestamp: 3 },
        { role: 'tool', content: 'resultado', timestamp: 4, toolCallId: 'call_1', name: 'read_file' },
      ]);
      const toolMessage = openAiMessages.find(message => message['role'] === 'tool');
      check('32.8 historico preserva tool_call_id e name',
        toolMessage?.['tool_call_id'] === 'call_1'
        && toolMessage?.['name'] === 'read_file'
        && !openAiMessages.some(message => message['role'] === 'system'));
      const encoder = new TextEncoder();
      const queue = [
        encoder.encode('data: {"choices":[{"delta":{"content":"par"}}]}\n'),
        encoder.encode('data: {"choices":[{"delta":{"content":"cial"}}]}'),
      ];
      const fakeStreamResponse = {
        body: {
          getReader: () => ({
            read: async () => (queue.length > 0
              ? { done: false, value: queue.shift() }
              : { done: true, value: undefined }),
          }),
        },
      };
      const streamed = await readStream(fakeStreamResponse as unknown as Response, undefined, undefined);
      check('32.9 stream processa ultima linha sem newline no EOF', streamed.content === 'parcial');
      const reasoningOnly = async (): Promise<RouterResponse> => ({ ...response(''), reasoning: 'pensando em voz alta' });
      const reasoningResult = await runAgent('oi', [], reasoningOnly, baseOptions(root, () => undefined));
      check('32.10 200 so com reasoning tem mensagem propria',
        reasoningResult.text.includes('apenas raciocínio'));
      const empty200 = async (): Promise<RouterResponse> => response('');
      const emptyResult = await runAgent('oi', [], empty200, baseOptions(root, () => undefined));
      check('32.11 200 vazio diferenciado do fallback generico',
        emptyResult.text.includes('resposta vazia') && !emptyResult.text.includes('Não consegui produzir'));
      const casualEvents: AgentEvent[] = [];
      const casual = async (): Promise<RouterResponse> => response('Tudo bem! Uma piada curta: o programador foi ao medico porque nao parava de dar exception.');
      const casualResult = await runAgent(
        'oi, tudo bem? me conta uma piada curta',
        [],
        casual,
        baseOptions(root, event => casualEvents.push(event)),
      );
      check('32.12 prompt casual nao dispara tools',
        casualResult.tools.length === 0 && !casualEvents.some(event => event.type === 'tool_start'));
      const casualPrompt = buildChatSystemPrompt({ workdir: root });
      check('32.13 persona adaptativa presente no prompt',
        casualPrompt.includes('Adapte o comportamento à intenção')
        && casualPrompt.includes('sem abrir ferramentas de workspace'));
    }

    // 33. provedores personalizados: editar chave e remover por id preservando campos
    {
      const previousProvidersFile = process.env['VAKTOR_PROVIDERS_FILE'];
      process.env['VAKTOR_PROVIDERS_FILE'] = join(root, 'providers-test.json');
      try {
        const saved = saveCustomProvider(
          {
            name: 'Teste Custom',
            baseUrl: 'https://example.invalid/v1',
            type: 'openai',
            apiKey: 'gm_live_oldoldold123',
            chatApi: 'https://example.invalid/v1/chat/completions',
            headers: { 'x-test': '1' },
          },
          { baseUrl: 'https://example.invalid/v1', models: ['modelo-a'] },
        );
        check('33.1 salva provedor personalizado',
          loadCustomProviders().some(item => item.id === saved.id));
        const updated = updateCustomProviderApiKey(saved.id, 'gm_live_newnewnew456');
        check('33.2 atualiza chave preservando demais campos',
          updated.apiKey === 'gm_live_newnewnew456'
          && updated.name === 'Teste Custom'
          && updated.chatApi === 'https://example.invalid/v1/chat/completions'
          && updated.models.join(',') === 'modelo-a'
          && updated.headers['x-test'] === '1');
        const stored = loadCustomProviders().find(item => item.id === saved.id);
        if (stored?.externalId !== undefined) {
          const byExternal = updateCustomProviderApiKey(String(stored.externalId), 'gm_live_extref789');
          check('33.3 resolve tambem pelo id externo numerico', byExternal.apiKey === 'gm_live_extref789');
        } else {
          check('33.3 resolve tambem pelo id externo numerico', false);
        }
        let shortKeyRejected = false;
        try {
          updateCustomProviderApiKey(saved.id, 'curta');
        } catch {
          shortKeyRejected = true;
        }
        check('33.4 chave curta recusada', shortKeyRejected);
        check('33.5 remove provedor por id',
          deleteCustomProviderByRef(saved.id) === true
          && !loadCustomProviders().some(item => item.id === saved.id));
        check('33.6 remover inexistente retorna false',
          deleteCustomProviderByRef(saved.id) === false);
      } finally {
        if (previousProvidersFile === undefined) delete process.env['VAKTOR_PROVIDERS_FILE'];
        else process.env['VAKTOR_PROVIDERS_FILE'] = previousProvidersFile;
      }
    }

    // 34. pool de chaves customizado salva, sincroniza e rotaciona em 401/402/429
    {
      const previousProvidersFile = process.env['VAKTOR_PROVIDERS_FILE'];
      process.env['VAKTOR_PROVIDERS_FILE'] = join(root, 'providers-pool-test.json');
      const originalFetch = globalThis.fetch;
      try {
        const saved = saveCustomProvider(
          {
            name: 'Pool Custom',
            baseUrl: 'https://example.invalid/v1',
            type: 'openai',
            apiKey: 'gm_live_firstkey111',
            chatApi: 'https://example.invalid/v1/chat/completions',
          },
          { baseUrl: 'https://example.invalid/v1', models: ['modelo-a'] },
        );
        const pooled = updateCustomProviderPool(saved.id, [
          'gm_live_firstkey111',
          ' gm_live_secondkey222 ',
          'gm_live_firstkey111',
          '',
        ]);
        check('34.1 pool limpa duplicatas e vazias',
          pooled.apiKeys.length === 2 && pooled.apiKeys[1] === 'gm_live_secondkey222');
        check('34.2 apiKey sincronizada com a primeira do pool',
          pooled.apiKey === 'gm_live_firstkey111');
        check('34.3 pool preserva demais campos',
          pooled.name === 'Pool Custom'
          && pooled.chatApi === 'https://example.invalid/v1/chat/completions'
          && pooled.models.join(',') === 'modelo-a');

        const providerConfig = loadCustomProviders().find(item => item.id === saved.id);
        check('34.4 pool persistido recarrega as duas chaves',
          providerConfig !== undefined && providerConfig.apiKeys.length === 2);
        if (providerConfig) {
          let calls = 0;
          let failStatus = 401;
          const authorizations: string[] = [];
          globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
            calls += 1;
            const headers = (init?.headers ?? {}) as Record<string, string>;
            authorizations.push(headers['Authorization'] ?? '');
            if (calls % 2 === 1) {
              return new Response('{"error":{"message":"nope"}}', {
                status: failStatus,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response(JSON.stringify({
              choices: [{ message: { content: 'ok do pool' } }],
              usage: { prompt_tokens: 1, completion_tokens: 1 },
            }), { status: 200, headers: { 'content-type': 'application/json' } });
          }) as typeof fetch;
          const messages: ChatMessage[] = [{ role: 'user', content: 'oi', timestamp: 1 }];
          const rotated401 = await sendToCustomProvider(messages, 'modelo-a', 64, undefined, 0.2, undefined, providerConfig);
          check('34.5 rotaciona para a proxima chave apos 401',
            rotated401.text === 'ok do pool'
            && calls === 2
            && authorizations[1]?.includes('gm_live_secondkey222') === true);
          failStatus = 429;
          const rotated429 = await sendToCustomProvider(messages, 'modelo-a', 64, undefined, 0.2, undefined, providerConfig);
          check('34.6 rotaciona para a proxima chave apos 429',
            rotated429.text === 'ok do pool' && calls === 4);
        }
      } finally {
        globalThis.fetch = originalFetch;
        if (previousProvidersFile === undefined) delete process.env['VAKTOR_PROVIDERS_FILE'];
        else process.env['VAKTOR_PROVIDERS_FILE'] = previousProvidersFile;
      }
    }

    // 35. pool grande: 101 chaves gm_live_ em custom:p2 salvam e persistem
    {
      const previousProvidersFile = process.env['VAKTOR_PROVIDERS_FILE'];
      process.env['VAKTOR_PROVIDERS_FILE'] = join(root, 'providers-pool101-test.json');
      try {
        const saved = saveCustomProvider(
          {
            name: 'P2',
            baseUrl: 'https://example.invalid/v1',
            type: 'openai',
            apiKey: 'gm_live_seedkey000',
            chatApi: 'https://example.invalid/v1/chat/completions',
          },
          { baseUrl: 'https://example.invalid/v1', models: ['modelo-a'] },
        );
        const keys101 = Array.from({ length: 101 }, (_item, index) =>
          `gm_live_key${String(index).padStart(4, '0')}abcdef`);
        const pooled101 = updateCustomProviderPool(saved.id, keys101);
        check('35.1 pool com 101 chaves gm_live_ e aceito',
          pooled101.apiKeys.length === 101 && pooled101.apiKey === keys101[0]);
        const stored101 = loadCustomProviders().find(item => item.id === saved.id);
        check('35.2 pool de 101 chaves persiste no providers.json',
          stored101 !== undefined
          && stored101.apiKeys.length === 101
          && stored101.apiKey === keys101[0]
          && stored101.name === 'P2');
        const externalId = stored101?.externalId;
        check('35.3 provedor resolvido tambem pelo id externo numerico',
          externalId !== undefined
          && updateCustomProviderPool(String(externalId), keys101).apiKeys.length === 101);
      } finally {
        if (previousProvidersFile === undefined) delete process.env['VAKTOR_PROVIDERS_FILE'];
        else process.env['VAKTOR_PROVIDERS_FILE'] = previousProvidersFile;
      }
    }

    // 36. rotacao real com cooldown, retry 200-length e teste de pool sem vazar chaves
    {
      const previousProvidersFile = process.env['VAKTOR_PROVIDERS_FILE'];
      process.env['VAKTOR_PROVIDERS_FILE'] = join(root, 'providers-rotation-test.json');
      const originalFetch = globalThis.fetch;
      try {
        const saved = saveCustomProvider(
          {
            name: 'Rotacao',
            baseUrl: 'https://example.invalid/v1',
            type: 'openai',
            apiKey: 'gm_live_rotkey001',
            chatApi: 'https://example.invalid/v1/chat/completions',
          },
          { baseUrl: 'https://example.invalid/v1', models: ['modelo-a'] },
        );
        updateCustomProviderPool(saved.id, [
          'gm_live_rotkey001',
          'gm_live_rotkey002',
          'gm_live_rotkey003',
        ]);
        const cfg = loadCustomProviders().find(item => item.id === saved.id);
        const messages: ChatMessage[] = [{ role: 'user', content: 'oi', timestamp: 1 }];
        const authOf = (init?: RequestInit): string => {
          const headers = (init?.headers ?? {}) as Record<string, string>;
          return headers['Authorization'] ?? '';
        };
        if (cfg) {
          const auths: string[] = [];
          globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
            const auth = authOf(init);
            auths.push(auth);
            if (auth.includes('rotkey001')) {
              return new Response('{"error":{"message":"bad key"}}', { status: 401, headers: { 'content-type': 'application/json' } });
            }
            if (auth.includes('rotkey002')) {
              return new Response('{"error":{"message":"slow down"}}', { status: 429, headers: { 'content-type': 'application/json' } });
            }
            return new Response(JSON.stringify({
              choices: [{ message: { content: 'ok rotacao' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 1, completion_tokens: 1 },
            }), { status: 200, headers: { 'content-type': 'application/json' } });
          }) as typeof fetch;
          const first = await sendToCustomProvider(messages, 'modelo-a', 64, undefined, 0.2, undefined, cfg);
          check('36.1 rotaciona 401 depois 429 ate 200 em pool de 3 chaves',
            first.text === 'ok rotacao' && auths.length === 3);
          const second = await sendToCustomProvider(messages, 'modelo-a', 64, undefined, 0.2, undefined, cfg);
          check('36.2 cooldown pula as chaves falhadas na requisicao seguinte',
            second.text === 'ok rotacao' && auths.length === 4 && auths[3]?.includes('rotkey003') === true);
          clearCustomProviderPoolCooldowns(saved.id);
          const third = await sendToCustomProvider(messages, 'modelo-a', 64, undefined, 0.2, undefined, cfg);
          check('36.3 limpar o cooldown volta a comecar pela primeira chave',
            third.text === 'ok rotacao' && auths.length === 7 && auths[4]?.includes('rotkey001') === true);
          clearCustomProviderPoolCooldowns(saved.id);
          globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
            const auth = authOf(init);
            if (auth.includes('rotkey001')) {
              return new Response(JSON.stringify({
                choices: [{ message: { content: null }, finish_reason: 'length' }],
                usage: { prompt_tokens: 1, completion_tokens: 1 },
              }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (auth.includes('rotkey002')) {
              return new Response('{"error":{"message":"slow down"}}', { status: 429, headers: { 'content-type': 'application/json' } });
            }
            return new Response(JSON.stringify({
              choices: [{ message: { content: 'ok length' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 1, completion_tokens: 1 },
            }), { status: 200, headers: { 'content-type': 'application/json' } });
          }) as typeof fetch;
          const afterLength = await sendToCustomProvider(messages, 'modelo-a', 64, undefined, 0.2, undefined, cfg);
          check('36.4 200 sem content com finish_reason length tenta a proxima chave',
            afterLength.text === 'ok length');
        }
        globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
          const auth = authOf(init);
          if (auth.includes('poolgood')) {
            return new Response('{"data":[]}', { status: 200, headers: { 'content-type': 'application/json' } });
          }
          if (auth.includes('poolbad401')) {
            return new Response('{"error":{"message":"bad"}}', { status: 401, headers: { 'content-type': 'application/json' } });
          }
          if (auth.includes('poolbad429')) {
            return new Response('{"error":{"message":"slow"}}', { status: 429, headers: { 'content-type': 'application/json' } });
          }
          throw new TypeError('network down');
        }) as typeof fetch;
        const testKeys = ['gm_live_poolgood001', 'gm_live_poolbad401', 'gm_live_poolgood002', 'gm_live_poolbad429', 'gm_live_poolneterr'];
        const testResult = await testCustomProviderPoolKeys('https://example.invalid/v1', testKeys);
        check('36.5 teste de pool separa validas de invalidas (401/429/rede)',
          testResult.validIndexes.join(',') === '0,2'
          && testResult.invalid.map(item => item.status).join(',') === '401,429,0');
        check('36.6 resultado do teste nao expoe nenhuma chave',
          !testKeys.some(key => JSON.stringify(testResult).includes(key)));

        let capturedChatBody = '';
        let chatRequests = 0;
        let modelsRequests = 0;
        globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
          const url = String(input);
          const auth = authOf(init);
          if (url.endsWith('/models')) {
            modelsRequests += 1;
            return new Response('{"data":[]}', { status: 200, headers: { 'content-type': 'application/json' } });
          }
          chatRequests += 1;
          capturedChatBody = String(init?.body ?? '');
          if (auth.includes('creditok')) {
            return new Response('{"choices":[{"message":{"content":"ok"}}]}', { status: 200, headers: { 'content-type': 'application/json' } });
          }
          if (auth.includes('nocredit')) {
            return new Response('{"error":{"message":"insufficient credits"}}', { status: 402, headers: { 'content-type': 'application/json' } });
          }
          if (auth.includes('bad401')) {
            return new Response('{"error":{"message":"bad"}}', { status: 401, headers: { 'content-type': 'application/json' } });
          }
          throw new TypeError('network down');
        }) as typeof fetch;
        const creditKeys = ['gm_live_creditok001', 'gm_live_nocredit001', 'gm_live_bad401001', 'gm_live_creditneterr'];
        const creditResult = await testCustomProviderPoolKeys('https://example.invalid/v1', creditKeys, {
          model: 'modelo-pago',
          chatUrl: 'https://example.invalid/v1/chat/completions',
        });
        check('36.7 teste com modelo pago detecta sem credito (402) e auth invalida',
          creditResult.validIndexes.join(',') === '0'
          && creditResult.invalid.map(item => `${item.index}:${item.status}`).join(',') === '1:402,2:401,3:0');
        check('36.8 teste de credito usa chat minimo (1 token) e nao consulta /models',
          chatRequests === 4
          && modelsRequests === 0
          && capturedChatBody.includes('"model":"modelo-pago"')
          && capturedChatBody.includes('"max_tokens":1')
          && !creditKeys.some(key => JSON.stringify(creditResult).includes(key)));
      } finally {
        globalThis.fetch = originalFetch;
        if (previousProvidersFile === undefined) delete process.env['VAKTOR_PROVIDERS_FILE'];
        else process.env['VAKTOR_PROVIDERS_FILE'] = previousProvidersFile;
      }
    }

    // 37. payload enxuto: casual sem catalogo/max_tokens alto; 402 reduz antes do cooldown
    {
      let capturedMaxTokens: number | undefined;
      let capturedSystem = '';
      const casualComplete = async (messages: ChatMessage[], opts?: CompleteOptions): Promise<RouterResponse> => {
        capturedMaxTokens = opts?.maxTokens;
        capturedSystem = messages
          .filter(message => message.role === 'system')
          .map(message => message.content)
          .join('\n');
        return response('Olá!');
      };
      const casualResult = await runAgent('Olá', [], casualComplete, baseOptions(root, () => undefined));
      check('37.1 saudacao casual sai com max_tokens enxuto (256)', capturedMaxTokens === 256);
      check('37.2 saudacao casual usa prompt minimo sem catalogo de tools',
        capturedSystem.length < 900 && !capturedSystem.includes('### read_file'));
      check('37.3 saudacao casual responde sem executar tools', casualResult.tools.length === 0);

      let questionMaxTokens: number | undefined;
      let questionSystem = '';
      const questionComplete = async (messages: ChatMessage[], opts?: CompleteOptions): Promise<RouterResponse> => {
        questionMaxTokens = opts?.maxTokens;
        questionSystem = messages
          .filter(message => message.role === 'system')
          .map(message => message.content)
          .join('\n');
        return response('Hoje é ' + new Date().toLocaleDateString('pt-BR') + '.');
      };
      const questionResult = await runAgent('Que dia é hoje', [], questionComplete, baseOptions(root, () => undefined));
      check('37.7 pergunta casual curta tambem usa payload minimo com data atual',
        questionMaxTokens === 256
        && questionSystem.length < 900
        && questionSystem.includes('Data atual:')
        && questionResult.text.startsWith('Hoje é'));

      let codeMaxTokens: number | undefined;
      let codeSystem = '';
      const codeComplete = async (messages: ChatMessage[], opts?: CompleteOptions): Promise<RouterResponse> => {
        codeMaxTokens = opts?.maxTokens;
        codeSystem = messages
          .filter(message => message.role === 'system')
          .map(message => message.content)
          .join('\n');
        return response('ok');
      };
      await runAgent('leia o arquivo a.txt', [], codeComplete, baseOptions(root, () => undefined));
      check('37.8 pedido de codigo mantem prompt completo com catalogo de tools',
        codeMaxTokens === undefined && codeSystem.includes('### read_file'));

      const previousProvidersFile = process.env['VAKTOR_PROVIDERS_FILE'];
      process.env['VAKTOR_PROVIDERS_FILE'] = join(root, 'providers-lean-test.json');
      const originalFetch = globalThis.fetch;
      try {
        const saved = saveCustomProvider(
          {
            name: 'Lean',
            baseUrl: 'https://example.invalid/v1',
            type: 'openai',
            apiKey: 'gm_live_leankey001',
            chatApi: 'https://example.invalid/v1/chat/completions',
          },
          { baseUrl: 'https://example.invalid/v1', models: ['modelo-a'] },
        );
        const cfg = loadCustomProviders().find(item => item.id === saved.id);
        const seenMaxTokens: number[] = [];
        const messages: ChatMessage[] = [{ role: 'user', content: 'Olá', timestamp: 1 }];
        globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          seenMaxTokens.push(Number(body['max_tokens']));
          if (Number(body['max_tokens']) > 512) {
            return new Response('{"error":{"message":"insufficient balance"}}', {
              status: 402,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({
            choices: [{ message: { content: 'ok enxuto' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }) as typeof fetch;
        if (cfg) {
          const reduced = await sendToCustomProvider(messages, 'modelo-a', 4096, undefined, 0.2, undefined, cfg);
          check('37.4 HTTP 402 reduz max_tokens (4096->2048->1024->512) antes de desistir',
            reduced.text === 'ok enxuto' && seenMaxTokens.join(',') === '4096,2048,1024,512');
          const callsBefore = seenMaxTokens.length;
          const again = await sendToCustomProvider(messages, 'modelo-a', 512, undefined, 0.2, undefined, cfg);
          check('37.5 sucesso pos-reducao nao deixa a chave em cooldown',
            again.text === 'ok enxuto' && seenMaxTokens.length === callsBefore + 1);
        }
        const gmSaved = saveCustomProvider(
          {
            name: 'GenMagicLean',
            baseUrl: 'https://genmagic.co/api/v1',
            type: 'openai',
            apiKey: 'gm_live_gmcapkey01',
            chatApi: 'https://genmagic.co/api/v1/chat/completions',
          },
          { baseUrl: 'https://genmagic.co/api/v1', models: ['modelo-a'] },
        );
        const gmCfg = loadCustomProviders().find(item => item.id === gmSaved.id);
        seenMaxTokens.length = 0;
        globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          seenMaxTokens.push(Number(body['max_tokens']));
          return new Response(JSON.stringify({
            choices: [{ message: { content: 'ok gm' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }) as typeof fetch;
        if (gmCfg) {
          const gmResponse = await sendToCustomProvider(messages, 'modelo-a', 4096, undefined, 0.2, undefined, gmCfg);
          check('37.6 GenMagic limita max_tokens inicial a 2048',
            gmResponse.text === 'ok gm' && seenMaxTokens[0] === 2048);
        }
      } finally {
        globalThis.fetch = originalFetch;
        if (previousProvidersFile === undefined) delete process.env['VAKTOR_PROVIDERS_FILE'];
        else process.env['VAKTOR_PROVIDERS_FILE'] = previousProvidersFile;
      }
    }

    // 38. pool grande: varredura limitada e reducao de max_tokens compartilhada
    {
      const previousProvidersFile = process.env['VAKTOR_PROVIDERS_FILE'];
      process.env['VAKTOR_PROVIDERS_FILE'] = join(root, 'providers-sweep-test.json');
      const originalFetch = globalThis.fetch;
      try {
        const saved = saveCustomProvider(
          {
            name: 'Sweep',
            baseUrl: 'https://example.invalid/v1',
            type: 'openai',
            apiKey: 'gm_live_sweep001',
            chatApi: 'https://example.invalid/v1/chat/completions',
          },
          { baseUrl: 'https://example.invalid/v1', models: ['modelo-a'] },
        );
        const keys = Array.from(
          { length: 20 },
          (_, index) => `gm_live_sweep${String(index + 1).padStart(3, '0')}`,
        );
        updateCustomProviderPool(saved.id, keys);
        const cfg = loadCustomProviders().find(item => item.id === saved.id);
        const messages: ChatMessage[] = [{ role: 'user', content: 'oi', timestamp: 1 }];
        const authOf = (init?: RequestInit): string => {
          const headers = (init?.headers ?? {}) as Record<string, string>;
          return headers['Authorization'] ?? '';
        };
        if (cfg) {
          const seen: Array<{ key: string; maxTokens: number }> = [];
          globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
            const auth = authOf(init);
            const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
            seen.push({ key: auth.slice(-3), maxTokens: Number(body['max_tokens']) });
            return new Response('{"error":{"message":"insufficient balance"}}', {
              status: 402,
              headers: { 'content-type': 'application/json' },
            });
          }) as typeof fetch;
          let sweepError = '';
          try {
            await sendToCustomProvider(messages, 'modelo-a', 1024, undefined, 0.2, undefined, cfg);
          } catch (error) {
            sweepError = error instanceof Error ? error.message : String(error);
          }
          check('38.1 pool grande limita varredura a 8 chaves e informa o total',
            seen.length === 9
            && sweepError.includes('HTTP 402')
            && sweepError.includes('8 de 20 chaves testadas'));
          check('38.2 reducao de max_tokens vale para as chaves seguintes',
            seen[0]?.maxTokens === 1024
            && seen[1]?.maxTokens === 512
            && seen.slice(2).every(item => item.maxTokens === 512));

          const secondSeen: string[] = [];
          globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
            secondSeen.push(authOf(init).slice(-3));
            return new Response('{"error":{"message":"insufficient balance"}}', {
              status: 402,
              headers: { 'content-type': 'application/json' },
            });
          }) as typeof fetch;
          let secondError = '';
          try {
            await sendToCustomProvider(messages, 'modelo-a', 1024, undefined, 0.2, undefined, cfg);
          } catch (error) {
            secondError = error instanceof Error ? error.message : String(error);
          }
          check('38.3 chamada seguinte continua pelas chaves ainda nao testadas',
            secondSeen.length === 9
            && secondSeen[0] === '009'
            && secondSeen[1] === '009'
            && secondError.includes('8 de 20 chaves testadas'));
          check('38.4 erro final do pool preserva o motivo do provedor',
            secondError.includes('insufficient balance'));
        }
      } finally {
        globalThis.fetch = originalFetch;
        if (previousProvidersFile === undefined) delete process.env['VAKTOR_PROVIDERS_FILE'];
        else process.env['VAKTOR_PROVIDERS_FILE'] = previousProvidersFile;
      }
    }

    // 39. promessa vazia e contexto de continuacao curta
    {
      writeFileSync(join(root, 'index.html'), '<html></html>\n', 'utf8');
      const promise = 'Vou verificar o estado atual do arquivo e depois adicionar o botão.';
      let calls = 0;
      const seenSystem: string[] = [];
      const complete = async (messages: ChatMessage[]): Promise<RouterResponse> => {
        calls += 1;
        seenSystem.push(messages[1]?.content ?? '');
        return response(promise);
      };
      const emptyResult = await runAgent(
        'Adicione o botão',
        [
          { role: 'user', content: 'crie index.html', timestamp: Date.now() },
          { role: 'assistant', content: 'criado: index.html', timestamp: Date.now() },
        ],
        complete,
        baseOptions(root, () => undefined, { codeMode: true }),
      );
      check('39.1 promessa sem tool nao encerra como sucesso', calls === 3 && !emptyResult.ok
        && Boolean(emptyResult.error?.includes('parou sem executar ferramenta')));
      check('39.2 continuacao anexa caminho do arquivo alvo',
        seenSystem.every(text => text.includes('index.html'))
        && seenSystem.slice(1).every(text => text.includes('read_file')));

      let executed = 0;
      const completeWithTool = async (messages: ChatMessage[]): Promise<RouterResponse> => {
        executed += 1;
        if (executed === 1) return response(promise);
        if (executed >= 3) return response('Arquivo lido e conferido.');
        const hasTarget = (messages[1]?.content ?? '').includes('index.html');
        return response(hasTarget
          ? dsmlToolCall('read_file', { path: 'index.html' })
          : 'erro: alvo ausente');
      };
      const executedResult = await runAgent(
        'Adicione o botão',
        [{ role: 'assistant', content: 'criado: index.html', timestamp: Date.now() }],
        completeWithTool,
        baseOptions(root, () => undefined, { codeMode: true, maxIterations: 4 }),
      );
      check('39.3 apos nudge executa leitura real do alvo', executedResult.ok
        && executedResult.tools.some(trace => trace.name === 'read_file' && trace.ok));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  if (failures > 0) {
    console.error(`\n${failures} verificação(ões) falharam.`);
    process.exitCode = 1;
  } else {
    console.log('\nAgent smoke OK.');
  }
}

void main();
