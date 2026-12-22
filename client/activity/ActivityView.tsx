import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { AgentChat, copyText, Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import {
  activityDisplayLabel,
  formatAgentTitle,
  formatCountsText,
  formatDuration,
  formatObservationText,
  formatRelativeTime,
  formatRowActionText,
  formatRunStateBadge,
  formatRunStateText,
  formatSummaryText,
  isActiveRunState,
  latestActivity,
  latestFailedActivity,
  partitionTicketGroups,
  roleLabel,
  type Activity,
  type ActivityRow,
  type OtherLeadSummary,
  type TicketGroup,
} from "./model.ts";
import { useActivitySnapshot, useWorkspaceOtherLeads } from "./useActivitySnapshot";

export interface ActivityViewProps extends PluginHostProps {
  workspaceId: string;
  leadAgentId: string | null;
  leadAgentTitle?: string | null;
  openAgent(agentId: string, hostId: string): void;
  openWorkspace?(workspaceId: string, hostId: string): void;
}

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

function outcomeLabel(outcome: Activity["outcome"]): string {
  switch (outcome) {
    case "started":
      return "进行中";
    case "succeeded":
      return "完成";
    case "failed":
      return "失败";
    default:
      return "已取消";
  }
}

function stateAccentColor(
  runState: ActivityRow["runState"],
  colors: PluginHostProps["theme"]["colors"],
): string {
  switch (runState) {
    case "waiting_permission":
      return colors.statusWarning;
    case "failed":
      return colors.statusDanger;
    case "running":
      return colors.accent;
    default:
      return colors.foregroundMuted;
  }
}

function cardBorderColor(
  runState: ActivityRow["runState"],
  colors: PluginHostProps["theme"]["colors"],
): string {
  switch (runState) {
    case "waiting_permission":
      return colors.statusWarning;
    case "failed":
      return colors.statusDanger;
    case "running":
      return colors.accent;
    default:
      return colors.border;
  }
}

const LONG_TEXT_THRESHOLD = 110;
const INITIAL_VISIBLE_STEPS = 10;

function useCopyAction(): (text: string, label?: string) => void {
  const toast = useToast();
  return useCallback(
    (text: string, label?: string) => {
      if (text.length === 0) return;
      void copyText(text).then(
        () => toast.show(label ? `已复制${label}` : "已复制", { variant: "success" }),
        () => toast.error("复制失败"),
      );
    },
    [toast],
  );
}

function ActivityStepList(props: {
  activities: readonly Activity[];
  nowMs: number;
  colors: PluginHostProps["theme"]["colors"];
  smallFont: number;
  onCopy(text: string, label?: string): void;
}) {
  const { activities, nowMs, colors, smallFont, onCopy } = props;
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [showAllSteps, setShowAllSteps] = useState(false);
  const toggleKey = useCallback((key: string) => {
    setExpandedKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  if (activities.length === 0) {
    return (
      <Text style={[styles.stepMeta, { color: colors.foregroundMuted, fontSize: smallFont }]}>
        暂无工具步骤记录
      </Text>
    );
  }
  const hasMoreSteps = activities.length > INITIAL_VISIBLE_STEPS;
  const visibleActivities =
    hasMoreSteps && !showAllSteps ? activities.slice(0, INITIAL_VISIBLE_STEPS) : activities;
  const remainingCount = activities.length - visibleActivities.length;

  return (
    <View style={[styles.stepList, { borderTopColor: colors.border }]}>
      {visibleActivities.map((activity) => {
        const outcomeColor =
          activity.outcome === "failed"
            ? colors.statusDanger
            : activity.outcome === "started"
              ? colors.accent
              : colors.foregroundMuted;
        const bodyText = activity.summary.length > 0 ? activity.summary : activity.toolName;
        const errorText =
          activity.outcome === "failed"
            ? activity.error ?? "工具返回失败（无详细错误输出）"
            : undefined;
        const isLong =
          bodyText.length > LONG_TEXT_THRESHOLD ||
          (errorText !== undefined && errorText.length > LONG_TEXT_THRESHOLD);
        const stepExpanded = expandedKeys.has(activity.key);
        const copyPayload = errorText !== undefined ? `${bodyText}\n原因：${errorText}` : bodyText;

        // 文本节点放在普通 View 中并启用 selectable，避免外层 Pressable 拦截鼠标拖拽选中。
        return (
          <View key={activity.key} style={styles.stepRow}>
            <View style={styles.stepHeader}>
              <Text
                selectable
                style={[styles.stepTag, { color: outcomeColor, fontSize: smallFont }]}
                numberOfLines={1}
              >
                {activityDisplayLabel(activity)} · {outcomeLabel(activity.outcome)}
              </Text>
              <Text style={[styles.stepMeta, { color: colors.foregroundMuted, fontSize: smallFont }]}>
                {formatRelativeTime(activity.at, nowMs)}
              </Text>
            </View>
            <Text
              selectable
              style={[styles.stepSummary, { color: colors.foreground, fontSize: smallFont }]}
              numberOfLines={isLong && !stepExpanded ? 3 : undefined}
            >
              {bodyText}
            </Text>
            {errorText !== undefined ? (
              <Text
                selectable
                style={[styles.stepError, { color: colors.statusDanger, fontSize: smallFont }]}
                numberOfLines={isLong && !stepExpanded ? 3 : undefined}
              >
                原因：{errorText}
              </Text>
            ) : null}
            <View style={styles.inlineControls}>
              {isLong ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={stepExpanded ? "收起步骤全文" : "展开步骤全文"}
                  onPress={() => toggleKey(activity.key)}
                  style={styles.inlineLink}
                >
                  <Text style={[styles.expandHint, { color: colors.accent, fontSize: smallFont }]}>
                    {stepExpanded ? "收起" : "展开全文"}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="复制该步骤内容"
                onPress={() => onCopy(copyPayload, "步骤内容")}
                style={styles.inlineLink}
              >
                <Text style={[styles.expandHint, { color: colors.foregroundMuted, fontSize: smallFont }]}>
                  复制
                </Text>
              </Pressable>
            </View>
          </View>
        );
      })}
      {hasMoreSteps ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={showAllSteps ? "仅显示最近 10 条步骤" : `展开其余 ${remainingCount} 条步骤`}
          onPress={() => setShowAllSteps((value) => !value)}
          style={[styles.subToggle, { borderColor: colors.border, backgroundColor: colors.surface0 }]}
        >
          <Icon
            name={showAllSteps ? "ChevronUp" : "ChevronDown"}
            size={13}
            color={colors.foregroundMuted}
          />
          <Text style={[styles.subToggleText, { color: colors.foregroundMuted, fontSize: smallFont }]}>
            {showAllSteps
              ? `收起为最近 ${INITIAL_VISIBLE_STEPS} 条`
              : `显示其余 ${remainingCount} 条（共 ${activities.length} 条）`}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function SidekickCard(props: {
  row: ActivityRow;
  nowMs: number;
  colors: PluginHostProps["theme"]["colors"];
  baseFont: number;
  smallFont: number;
  expanded: boolean;
  onToggleExpand(agentId: string): void;
  onPreview(row: ActivityRow): void;
  onOpen(agentId: string, hostId: string): void;
  onCopy(text: string, label?: string): void;
}) {
  const { row, nowMs, colors, baseFont, smallFont, expanded, onCopy } = props;
  const [liveExpanded, setLiveExpanded] = useState(false);
  const [failedPreviewExpanded, setFailedPreviewExpanded] = useState(false);
  const [messageExpanded, setMessageExpanded] = useState(false);
  const badgeColor = stateAccentColor(row.runState, colors);
  const borderColor = cardBorderColor(row.runState, colors);
  const latest = latestActivity(row.recent);
  const latestFailed = latestFailedActivity(row.recent);
  const failureReason = row.lastError ?? latestFailed?.error ?? latest?.error;
  const liveText = formatRunStateText(row, nowMs);
  const liveErrorText =
    row.runState === "failed" && failureReason !== undefined
      ? failureReason
      : latest?.outcome === "failed"
        ? latest.error ?? "工具返回失败（无详细错误输出）"
        : undefined;
  const liveIsLong =
    liveText.length > LONG_TEXT_THRESHOLD ||
    (liveErrorText !== undefined && liveErrorText.length > LONG_TEXT_THRESHOLD);
  const failedPreviewText =
    latestFailed !== undefined
      ? `失败步骤（${activityDisplayLabel(latestFailed)}）：${latestFailed.error ?? latestFailed.summary}`
      : undefined;
  const failedPreviewIsLong =
    failedPreviewText !== undefined && failedPreviewText.length > LONG_TEXT_THRESHOLD;
  const countsText = formatCountsText(row.counts);
  const durationText = formatDuration(
    row.startedAt,
    nowMs,
    row.runState === "ended" || row.runState === "failed" ? row.lastActivityAt : undefined,
  );
  const metaParts = [
    `${row.role}（${roleLabel(row.role)}）`,
    row.modelLabel,
    ...(row.thinkingOptionId ? [row.thinkingOptionId] : []),
    durationText,
    ...(row.collaborationMode === "classic" ? ["Classic"] : []),
  ];

  return (
    <View style={[styles.card, { backgroundColor: colors.surface1, borderColor }]}>
      <View style={styles.cardTitleRow}>
        <Text
          selectable
          style={[styles.cardTitle, { color: colors.foreground, fontSize: baseFont }]}
          numberOfLines={expanded ? undefined : 2}
        >
          {formatAgentTitle(row)}
        </Text>
        <Text style={[styles.stateBadge, { color: badgeColor, fontSize: smallFont }]}>
          {formatRunStateBadge(row)}
        </Text>
      </View>

      <Text
        selectable
        style={[styles.metaText, { color: colors.foregroundMuted, fontSize: smallFont }]}
        numberOfLines={expanded ? undefined : 2}
      >
        {metaParts.join(" · ")}
      </Text>

      {row.runState === "running" || row.runState === "waiting_permission" || row.runState === "failed" ? (
        <View style={[styles.liveBox, { backgroundColor: colors.surface0, borderColor: colors.border }]}>
          <Text
            selectable
            style={[styles.liveText, { color: colors.foreground, fontSize: smallFont }]}
            numberOfLines={liveIsLong && !liveExpanded ? 3 : undefined}
          >
            {liveText}
          </Text>
          {liveErrorText !== undefined ? (
            <Text
              selectable
              style={[styles.stepError, { color: colors.statusDanger, fontSize: smallFont }]}
              numberOfLines={liveIsLong && !liveExpanded ? 3 : undefined}
            >
              原因：{liveErrorText}
            </Text>
          ) : null}
          <View style={styles.inlineControls}>
            {liveIsLong ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={liveExpanded ? "收起当前步骤全文" : "展开当前步骤全文"}
                onPress={() => setLiveExpanded((value) => !value)}
                style={styles.inlineLink}
              >
                <Text style={[styles.expandHint, { color: colors.accent, fontSize: smallFont }]}>
                  {liveExpanded ? "收起" : "展开全文"}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="复制当前状态内容"
              onPress={() =>
                onCopy(
                  liveErrorText !== undefined ? `${liveText}\n原因：${liveErrorText}` : liveText,
                  "状态内容",
                )
              }
              style={styles.inlineLink}
            >
              <Text style={[styles.expandHint, { color: colors.foregroundMuted, fontSize: smallFont }]}>
                复制
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {row.runState === "ended" && !expanded && failedPreviewText !== undefined ? (
        <View style={[styles.liveBox, { backgroundColor: colors.surface0, borderColor: colors.statusDanger }]}>
          <Text
            selectable
            style={[styles.stepError, { color: colors.statusDanger, fontSize: smallFont }]}
            numberOfLines={failedPreviewIsLong && !failedPreviewExpanded ? 2 : undefined}
          >
            {failedPreviewText}
          </Text>
          <View style={styles.inlineControls}>
            {failedPreviewIsLong ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={failedPreviewExpanded ? "收起失败步骤详情" : "展开失败步骤详情"}
                onPress={() => setFailedPreviewExpanded((value) => !value)}
                style={styles.inlineLink}
              >
                <Text style={[styles.expandHint, { color: colors.accent, fontSize: smallFont }]}>
                  {failedPreviewExpanded ? "收起" : "展开全文"}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="复制失败步骤原因"
              onPress={() => onCopy(failedPreviewText, "失败原因")}
              style={styles.inlineLink}
            >
              <Text style={[styles.expandHint, { color: colors.foregroundMuted, fontSize: smallFont }]}>
                复制
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {row.latestMessage !== undefined ? (
        <View style={styles.messageBlock}>
          <Text
            selectable
            style={[styles.messageExcerpt, { color: colors.foregroundMuted, fontSize: smallFont }]}
            numberOfLines={row.latestMessage.length > LONG_TEXT_THRESHOLD && !messageExpanded ? 3 : undefined}
          >
            {row.latestMessage}
          </Text>
          <View style={styles.inlineControls}>
            {row.latestMessage.length > LONG_TEXT_THRESHOLD ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={messageExpanded ? "收起回复全文" : "展开回复全文"}
                onPress={() => setMessageExpanded((value) => !value)}
                style={styles.inlineLink}
              >
                <Text style={[styles.expandHint, { color: colors.accent, fontSize: smallFont }]}>
                  {messageExpanded ? "收起" : "展开全文"}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="复制回复内容"
              onPress={() => onCopy(row.latestMessage ?? "", "回复内容")}
              style={styles.inlineLink}
            >
              <Text style={[styles.expandHint, { color: colors.foregroundMuted, fontSize: smallFont }]}>
                复制
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      <View style={styles.cardFooter}>
        <View style={styles.cardFooterLeft}>
          {countsText.length > 0 ? (
            <Text
              style={[
                styles.countsText,
                {
                  color: row.counts.failed > 0 ? colors.statusDanger : colors.foregroundMuted,
                  fontSize: smallFont,
                },
              ]}
            >
              {countsText}
            </Text>
          ) : (
            <Text style={[styles.countsText, { color: colors.foregroundMuted, fontSize: smallFont }]}>
              {formatObservationText(row)}
            </Text>
          )}
          {row.recent.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={expanded ? "收起步骤详情" : "展开步骤详情"}
              onPress={() => props.onToggleExpand(row.sessionRef)}
              style={styles.inlineLink}
            >
              <Text style={[styles.inlineLinkText, { color: colors.accent, fontSize: smallFont }]}>
                {expanded ? "收起 ▴" : `步骤 (${row.recent.length}) ▾`}
              </Text>
            </Pressable>
          ) : null}
        </View>

        <View style={styles.actionGroup}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`在侧边栏预览 ${formatAgentTitle(row)}`}
            onPress={() => props.onPreview(row)}
            style={({ pressed }) => [
              styles.actionButton,
              {
                backgroundColor: pressed ? colors.surface2 : colors.surface0,
                borderColor: colors.border,
              },
            ]}
          >
            <Text style={[styles.actionButtonText, { color: colors.foreground, fontSize: smallFont }]}>
              预览
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={formatRowActionText(row)}
            onPress={() => props.onOpen(row.sessionRef, row.hostId)}
            style={({ pressed }) => [
              styles.actionButton,
              {
                backgroundColor: pressed ? colors.surface2 : colors.surface0,
                borderColor: row.runState === "waiting_permission" ? colors.statusWarning : colors.border,
              },
            ]}
          >
            <Text
              style={[
                styles.actionButtonText,
                {
                  color: row.runState === "waiting_permission" ? colors.statusWarning : colors.foreground,
                  fontSize: smallFont,
                },
              ]}
            >
              {formatRowActionText(row)}
            </Text>
          </Pressable>
        </View>
      </View>

      {expanded ? (
        <ActivityStepList
          activities={row.recent}
          nowMs={nowMs}
          colors={colors}
          smallFont={smallFont}
          onCopy={onCopy}
        />
      ) : null}
    </View>
  );
}

function TicketGroupSection(props: {
  group: TicketGroup;
  hostId: string;
  nowMs: number;
  colors: PluginHostProps["theme"]["colors"];
  baseFont: number;
  smallFont: number;
  collapsible?: boolean;
  collapsed?: boolean;
  onToggleCollapse?(): void;
  expandedStepIds: ReadonlySet<string>;
  onToggleStepExpand(agentId: string): void;
  onPreview(row: ActivityRow): void;
  onOpenAgent(agentId: string, hostId: string): void;
  onOpenWorkspace?(workspaceId: string, hostId: string): void;
  onCopy(text: string, label?: string): void;
}) {
  const { group, hostId, colors, baseFont, smallFont } = props;
  const [showInactiveInActiveGroup, setShowInactiveInActiveGroup] = useState(false);
  const workspace = group.workspace;
  const showWorkspaceRow =
    workspace !== null &&
    (workspace.branch !== null || workspace.diffStat !== null || workspace.kind === "worktree");
  const isCollapsed = props.collapsible === true && props.collapsed === true;
  const activeRows = group.rows.filter((row) => isActiveRunState(row.runState));
  const inactiveRows = group.rows.filter((row) => !isActiveRunState(row.runState));
  const hasMixedActiveAndInactive = activeRows.length > 0 && inactiveRows.length > 0;
  const visibleRows = hasMixedActiveAndInactive && !showInactiveInActiveGroup ? activeRows : group.rows;
  const failedCount = group.rows.filter((row) => row.runState === "failed").length;

  const headerContent = (
    <View style={styles.ticketTitleRow}>
      <Icon
        name={props.collapsible ? (isCollapsed ? "ChevronRight" : "ChevronDown") : "FolderGit2"}
        size={14}
        color={props.collapsible ? colors.foregroundMuted : colors.accent}
      />
      <Text
        selectable={!props.collapsible}
        style={[styles.ticketId, { color: colors.foreground, fontSize: baseFont }]}
        numberOfLines={1}
      >
        {group.ticketRef}
      </Text>
      {failedCount > 0 ? (
        <Text style={[styles.stateBadge, { color: colors.statusDanger, fontSize: smallFont }]}>
          {failedCount} 失败
        </Text>
      ) : null}
      <Text style={[styles.ticketCount, { color: colors.foregroundMuted, fontSize: smallFont }]}>
        {group.rows.length} 会话
      </Text>
    </View>
  );

  return (
    <View style={styles.ticketSection}>
      <View style={styles.ticketHeader}>
        {props.collapsible ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${isCollapsed ? "展开" : "收起"}工单 ${group.ticketRef}`}
            onPress={props.onToggleCollapse}
            style={({ pressed }) => [
              styles.collapsibleHeader,
              {
                backgroundColor: pressed ? colors.surface2 : colors.surface1,
                borderColor: colors.border,
              },
            ]}
          >
            {headerContent}
            {showWorkspaceRow && workspace !== null ? (
              <View style={styles.compactWorkspaceRow}>
                {workspace.branch !== null ? (
                  <Text
                    style={[styles.branchText, { color: colors.foregroundMuted, fontSize: smallFont }]}
                    numberOfLines={1}
                  >
                    {workspace.branch}
                  </Text>
                ) : null}
                {workspace.diffStat !== null ? (
                  <View style={styles.diffGroup}>
                    <Text style={[styles.diffText, { color: colors.statusSuccess, fontSize: smallFont }]}>
                      +{workspace.diffStat.additions}
                    </Text>
                    <Text style={[styles.diffText, { color: colors.statusDanger, fontSize: smallFont }]}>
                      -{workspace.diffStat.deletions}
                    </Text>
                  </View>
                ) : null}
              </View>
            ) : null}
          </Pressable>
        ) : (
          <>
            {headerContent}
            {showWorkspaceRow && workspace !== null ? (
              <View style={styles.workspaceRow}>
                <View style={styles.workspaceMeta}>
                  {workspace.branch !== null ? (
                    <Text
                      selectable
                      style={[styles.branchText, { color: colors.foregroundMuted, fontSize: smallFont }]}
                      numberOfLines={1}
                    >
                      {workspace.branch}
                    </Text>
                  ) : null}
                  {workspace.diffStat !== null ? (
                    <View style={styles.diffGroup}>
                      <Text style={[styles.diffText, { color: colors.statusSuccess, fontSize: smallFont }]}>
                        +{workspace.diffStat.additions}
                      </Text>
                      <Text style={[styles.diffText, { color: colors.statusDanger, fontSize: smallFont }]}>
                        -{workspace.diffStat.deletions}
                      </Text>
                    </View>
                  ) : null}
                </View>
                {workspace.kind === "worktree" && props.onOpenWorkspace !== undefined ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`打开工作区 ${workspace.name}`}
                    onPress={() => props.onOpenWorkspace?.(workspace.id, hostId)}
                    style={styles.inlineLink}
                  >
                    <Text style={[styles.inlineLinkText, { color: colors.accent, fontSize: smallFont }]}>
                      打开工作区
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </>
        )}
      </View>

      {!isCollapsed ? (
        <View style={styles.cardList}>
          {props.collapsible && workspace?.kind === "worktree" && props.onOpenWorkspace !== undefined ? (
            <View style={styles.workspaceRow}>
              <Text style={[styles.branchText, { color: colors.foregroundMuted, fontSize: smallFont }]}>
                工作区：{workspace.name}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`打开工作区 ${workspace.name}`}
                onPress={() => props.onOpenWorkspace?.(workspace.id, hostId)}
                style={styles.inlineLink}
              >
                <Text style={[styles.inlineLinkText, { color: colors.accent, fontSize: smallFont }]}>
                  打开工作区
                </Text>
              </Pressable>
            </View>
          ) : null}
          {visibleRows.map((row) => (
            <SidekickCard
              key={row.sessionRef}
              row={row}
              nowMs={props.nowMs}
              colors={colors}
              baseFont={baseFont}
              smallFont={smallFont}
              expanded={props.expandedStepIds.has(row.sessionRef)}
              onToggleExpand={props.onToggleStepExpand}
              onPreview={props.onPreview}
              onOpen={props.onOpenAgent}
              onCopy={props.onCopy}
            />
          ))}
          {hasMixedActiveAndInactive ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => setShowInactiveInActiveGroup((value) => !value)}
              style={[styles.subToggle, { borderColor: colors.border, backgroundColor: colors.surface1 }]}
            >
              <Icon
                name={showInactiveInActiveGroup ? "ChevronDown" : "ChevronRight"}
                size={13}
                color={colors.foregroundMuted}
              />
              <Text style={[styles.subToggleText, { color: colors.foregroundMuted, fontSize: smallFont }]}>
                {showInactiveInActiveGroup
                  ? `收起本工单历史会话（${inactiveRows.length}）`
                  : `查看本工单已结束/失败会话（${inactiveRows.length}）`}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function OtherLeadExpandedBody(props: {
  lead: OtherLeadSummary;
  hostId: string;
  nowMs: number;
  colors: PluginHostProps["theme"]["colors"];
  baseFont: number;
  smallFont: number;
  expandedStepIds: ReadonlySet<string>;
  onToggleStepExpand(agentId: string): void;
  onPreview(row: ActivityRow): void;
  onOpenAgent(agentId: string, hostId: string): void;
  onOpenWorkspace?(workspaceId: string, hostId: string): void;
  onCopy(text: string, label?: string): void;
}) {
  const { groups } = useActivitySnapshot({
    leadAgentId: props.lead.leadAgentId,
    hostId: props.hostId,
  });
  const [expandedTickets, setExpandedTickets] = useState<ReadonlySet<string>>(() => new Set());
  const toggleTicket = useCallback((ticketRef: string) => {
    setExpandedTickets((current) => {
      const next = new Set(current);
      if (next.has(ticketRef)) next.delete(ticketRef);
      else next.add(ticketRef);
      return next;
    });
  }, []);

  if (groups.length === 0) {
    return (
      <Text style={[styles.subtitle, { color: props.colors.foregroundMuted, fontSize: props.smallFont }]}>
        正在加载该会话的协作工单…
      </Text>
    );
  }
  return (
    <View style={styles.submenuBody}>
      {groups.map((group) => (
        <TicketGroupSection
          key={group.ticketRef}
          group={group}
          hostId={props.hostId}
          nowMs={props.nowMs}
          colors={props.colors}
          baseFont={props.baseFont}
          smallFont={props.smallFont}
          collapsible
          collapsed={!expandedTickets.has(group.ticketRef) && !isActiveRunState(group.runState)}
          onToggleCollapse={() => toggleTicket(group.ticketRef)}
          expandedStepIds={props.expandedStepIds}
          onToggleStepExpand={props.onToggleStepExpand}
          onPreview={props.onPreview}
          onOpenAgent={props.onOpenAgent}
          onOpenWorkspace={props.onOpenWorkspace}
          onCopy={props.onCopy}
        />
      ))}
    </View>
  );
}

function SubmenuToggle(props: {
  label: string;
  badge?: string;
  badgeColor?: string;
  open: boolean;
  onPress(): void;
  colors: PluginHostProps["theme"]["colors"];
  baseFont: number;
  smallFont: number;
}) {
  const { colors, open, label, badge, badgeColor, baseFont, smallFont } = props;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.submenuHeader,
        {
          backgroundColor: pressed ? colors.surface2 : colors.surface1,
          borderColor: colors.border,
        },
      ]}
    >
      <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
      <Text style={[styles.submenuTitle, { color: colors.foreground, fontSize: baseFont }]} numberOfLines={1}>
        {label}
      </Text>
      {badge !== undefined ? (
        <Text
          style={[
            styles.stateBadge,
            { color: badgeColor ?? colors.foregroundMuted, fontSize: smallFont },
          ]}
        >
          {badge}
        </Text>
      ) : null}
    </Pressable>
  );
}

function ActivityPreview(props: {
  row: ActivityRow;
  nowMs: number;
  colors: PluginHostProps["theme"]["colors"];
  baseFont: number;
  smallFont: number;
  onBack(): void;
  onOpen(agentId: string, hostId: string): void;
  onCopy(text: string, label?: string): void;
}) {
  const { row, nowMs, colors, baseFont, smallFont, onBack, onOpen, onCopy } = props;
  const canEmbedChat = typeof AgentChat === "function";

  return (
    <View style={[styles.previewRoot, { backgroundColor: colors.surface0 }]}>
      <View style={[styles.previewBar, { borderBottomColor: colors.border, backgroundColor: colors.surface1 }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="返回协作列表"
          onPress={onBack}
          style={({ pressed }) => [
            styles.backButton,
            {
              borderColor: colors.border,
              backgroundColor: pressed ? colors.surface2 : colors.surface0,
            },
          ]}
        >
          <Icon name="ChevronLeft" size={14} color={colors.foreground} />
          <Text style={[styles.actionButtonText, { color: colors.foreground, fontSize: smallFont }]}>
            返回
          </Text>
        </Pressable>

        <View style={styles.previewTitleGroup}>
          <Text
            style={[styles.cardTitle, { color: colors.foreground, fontSize: baseFont }]}
            numberOfLines={1}
          >
            {formatAgentTitle(row)}
          </Text>
          <Text
            style={[styles.metaText, { color: colors.foregroundMuted, fontSize: smallFont }]}
            numberOfLines={1}
          >
            {row.ticketRef} · {row.role} · {row.modelLabel}
          </Text>
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={formatRowActionText(row)}
          onPress={() => onOpen(row.sessionRef, row.hostId)}
          style={({ pressed }) => [
            styles.actionButton,
            {
              borderColor: colors.border,
              backgroundColor: pressed ? colors.surface2 : colors.surface0,
            },
          ]}
        >
          <Text style={[styles.actionButtonText, { color: colors.foreground, fontSize: smallFont }]}>
            {formatRowActionText(row)}
          </Text>
        </Pressable>
      </View>

      {canEmbedChat ? (
        <View style={styles.chatContainer}>
          <AgentChat agentId={row.sessionRef} hostId={row.hostId} composer={false} />
        </View>
      ) : (
        <ScrollView style={styles.page} contentContainerStyle={styles.fallbackContent}>
          {row.latestMessage !== undefined ? (
            <View style={[styles.card, { backgroundColor: colors.surface1, borderColor: colors.border }]}>
              <Text style={[styles.stepTag, { color: colors.foregroundMuted, fontSize: smallFont }]}>
                最近回复
              </Text>
              <Text selectable style={[styles.stepSummary, { color: colors.foreground, fontSize: smallFont }]}>
                {row.latestMessage}
              </Text>
            </View>
          ) : null}
          <ActivityStepList
            activities={row.recent}
            nowMs={nowMs}
            colors={colors}
            smallFont={smallFont}
            onCopy={onCopy}
          />
        </ScrollView>
      )}
    </View>
  );
}

export function ActivityView(props: ActivityViewProps) {
  const colors = props.theme.colors;
  const baseFont = props.theme.fontSize?.sm ?? 13;
  const smallFont = Math.max(11, (props.theme.fontSize?.sm ?? 13) - 1);
  const titleFont = props.theme.fontSize?.base ?? 14;
  const padding = props.layout.compact ? 10 : 12;
  const copy = useCopyAction();

  const { snapshot, summary, groups } = useActivitySnapshot({
    leadAgentId: props.leadAgentId,
    hostId: props.host.id,
  });
  const otherLeads = useWorkspaceOtherLeads({
    hostId: props.host.id,
    workspaceId: props.workspaceId,
    activeLeadAgentId: props.leadAgentId,
  });

  const nowMs = useNow(1000);
  const [previewRow, setPreviewRow] = useState<ActivityRow | null>(null);
  const [expandedStepIds, setExpandedStepIds] = useState<ReadonlySet<string>>(() => new Set());
  const [historyOpen, setHistoryOpen] = useState(false);
  const [expandedHistoryTickets, setExpandedHistoryTickets] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [otherLeadsOpen, setOtherLeadsOpen] = useState(false);
  const [expandedOtherLeads, setExpandedOtherLeads] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  // 切换主会话时自动收起历史与其他会话子菜单，保持当前会话视图清爽。
  useEffect(() => {
    setHistoryOpen(false);
    setExpandedHistoryTickets(new Set());
    setOtherLeadsOpen(false);
    setExpandedOtherLeads(new Set());
  }, [props.leadAgentId]);

  const { active: activeGroups, historical: historicalGroups } = useMemo(
    () => partitionTicketGroups(groups),
    [groups],
  );

  const historicalSessionCount = useMemo(
    () => historicalGroups.reduce((total, group) => total + group.rows.length, 0),
    [historicalGroups],
  );
  const historicalFailedCount = useMemo(
    () =>
      historicalGroups.reduce(
        (total, group) => total + group.rows.filter((row) => row.runState === "failed").length,
        0,
      ),
    [historicalGroups],
  );
  const otherLeadsTotalSessions = useMemo(
    () => otherLeads.reduce((total, lead) => total + lead.sessionCount, 0),
    [otherLeads],
  );
  const otherLeadsActiveCount = useMemo(
    () => otherLeads.reduce((total, lead) => total + lead.running + lead.waitingPermission, 0),
    [otherLeads],
  );

  const livePreviewRow = useMemo(() => {
    if (previewRow === null) return null;
    return snapshot.rows.find((row) => row.sessionRef === previewRow.sessionRef) ?? previewRow;
  }, [previewRow, snapshot.rows]);

  const toggleStepExpand = useCallback((agentId: string) => {
    setExpandedStepIds((current) => {
      const next = new Set(current);
      if (next.has(agentId)) next.delete(agentId);
      else next.add(agentId);
      return next;
    });
  }, []);

  const toggleHistoryTicket = useCallback((ticketRef: string) => {
    setExpandedHistoryTickets((current) => {
      const next = new Set(current);
      if (next.has(ticketRef)) next.delete(ticketRef);
      else next.add(ticketRef);
      return next;
    });
  }, []);

  const toggleOtherLead = useCallback((leadId: string) => {
    setExpandedOtherLeads((current) => {
      const next = new Set(current);
      if (next.has(leadId)) next.delete(leadId);
      else next.add(leadId);
      return next;
    });
  }, []);

  if (livePreviewRow !== null) {
    return (
      <ActivityPreview
        row={livePreviewRow}
        nowMs={nowMs}
        colors={colors}
        baseFont={baseFont}
        smallFont={smallFont}
        onBack={() => setPreviewRow(null)}
        onOpen={props.openAgent}
        onCopy={copy}
      />
    );
  }

  const leadHeading = props.leadAgentTitle?.trim();

  return (
    <ScrollView
      style={[styles.page, { backgroundColor: colors.surface0 }]}
      contentContainerStyle={[styles.content, { padding }]}
    >
      <View style={styles.listHeader}>
        <View style={styles.listTitleRow}>
          <Text style={[styles.title, { color: colors.foreground, fontSize: titleFont }]}>
            Fusion 协作
          </Text>
          <Text style={[styles.subtitle, { color: colors.foregroundMuted, fontSize: smallFont }]}>
            {formatSummaryText(summary)}
          </Text>
        </View>
        {leadHeading ? (
          <Text
            style={[styles.subtitle, { color: colors.foregroundMuted, fontSize: smallFont }]}
            numberOfLines={1}
          >
            当前会话：{leadHeading}
          </Text>
        ) : null}
        {snapshot.connection === "interrupted" ? (
          <Text style={[styles.subtitle, { color: colors.statusWarning, fontSize: smallFont }]}>
            连接已中断，当前展示最后一次同步快照
          </Text>
        ) : null}
      </View>

      {activeGroups.length > 0 ? (
        activeGroups.map((group) => (
          <TicketGroupSection
            key={group.ticketRef}
            group={group}
            hostId={props.host.id}
            nowMs={nowMs}
            colors={colors}
            baseFont={baseFont}
            smallFont={smallFont}
            expandedStepIds={expandedStepIds}
            onToggleStepExpand={toggleStepExpand}
            onPreview={setPreviewRow}
            onOpenAgent={props.openAgent}
            onOpenWorkspace={props.openWorkspace}
            onCopy={copy}
          />
        ))
      ) : (
        <View style={[styles.emptyBox, { backgroundColor: colors.surface1, borderColor: colors.border }]}>
          <Text style={[styles.subtitle, { color: colors.foregroundMuted, fontSize: smallFont }]}>
            {historicalGroups.length > 0
              ? "当前会话暂无运行中的协作任务，历史工单已收起在下方子菜单。"
              : "当前会话暂无通过模型路由委派的子会话。"}
          </Text>
        </View>
      )}

      {historicalGroups.length > 0 ? (
        <View style={styles.submenuSection}>
          <SubmenuToggle
            label={`历史工单（${historicalGroups.length} 个工单 · ${historicalSessionCount} 会话）`}
            badge={historicalFailedCount > 0 ? `${historicalFailedCount} 失败` : undefined}
            badgeColor={colors.statusDanger}
            open={historyOpen}
            onPress={() => setHistoryOpen((value) => !value)}
            colors={colors}
            baseFont={baseFont}
            smallFont={smallFont}
          />
          {historyOpen ? (
            <View style={styles.submenuBody}>
              {historicalGroups.map((group) => (
                <TicketGroupSection
                  key={group.ticketRef}
                  group={group}
                  hostId={props.host.id}
                  nowMs={nowMs}
                  colors={colors}
                  baseFont={baseFont}
                  smallFont={smallFont}
                  collapsible
                  collapsed={!expandedHistoryTickets.has(group.ticketRef)}
                  onToggleCollapse={() => toggleHistoryTicket(group.ticketRef)}
                  expandedStepIds={expandedStepIds}
                  onToggleStepExpand={toggleStepExpand}
                  onPreview={setPreviewRow}
                  onOpenAgent={props.openAgent}
                  onOpenWorkspace={props.openWorkspace}
                  onCopy={copy}
                />
              ))}
            </View>
          ) : null}
        </View>
      ) : null}

      {otherLeads.length > 0 ? (
        <View style={styles.submenuSection}>
          <SubmenuToggle
            label={`工作区其他会话（${otherLeads.length} 个会话 · ${otherLeadsTotalSessions} 子会话）`}
            badge={otherLeadsActiveCount > 0 ? `${otherLeadsActiveCount} 活跃` : undefined}
            badgeColor={colors.accent}
            open={otherLeadsOpen}
            onPress={() => setOtherLeadsOpen((value) => !value)}
            colors={colors}
            baseFont={baseFont}
            smallFont={smallFont}
          />
          {otherLeadsOpen ? (
            <View style={styles.submenuBody}>
              {otherLeads.map((lead) => {
                const expanded = expandedOtherLeads.has(lead.leadAgentId);
                const leadBadgeParts: string[] = [];
                if (lead.waitingPermission > 0) leadBadgeParts.push(`${lead.waitingPermission} 待授权`);
                if (lead.running > 0) leadBadgeParts.push(`${lead.running} 运行中`);
                if (lead.failed > 0 && leadBadgeParts.length === 0) leadBadgeParts.push(`${lead.failed} 失败`);
                const leadBadge =
                  leadBadgeParts.length > 0
                    ? leadBadgeParts.join(" · ")
                    : `${lead.ticketCount} 工单`;
                return (
                  <View key={lead.leadAgentId} style={styles.otherLeadBlock}>
                    <View
                      style={[
                        styles.otherLeadRow,
                        { backgroundColor: colors.surface1, borderColor: colors.border },
                      ]}
                    >
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`${expanded ? "收起" : "展开"} ${lead.title}`}
                        onPress={() => toggleOtherLead(lead.leadAgentId)}
                        style={styles.otherLeadTrigger}
                      >
                        <Icon
                          name={expanded ? "ChevronDown" : "ChevronRight"}
                          size={13}
                          color={colors.foregroundMuted}
                        />
                        <Text
                          style={[styles.cardTitle, { color: colors.foreground, fontSize: smallFont }]}
                          numberOfLines={1}
                        >
                          {lead.title}
                        </Text>
                        <Text
                          style={[
                            styles.stateBadge,
                            {
                              color:
                                lead.waitingPermission > 0
                                  ? colors.statusWarning
                                  : lead.running > 0
                                    ? colors.accent
                                    : colors.foregroundMuted,
                              fontSize: smallFont,
                            },
                          ]}
                        >
                          {leadBadge}
                        </Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`切换到主会话 ${lead.title}`}
                        onPress={() => props.openAgent(lead.leadAgentId, props.host.id)}
                        style={styles.inlineLink}
                      >
                        <Text style={[styles.inlineLinkText, { color: colors.accent, fontSize: smallFont }]}>
                          切换
                        </Text>
                      </Pressable>
                    </View>
                    {expanded ? (
                      <OtherLeadExpandedBody
                        lead={lead}
                        hostId={props.host.id}
                        nowMs={nowMs}
                        colors={colors}
                        baseFont={baseFont}
                        smallFont={smallFont}
                        expandedStepIds={expandedStepIds}
                        onToggleStepExpand={toggleStepExpand}
                        onPreview={setPreviewRow}
                        onOpenAgent={props.openAgent}
                        onOpenWorkspace={props.openWorkspace}
                        onCopy={copy}
                      />
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : null}
        </View>
      ) : null}

      <Text style={[styles.footnote, { color: colors.foregroundMuted, fontSize: smallFont }]}>
        本会话 {groups.length} 个工单 · {snapshot.rows.length} 个子会话 · 更新于{" "}
        {formatRelativeTime(snapshot.observedAt, nowMs)}
      </Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  content: { gap: 12 },
  fallbackContent: { padding: 12, gap: 10 },
  listHeader: { gap: 4 },
  listTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  title: { fontWeight: "700" },
  subtitle: { lineHeight: 17 },
  footnote: { lineHeight: 16, paddingTop: 2 },
  emptyBox: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
  },
  submenuSection: { gap: 8 },
  submenuHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 9,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  submenuTitle: { flex: 1, fontWeight: "600" },
  submenuBody: { gap: 10, paddingLeft: 6 },
  otherLeadBlock: { gap: 6 },
  otherLeadRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 7,
  },
  otherLeadTrigger: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  ticketSection: { gap: 6 },
  ticketHeader: { gap: 4 },
  collapsibleHeader: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 7,
    gap: 4,
  },
  ticketTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  ticketId: { flex: 1, fontWeight: "700" },
  ticketCount: { fontWeight: "500" },
  compactWorkspaceRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingLeft: 20,
  },
  workspaceRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingLeft: 20,
  },
  workspaceMeta: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minWidth: 0,
  },
  branchText: { flexShrink: 1 },
  diffGroup: { flexDirection: "row", alignItems: "center", gap: 4 },
  diffText: { fontWeight: "600" },
  cardList: { gap: 8 },
  card: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 10,
    gap: 6,
  },
  cardTitleRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 8,
  },
  cardTitle: { flex: 1, fontWeight: "600", lineHeight: 18 },
  stateBadge: { fontWeight: "600", flexShrink: 0 },
  metaText: { lineHeight: 16 },
  liveBox: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 3,
  },
  liveText: { lineHeight: 16, fontWeight: "500" },
  messageBlock: { gap: 2 },
  messageExcerpt: { lineHeight: 16 },
  inlineControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingTop: 1,
  },
  expandHint: { fontWeight: "500", lineHeight: 15 },
  cardFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingTop: 2,
  },
  cardFooterLeft: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    minWidth: 0,
  },
  countsText: { lineHeight: 16 },
  inlineLink: { paddingVertical: 2 },
  inlineLinkText: { fontWeight: "600" },
  actionGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  actionButton: {
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  actionButtonText: { fontWeight: "600" },
  subToggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  subToggleText: { fontWeight: "500" },
  stepList: {
    borderTopWidth: 1,
    paddingTop: 6,
    gap: 6,
  },
  stepRow: { gap: 2 },
  stepHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  stepTag: { fontWeight: "600", flexShrink: 1 },
  stepMeta: { lineHeight: 15 },
  stepSummary: { lineHeight: 16 },
  stepError: { lineHeight: 16, fontWeight: "500" },
  previewRoot: { flex: 1 },
  previewBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  backButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 7,
    paddingVertical: 4,
  },
  previewTitleGroup: { flex: 1, minWidth: 0, gap: 1 },
  chatContainer: { flex: 1, minHeight: 0 },
});
