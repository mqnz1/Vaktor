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
    providers: [
      {
        id: 1,
        _vaktorId: 'custom:p1',
        name: 'Mock Provider',
        providerApi: 'https://mock.example/v1',
        baseUrl: 'https://mock.example/v1',
        apiKey: 'sk-mock-12345678',
        headers: { 'X-Extra': 'ok' },
        models: ['modelo-ok', 'modelo-auth', 'modelo-indisponivel', 'modelo-rate', 'modelo-timeout', 'modelo-falha'],
        extraField: 'preservar',
      },
      {
        id: 2,
        _vaktorId: 'custom:p2',
        name: 'Sem Chave',
        providerApi: 'https://sem-chave.example/v1',
        apiKey: '',
        models: ['modelo-x'],
      },
      {
        id: 3,
        _vaktorId: 'custom:p3',
        name: 'Sem Base',
        apiKey: 'sk-sem-base-12345678',
        models: ['modelo-y'],
      },
      {
        id: 4,
        _vaktorId: 'custom:p4',
        name: 'Cancel Provider',
        providerApi: 'https://cancel.example/v1',
        apiKey: 'sk-cancel-12345678',
        models: ['modelo-lento'],
      },
    ],
  }, null, 2), 'utf8');
  const savedProvidersFile = process.env['VAKTOR_PROVIDERS_FILE'];
  const savedEchoKey = process.env['ECHO_API_KEY'];
  const savedFetch = globalThis.fetch;
  process.env['VAKTOR_PROVIDERS_FILE'] = providersFile;
  process.env['ECHO_API_KEY'] = 'sk-env-should-not-be-used';
  const progress: string[] = [];
  const progressReasons: string[] = [];
  const requests: Array<{ url: string; model: string; auth: string; extra: string }> = [];
  const cancelController = new AbortController();
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
    const model = String(body.model ?? '');
    requests.push({
      url,
      model,
      auth: String(headers['Authorization'] ?? ''),
      extra: String(headers['X-Extra'] ?? ''),
    });
    if (model === 'modelo-lento') {
      return await new Promise<Response>((_resolve, reject) => {
        const abort = (): void => reject(Object.assign(new Error('cancelado'), { name: 'AbortError' }));
        if (init?.signal?.aborted) {
          abort();
          return;
        }
        init?.signal?.addEventListener('abort', abort, { once: true });
        setTimeout(() => cancelController.abort(), 10);
      });
    }
    if (model === 'modelo-timeout') {
      throw Object.assign(new Error('tempo esgotado'), { name: 'TimeoutError' });
    }
    if (model === 'modelo-auth') {
      return new Response(JSON.stringify({ error: { message: 'invalid api key' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (model === 'modelo-indisponivel') {
      return new Response(JSON.stringify({ error: { message: 'model not found' } }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (model === 'modelo-rate') {
      return new Response(JSON.stringify({ error: { message: 'rate limit' } }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (model === 'modelo-falha') return new Response('falha', { status: 500 });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    let blockedNoKey = '';
    let blockedMissing = '';
    let blockedNoBase = '';
    const beforeBlocked = requests.length;
    try {
      await testCustomProviderModels('custom:p2');
    } catch (error) {
      blockedNoKey = error instanceof Error ? error.message : String(error);
    }
    try {
      await testCustomProviderModels('custom:p999');
    } catch (error) {
      blockedMissing = error instanceof Error ? error.message : String(error);
    }
    try {
      await testCustomProviderModels('custom:p3');
    } catch (error) {
      blockedNoBase = error instanceof Error ? error.message : String(error);
    }
    check('não testa provedor sem apiKey no providers.json',
      /apiKey/i.test(blockedNoKey) && requests.length === beforeBlocked);
    check('não testa provedor fora do providers.json',
      /não encontrado/i.test(blockedMissing) && requests.length === beforeBlocked);
    check('não testa provedor sem baseUrl/providerApi',
      /baseUrl|providerApi/i.test(blockedNoBase) && requests.length === beforeBlocked);

    const outcome = await testCustomProviderModels('custom:p1', {
      timeoutMs: 5_000,
      apply: true,
      onProgress: item => {
        progress.push(`${item.model}:${item.status}`);
        progressReasons.push(`${item.model}:${item.reason}`);
      },
    });
    check('teste por modelo aprova somente o modelo que responde',
      outcome.working.length === 1 && outcome.working[0] === 'modelo-ok');
    const resultFor = (model: string) => outcome.results.find(item => item.model === model);
    check('teste por modelo classifica auth, indisponível, rate limit e timeout',
      resultFor('modelo-auth')?.reason === 'auth'
      && resultFor('modelo-indisponivel')?.reason === 'unavailable'
      && resultFor('modelo-rate')?.reason === 'rate_limit'
      && resultFor('modelo-timeout')?.status === 'timeout'
      && resultFor('modelo-falha')?.reason === 'error');
    check('teste usa apenas /chat/completions com a chave e headers do provedor',
      requests.length === 6
      && requests.every(item => item.url === 'https://mock.example/v1/chat/completions')
      && requests.every(item => item.auth === 'Bearer sk-mock-12345678')
      && requests.every(item => item.extra === 'ok'));
    check('progresso por modelo é emitido', progress.length === 6 && progress[0] === 'modelo-ok:ok');
    const safeSerialized = JSON.stringify({
      results: outcome.results,
      working: outcome.working,
      failed: outcome.failed,
      progress,
      progressReasons,
    });
    check('resultado e progresso não expõem a apiKey',
      !safeSerialized.includes('sk-mock-12345678') && !safeSerialized.includes('sk-env-should-not-be-used'));
    check('backup criado antes de atualizar', Boolean(outcome.backupPath) && listCustomProviderBackups().length >= 1);
    const updated = JSON.parse(readFileSync(providersFile, 'utf8')) as {
      version?: number;
      providers: Array<Record<string, unknown>>;
    };
    check('models filtrados apenas para aprovados',
      JSON.stringify(updated.providers[0]?.['models']) === JSON.stringify(['modelo-ok']));
    check('estrutura original preservada',
      updated.providers[0]?.['extraField'] === 'preservar'
      && updated.providers[0]?.['apiKey'] === 'sk-mock-12345678'
      && updated.version === 1);
    restoreCustomProviderBackup();
    const restored = JSON.parse(readFileSync(providersFile, 'utf8')) as {
      providers: Array<{ models?: string[] }>;
    };
    check('backup restaura a lista original', restored.providers[0]?.models?.length === 6);

    const backupsBeforeCancel = listCustomProviderBackups().length;
    const cancelOutcome = await testCustomProviderModels('custom:p4', {
      timeoutMs: 5_000,
      apply: true,
      signal: cancelController.signal,
    });
    check('cancelamento interrompe o teste sem filtrar models',
      cancelOutcome.canceled
      && cancelOutcome.working.length === 0
      && listCustomProviderBackups().length === backupsBeforeCancel);
  } finally {
    globalThis.fetch = savedFetch;
    if (savedProvidersFile === undefined) delete process.env['VAKTOR_PROVIDERS_FILE'];
    else process.env['VAKTOR_PROVIDERS_FILE'] = savedProvidersFile;
    if (savedEchoKey === undefined) delete process.env['ECHO_API_KEY'];
    else process.env['ECHO_API_KEY'] = savedEchoKey;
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
