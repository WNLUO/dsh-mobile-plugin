export interface DeployStep {
  id: string;
  label: string;
  status: string;
}

export interface DeployState {
  status: string;
  step: number;
  steps: DeployStep[];
  error: string;
  notice: string;
  updatedAt: number;
}

export const STEPS: Array<{ id: string; label: string }>;

export function state(): DeployState;
export function runNext(): Promise<DeployState>;
export function resumeAfterPayment(): Promise<DeployState>;
export function completeStep(step: string, note?: string): DeployState;
export function resetState(): DeployState;
