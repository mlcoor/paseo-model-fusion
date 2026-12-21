import type { PluginServerContext } from "@getpaseo/plugin/server";
import { appendFileSync } from "node:fs";
import { createProbeProvider } from "./server/provider.ts";

function record(event: Record<string, unknown>): void {
  const target = process.env.FUSION_PROBE_EVENTS;
  if (target === undefined || target.length === 0) return;
  appendFileSync(target, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, "utf8");
}

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createProbeProvider(record));

  server.addHook("agent.open.before", async ({ request }, context) => {
    record({
      kind: "agent.open.before",
      agentId: request.agentId,
      workspaceId: request.workspaceId,
      provider: request.provider,
      reason: request.reason,
      purpose: request.purpose,
      background: request.background,
      labels: request.labels,
      tools: request.tools.map((tool) => tool.name),
      capabilities: request.capabilities,
    });
    context.paseo.agents.ref(request.agentId);
    return { ...request, tools: request.tools };
  });

  return () => {};
}
