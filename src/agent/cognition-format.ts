import type { CognitivePlan, WorkingMemory } from './cognition-types.js';

function listBlock(title: string, items: readonly string[], fallback = '(nenhum)'): string[] {
  return [
    title,
    ...(items.length > 0 ? items.map(item => `- ${item}`) : [`- ${fallback}`]),
  ];
}

export function formatPlanForDisplay(plan: CognitivePlan): string {
  return [
    `Intenção: ${plan.intent}`,
    ...listBlock('Hipóteses:', plan.hypotheses),
    ...listBlock('Alvos de inspeção:', plan.inspection_targets),
    'Passos atômicos:',
    ...plan.atomic_steps.map((step, index) => `${index + 1}. ${step}`),
    ...listBlock('Critérios de verificação:', plan.verification_criteria),
  ].join('\n');
}

export function formatMemoryForDisplay(memory: WorkingMemory): string {
  return [
    'Objetivo Atual:',
    memory.objective,
    ...listBlock('Fatos e Descobertas Confirmadas:', memory.facts),
    ...listBlock('Ações Já Executadas:', memory.actions),
    'Próximo Passo Atômico:',
    memory.nextStep,
  ].join('\n');
}
