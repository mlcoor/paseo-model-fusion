import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  formatDuration,
  formatObservationText,
  formatRelativeTime,
  formatRowActionText,
  formatRunStateText,
  formatSummaryText,
  latestActivity,
  roleLabel,
  type ActivityRow,
} from "./model.ts";
import { DEFAULT_ROUTER_SETTINGS, routerSettings } from "../../shared/settings.ts";
import { useActivitySnapshot } from "./useActivitySnapshot";

export interface ActivityViewProps extends PluginHostProps {
  leadAgentId: string | null;
  openAgent(agentId: string, hostId: string): void;
  compact?: boolean;
}

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export function ActivityRowView(props: {
  row: ActivityRow;
  nowMs: number;
  colors: PluginHostProps["theme"]["colors"];
  onOpen(agentId: string, hostId: string): void;
  showDetails: boolean;
}) {
  const { row, nowMs, colors, onOpen, showDetails } = props;
  const latest = latestActivity(row.recent);
  const pending = row.runState === "waiting_permission";
  const stateColor = pending
    ? colors.statusWarning
    : row.runState === "failed"
      ? colors.statusDanger
      : row.runState === "running"
        ? colors.accent
        : colors.foregroundMuted;
  return (
    <View style={[styles.rowCard, { backgroundColor: colors.surface1, borderColor: colors.border }]}>
      <View style={styles.rowMain}>
        <View style={styles.rowTitleGroup}>
          <Text style={[styles.rowTicket, { color: colors.foreground }]} numberOfLines={1}>
            {row.ticketShort}
          </Text>
          <Text style={[styles.rowMeta, { color: colors.foregroundMuted }]} numberOfLines={1}>
            {row.role} · {roleLabel(row.role)} · {row.modelLabel}
          </Text>
        </View>
        <View style={styles.rowStateGroup}>
          <Text style={[styles.rowState, { color: stateColor }]} numberOfLines={1}>
            {formatRunStateText(row, nowMs)}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={formatRowActionText(row)}
            onPress={() => onOpen(row.sessionRef, row.hostId)}
            style={({ pressed }) => [
              styles.rowAction,
              { backgroundColor: pressed ? colors.surface2 : colors.surface0, borderColor: colors.border },
            ]}
          >
            <Text style={[styles.rowActionText, { color: colors.foreground }]}>
              {formatRowActionText(row)}
            </Text>
          </Pressable>
        </View>
      </View>
      <View style={styles.rowFootnote}>
        <Text style={[styles.rowFootnoteText, { color: colors.foregroundMuted }]} numberOfLines={1}>
          {formatObservationText(row)}
          {latest !== undefined ? ` · 最近更新 ${formatRelativeTime(latest.at, nowMs)}` : ""}
        </Text>
        {showDetails ? (
          <Text style={[styles.rowFootnoteText, { color: colors.foregroundMuted }]} numberOfLines={1}>
            回合耗时 {formatDuration(row.startedAt, nowMs, row.runState === "ended" ? row.lastActivityAt : undefined)}
            {row.pendingPermissions > 0 ? ` · 待授权 ${row.pendingPermissions}` : ""}
          </Text>
        ) : null}
      </View>
      {showDetails ? (
        <View style={styles.activityList}>
          {row.recent.length === 0 ? (
            <Text style={[styles.activityItem, { color: colors.foregroundMuted }]}>
              运行中，暂无可见步骤
            </Text>
          ) : (
            row.recent.slice(0, 6).map((activity) => (
              <Text
                key={activity.key}
                style={[styles.activityItem, { color: colors.foregroundMuted }]}
                numberOfLines={1}
              >
                {activityCategoryText(activity.category)} · {activityOutcomeText(activity.outcome)} ·{" "}
                {formatRelativeTime(activity.at, nowMs)}
              </Text>
            ))
          )}
        </View>
      ) : null}
    </View>
  );
}

function activityCategoryText(category: string): string {
  switch (category) {
    case "read":
      return "读取";
    case "search":
      return "搜索";
    case "edit":
      return "编辑";
    case "execute":
      return "执行";
    case "verify":
      return "验证";
    default:
      return "其他";
  }
}

function activityOutcomeText(outcome: string): string {
  switch (outcome) {
    case "started":
      return "开始";
    case "succeeded":
      return "完成";
    case "failed":
      return "失败";
    default:
      return "状态未知";
  }
}

export function ActivityStrip(props: {
  rows: readonly ActivityRow[];
  nowMs: number;
  colors: PluginHostProps["theme"]["colors"];
  onOpen(agentId: string, hostId: string): void;
  onViewAll(): void;
}) {
  const { rows, nowMs, colors, onOpen, onViewAll } = props;
  if (rows.length === 0) return null;
  return (
    <View style={[styles.strip, { backgroundColor: colors.surface1, borderColor: colors.border }]}>
      <View style={styles.stripHeader}>
        <Text style={[styles.stripTitle, { color: colors.foreground }]}>协作</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="查看全部协作会话"
          onPress={onViewAll}
          style={styles.stripLink}
        >
          <Text style={[styles.stripLinkText, { color: colors.accent }]}>查看全部 ›</Text>
        </Pressable>
      </View>
      {rows.slice(0, 3).map((row) => (
        <View key={row.sessionRef} style={styles.stripRow}>
          <Text style={[styles.stripTicket, { color: colors.foreground }]} numberOfLines={1}>
            {row.ticketShort}
          </Text>
          <Text style={[styles.stripRole, { color: colors.foregroundMuted }]} numberOfLines={1}>
            {row.role}
          </Text>
          <Text style={[styles.stripState, { color: colors.foregroundMuted }]} numberOfLines={1}>
            {formatRunStateText(row, nowMs)}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={formatRowActionText(row)}
            onPress={() => onOpen(row.sessionRef, row.hostId)}
          >
            <Text style={[styles.stripAction, { color: colors.accent }]}>
              {formatRowActionText(row)}
            </Text>
          </Pressable>
        </View>
      ))}
    </View>
  );
}

export function ActivityView(props: ActivityViewProps) {
  const colors = props.theme.colors;
  const settings = useSettings(routerSettings);
  const defaultMode =
    settings.status === "ready"
      ? settings.values.collaborationMode
      : DEFAULT_ROUTER_SETTINGS.collaborationMode;
  const { snapshot, summary } = useActivitySnapshot({
    defaultMode,
    leadAgentId: props.leadAgentId,
    hostId: props.host.id,
  });
  const nowMs = useNow(1000);
  const [detailAgentId, setDetailAgentId] = useState<string | null>(null);
  const rows = snapshot.rows;
  const detailRow = useMemo(
    () => (detailAgentId === null ? undefined : rows.find((row) => row.sessionRef === detailAgentId)),
    [detailAgentId, rows],
  );
  const openAgent = useCallback(
    (agentId: string, hostId: string) => {
      props.openAgent(agentId, hostId);
    },
    [props],
  );
  if (detailRow !== undefined) {
    return (
      <ScrollView
        style={[styles.page, { backgroundColor: colors.surface0 }]}
        contentContainerStyle={styles.content}
      >
        <View style={styles.detailHeader}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="返回协作列表"
            onPress={() => setDetailAgentId(null)}
            style={[styles.backButton, { borderColor: colors.border, backgroundColor: colors.surface1 }]}
          >
            <Icon name="ChevronLeft" size={16} color={colors.foreground} />
            <Text style={[styles.backText, { color: colors.foreground }]}>返回</Text>
          </Pressable>
          <Text style={[styles.title, { color: colors.foreground }]}>
            {detailRow.ticketShort} · {detailRow.role}
          </Text>
        </View>
        <ActivityRowView
          row={detailRow}
          nowMs={nowMs}
          colors={colors}
          onOpen={openAgent}
          showDetails
        />
        <Text style={[styles.helpText, { color: colors.foregroundMuted }]}>
          本面板只读；权限处理与技术裁决请前往原会话。观测时间 {formatRelativeTime(snapshot.observedAt, nowMs)}。
        </Text>
      </ScrollView>
    );
  }
  return (
    <ScrollView
      style={[styles.page, { backgroundColor: colors.surface0 }]}
      contentContainerStyle={styles.content}
    >
      <View style={styles.listHeader}>
        <Text style={[styles.title, { color: colors.foreground }]}>Fusion 协作活动</Text>
        <Text style={[styles.subtitle, { color: colors.foregroundMuted }]}>
          {formatSummaryText(summary)} · 仅展示当前会话可见的直属搭档
          {snapshot.connection === "interrupted" ? " · 观测中断，保留最后快照" : ""}
        </Text>
      </View>
      {rows.length === 0 ? (
        <Text style={[styles.helpText, { color: colors.foregroundMuted }]}>
          当前会话未开启 Fusion 协作，或暂无直属融合子会话。
        </Text>
      ) : (
        rows.map((row) => (
          <Pressable
            key={row.sessionRef}
            accessibilityRole="button"
            accessibilityLabel={`查看 ${row.ticketShort} 详情`}
            onPress={() => setDetailAgentId(row.sessionRef)}
          >
            <ActivityRowView
              row={row}
              nowMs={nowMs}
              colors={colors}
              onOpen={openAgent}
              showDetails
            />
          </Pressable>
        ))
      )}
      <Text style={[styles.helpText, { color: colors.foregroundMuted }]}>
        观测时间 {formatRelativeTime(snapshot.observedAt, nowMs)}；详情只展示脱敏类别与相对时间。
      </Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  content: { padding: 12, gap: 10 },
  listHeader: { gap: 4 },
  detailHeader: { flexDirection: "row", alignItems: "center", gap: 10 },
  title: { fontSize: 16, fontWeight: "700" },
  subtitle: { fontSize: 12, lineHeight: 17 },
  helpText: { fontSize: 12, lineHeight: 17 },
  backButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  backText: { fontSize: 12, fontWeight: "600" },
  strip: { borderWidth: 1, borderRadius: 10, padding: 8, gap: 4 },
  stripHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  stripTitle: { fontSize: 12, fontWeight: "700" },
  stripLink: { paddingHorizontal: 4, paddingVertical: 2 },
  stripLinkText: { fontSize: 12, fontWeight: "600" },
  stripRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  stripTicket: { fontSize: 12, fontWeight: "600", maxWidth: 110 },
  stripRole: { fontSize: 11, maxWidth: 60 },
  stripState: { fontSize: 11, flex: 1 },
  stripAction: { fontSize: 11, fontWeight: "600" },
  rowCard: { borderWidth: 1, borderRadius: 10, padding: 10, gap: 6 },
  rowMain: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  rowTitleGroup: { flex: 1, gap: 2 },
  rowTicket: { fontSize: 13, fontWeight: "700" },
  rowMeta: { fontSize: 11 },
  rowStateGroup: { alignItems: "flex-end", gap: 4 },
  rowState: { fontSize: 11, fontWeight: "600" },
  rowAction: { borderWidth: 1, borderRadius: 7, paddingHorizontal: 8, paddingVertical: 4 },
  rowActionText: { fontSize: 11, fontWeight: "600" },
  rowFootnote: { gap: 2 },
  rowFootnoteText: { fontSize: 11 },
  activityList: { gap: 2 },
  activityItem: { fontSize: 11 },
});
