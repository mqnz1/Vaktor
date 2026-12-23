// Smoke do planejamento de transcricao.
// Executar: npx tsx src/transcription/smoke.ts
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planTranscriptionTargets, transcribeAudio } from './index.js';

let failures = 0;

function check(label: string, condition: boolean): void {
  if (condition) {
    console.log(`OK   ${label}`);
  } else {
    failures++;
    console.error(`FALHOU ${label}`);
  }
}

const saved = {
  groq: process.env['GROQ_API_KEY'],
  openai: process.env['OPENAI_API_KEY'],
  zro: process.env['ZRO_API_KEY'],
  providersFile: process.env['VAKTOR_PROVIDERS_FILE'],
};

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

try {
  process.env['GROQ_API_KEY'] = 'gsk-smoke';
  process.env['OPENAI_API_KEY'] = 'sk-smoke';
  process.env['ZRO_API_KEY'] = 'zro-smoke';

  const autoZro = planTranscriptionTargets('zro::deepseek-v4.1-flash', '');
  check('automático não reaproveita modelo de chat', !autoZro.targets.some(target => /deepseek/i.test(target.modelId)));
  check(
    'automático prioriza Groq com whisper',
    autoZro.targets[0]?.provider === 'proxygatellm'
      && autoZro.targets[0]?.modelId === 'whisper-large-v3-turbo',
  );
  check(
    'automático inclui OpenAI com modelo de transcrição',
    autoZro.targets.some(
      target => target.provider === 'openai' && target.modelId === 'gpt-4o-mini-transcribe',
    ),
  );

  const autoGroq = planTranscriptionTargets('proxygatellm::openai/gpt-oss-120b', '');
  check(
    'provedor ativo de áudio usa o modelo de transcrição dele',
    autoGroq.targets[0]?.provider === 'proxygatellm'
      && autoGroq.targets[0]?.modelId === 'whisper-large-v3-turbo',
  );

  const explicit = planTranscriptionTargets('zro::deepseek-v4.1-flash', 'whisper-large-v3');
  check(
    'modelo explícito é respeitado em todos os alvos',
    explicit.targets.length > 0
      && explicit.targets.every(target => target.modelId === 'whisper-large-v3'),
  );
  check(
    'modelo explícito ainda cai para Groq',
    explicit.targets.some(target => target.provider === 'proxygatellm'),
  );

  const dir = mkdtempSync(join(tmpdir(), 'vaktor-stt-smoke-'));
  const providersFile = join(dir, 'providers.json');
  writeFileSync(
    providersFile,
    JSON.stringify({
      providers: [
        {
          id: 1,
          name: 'Audio Gateway',
          providerApi: 'https://audio.example.com/v1',
          apiKey: 'sk-audio-smoke',
          models: ['openai/gpt-audio-mini'],
        },
        {
          id: 3,
          name: 'NVIDIA NIM',
          providerApi: 'https://integrate.api.nvidia.com/v1',
          apiKey: 'nvapi-smoke',
        },
      ],
    }),
    'utf8',
  );
  process.env['VAKTOR_PROVIDERS_FILE'] = providersFile;
  const fromProviders = planTranscriptionTargets('custom:p3::nvidia/llama-3.1-nemotron', '');
  check(
    'provedor STT de providers.json tem prioridade',
    fromProviders.targets[0]?.provider === 'custom:p1'
      && fromProviders.targets[0]?.modelId === 'openai/gpt-audio-mini',
  );
  check(
    'NVIDIA NIM (p3) nunca é usado para /audio/transcriptions',
    !fromProviders.targets.some(target => target.provider === 'custom:p3'
      || /nvidia/i.test(target.baseUrl)),
  );

  const tooShort = await transcribeAudio({
    activeModel: 'custom:p3::nvidia/llama-3.1-nemotron',
    model: '',
    language: 'pt',
    mimeType: 'audio/webm',
    audio: new Uint8Array(4000),
    durationMs: 200,
  });
  check('gravação curta é rejeitada antes de chamar a API', !tooShort.ok && /0,5s/.test(tooShort.error ?? ''));

  const tooSmall = await transcribeAudio({
    activeModel: 'custom:p3::nvidia/llama-3.1-nemotron',
    model: '',
    language: 'pt',
    mimeType: 'audio/webm',
    audio: new Uint8Array(200),
  });
  check('áudio silencioso/vazio é rejeitado antes de chamar a API', !tooSmall.ok && /silencioso/.test(tooSmall.error ?? ''));

  delete process.env['VAKTOR_PROVIDERS_FILE'];
  rmSync(dir, { recursive: true, force: true });

  delete process.env['GROQ_API_KEY'];
  delete process.env['OPENAI_API_KEY'];
  delete process.env['ZRO_API_KEY'];
  const none = planTranscriptionTargets('zro::deepseek-v4.1-flash', '');
  check(
    'sem chaves de áudio retorna erro claro',
    none.targets.length === 0 && /Groq ou OpenAI/.test(none.error),
  );
} finally {
  restore('GROQ_API_KEY', saved.groq);
  restore('OPENAI_API_KEY', saved.openai);
  restore('ZRO_API_KEY', saved.zro);
  restore('VAKTOR_PROVIDERS_FILE', saved.providersFile);
}

if (failures > 0) {
  console.error(`\n${failures} verificação(ões) falharam.`);
  process.exitCode = 1;
} else {
  console.log('\nTranscription smoke OK.');
}
