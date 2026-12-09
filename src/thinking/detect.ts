import type { ProviderId, ThinkingEffort } from './types.js';

// Modelos que raciocinam sozinhos, sem nenhum parâmetro
const ALWAYS_ON: RegExp[] = [
  /^o[1-9]/, /\bo3\b/, /\bo4-mini\b/,
  /deepseek-r1/, /deepseek-reasoner/,       // inclui deepseek-r1-distill (Groq)
  /qwq/, /qwen3.*thinking/,
  /gemini-2\.0-flash-thinking/,
];

// Modelos híbridos: só raciocinam quando o provedor envia o parâmetro
const PARAM_CONTROLLED: RegExp[] = [
  /gemini-2\.5/, /gemini-[3-9]/,
  /claude-3-7/, /claude-[4-9]/, /claude-(sonnet|opus|haiku|fable|mythos)-[4-9]/,
  /gpt-5/,
];

// O provedor consegue repassar o parâmetro de raciocínio para esse modelo?
function providerCarriesParams(_id: string, provider: ProviderId): boolean {
  switch (provider) {
    case 'echo':
      // Echo: parâmetros de raciocínio ainda não validados no roteador;
      // scratchpad funciona em qualquer modelo, então seguimos por aí.
      return false;
    default:
      // Provedores customizados: scratchpad cobre sem assumir parâmetros.
      return false;
  }
}

export function supportsNativeReasoning(modelId: string, provider: ProviderId): boolean {
  const id = modelId.trim().toLowerCase();
  const base = id.slice(id.lastIndexOf('/') + 1); // tira o prefixo "openai/", "deepseek/"...
  const hit = (list: RegExp[]): boolean => list.some((re) => re.test(id) || re.test(base));

  if (hit(ALWAYS_ON)) return true;
  // Híbrido sem parâmetro não raciocina: cai em scratchpad silencioso
  return hit(PARAM_CONTROLLED) && providerCarriesParams(id, provider);
}

const OPENAI_EFFORTS: ThinkingEffort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];
const WIDELY_SUPPORTED: ThinkingEffort[] = ['low', 'medium', 'high'];
const ANTHROPIC_ADAPTIVE: ThinkingEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

// Variantes de esforço que o modelo/provedor aceita. Vazio = sem seletor.
export function listThinkingVariants(modelId: string, provider: ProviderId): ThinkingEffort[] {
  if (!supportsNativeReasoning(modelId, provider)) return [];

  const id = modelId.trim().toLowerCase();
  const base = id.slice(id.lastIndexOf('/') + 1);
  const has = (re: RegExp): boolean => re.test(id) || re.test(base);

  const gpt = has(/gpt-5/) || has(/^o[1-9]/);
  const claude = has(/claude/);
  const gemini3 = has(/gemini-[3-9]/);
  const gemini25 = has(/gemini-2\.5/);

  switch (provider) {
    case 'echo':
      if (gpt) return [...OPENAI_EFFORTS];
      if (claude) return has(/opus-4\.[67]/) ? [...ANTHROPIC_ADAPTIVE] : [...WIDELY_SUPPORTED];
      if (gemini3) return ['low', 'medium', 'high'];
      if (gemini25) return ['high', 'max'];
      return [];

    default:
      return [];
  }
}
