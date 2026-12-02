export type CognitiveRoute = 'fast' | 'deep';
export type CognitivePhase =
  | 'classify'
  | 'plan'
  | 'execute'
  | 'review'
  | 'critic'
  | 'verify'
  | 'compact';

export interface CognitivePlan {
  intent: string;
  hypotheses: string[];
  inspection_targets: string[];
  atomic_steps: string[];
  verification_criteria: string[];
}

export interface WorkingMemory {
  objective: string;
  facts: string[];
  actions: string[];
  nextStep: string;
}

export interface CriticResult {
  verdict: 'approve' | 'revise';
  issues: string[];
  revisedAnswer?: string;
}
