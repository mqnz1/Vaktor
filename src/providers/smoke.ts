// Smoke do runtime Echo Free.
// Offline: nenhuma chamada de rede. Executar: npx tsx src/providers/smoke.ts
import { ECHO_MODELS } from './echo.js';
import { dispatchToProvider } from './adapter.js';
import { PROVIDER_ENV_KEYS, findModelOwner, modelsOwnedBy, ownerOf } from './registry.js';
import { hasFreeModelSuffix } from './catalog.js';

let failures = 0;

function check(label: string, condition: boolean): void {
  if (condition) {
    console.log(`OK   ${label}`);
  } else {
    failures++;
    console.error(`FALHOU ${label}`);
  }
}

export async function smoke(): Promise<void> {
  // ── 1. Registry ────────────────────────────────────────────────────────
  check('Echo models é um array', Array.isArray(ECHO_MODELS));
  check('Echo models tem pelo menos 10 modelos', ECHO_MODELS.length >= 10);
  check('primeiro modelo Echo é Claude Haiku', ECHO_MODELS[0]?.id === 'claude-haiku-4-5-20251001');
  check('Echo tem Claude Opus', ECHO_MODELS.some(m => m.id.includes('opus')));
  check('Echo tem GPT modelos', ECHO_MODELS.some(m => m.id.includes('gpt')));

  // ── 2. Provider ownership ───────────────────────────────────────────────
  check('Echo owns seu próprio catálogo', ownerOf('claude-haiku-4-5-20251001') === 'echo');
  check('modelsOwnedBy("echo") retorna Echo models', modelsOwnedBy('echo').length === ECHO_MODELS.length
    && modelsOwnedBy('echo').every((model, index) => model === ECHO_MODELS[index]));
  check('findModelOwner resolve Echo models', findModelOwner('claude-haiku-4-5-20251001')?.provider === 'echo');
  check('sufixo :free classifica como gratuito', hasFreeModelSuffix('vendor/modelo:free') && hasFreeModelSuffix('modelo:FREE') && !hasFreeModelSuffix('modelo-pago'));
  check('modelo desconhecido cai no Echo', ownerOf('modelo-inexistente-xyz') === 'echo');
  check('ID qualificado fixa Echo', ownerOf('echo::gpt-4o') === 'echo');

  // ── 3. Dispatch com Echo ────────────────────────────────────────────────
  const mockMessages = [{ role: 'user' as const, content: 'test', timestamp: 1 }];

  try {
    // Este teste vai falhar sem API_KEY real, mas testa se o dispatch
    // aceita os parâmetros corretos.
    await dispatchToProvider({
      model: 'echo::claude-haiku-4-5-20251001',
      messages: mockMessages,
      thinking: undefined,
      maxTokens: 256,
      temperature: 0.7,
    });
  } catch (error) {
    // Esperado sem ECHO_API_KEY válida
    check('Dispatch aceita echo models', error instanceof Error && !String(error).includes('não suportado'));
  }

  // ── 4. PROVIDER_ENV_KEYS ────────────────────────────────────────────────
  check('ECHO em PROVIDER_ENV_KEYS', PROVIDER_ENV_KEYS['echo'] === 'ECHO');
  check('Echo é a única chave registrada', Object.keys(PROVIDER_ENV_KEYS).length === 1);

  console.log('');
  if (failures === 0) {
    console.log('✓ Todos os checks passaram');
    process.exit(0);
  } else {
    console.error(`\n✗ ${failures} check(s) falharam`);
    process.exit(1);
  }
}

smoke().catch(err => {
  console.error('Smoke test errored:', err);
  process.exit(1);
});
