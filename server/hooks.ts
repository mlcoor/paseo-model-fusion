import type { AgentToolDefinition, PluginServerContext } from "@getpaseo/plugin/server";
import { ORCHESTRATOR_APPEND_PROMPT } from "./prompts";
import type { RouterStateStore } from "./state-store";
import { ROUTER_LABELS } from "./types";
import type { RouterWatchdog } from "./watchdog";

export interface RouterHookDependencies {
  stateStore: RouterStateStore;
  watchdog: RouterWatchdog;
  tools: AgentToolDefinition[];
}

export function registerRouterHooks(
  server: PluginServerContext,
  deps: RouterHookDependencies,
): () => void {
  const cleanups: Array<() => void> = [];

  cleanups.push(
    server.addHook("agent.open.before", async ({ request }) => {
      if (request.labels[ROUTER_LABELS.delegated] !== undefined) return undefined;

      const attachTools = request.capabilities.tools;
      const appendPrompt = request.capabilities.appendSystemPrompt;
      if (!attachTools && !appendPrompt) return undefined;

      const tools = attachTools ? [...request.tools, ...deps.tools] : request.tools;
      const appendSystemPrompt = appendPrompt
        ? [...(request.appendSystemPrompt ?? []), ORCHESTRATOR_APPEND_PROMPT]
        : request.appendSystemPrompt;
      return { ...request, tools, appendSystemPrompt };
    }),
  );

  cleanups.push(
    server.addHook("agent.turn.before", async ({ agent, turnId }) => {
      // TODO: record turn start on the active run for the ticket label.
      void agent;
      void turnId;
    }),
  );

  cleanups.push(
    server.addHook("agent.turn.after", async ({ agent, turnId, outcome }) => {
      // TODO: update activity, failure counts, and review state from the turn outcome.
      void agent;
      void turnId;
      void outcome;
    }),
  );

  cleanups.push(
    server.addHook("agent.close.after", async ({ agent }) => {
      // TODO: release or finalize the active run owned by this agent.
      void agent;
    }),
  );

  cleanups.push(
    server.addHook("agent.archive.after", async ({ agent }) => {
      // TODO: archive the ticket record and drop its active run.
      void agent;
    }),
  );

  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
