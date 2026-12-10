// Smoke do contexto de projeto.
// Executar: npx tsx src/context/smoke.ts
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildRepoMap,
  invalidateRepoMap,
  renderRepoMap,
  selectContext,
} from './index.js';
import { RUNTIME_MARKER, buildRuntimeBlock, withRuntimeContext } from './runtime.js';
import {
  splitContextWindow,
  trimMessagesToBudget,
} from './budget.js';
import {
  assessContextUsage,
  collectExplicitUserFacts,
  compactContext,
  isContextLengthExceeded,
  pruneOldToolOutputs,
} from './compactor.js';
import type { ChatMessage } from '../types/index.js';

let failures = 0;

function check(label: string, condition: boolean): void {
  if (condition) {
    console.log(`OK   ${label}`);
  } else {
    failures++;
    console.error(`FALHOU ${label}`);
  }
}

const root = mkdtempSync(join(tmpdir(), 'vaktor-context-'));

try {
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"name":"demo"}\n', 'utf8');
  writeFileSync(join(root, '.env'), 'SECRET=1\n', 'utf8');
  writeFileSync(join(root, 'src', 'a.ts'), [
    'export function Foo() { return 1; }',
    'export const bar = 2;',
    'export interface Baz { x: number }',
  ].join('\n'), 'utf8');
  writeFileSync(join(root, 'src', 'b.tsx'), 'export default function App() { return null; }\n', 'utf8');
  writeFileSync(join(root, 'node_modules', 'ignored.ts'), 'export const nope = 1;\n', 'utf8');

  invalidateRepoMap();
  const files = buildRepoMap(root);
  const paths = files.map(file => file.path);

  check('inclui src/a.ts', paths.includes('src/a.ts'));
  check('inclui src/b.tsx', paths.includes('src/b.tsx'));
  check('ignora node_modules', !paths.some(path => path.startsWith('node_modules/')));
  check('ignora .env', !paths.includes('.env'));

  const a = files.find(file => file.path === 'src/a.ts');
  check('extrai exports', Boolean(a && a.exports.includes('Foo') && a.exports.includes('bar') && a.exports.includes('Baz')));

  const rendered = renderRepoMap(files, 80);
  check('render respeita maxChars', rendered.length <= 90);
  check('render contém caminho', rendered.includes('src/a.ts'));

  const selected = selectContext('preciso mexer no Foo', files, 200);
  check('selectContext prioriza a.ts', selected.includes('src/a.ts'));

  const cached = buildRepoMap(root);
  check('cache devolve cópia', cached !== files && cached.length === files.length);

  // ── Bloco de runtime (data/hora no system prompt) ──────────────────────
  const fixed = new Date(2026, 9, 27, 23, 9, 0);
  const block = buildRuntimeBlock(fixed);
  check('runtime começa com o marcador', block.startsWith(RUNTIME_MARKER));
  check('runtime traz o ano atual', block.includes('2026'));
  check('runtime traz o dia do mês', block.includes('27'));
  check('runtime traz o fuso', /UTC[+-]\d{2}:\d{2}/.test(block));
  check('runtime manda não negar acesso à data', block.includes('Nunca diga que não tem acesso'));

  const customWorkdir = 'C:\\Projetos\\resume-ai';
  check(
    'runtime usa o workdir informado',
    buildRuntimeBlock(fixed, customWorkdir).includes(customWorkdir),
  );

  const history: Array<{ role: string; content: string; timestamp: number }> = [
    { role: 'user', content: 'que dia é hoje?', timestamp: fixed.getTime() },
  ];
  const withRuntime = withRuntimeContext(history, fixed, customWorkdir);
  check('runtime entra como system', withRuntime[0]?.role === 'system');
  check('runtime repassa o workdir ao bloco', withRuntime[0]?.content.includes(customWorkdir) === true);
  check('runtime não mexe no histórico original', history.length === 1);
  check('runtime preserva a mensagem do usuário', withRuntime[1]?.content === 'que dia é hoje?');

  const twice = withRuntimeContext(withRuntime, fixed);
  check(
    'runtime não duplica o próprio bloco',
    twice.filter(message => message.content.startsWith(RUNTIME_MARKER)).length === 1,
  );

  // ── Orçamento 40/60 do chat ────────────────────────────────────────────
  const budgetMessages: ChatMessage[] = [
    { role: 'system', content: 'regras do projeto', timestamp: 1 },
    { role: 'user', content: 'a'.repeat(1200), timestamp: 2 },
    { role: 'assistant', content: 'b'.repeat(1200), timestamp: 3 },
    { role: 'user', content: 'c'.repeat(1200), timestamp: 4 },
    { role: 'assistant', content: 'd'.repeat(1200), timestamp: 5 },
  ];
  const split = splitContextWindow(budgetMessages, 1000);
  check('orçamento reserva 40% para a sessão', split.sessionBudgetTokens === 400);
  check('orçamento reserva 60% para a execução ativa', split.activeBudgetTokens === 600);
  check('execução ativa fica no fim da conversa', split.active.length === 2);
  check('sessão antiga excede o próprio limite', split.sessionTokens > split.sessionBudgetTokens);

  const trimmed = trimMessagesToBudget(budgetMessages.slice(1), 600);
  check('trim mantém as mensagens mais recentes', trimmed.length === 2
    && trimmed[1]?.content === 'd'.repeat(1200));

  const huge = trimMessagesToBudget([
    { role: 'user', content: 'x'.repeat(4000), timestamp: 1 },
  ], 100);
  check('mensagem única gigante é truncada', huge[0]?.content.includes('[...] (truncado)') === true);
  check('mensagem truncada não fica vazia', (huge[0]?.content.length ?? 0) > 200);

  // ── Compactador automático por modelo ──────────────────────────────────
  const recent: ChatMessage[] = Array.from({ length: 12 }, (_item, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: index === 11 ? 'continue a tarefa em src/a.ts' : `turno recente ${index}`,
    timestamp: 20 + index,
  }));
  const compactMessages: ChatMessage[] = [
    { role: 'system', content: 'regras do sistema', timestamp: 1 },
    { role: 'user', content: 'Correção: o arquivo correto é src/a.ts; nunca use src/old.ts.', timestamp: 2 },
    { role: 'assistant', content: 'vou inspecionar src/a.ts e rodar os testes', timestamp: 3 },
    {
      role: 'user',
      content: `## TOOL RESULT (read_file)\ntarget: src/a.ts\noutput:\n${'x'.repeat(8000)}\nerror: falhou ao ler src/a.ts`,
      timestamp: 4,
    },
    ...recent,
  ];
  const usage = assessContextUsage({
    messages: compactMessages,
    windowTokens: 1000,
    reservedOutputTokens: 100,
  });
  check('compactor estima ocupação sobre a janela total',
    usage.thresholdTokens === 820 && usage.tokens > usage.thresholdTokens && usage.overThreshold);

  const pruned = pruneOldToolOutputs(compactMessages, 3);
  check('camada 2 poda saída antiga com ferramenta e alvo', pruned.pruned >= 1
    && pruned.messages.some(message => message.content.includes('Saída anterior de read_file (src/a.ts) omitida'))
    && pruned.messages[pruned.messages.length - 1]?.content === 'continue a tarefa em src/a.ts');

  const belowPruneThreshold = compactContext([
    { role: 'system', content: 'regras', timestamp: 1 },
    { role: 'user', content: 'pedido antigo', timestamp: 2 },
    { role: 'user', content: `## TOOL RESULT (read_file)\ntarget: src/large.cs\n${'x'.repeat(8000)}`, timestamp: 3 },
    { role: 'user', content: 'pedido atual', timestamp: 4 },
  ], { windowTokens: 20_000, reservedOutputTokens: 1000 });
  check('não poda nem resume abaixo de 65%',
    belowPruneThreshold.before.percent < 65
    && !belowPruneThreshold.compacted
    && belowPruneThreshold.messages[2]?.content.includes('x'.repeat(100)) === true);

  const compacted = compactContext(compactMessages, {
    windowTokens: 1000,
    reservedOutputTokens: 100,
    forceSummary: true,
    summaryText: '## Resumo estruturado\n- Objetivo: corrigir src/a.ts',
  });
  check('camada 2 resume preservando sistema e recentes',
    compacted.summarized
    && compacted.messages[0]?.content === 'regras do sistema'
    && compacted.messages.some(message => message.content.includes('Contexto compactado automaticamente'))
    && compacted.messages[compacted.messages.length - 1]?.content === 'continue a tarefa em src/a.ts'
    && compacted.after.tokens < compacted.before.tokens);
  check('compactação preserva literalmente correções do usuário',
    compacted.messages.some(message => message.content.includes('Correção: o arquivo correto é src/a.ts; nunca use src/old.ts.')));

  const pinnedFacts = '## Fatos e correções explícitas do usuário\n- Nome correto: MRRbr.exe. Nunca use OldGame.exe.';
  const compactedWithPinnedFacts = compactContext([
    { role: 'system', content: 'regras do sistema', timestamp: 1 },
    { role: 'system', content: pinnedFacts, timestamp: 2 },
    ...compactMessages.slice(1),
  ], {
    windowTokens: 1000,
    reservedOutputTokens: 100,
    forceSummary: true,
    summaryText: 'Objetivo recente preservado.',
  });
  check('compactação mantém intactos fatos fixados antes do resumo',
    compactedWithPinnedFacts.messages.some(message => message.content === pinnedFacts));
  const explicitFacts = collectExplicitUserFacts([
    { role: 'user', content: 'O arquivo correto é game.exe. Nunca assuma OldGame.exe. Use sempre o nome confirmado.' },
  ]);
  check('memória fixa retém nomes e correções confirmados',
    explicitFacts.some(fact => fact.includes('game.exe'))
    && explicitFacts.some(fact => fact.includes('OldGame.exe'))
    && explicitFacts.some(fact => fact.includes('nome confirmado')));

  const recentToolMessages: ChatMessage[] = [
    { role: 'system', content: 'regras', timestamp: 1 },
    { role: 'user', content: 'pedido 1', timestamp: 2 },
    { role: 'user', content: `## TOOL RESULT (read_file)\ntarget: a.cs\n${'a'.repeat(5000)}`, timestamp: 3 },
    { role: 'assistant', content: 'turno 1', timestamp: 3 },
    { role: 'user', content: 'pedido 2', timestamp: 4 },
    { role: 'user', content: `## TOOL RESULT (read_file)\ntarget: b.cs\n${'b'.repeat(5000)}`, timestamp: 5 },
    { role: 'assistant', content: 'turno 2', timestamp: 5 },
    { role: 'user', content: 'pedido 3', timestamp: 6 },
    { role: 'user', content: `## TOOL RESULT (read_file)\ntarget: c.cs\n${'c'.repeat(5000)}`, timestamp: 7 },
    { role: 'assistant', content: 'turno 3', timestamp: 7 },
    { role: 'user', content: 'pedido 4', timestamp: 8 },
    { role: 'user', content: `## TOOL RESULT (read_file)\ntarget: d.cs\n${'d'.repeat(5000)}`, timestamp: 9 },
    { role: 'assistant', content: 'turno 4', timestamp: 9 },
    { role: 'user', content: `## TOOL RESULT (read_file)\ntarget: latest.cs\n${'y'.repeat(5000)}\nerror: recente`, timestamp: 10 },
    { role: 'assistant', content: 'quase lá', timestamp: 11 },
    { role: 'user', content: 'pedido atual', timestamp: 12 },
  ];
  const recentPruned = pruneOldToolOutputs(recentToolMessages, 3);
  check('poda mantém intactas saídas dos três turnos mais recentes',
    recentPruned.messages.some(message => message.content.includes('y'.repeat(100)))
    && recentPruned.messages.some(message => message.content.includes('Saída anterior de read_file (a.cs) omitida'))
    && recentPruned.messages.some(message => message.content.includes('Saída anterior de read_file (b.cs) omitida'))
    && !recentPruned.messages.some(message => message.content.includes('Saída anterior de read_file (c.cs) omitida'))
    && !recentPruned.messages.some(message => message.content.includes('Saída anterior de read_file (d.cs) omitida'))
    && !recentPruned.messages.some(message => message.content.includes('Saída anterior de read_file (latest.cs) omitida')));

  check('detecta erro de limite de contexto',
    isContextLengthExceeded(Object.assign(new Error('context length exceeded'), { status: 400 }))
    && isContextLengthExceeded(Object.assign(new Error('payload too large'), { status: 413 }))
    && !isContextLengthExceeded(new Error('invalid request')));
} finally {
  rmSync(root, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`\n${failures} verificação(ões) falharam.`);
  process.exitCode = 1;
} else {
  console.log('\nContext smoke OK.');
}
