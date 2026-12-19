import { useCallback, useState } from "react";
import type {
  PluginClientContext,
  PluginComposerPillItemProps,
  PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { getPaseoClient, useAgent, useSettings } from "@getpaseo/plugin/client";
import { ComposerPill, useToast } from "@getpaseo/plugin/client/ui";
import { settingsRpc } from "@getpaseo/plugin";
import { RouterSettingsScreen } from "./client/views/RouterSettingsScreen";
import {
  ROUTER_LABELS,
  ROUTER_SLASH_COMMAND_NAME,
  buildSlashCommandPrompt,
  formatInstructionModeName,
  formatInstructionModePillLabel,
  parseRouterSettingsOrDefault,
  resolveEffectiveInstructionMode,
  toggleFullGuideOverride,
} from "./shared/instructions";
import { DEFAULT_ROUTER_SETTINGS, routerSettings } from "./shared/settings";

function SettingsScreen(props: PluginSurfaceProps) {
  return <RouterSettingsScreen {...props} />;
}

function RoutingGuidePill(props: PluginComposerPillItemProps) {
  const agent = useAgent(props.agentId);
  const settings = useSettings(routerSettings);
  const toast = useToast();
  const [pending, setPending] = useState(false);

  const defaultMode =
    settings.status === "ready"
      ? settings.values.instructionMode
      : DEFAULT_ROUTER_SETTINGS.instructionMode;
  const currentOverride = agent?.metadata[ROUTER_LABELS.fullGuide];
  const effectiveMode = resolveEffectiveInstructionMode(defaultMode, currentOverride);

  const handlePress = useCallback(async () => {
    if (agent === null || pending) return;
    setPending(true);
    try {
      const nextOverride = toggleFullGuideOverride(defaultMode, currentOverride);
      const nextMode = resolveEffectiveInstructionMode(defaultMode, nextOverride);
      const handle = getPaseoClient(props.host.id).agents.ref(props.agentId);
      await handle.setMetadata({ [ROUTER_LABELS.fullGuide]: nextOverride });
      if (agent.status !== "running" && agent.status !== "initializing") {
        await handle.reload();
        toast.show(`路由指引已切换为：${formatInstructionModeName(nextMode)}`, {
          variant: "success",
        });
        return;
      }
      toast.show("已保存路由指引切换，将在下次重开会话时生效");
    } catch (error) {
      console.error("paseo-model-router routing pill toggle failed", error);
      toast.show("切换路由指引失败", { variant: "error" });
    } finally {
      setPending(false);
    }
  }, [agent, currentOverride, defaultMode, pending, props.agentId, props.host.id, toast]);

  if (agent === null) return null;
  if (agent.metadata[ROUTER_LABELS.delegated] !== undefined) return null;

  return (
    <ComposerPill
      icon="Route"
      label={formatInstructionModePillLabel(effectiveMode)}
      title="点击切换本会话的路由指引级别"
      disabled={pending}
      onPress={() => void handlePress()}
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
    description: "注入模型路由完整编排指引并执行任务",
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
  const removeComposerPill = client.addComposerPillItem({
    id: "routing-guide-pill",
    title: "路由指引",
    Component: RoutingGuidePill,
  });
  return () => {
    removeSettingsScreen();
    removeSlashCommand();
    removeComposerPill();
  };
}
