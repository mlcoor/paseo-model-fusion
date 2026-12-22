import { useCallback, useMemo, useRef, useState } from "react";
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
  COLLABORATION_MODE_LABELS,
  ROUTER_LABELS,
  ROUTER_SLASH_COMMAND_NAME,
  buildSlashCommandPrompt,
  parseRouterSettingsOrDefault,
  resolveCollaborationModeFromMetadata,
  resolveInstructionsEnabled,
  toggleInstructionsOverride,
} from "./shared/instructions";
import {
  DEFAULT_ROUTER_SETTINGS,
  routerSettings,
  toggleCollaborationModeOverride,
} from "./shared/settings";
import { createMetadataWriter } from "./shared/metadata";

function SettingsScreen(props: PluginSurfaceProps) {
  return <RouterSettingsScreen {...props} />;
}

function RouterComposerControls(props: PluginComposerItemProps) {
  const composer = useComposer();
  const settings = useSettings(routerSettings);
  const toast = useToast();
  const [instructionsPending, setInstructionsPending] = useState(false);
  const [modePending, setModePending] = useState(false);

  const defaultEnabled =
    settings.status === "ready"
      ? settings.values.autoInstructions
      : DEFAULT_ROUTER_SETTINGS.autoInstructions;
  const defaultMode =
    settings.status === "ready"
      ? settings.values.collaborationMode
      : DEFAULT_ROUTER_SETTINGS.collaborationMode;
  const enabled = resolveInstructionsEnabled(
    defaultEnabled,
    composer.agent.metadata[ROUTER_LABELS.instructions],
  );
  const collaborationMode = resolveCollaborationModeFromMetadata(
    defaultMode,
    composer.agent.metadata,
  );
  const fusionEnabled = collaborationMode === "fusion";

  const composerRef = useRef(composer);
  composerRef.current = composer;
  const metadataWriter = useMemo(
    () =>
      createMetadataWriter(
        (key) => composerRef.current.agent.metadata[key],
        (patch) => composerRef.current.setMetadata(patch),
      ),
    [],
  );

  const applyInstructions = useCallback(
    async (nextValue: boolean) => {
      if (instructionsPending) return;
      setInstructionsPending(true);
      try {
        await metadataWriter.update(ROUTER_LABELS.instructions, () =>
          toggleInstructionsOverride(defaultEnabled, nextValue),
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        toast.error(message);
      } finally {
        setInstructionsPending(false);
      }
    },
    [defaultEnabled, instructionsPending, metadataWriter, toast],
  );

  const applyMode = useCallback(
    async (nextFusion: boolean) => {
      if (modePending) return;
      setModePending(true);
      try {
        await metadataWriter.update(ROUTER_LABELS.collaborationMode, () =>
          toggleCollaborationModeOverride(
            defaultMode,
            nextFusion ? "fusion" : "classic",
          ),
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        toast.error(message);
      } finally {
        setModePending(false);
      }
    },
    [defaultMode, metadataWriter, modePending, toast],
  );

  if (composer.agent.metadata[ROUTER_LABELS.delegated] !== undefined) return null;

  if (!props.layout.compact) {
    return (
      <>
        <Toggle
          title="路由指引"
          icon="Route"
          disabled={instructionsPending}
          value={enabled}
          onValueChange={({ value }) => applyInstructions(value)}
        />
        <Toggle
          title={COLLABORATION_MODE_LABELS.fusion}
          icon="Users"
          disabled={modePending}
          value={fusionEnabled}
          onValueChange={({ value }) => applyMode(value)}
        />
      </>
    );
  }

  // Paseo's built-in Toggle opens a nested On/Off picker inside mobile overflow sheets.
  const colors = props.theme.colors;
  return (
    <View style={styles.sheetGroup}>
      <Pressable
        accessibilityRole="switch"
        accessibilityState={{ checked: enabled, disabled: instructionsPending }}
        disabled={instructionsPending}
        onPress={() => void applyInstructions(!enabled)}
        style={({ pressed }) => [
          styles.sheetRow,
          pressed ? { backgroundColor: colors.surface2 } : undefined,
          instructionsPending ? styles.sheetRowDisabled : undefined,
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
        <View pointerEvents="none">
          <Switch
            value={enabled}
            disabled={instructionsPending}
            trackColor={{ false: colors.surface2, true: colors.accent }}
            thumbColor={colors.foreground}
          />
        </View>
      </Pressable>
      <Pressable
        accessibilityRole="switch"
        accessibilityState={{ checked: fusionEnabled, disabled: modePending }}
        disabled={modePending}
        onPress={() => void applyMode(!fusionEnabled)}
        style={({ pressed }) => [
          styles.sheetRow,
          pressed ? { backgroundColor: colors.surface2 } : undefined,
          modePending ? styles.sheetRowDisabled : undefined,
        ]}
      >
        <View style={styles.sheetLabelGroup}>
          <Icon
            name="Users"
            size={16}
            color={fusionEnabled ? colors.accent : colors.foregroundMuted}
          />
          <Text style={[styles.sheetLabel, { color: colors.foreground }]}>
            {COLLABORATION_MODE_LABELS.fusion}
          </Text>
        </View>
        <View pointerEvents="none">
          <Switch
            value={fusionEnabled}
            disabled={modePending}
            trackColor={{ false: colors.surface2, true: colors.accent }}
            thumbColor={colors.foreground}
          />
        </View>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  sheetGroup: {
    gap: 2,
  },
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
