import type {
  PluginClientContext,
  PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { useComposer, useSettings } from "@getpaseo/plugin/client";
import { guidanceSource, pendingGuidanceReminder } from "./shared/guidance-sync";
import { Select, useToast } from "@getpaseo/plugin/client/ui";
import { settingsRpc } from "@getpaseo/plugin";
import { RouterSettingsScreen } from "./client/views/RouterSettingsScreen";
import {
  FusionActivityPanel,
  FusionComposerPill,
  fusionActivityPanelParams,
} from "./client/activity/entries";
import { FUSION_ACTIVITY_PANEL_ID } from "./client/activity/model";
import {
  ROUTER_LABELS,
  ROUTER_SLASH_COMMAND_NAME,
  buildSlashCommandPrompt,
  parseRouterSettingsOrDefault,
} from "./shared/instructions";
import {
  DEFAULT_ROUTER_SETTINGS,
  routerSettings,
} from "./shared/settings";
import { GUIDANCE_OPTIONS, guidancePatch, resolveGuidance } from "./shared/metadata";

function SettingsScreen(props: PluginSurfaceProps) {
  return <RouterSettingsScreen {...props} />;
}

function RouterComposerControls() {
  const composer = useComposer();
  const toast = useToast();
  const settings = useSettings(routerSettings);
  const metadata = composer.agent.metadata;
  if (metadata[ROUTER_LABELS.delegated] !== undefined) return null;
  const defaults = settings.status === "ready" ? settings.values : DEFAULT_ROUTER_SETTINGS;
  const current = resolveGuidance(defaults, metadata);
  return (
    <Select
      title="Fusion 协作"
      icon="Route"
      options={GUIDANCE_OPTIONS}
      value={current}
      onValueChange={async ({ value }) => {
        if (value === current) return;
        await composer.setMetadata(guidancePatch(defaults, value));
        const reminder = pendingGuidanceReminder(composer.context, composer.attachments);
        if (!reminder) return;
        try {
          composer.addAttachment(reminder);
        } catch {
          toast.show("已切换协作指引。同步提醒添加失败，可在下一条消息中说明已切档。", { variant: "warning" });
        }
      }}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const removeGuidanceSource = client.addAttachmentSource(guidanceSource);
  const removeSettingsScreen = client.addSettingsScreen({
    id: "fusion-settings",
    title: "模型协作",
    icon: "Route",
    Component: SettingsScreen,
  });
  const removeSlashCommand = client.addSlashCommand({
    name: ROUTER_SLASH_COMMAND_NAME,
    description: "注入模型协作编排指引并执行任务",
    argumentHint: "[任务说明]",
    context: "agent",
    async onSubmit({ args, paseo, rpc, agent }) {
      let settings = DEFAULT_ROUTER_SETTINGS;
      try {
        const raw = await rpc(settingsRpc(routerSettings.id).read, {});
        settings = parseRouterSettingsOrDefault(raw);
      } catch (error) {
        console.warn("paseo-model-fusion slash command settings read failed", error);
      }
      try {
        await paseo.agents
          .ref(agent.id)
          .send(buildSlashCommandPrompt(settings, args), { activeTurnBehavior: "queue" });
      } catch (error) {
        console.error("paseo-model-fusion slash command send failed", error);
      }
    },
  });
  const removeComposerItem = client.addComposerItem({
    id: "fusion-composer-controls",
    Component: RouterComposerControls,
  });
  const removeComposerPillItem = client.addComposerPillItem({
    id: "fusion-activity-pill",
    title: "Fusion 协作",
    Component: FusionComposerPill,
  });
  const removeActivityPanel = client.addWorkspacePanel({
    id: FUSION_ACTIVITY_PANEL_ID,
    title: "Fusion 协作",
    icon: "Users",
    locations: ["explorer"],
    minWidth: 420,
    params: fusionActivityPanelParams,
    Component: FusionActivityPanel,
  });
  const removeOpenPanelCommand = client.addCommandCenterItem({
    id: "open-fusion-activity",
    title: "打开 Fusion 协作侧边栏",
    icon: "Users",
    context: "agent",
    keywords: ["fusion", "router", "ticket", "sidekick", "协作", "工单", "侧边栏"],
    onSelect({ agent, workspaceLayout }) {
      workspaceLayout.open(
        { panelId: FUSION_ACTIVITY_PANEL_ID, params: { agentId: agent.id } },
        { placement: { type: "explorer" }, intent: "reveal" },
      );
      workspaceLayout.explorer.show();
    },
  });
  return () => {
    removeGuidanceSource();
    removeSettingsScreen();
    removeSlashCommand();
    removeComposerItem();
    removeComposerPillItem();
    removeActivityPanel();
    removeOpenPanelCommand();
  };
}
