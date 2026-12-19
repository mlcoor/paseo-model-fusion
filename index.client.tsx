import { useCallback, useState } from "react";
import { Pressable, StyleSheet, Switch, Text, View } from "react-native";
import type {
  PluginClientContext,
  PluginComposerItemProps,
  PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { useComposer, useSettings } from "@getpaseo/plugin/client";
import { Icon, Toggle, useToast } from "@getpaseo/plugin/client/ui";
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

function RoutingInstructionsToggle(props: PluginComposerItemProps) {
  const composer = useComposer();
  const settings = useSettings(routerSettings);
  const toast = useToast();
  const [pending, setPending] = useState(false);

  const defaultEnabled =
    settings.status === "ready"
      ? settings.values.autoInstructions
      : DEFAULT_ROUTER_SETTINGS.autoInstructions;
  const enabled = resolveInstructionsEnabled(
    defaultEnabled,
    composer.agent.metadata[ROUTER_LABELS.instructions],
  );

  const applyValue = useCallback(
    async (nextValue: boolean) => {
      if (pending) return;
      setPending(true);
      try {
        await composer.setMetadata({
          [ROUTER_LABELS.instructions]: toggleInstructionsOverride(defaultEnabled, nextValue),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        toast.error(message);
      } finally {
        setPending(false);
      }
    },
    [composer, defaultEnabled, pending, toast],
  );

  if (composer.agent.metadata[ROUTER_LABELS.delegated] !== undefined) return null;

  if (!props.layout.compact) {
    return (
      <Toggle
        title="路由指引"
        icon="Route"
        disabled={pending}
        value={enabled}
        onValueChange={({ value }) => applyValue(value)}
      />
    );
  }

  // Paseo's built-in Toggle opens a nested On/Off picker inside mobile overflow sheets.
  const colors = props.theme.colors;
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityState={{ checked: enabled, disabled: pending }}
      disabled={pending}
      onPress={() => void applyValue(!enabled)}
      style={({ pressed }) => [
        styles.sheetRow,
        pressed ? { backgroundColor: colors.surface2 } : undefined,
        pending ? styles.sheetRowDisabled : undefined,
      ]}
    >
      <View style={styles.sheetLabelGroup}>
        <Icon
          name="Route"
          size={16}
          color={enabled ? colors.accent : colors.foregroundMuted}
        />
        <Text style={[styles.sheetLabel, { color: colors.foreground }]}>路由指引</Text>
      </View>
      <Switch
        value={enabled}
        disabled={pending}
        onValueChange={(value) => void applyValue(value)}
        trackColor={{ false: colors.surface2, true: colors.accent }}
        thumbColor={colors.foreground}
      />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  sheetRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
  },
  sheetRowDisabled: {
    opacity: 0.6,
  },
  sheetLabelGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  sheetLabel: {
    fontSize: 15,
    fontWeight: "500",
  },
});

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
