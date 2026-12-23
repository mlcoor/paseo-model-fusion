import { useCallback } from "react";
import {
  useAgent,
  useTranslation,
  useWorkspaceLayout,
  type PluginComposerPillItemProps,
  type PluginHostNavigationActions,
  type PluginWorkspaceLayoutState,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { ComposerPill } from "@getpaseo/plugin/client/ui";
import { z } from "zod";
import { ROUTER_LABELS } from "../../shared/instructions.ts";
import { resolveAppLocale } from "../../shared/locale.ts";
import { fusionMessages } from "../i18n/messages";
import { FUSION_ACTIVITY_PANEL_ID, formatPillLabel } from "./model.ts";
import { ActivityView } from "./ActivityView";
import { useActivitySnapshot } from "./useActivitySnapshot";

export const fusionActivityPanelParams = z.object({
  agentId: z.string().optional(),
});

export type FusionActivityPanelParams = z.infer<typeof fusionActivityPanelParams>;

function selectFocusedAgentId(state: PluginWorkspaceLayoutState): string | null {
  const focusedTab =
    state.focusedTabId !== null
      ? state.tabs.find((tab) => tab.id === state.focusedTabId)
      : undefined;
  const focusedAgentId = focusedTab?.params.agentId;
  if (typeof focusedAgentId === "string" && focusedAgentId.length > 0) {
    return focusedAgentId;
  }
  const focusedPane =
    state.focusedPaneId !== null
      ? state.panes.find((pane) => pane.id === state.focusedPaneId)
      : state.panes.find((pane) => pane.kind === "main");
  const activeTab =
    focusedPane?.activeTabId !== null && focusedPane?.activeTabId !== undefined
      ? state.tabs.find((tab) => tab.id === focusedPane.activeTabId)
      : undefined;
  const activeAgentId = activeTab?.params.agentId;
  return typeof activeAgentId === "string" && activeAgentId.length > 0 ? activeAgentId : null;
}

function useOpenAgent(
  navigation: PluginHostNavigationActions | undefined,
): (agentId: string, hostId: string) => void {
  return useCallback(
    (agentId: string, hostId: string) => {
      navigation?.openAgent({ agentId, serverId: hostId });
    },
    [navigation],
  );
}

function useOpenWorkspace(
  navigation: PluginHostNavigationActions | undefined,
): ((workspaceId: string, hostId: string) => void) | undefined {
  const open = useCallback(
    (workspaceId: string, hostId: string) => {
      navigation?.openWorkspace({ workspaceId, serverId: hostId });
    },
    [navigation],
  );
  return navigation !== undefined ? open : undefined;
}

export function FusionComposerPill(props: PluginComposerPillItemProps) {
  const { locale, t } = useTranslation(fusionMessages);
  const appLocale = resolveAppLocale(locale);
  const { snapshot, summary, groups } = useActivitySnapshot({
    leadAgentId: props.agentId,
    hostId: props.host.id,
  });
  const layout = useWorkspaceLayout(props.workspaceId);

  const handlePress = useCallback(() => {
    const state = layout.get();
    const explorerPane = state.panes.find((pane) => pane.kind === "explorer");
    const activeTab =
      explorerPane?.activeTabId !== null && explorerPane?.activeTabId !== undefined
        ? state.tabs.find((tab) => tab.id === explorerPane.activeTabId)
        : undefined;
    const showingPanel =
      state.explorer.visible &&
      activeTab !== undefined &&
      activeTab.panelId.endsWith(`/${FUSION_ACTIVITY_PANEL_ID}`);
    if (showingPanel) {
      layout.explorer.hide();
      return;
    }
    layout.open(
      { panelId: FUSION_ACTIVITY_PANEL_ID, params: { agentId: props.agentId } },
      { placement: { type: "explorer" }, intent: "reveal" },
    );
    layout.explorer.show();
  }, [layout, props.agentId]);

  if (snapshot.rows.length === 0) return null;
  const label = formatPillLabel(summary, groups.length, appLocale);
  return (
    <ComposerPill
      icon="Users"
      label={label}
      title={t("activity.pillTooltip", {
        tickets: groups.length,
        sessions: snapshot.rows.length,
      })}
      onPress={handlePress}
    />
  );
}

export function FusionActivityPanel(props: PluginWorkspacePanelProps<FusionActivityPanelParams>) {
  const openAgent = useOpenAgent(props.navigation);
  const openWorkspace = useOpenWorkspace(props.navigation);
  const focusedAgentId = useWorkspaceLayout(props.workspaceId, selectFocusedAgentId);
  const candidateAgentId = focusedAgentId ?? props.params.agentId ?? null;

  // 若用户打开了委派子会话，保持展示其所属主会话的协作看板，避免侧边栏变空。
  const candidateInfo = useAgent(candidateAgentId ?? "", (agent) => ({
    title: agent.title,
    delegated:
      agent.labels[ROUTER_LABELS.delegated] === "true" ||
      agent.metadata[ROUTER_LABELS.delegated] === "true",
    parentAgentId: agent.parentAgentId,
  }));
  const resolvedLeadAgentId =
    candidateAgentId !== null &&
    candidateInfo?.delegated === true &&
    candidateInfo.parentAgentId !== null
      ? candidateInfo.parentAgentId
      : candidateAgentId;
  const leadTitle = useAgent(resolvedLeadAgentId ?? "", (agent) => agent.title);

  return (
    <ActivityView
      key={`${props.host.id}:${resolvedLeadAgentId}`}
      theme={props.theme}
      host={props.host}
      layout={props.layout}
      workspaceId={props.workspaceId}
      leadAgentId={resolvedLeadAgentId}
      leadAgentTitle={leadTitle}
      openAgent={openAgent}
      openWorkspace={openWorkspace}
      tab={props.tab}
    />
  );
}
