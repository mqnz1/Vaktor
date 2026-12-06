// Smoke do planejamento de transcricao.
// Executar: npx tsx src/transcription/smoke.ts
import { planTranscriptionTargets } from './index.js';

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
}

if (failures > 0) {
  console.error(`\n${failures} verificação(ões) falharam.`);
  process.exitCode = 1;
} else {
  console.log('\nTranscription smoke OK.');
}
