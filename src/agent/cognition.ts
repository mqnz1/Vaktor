import type { ChatMessage, CognitiveMode } from '../types/index.js';
import type {
  CognitivePlan,
  CognitiveRoute,
  CriticResult,
  WorkingMemory,
} from './cognition-types.js';
import { formatMemoryForDisplay, formatPlanForDisplay } from './cognition-format.js';
import type { ToolTrace } from './types.js';

const DEEP_PATTERNS = [
  /\b(?:refator|debug|corrij|implement|arquitet|seguran|vulnerab|exploit|pentest|engenharia reversa|revers|bin[aá]ri|firmware|apk|malware|rede|socket|porta|shell|script|typescript|javascript|python|rust|golang|npm|pnpm|yarn|build|teste|erro|bug|api|endpoint|database|sql|git|commit|deploy|docker|kubernetes|regex|performance|otimiz|analis|diagn[oó]stic|site|aplicativo|m[oó]dulo|componente|servidor|cliente|frontend|backend|electron|react|node|sqlite|json|yaml|xml|http|https|tcp|udp|dns|proxy|vpn|criptograf|hash|token|auth|login|permiss)/i,
  /\b(?:crie|construa|desenvolva|monte|gere|escreva)\b.{0,40}\b(?:projeto|sistema|ferramenta|site|app|aplicativo|script|m[oó]dulo|componente|servidor|cli)\b/i,
  /\b(?:leia|analise|inspecione|investigue|compare|extraia)\b.{0,40}\b(?:c[oó]digo|bin[aá]rio|apk|firmware|rede|logs?|configura[cç][aã]o|arquitetura)\b/i,
  /(?:^|\s)(?:\/ship|\/ultrareview|\/loop|\/brain)(?:\s|$)/i,
  /\b(?:refactor|debug|fix|implement|architect|security|vulnerab|exploit|pentest|reverse|binary|firmware|network|script|build|test|error|bug|endpoint|database|deploy|docker|review|optimize|analyze|diagnos)/i,
];

const FAST_PATTERNS = [
  /^(?:oi|ol[aá]|bom dia|boa tarde|boa noite|tudo bem|obrigad[oa]|valeu|ok|certo|sim|n[aã]o)[!.?]*$/i,
  /^(?:qual|quem|quando|onde|por que|como)\b.{0,120}\?$/i,
];

const DEFAULT_VERIFICATION = [
  'Comandos reais de verificação retornam sucesso.',
  'A resposta final cobre a tarefa sem inventar fatos.',
];

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function textList(value: unknown, limit: number, maxChars: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const normalized = text(item).replace(/\s+/g, ' ').slice(0, maxChars);
    if (normalized && !out.includes(normalized)) out.push(normalized);
    if (out.length >= limit) break;
  }
  return out;
}

function extractJsonObject(value: string): string | undefined {
  const start = value.indexOf('{');
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < value.length; index++) {
    const char = value[index]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{') {
      depth++;
      continue;
    }
    if (char === '}') {
      depth--;
      if (depth === 0) return value.slice(start, index + 1);
    }
  }
  return undefined;
}

function parseJson(value: string): Record<string, unknown> | undefined {
  const json = extractJsonObject(value);
  if (!json) return undefined;
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function pushUnique(target: string[], value: string, limit: number): void {
  if (!value || target.includes(value)) return;
  target.push(value);
  if (target.length > limit) target.shift();
}

function traceTarget(trace: Pick<ToolTrace, 'args'>): string {
  for (const key of ['path', 'query', 'pattern', 'command', 'label', 'url', 'name']) {
    const value = trace.args[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim().replace(/\s+/g, ' ').slice(0, 100);
    }
  }
  return '';
}

function describeTrace(trace: Pick<ToolTrace, 'name' | 'args' | 'ok'>): string {
  const target = traceTarget(trace);
  return `${trace.name}${target ? `(${target})` : ''} · ${trace.ok ? 'ok' : 'falhou'}`;
}

function usefulLine(output: string): string {
  const lines = output
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  const line = lines.find(candidate =>
    !candidate.startsWith('## TOOL RESULT')
    && !candidate.startsWith('{')
    && !candidate.startsWith('[')
    && !candidate.startsWith('<'))
    ?? lines[0]
    ?? '';
  return line.replace(/\s+/g, ' ').slice(0, 200);
}

function deriveFact(trace: Pick<ToolTrace, 'name' | 'args' | 'ok'>, output: string): string {
  if (!trace.ok) {
    const failure = usefulLine(output);
    return failure
      ? `${trace.name} falhou: ${failure}`
      : `${trace.name} falhou`;
  }
  const target = traceTarget(trace);
  if (trace.name === 'write_file' || trace.name === 'edit_file'
    || trace.name === 'apply_patch' || trace.name === 'delete_file') {
    return `${trace.name} alterou ${target || 'o workspace'}`;
  }
  if (trace.name === 'read_file') {
    const line = usefulLine(output);
    return line ? `lido ${target || 'arquivo'}: ${line}` : `lido ${target || 'arquivo'}`;
  }
  if (trace.name === 'list_dir' || trace.name === 'list_files') {
    const count = output.split(/\r?\n/).filter(line => line.trim()).length;
    return `listado ${target || 'diretório'} (${count} entradas)`;
  }
  if (trace.name === 'search' || trace.name === 'search_code' || trace.name === 'web_search') {
    const line = usefulLine(output);
    return line ? `busca ${target || ''}: ${line}` : `busca ${target || 'executada'}`;
  }
  if (trace.name === 'web_fetch') {
    return `lido ${target || 'página'}`;
  }
  if (trace.name === 'generate_image') {
    const path = typeof trace.args['outputPath'] === 'string' ? trace.args['outputPath'] : '';
    return trace.ok ? `imagem gerada: ${path || 'arquivo no workdir'}` : 'geração de imagem falhou';
  }
  if (trace.name === 'run_command') {
    const line = usefulLine(output);
    return line ? `comando ${target || ''}: ${line}` : `comando ${target || 'executado'}`;
  }
  const line = usefulLine(output);
  return line ? `${trace.name} ${target ? `${target}: ` : ''}${line}` : '';
}

export function classifyCognition(input: string, mode: CognitiveMode = 'auto'): CognitiveRoute {
  if (mode === 'deep') return 'deep';
  if (mode === 'off') return 'fast';
  const normalized = input.trim();
  if (!normalized) return 'fast';
  if (DEEP_PATTERNS.some(pattern => pattern.test(normalized))) return 'deep';
  if (FAST_PATTERNS.some(pattern => pattern.test(normalized))) return 'fast';
  if (normalized.length > 240) return 'deep';
  return 'fast';
}

export function fallbackPlan(input: string): CognitivePlan {
  return {
    intent: input.trim().slice(0, 260) || 'Executar a tarefa solicitada',
    hypotheses: ['A necessidade real está no workspace atual ou no contexto fornecido.'],
    inspection_targets: ['Estrutura do projeto e arquivos diretamente relevantes'],
    atomic_steps: [
      'Inspecionar o workspace e o contexto relevante',
      'Executar a menor mudança necessária',
      'Validar com comandos reais',
      'Revisar criticamente e entregar',
    ],
    verification_criteria: [...DEFAULT_VERIFICATION],
  };
}

export function parsePlan(value: string): CognitivePlan | undefined {
  const parsed = parseJson(value);
  if (!parsed) return undefined;
  const candidate = parsed.plan && typeof parsed.plan === 'object' && !Array.isArray(parsed.plan)
    ? parsed.plan as Record<string, unknown>
    : parsed;
  const intent = text(candidate.intent).slice(0, 260);
  const atomicSteps = textList(candidate.atomic_steps, 8, 240);
  if (!intent || atomicSteps.length === 0) return undefined;
  const verificationCriteria = textList(candidate.verification_criteria, 6, 220);
  return {
    intent,
    hypotheses: textList(candidate.hypotheses, 6, 220),
    inspection_targets: textList(candidate.inspection_targets, 8, 220),
    atomic_steps: atomicSteps,
    verification_criteria: verificationCriteria.length > 0
      ? verificationCriteria
      : [...DEFAULT_VERIFICATION],
  };
}

export function buildPlannerMessages(
  input: string,
  context: string | undefined,
  workdir: string,
): ChatMessage[] {
  const system = [
    'Você é o PLANEJADOR do Vaktor Cognitive Amplifier Engine.',
    'Responda SOMENTE com um objeto JSON válido, sem markdown, sem cercas e sem texto fora do JSON.',
    'Schema obrigatório:',
    '{"intent":"...","hypotheses":["..."],"inspection_targets":["..."],"atomic_steps":["..."],"verification_criteria":["..."]}',
    'Regras:',
    '- Trate a tarefa como engenharia real, não como conversa.',
    '- Respeite Read-Before-Write: inspecione antes de alterar.',
    '- Cada item de atomic_steps deve ser uma única ação executável, não uma lista de ações.',
    '- Inclua critérios de verificação reais e observáveis, incluindo validação de sintaxe/typecheck quando houver código.',
    '- Identifique a linguagem e a extensão corretas de cada arquivo que será criado ou editado.',
    '- Não invente arquivos, APIs, caminhos ou fatos.',
    '- Máximo de 8 itens por array; textos curtos e específicos.',
  ].join('\n');
  const user = [
    `Workspace: ${workdir}`,
    `Tarefa:\n${input.trim()}`,
    context ? `Contexto resumido do repositório:\n${context}` : '',
  ].filter(Boolean).join('\n\n');
  return [
    { role: 'system', content: system, timestamp: Date.now() },
    { role: 'user', content: user, timestamp: Date.now() },
  ];
}

export function createWorkingMemory(plan: CognitivePlan): WorkingMemory {
  return {
    objective: plan.intent,
    facts: [],
    actions: [],
    nextStep: plan.atomic_steps[0] ?? 'Inspecionar o contexto relevante',
  };
}

export function syncMemoryStep(memory: WorkingMemory, plan: CognitivePlan, iteration: number): void {
  const index = Math.max(0, Math.min(plan.atomic_steps.length - 1, iteration - 1));
  memory.nextStep = plan.atomic_steps[index] ?? 'Validar e revisar a resposta final';
}

export function recordMemory(
  memory: WorkingMemory,
  trace: Pick<ToolTrace, 'name' | 'args' | 'ok'>,
  output: string,
): void {
  pushUnique(memory.actions, describeTrace(trace), 12);
  const fact = deriveFact(trace, output);
  if (fact) pushUnique(memory.facts, fact, 16);
}

export function renderCognitiveContext(
  plan: CognitivePlan,
  memory: WorkingMemory,
  route: CognitiveRoute,
): string {
  return [
    '## COGNITIVE STATE',
    `Rota: ${route}`,
    '',
    '### PLANO',
    formatPlanForDisplay(plan),
    '',
    '### SCRATCHPAD',
    formatMemoryForDisplay(memory),
    '',
    '### REGRAS DE EXECUÇÃO',
    '- Execute apenas o próximo passo atômico.',
    '- Emita no máximo uma tool call por resposta no modo profundo.',
    '- Leia antes de escrever; nunca edite às cegas.',
    '- Não repita a mesma tool call com os mesmos argumentos.',
    '- Preserve erros, diffs e caminhos críticos ao compactar contexto.',
    '- Antes de entregar, faça a revisão obrigatória de código: sintaxe, delimitadores, imports/tipos, linguagem versus extensão e ausência de caracteres de caixa/arte em código executável.',
    '- Se a validação automática apontar problema, corrija e valide novamente com comandos reais antes de responder.',
  ].join('\n');
}

export function buildCriticMessages(
  input: string,
  finalText: string,
  plan: CognitivePlan,
  memory: WorkingMemory,
  traces: readonly ToolTrace[],
  verification: string | undefined,
): ChatMessage[] {
  const system = [
    'Você é o CRITIC do Vaktor Cognitive Amplifier Engine.',
    'Responda SOMENTE com um objeto JSON válido, sem markdown, sem cercas e sem texto fora do JSON.',
    'Schema obrigatório:',
    '{"verdict":"approve|revise","issues":["..."],"revisedAnswer":"..."}',
    'Regras:',
    '- Aprove se a resposta resolve a tarefa, não inventa fatos e respeita a formatação.',
    '- Em código, reprove obrigatoriamente: SyntaxError, delimitador desbalanceado, import/tipo quebrado, linguagem incompatível com a extensão, mistura de sintaxe de outra linguagem e caracteres de caixa/arte (╔, ═, ║, ┌, ─) em código executável fora de comentário/string.',
    '- Peça revisão para bug real, omissão relevante, edge case concreto, recusa indevida, violação de formatação ou falha na revisão de código.',
    '- Se pedir revisão, forneça revisedAnswer completo, pronto para o usuário, em português, já com as correções aplicadas.',
    '- Não use tabelas markdown manuais com | e não use linhas --- isoladas.',
    '- Se aprovar, issues deve ser vazio e revisedAnswer deve ser vazio.',
  ].join('\n');
  const toolSummary = traces.slice(-20).map(trace => `- ${describeTrace(trace)}`).join('\n');
  const user = [
    `Tarefa original:\n${input.trim()}`,
    `Plano:\n${formatPlanForDisplay(plan)}`,
    `Memória de trabalho:\n${formatMemoryForDisplay(memory)}`,
    `Ferramentas executadas:\n${toolSummary || '- (nenhuma)'}`,
    `Verificação:\n${verification || 'não executada'}`,
    `Resposta proposta:\n${finalText.slice(0, 16_000)}`,
  ].join('\n\n');
  return [
    { role: 'system', content: system, timestamp: Date.now() },
    { role: 'user', content: user, timestamp: Date.now() },
  ];
}

export function parseCriticResponse(value: string): CriticResult | undefined {
  const parsed = parseJson(value);
  if (!parsed) return undefined;
  const verdict = text(parsed.verdict).toLowerCase();
  if (verdict !== 'approve' && verdict !== 'revise') return undefined;
  const revisedAnswer = text(parsed.revisedAnswer);
  return {
    verdict,
    issues: textList(parsed.issues, 8, 260),
    ...(revisedAnswer ? { revisedAnswer } : {}),
  };
}

export function formatCriticFeedback(result: CriticResult): string {
  return [
    '[CRITIC] A revisão encontrou problemas reais. Corrija e finalize sem novas suposições.',
    ...(result.issues.length > 0
      ? result.issues.map(issue => `- ${issue}`)
      : ['- A resposta proposta precisa ser mais precisa e verificável.']),
  ].join('\n');
}
