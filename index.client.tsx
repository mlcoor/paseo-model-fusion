import type {
  PluginClientContext,
  PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { useComposer, useSettings } from "@getpaseo/plugin/client";
import { Select } from "@getpaseo/plugin/client/ui";
import { settingsRpc } from "@getpaseo/plugin";
import { RouterSettingsScreen } from "./client/views/RouterSettingsScreen";
import {
  FusionActivityPanel,
  FusionActivityScreen,
  FusionChatFooter,
  FusionComposerPill,
} from "./client/activity/entries";
import {
  FUSION_ACTIVITY_PANEL_ID,
  FUSION_ACTIVITY_SCREEN_ID,
} from "./client/activity/model";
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
  const settings = useSettings(routerSettings);
  const metadata = composer.agent.metadata;
  if (metadata[ROUTER_LABELS.delegated] !== undefined) return null;
  const defaults = settings.status === "ready" ? settings.values : DEFAULT_ROUTER_SETTINGS;
  return (
    <Select
      title="路由指引"
      icon="Route"
      options={GUIDANCE_OPTIONS}
      value={resolveGuidance(defaults, metadata)}
      onValueChange={({ value }) => composer.setMetadata(guidancePatch(defaults, value))}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const removeSettingsScreen = client.addSettingsScreen({
    id: "router-settings",
    title: "模型路由",
    icon: "Route",
    Component: SettingsScreen,
  });
  const removeSlashCommand = client.addSlashCommand({
    name: ROUTER_SLASH_COMMAND_NAME,
    description: "注入模型路由编排指引并执行任务",
    argumentHint: "[任务说明]",
    context: "agent",
    async onSubmit({ args, paseo, rpc, agent }) {
      let settings = DEFAULT_ROUTER_SETTINGS;
      try {
        const raw = await rpc(settingsRpc(routerSettings.id).read, {});
        settings = parseRouterSettingsOrDefault(raw);
      } catch (error) {
        console.warn("paseo-model-router slash command settings read failed", error);
      }
      try {
        await paseo.agents
          .ref(agent.id)
          .send(buildSlashCommandPrompt(settings, args), { activeTurnBehavior: "queue" });
      } catch (error) {
        console.error("paseo-model-router slash command send failed", error);
      }
    },
  });
  const removeComposerItem = client.addComposerItem({
    id: "router-composer-controls",
    Component: RouterComposerControls,
  });
  const removeChatFooterItem = client.addChatFooterItem({
    id: "fusion-activity-footer",
    Component: FusionChatFooter,
  });
  const removeComposerPillItem = client.addComposerPillItem({
    id: "fusion-activity-pill",
    title: "Fusion 协作活动",
    Component: FusionComposerPill,
  });
  const removeActivityScreen = client.addScreen({
    id: FUSION_ACTIVITY_SCREEN_ID,
    title: "Fusion 协作活动",
    Component: FusionActivityScreen,
  });
  const removeActivityPanel = client.addAgentPanel({
    id: FUSION_ACTIVITY_PANEL_ID,
    title: "Fusion 协作活动",
    icon: "Users",
    Component: FusionActivityPanel,
  });
  return () => {
    removeSettingsScreen();
    removeSlashCommand();
    removeComposerItem();
    removeChatFooterItem();
    removeComposerPillItem();
    removeActivityScreen();
    removeActivityPanel();
  };
}
