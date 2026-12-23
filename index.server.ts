import { guidanceSource, searchGuidance } from "./shared/guidance-sync";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerRouterHooks } from "./server/hooks";
import { createFusionService } from "./server/fusion";
import { createFileFusionStateStore, FUSION_STATE_FILE_NAME } from "./server/fusion-state";
import { routerSettings } from "./server/settings";
import { createFileStateStore } from "./server/state-store";
import { createRouterTools, createRouterExclusive } from "./server/tools";
import { createPaseoAccessor, createRouterWatchdog } from "./server/watchdog";
import { cleanupRpc, fusionStateRpc } from "./shared/cleanup.ts";
import {
  buildCleanupPlan,
  buildCleanupPreview,
  runManualCleanup,
  runManualCleanupBatch,
} from "./server/manual-cleanup.ts";

// 插件只读写自己的 plugin-data 状态目录，不自动修改 ~/.paseo/config.json。
const PLUGIN_DATA_DIR = join(homedir(), ".paseo", "plugin-data", "paseo-model-fusion");
const STATE_FILE_PATH = join(PLUGIN_DATA_DIR, "state.json");
const FUSION_STATE_FILE_PATH = join(PLUGIN_DATA_DIR, FUSION_STATE_FILE_NAME);

export default function contribute(server: PluginServerContext) {
  server.handle(guidanceSource.search, searchGuidance);
  const settings = server.registerSettings(routerSettings);
  const stateStore = createFileStateStore(STATE_FILE_PATH);
  const fusionStore = createFileFusionStateStore(FUSION_STATE_FILE_PATH);
  const fusionService = createFusionService({ store: fusionStore });
  const paseoAccessor = createPaseoAccessor();
  const watchdog = createRouterWatchdog({
    stateStore,
    settings,
    paseo: paseoAccessor,
    notifications: server.notifications,
  });
  const runExclusive = createRouterExclusive();
  const tools = createRouterTools({
    settings,
    stateStore,
    fusionService,
    paseoAccessor,
    ensureReconciled: (paseo) => watchdog.ensureReconciled(paseo),
  }, runExclusive);
  const manualCleanupDeps = (
    paseo: Parameters<typeof buildCleanupPlan>[0]["paseo"],
  ): Parameters<typeof buildCleanupPlan>[0] => ({
    stateStore,
    fusionService,
    paseo,
    ensureReconciled: (target) => watchdog.ensureReconciled(target),
    exclusive: runExclusive,
  });
  server.handle(cleanupRpc.plan, async (input, context) => {
    paseoAccessor.set(context.paseo);
    return runExclusive(async () => {
      await watchdog.ensureReconciled(context.paseo);
      return buildCleanupPlan(manualCleanupDeps(context.paseo), input.leadAgentId);
    });
  });
  server.handle(cleanupRpc.preview, async (input, context) => {
    paseoAccessor.set(context.paseo);
    const ticket = await stateStore.getTicket(input.ticketId);
    if (ticket === undefined) throw new Error(`工单不存在：${input.ticketId}`);
    if (ticket.parentAgentId !== input.leadAgentId) throw new Error("仅所属主控可清理");
    return buildCleanupPreview(manualCleanupDeps(context.paseo), ticket);
  });
  server.handle(cleanupRpc.runTicket, (input, context) => {
    paseoAccessor.set(context.paseo);
    return runManualCleanup(manualCleanupDeps(context.paseo), input);
  });
  server.handle(cleanupRpc.runBatch, (input, context) => {
    paseoAccessor.set(context.paseo);
    return runManualCleanupBatch(manualCleanupDeps(context.paseo), input);
  });
  server.handle(fusionStateRpc, async (input, context) => {
    paseoAccessor.set(context.paseo);
    const tickets = (await stateStore.listTickets())
      .filter((ticket) => ticket.parentAgentId === input.leadAgentId)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .map((ticket) => ({
        ticketId: ticket.ticketId,
        title: ticket.title,
        status: ticket.status,
        parentAgentId: ticket.parentAgentId ?? null,
        workspaceId: ticket.workspaceId ?? null,
        baseBranch: ticket.baseBranch ?? null,
        branchName: ticket.branchName ?? null,
        cleanedAt: ticket.cleanedAt ?? null,
        sessionRoles: Object.values(ticket.sessions).map((session) => session.role),
        updatedAt: ticket.updatedAt,
      }));
    return { tickets };
  });
  const disposeHooks = registerRouterHooks(server, {
    settings,
    stateStore,
    watchdog,
    tools,
    paseoAccessor,
    fusionService,
  });

  watchdog.start();

  return () => {
    disposeHooks();
    watchdog.stop();
    void fusionStore.close();
  };
}
