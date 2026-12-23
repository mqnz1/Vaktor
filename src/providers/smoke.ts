// Smoke do runtime Echo Free.
// Offline: nenhuma chamada de rede. Executar: npx tsx src/providers/smoke.ts
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ECHO_MODELS } from './echo.js';
import { dispatchToProvider } from './adapter.js';
import { PROVIDER_ENV_KEYS, findModelOwner, modelsOwnedBy, ownerOf } from './registry.js';
import { hasFreeModelSuffix } from './catalog.js';
import { listCustomProviderBackups, restoreCustomProviderBackup, testCustomProviderModels } from './custom.js';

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

  // ── 5. Teste de modelos do providers.json (fetch simulado) ──────────────
  const dir = mkdtempSync(join(tmpdir(), 'vaktor-provider-models-'));
  const providersFile = join(dir, 'providers.json');
  writeFileSync(providersFile, JSON.stringify({
    version: 1,
    providers: [{
      id: 1,
      _vaktorId: 'custom:p1',
      name: 'Mock Provider',
      providerApi: 'https://mock.example/v1',
      apiKey: 'sk-mock-12345678',
      models: ['modelo-ok', 'modelo-falha', 'modelo-timeout'],
      extraField: 'preservar',
    }],
  }, null, 2), 'utf8');
  const savedProvidersFile = process.env['VAKTOR_PROVIDERS_FILE'];
  const savedFetch = globalThis.fetch;
  process.env['VAKTOR_PROVIDERS_FILE'] = providersFile;
  const progress: string[] = [];
  globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
    if (body.model === 'modelo-timeout') {
      throw Object.assign(new Error('tempo esgotado'), { name: 'TimeoutError' });
    }
    if (body.model === 'modelo-falha') return new Response('falha', { status: 500 });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    const outcome = await testCustomProviderModels('custom:p1', {
      timeoutMs: 5_000,
      apply: true,
      onProgress: item => progress.push(`${item.model}:${item.status}`),
    });
    check('teste por modelo aprova somente o modelo que responde',
      outcome.working.length === 1 && outcome.working[0] === 'modelo-ok');
    check('teste por modelo reporta falha e timeout',
      outcome.failed.includes('modelo-falha')
      && outcome.failed.includes('modelo-timeout')
      && outcome.results.some(item => item.status === 'timeout'));
    check('progresso por modelo é emitido', progress.length === 3 && progress[0] === 'modelo-ok:ok');
    check('backup criado antes de atualizar', Boolean(outcome.backupPath) && listCustomProviderBackups().length >= 1);
    const updated = JSON.parse(readFileSync(providersFile, 'utf8')) as {
      version?: number;
      providers: Array<Record<string, unknown>>;
    };
    check('models filtrados apenas para aprovados',
      JSON.stringify(updated.providers[0]?.['models']) === JSON.stringify(['modelo-ok']));
    check('estrutura original preservada',
      updated.providers[0]?.['extraField'] === 'preservar' && updated.version === 1);
    restoreCustomProviderBackup();
    const restored = JSON.parse(readFileSync(providersFile, 'utf8')) as {
      providers: Array<{ models?: string[] }>;
    };
    check('backup restaura a lista original', restored.providers[0]?.models?.length === 3);
  } finally {
    globalThis.fetch = savedFetch;
    if (savedProvidersFile === undefined) delete process.env['VAKTOR_PROVIDERS_FILE'];
    else process.env['VAKTOR_PROVIDERS_FILE'] = savedProvidersFile;
    rmSync(dir, { recursive: true, force: true });
  }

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
