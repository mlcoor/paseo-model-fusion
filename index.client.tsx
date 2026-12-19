import type { PluginClientContext, PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useComposer, useSettings } from "@getpaseo/plugin/client";
import { Toggle } from "@getpaseo/plugin/client/ui";
import { settingsRpc } from "@getpaseo/plugin";
import { RouterSettingsScreen } from "./client/views/RouterSettingsScreen";
import {
  ROUTER_LABELS,
  ROUTER_SLASH_COMMAND_NAME,
  buildSlashCommandPrompt,
  parseRouterSettingsOrDefault,
  resolveInstructionsEnabled,
  toggleInstructionsOverride,
} from "./shared/instructions";
import { DEFAULT_ROUTER_SETTINGS, routerSettings } from "./shared/settings";

function SettingsScreen(props: PluginSurfaceProps) {
  return <RouterSettingsScreen {...props} />;
}

function RoutingInstructionsToggle() {
  const composer = useComposer();
  const settings = useSettings(routerSettings);
  if (composer.agent.metadata[ROUTER_LABELS.delegated] !== undefined) return null;

  const defaultEnabled =
    settings.status === "ready"
      ? settings.values.autoInstructions
      : DEFAULT_ROUTER_SETTINGS.autoInstructions;
  const enabled = resolveInstructionsEnabled(
    defaultEnabled,
    composer.agent.metadata[ROUTER_LABELS.instructions],
  );

  return (
    <Toggle
      title="路由指引"
      icon="Route"
      value={enabled}
      onValueChange={({ value }) =>
        composer.setMetadata({
          [ROUTER_LABELS.instructions]: toggleInstructionsOverride(defaultEnabled, value),
        })
      }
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
    id: "routing-instructions-toggle",
    Component: RoutingInstructionsToggle,
  });
  return () => {
    removeSettingsScreen();
    removeSlashCommand();
    removeComposerItem();
  };
}
