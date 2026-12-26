import { defineState } from '@minimax/mcode-plugin-extension';

export type ModelInfo = {
  value: string;
  label: string;
  provider: string;
  effortRequired: boolean;
  effortValues: string[];
  verified: boolean;
};

export type PlanTask = {
  id: string;
  title: string;
  goal: string;
  role: string;
  roleTitle: string;
  agent: string;
  dependsOn: string[];
  model: string;
  effort: string;
  status: 'pending' | 'running' | 'done' | 'failed';
  result: string;
};

export type Plan = {
  sessionId: string;
  goal: string;
  status: 'draft' | 'confirmed' | 'running' | 'done' | 'failed';
  revision: number;
  updatedAt: number;
  tasks: PlanTask[];
};

export type Draft = { model: string; effort: string };

export type PlanView = {
  status: 'loading' | 'ready' | 'error';
  reason: string;
  plan: Plan | null;
  models: ModelInfo[];
  modelSource: string;
  drafts: Record<string, Draft>;
  saving: boolean;
  saveError: string;
};

export const state = defineState({
  planView: {
    default: {
      status: 'loading',
      reason: '',
      plan: null,
      models: [],
      modelSource: '',
      drafts: {},
      saving: false,
      saveError: '',
    } as PlanView,
  },
});

declare module '@minimax/mcode-plugin-extension' {
  interface ExtensionStateRegistry {
    readonly spec: typeof state.spec;
  }
}
