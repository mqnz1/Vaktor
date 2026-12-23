// =============================================================
// Detecta pedidos autocontidos (pergunta geral, arquivo/página única,
// resposta sem workspace) que não devem disparar varredura do projeto.
// =============================================================

export const STANDALONE_SCAN_TOOL_NAMES = [
  'list_dir',
  'list_files',
  'search',
  'search_code',
] as const;

const SCAN_TOOL_SET = new Set<string>(STANDALONE_SCAN_TOOL_NAMES);

function foldAccents(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

const EXPLICIT_STANDALONE_PATTERNS: readonly RegExp[] = [
  /\b(?:entregue|responda|retorne|devolva|gere|crie|faca|escreva|produza|monte|desenvolva)\b.{0,140}\b(?:em\s+)?(?:um\s+)?(?:unico|unica|single|somente\s+um|apenas\s+um|one)\s+(?:arquivo|file|index\.html|html|documento|script|componente|snippet|bloco|codigo)\b/,
  /\b(?:arquivo|file|html|pagina|site|script|componente|documento)\s+(?:unico|unica|standalone|autocontido|autossuficiente)\b/,
  /\b(?:single|one)[\s-]+(?:file|html|page|script|component)\b/,
  /\b(?:standalone|self[\s-]?contained|autocontido|autossuficiente)\b/,
  /\b(?:sem|nao)\s+(?:usar|utilizar|precisar\s+de|acessar|mexer\s+em|depender\s+de)\s+(?:o\s+)?(?:workspace|projeto|repositorio|repo|arquivos?|ferramentas?|tools?|pasta)\b/,
  /\b(?:sem|nao)\s+(?:ler|consulte|consultar|analise|analisar|varredura|varre|buscar)\b.{0,50}\b(?:workspace|projeto|repositorio|repo|arquivos?|pasta)\b/,
  /\b(?:responda|responder)\s+(?:apenas|somente|sem)\s+(?:usar\s+)?(?:ferramentas?|tools?|workspace|projeto)\b/,
  /\b(?:responda|retorne|devolva|gere|produza)\s+(?:apenas|somente)\s+(?:com\s+)?(?:um\s+|o\s+|um\s+exemplo\s+de\s+)?(?:exemplo|texto|codigo|json|yaml|csv|lista|resumo|tabela)\b/,
];

const REPO_REFERENCE_PATTERNS: readonly RegExp[] = [
  /\b(?:neste|nesse|nesta|nessa|no|na|do|da|deste|desta)\s+(?:projeto|repo|repositorio|workspace|pasta|codigo|codebase|aplicacao)\b/,
  /\b(?:arquivos?|codigo|pasta|diretorio)\s+(?:existente|existentes|atual|atuais|do projeto|da pasta)\b/,
  /\b(?:edite|altere|corrija|refatore|leia|abra|verifique|analise|inspecione|modifique|atualize)\b.{0,50}\b(?:arquivo|arquivos|projeto|repo|repositorio|codigo|workspace|pasta|componente existente)\b/,
  /\b(?:src|packages|components|lib|app|test|tests)\/[\w./-]+/,
  /\b[A-Za-z]:\\|(?:^|\s)[\w.-]+[\\/][\w.-]+/,
];

const GENERAL_QUESTION_START = /^(?:o que|oque|qual|quais|quem|quando|onde|como|por que|porque|explique|explica|me explique|me diga|me fale|fale sobre|conte sobre|resuma|defina|diferencie|compare|calcule|quanto|mostre um exemplo|de um exemplo|de exemplos)\b/;

const SELF_CONTAINED_CREATE = /\b(?:crie|gere|faca|escreva|monte|desenvolva|implemente|responda com)\b.{0,100}\b(?:pagina|site|landing page|html|css|javascript|aplicacao|componente|script|funcao|classe|exemplo|snippet|documento|arquivo|texto|poema|redacao|email|e-mail|carta|artigo|roteiro|traducao|resumo|json|yaml|csv|sql|regex|consulta|query)\b/;

export function isStandaloneRequest(input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed) return false;
  const text = foldAccents(trimmed.toLowerCase()).replace(/\s+/g, ' ');
  if (EXPLICIT_STANDALONE_PATTERNS.some(pattern => pattern.test(text))) return true;
  if (REPO_REFERENCE_PATTERNS.some(pattern => pattern.test(text))) return false;
  if (GENERAL_QUESTION_START.test(text)) return true;
  if (SELF_CONTAINED_CREATE.test(text)) return true;
  return false;
}

export function isStandaloneScanTool(name: string): boolean {
  return SCAN_TOOL_SET.has(name);
}
