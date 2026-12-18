import type { RouterRole, WatchdogAlertKind } from "./types";

export interface DelegatedPromptInput {
  ticketId: string;
  role: RouterRole;
  title: string;
  prompt: string;
  baseBranch?: string;
  branchName?: string;
}

export interface WatchdogAlertInput {
  kind: WatchdogAlertKind;
  ticketId: string;
  agentId?: string;
  detail?: string;
}

export const ORCHESTRATOR_APPEND_PROMPT = [
  "You coordinate delegated work through the paseo-model-router tools.",
  "Use route_delegate, route_review, route_resume, and route_status to manage tickets.",
].join("\n");

export function buildDelegatedPrompt(_input: DelegatedPromptInput): string {
  throw new Error("notImplemented: buildDelegatedPrompt");
}

export function buildWatchdogAlert(_alert: WatchdogAlertInput): string {
  throw new Error("notImplemented: buildWatchdogAlert");
}
