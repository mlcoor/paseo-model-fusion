import { useCallback, useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type {
  PluginAgentPanelProps,
  PluginChatFooterItemProps,
  PluginComposerPillItemProps,
  PluginHostNavigationActions,
  PluginScreenProps,
} from "@getpaseo/plugin/client";
import {
  FUSION_ACTIVITY_SCREEN_ID,
  formatSummaryText,
  summarizeRows,
} from "./model.ts";
import { ActivityStrip, ActivityView } from "./ActivityView";
import { useActivitySnapshot } from "./useActivitySnapshot";

function useTicker(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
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

function useOpenFusionScreen(
  openScreen: (input: { screenId: string; params?: Record<string, string> }) => void,
  hostId: string,
  leadAgentId: string,
): () => void {
  return useCallback(() => {
    openScreen({
      screenId: FUSION_ACTIVITY_SCREEN_ID,
      params: { hostId, leadAgentId },
    });
  }, [hostId, leadAgentId, openScreen]);
}

export function FusionChatFooter(props: PluginChatFooterItemProps) {
  const { snapshot } = useActivitySnapshot({
    leadAgentId: props.agentId,
    hostId: props.host.id,
  });
  const nowMs = useTicker(1000);
  const openAll = useOpenFusionScreen(props.openScreen, props.host.id, props.agentId);
  if (snapshot.rows.length === 0) return null;
  return (
    <ActivityStrip
      rows={snapshot.rows}
      nowMs={nowMs}
      colors={props.theme.colors}
      onOpen={openAll}
      onViewAll={openAll}
    />
  );
}

export function FusionComposerPill(props: PluginComposerPillItemProps) {
  const { snapshot } = useActivitySnapshot({
    leadAgentId: props.agentId,
    hostId: props.host.id,
  });
  const openAll = useOpenFusionScreen(props.openScreen, props.host.id, props.agentId);
  if (snapshot.rows.length === 0) return null;
  return (
    <View style={pillStyles.wrap}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="打开 Fusion 协作活动"
        onPress={openAll}
        style={({ pressed }) => [
          pillStyles.pill,
          {
            backgroundColor: pressed ? props.theme.colors.surface2 : props.theme.colors.surface1,
            borderColor: props.theme.colors.border,
          },
        ]}
      >
        <Text style={[pillStyles.text, { color: props.theme.colors.foreground }]}>
          {formatSummaryText(summarizeRows(snapshot.rows))}
        </Text>
      </Pressable>
    </View>
  );
}

export function FusionActivityScreen(props: PluginScreenProps) {
  const leadAgentId = props.params.hostId === props.host.id ? props.params.leadAgentId ?? null : null;
  const openAgent = useOpenAgent(props.navigation);
  return (
    <ActivityView
      theme={props.theme}
      host={props.host}
      layout={props.layout}
      leadAgentId={leadAgentId}
      openAgent={openAgent}
    />
  );
}

export function FusionActivityPanel(props: PluginAgentPanelProps) {
  const openAgent = useOpenAgent(props.navigation);
  return (
    <ActivityView
      theme={props.theme}
      host={props.host}
      layout={props.layout}
      leadAgentId={props.params.agentId}
      openAgent={openAgent}
    />
  );
}

const pillStyles = StyleSheet.create({
  wrap: { paddingHorizontal: 4 },
  pill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  text: { fontSize: 12, fontWeight: "600" },
});
