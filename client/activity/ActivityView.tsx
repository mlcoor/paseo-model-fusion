import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginHostProps, PluginTab } from "@getpaseo/plugin/client";
import { AgentChat, copyText, Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import {
  activityDisplayLabel,
  formatAgentTitle,
  formatCompactActivitySummary,
  formatCompactDuration,
  formatCompactRelativeTime,
  formatCountsText,
  formatObservationText,
  formatRelativeTime,
  formatRowActionText,
  isActiveRunState,
  latestActivity,
  latestFailedActivity,
  partitionTicketGroups,
  roleLabel,
  shouldShowGroupWorkspace,
  type Activity,
  type ActivityCategory,
  type ActivityRow,
  type ActivitySummary,
  type OtherLeadSummary,
  type TicketGroup,
  type WorkspaceSummary,
} from "./model.ts";
import {
  activityEditMissingHint,
  formatActivityEditCopy,
  formatEditChangeSummary,
  formatFileChangeSummary,
  formatEditLine,
  type ActivityEditDetail,
  type EditLine,
} from "./edit-detail.ts";
import { resolveActivityTypography, type ActivityTypography } from "./typography.ts";
import {
  getLeadHistoryState,
  parseActivityPanelState,
  toggleExpandedOtherLead,
  toggleHistoryOpen,
  toggleHistoryTicket as togglePanelHistoryTicket,
  toggleOtherLeadsOpen,
  type ActivityPanelState,
} from "./panel-state.ts";
import { useActivitySnapshot, useWorkspaceOtherLeads } from "./useActivitySnapshot";
import { useCleanup } from "./useCleanup";
import {
  CLEANUP_SKIP_LABELS,
  type CleanupResult,
  type CleanupTicketPreview,
} from "../../shared/cleanup.ts";

export interface ActivityViewProps extends PluginHostProps {
  workspaceId: string;
  leadAgentId: string | null;
  leadAgentTitle?: string | null;
  openAgent(agentId: string, hostId: string): void;
  openWorkspace?(workspaceId: string, hostId: string): void;
  tab?: PluginTab;
}

const INITIAL_VISIBLE_STEPS = 10;

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

function categoryIconName(category: ActivityCategory): string {
  switch (category) {
    case "read":
      return "FileText";
    case "search":
      return "Search";
    case "edit":
      return "Pencil";
    case "execute":
      return "Terminal";
    case "verify":
      return "CheckCircle2";
    case "message":
      return "MessageSquare";
    default:
      return "Wrench";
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

function StatusDot(props: {
  runState: ActivityRow["runState"];
  colors: PluginHostProps["theme"]["colors"];
}) {
  const { runState, colors } = props;
  const color = stateAccentColor(runState, colors);
  const showHalo = runState === "running" || runState === "waiting_permission";
  return (
    <View style={styles.dotSlot}>
      {showHalo ? <View style={[styles.dotHalo, { backgroundColor: color }]} /> : null}
      <View
        style={[
          styles.dotCore,
          { backgroundColor: color, opacity: runState === "ended" ? 0.45 : 1 },
        ]}
      />
    </View>
  );
}

function HeaderStatusBadge(props: {
  summary: ActivitySummary;
  colors: PluginHostProps["theme"]["colors"];
  typography: ActivityTypography;
}) {
  const { summary, colors, typography } = props;
  if (summary.waitingPermission > 0) {
    return (
      <View style={styles.headerStatusRow}>
        <View style={[styles.tinyDot, { backgroundColor: colors.statusWarning }]} />
        <Text style={[styles.headerStatusText, { color: colors.statusWarning, fontSize: typography.sm, lineHeight: typography.smLineHeight }]}>
          {summary.waitingPermission} 待授权
        </Text>
        {summary.running > 0 ? (
          <Text style={[styles.headerStatusText, { color: colors.foregroundMuted, fontSize: typography.sm, lineHeight: typography.smLineHeight }]}>
            · {summary.running} 运行中
          </Text>
        ) : null}
      </View>
    );
  }
  if (summary.running > 0) {
    return (
      <View style={styles.headerStatusRow}>
        <View style={[styles.tinyDot, { backgroundColor: colors.accent }]} />
        <Text style={[styles.headerStatusText, { color: colors.foregroundMuted, fontSize: typography.sm, lineHeight: typography.smLineHeight }]}>
          {summary.running} 运行中
        </Text>
      </View>
    );
  }
  if (summary.failed > 0) {
    return (
      <View style={styles.headerStatusRow}>
        <View style={[styles.tinyDot, { backgroundColor: colors.statusDanger }]} />
        <Text style={[styles.headerStatusText, { color: colors.statusDanger, fontSize: typography.sm, lineHeight: typography.smLineHeight }]}>
          {summary.failed} 失败
        </Text>
      </View>
    );
  }
  if (summary.ended > 0) {
    return (
      <Text style={[styles.headerStatusText, { color: colors.foregroundMuted, fontSize: typography.sm, lineHeight: typography.smLineHeight }]}>
        {summary.ended} 已结束
      </Text>
    );
  }
  return null;
}

function Hairline(props: { color: string; inset?: number }) {
  return (
    <View
      style={[
        styles.hairline,
        {
          backgroundColor: props.color,
          marginHorizontal: props.inset ?? 0,
        },
      ]}
    />
  );
}

function TooltipIconButton(props: {
  icon: string;
  busy?: boolean;
  iconSize?: number;
  iconColor: string;
  tooltip: string;
  tooltipAlign?: "right" | "left";
  tooltipPosition?: "top" | "bottom";
  compact?: boolean;
  colors: PluginHostProps["theme"]["colors"];
  fontSize: number;
  onPress(): void;
}) {
  const {
    icon,
    iconSize = 13,
    iconColor,
    tooltip,
    tooltipAlign = "right",
    tooltipPosition = "top",
    compact = false,
    colors,
    fontSize,
    onPress,
  } = props;
  const [hovered, setHovered] = useState(false);

  return (
    <View style={[styles.tooltipAnchor, hovered ? styles.tooltipAnchorActive : null]}>
      <Pressable
        accessibilityRole="button"
        disabled={props.busy}
        accessibilityLabel={tooltip}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        onPress={() => {
          setHovered(false);
          onPress();
        }}
        style={({ pressed }) => [
          compact ? styles.compactIconButton : styles.iconButton,
          hovered || pressed ? { backgroundColor: colors.surface1 } : null,
        ]}
      >
        {props.busy ? <ActivityIndicator size="small" color={iconColor} /> : <Icon name={icon} size={iconSize} color={iconColor} />}
      </Pressable>
      {hovered ? (
        <View
          pointerEvents="none"
          style={[
            styles.tooltipBubble,
            tooltipPosition === "bottom" ? styles.tooltipBottom : styles.tooltipTop,
            tooltipAlign === "left" ? styles.tooltipLeft : styles.tooltipRight,
            { backgroundColor: colors.surface2, borderColor: colors.border },
          ]}
        >
          <Text
            numberOfLines={1}
            style={[styles.tooltipText, { color: colors.foreground, fontSize }]}
          >
            {tooltip}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function WorkspaceInlineLine(props: {
  workspace: WorkspaceSummary;
  hostId: string;
  colors: PluginHostProps["theme"]["colors"];
  typography: ActivityTypography;
  indented?: boolean;
  onOpenWorkspace?(workspaceId: string, hostId: string): void;
  onOpenWorkspaceByBranch?: (workspaceId: string, hostId: string) => void;
  trailingAction?: ReactNode;
}) {
  const { workspace, hostId, colors, typography, indented, onOpenWorkspaceByBranch } = props;
  return (
    <View style={[styles.workspaceLine, indented ? styles.indented : null]}>
      <View style={styles.workspaceMeta}>
        <Icon name="GitBranch" size={11} color={colors.foregroundMuted} />
        {onOpenWorkspaceByBranch !== undefined ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`打开分支 ${workspace.branch ?? workspace.name} 的工作区`}
            onPress={() => onOpenWorkspaceByBranch(workspace.id, hostId)}
            style={({ pressed }) => (pressed ? { backgroundColor: colors.surface1 } : null)}
          >
            <Text
              selectable
              style={[styles.branchText, { color: colors.accent, fontSize: typography.sm }]}
              numberOfLines={1}
            >
              {workspace.branch ?? workspace.name}
            </Text>
          </Pressable>
        ) : (
          <Text
            selectable
            style={[styles.branchText, { color: colors.foregroundMuted, fontSize: typography.sm }]}
            numberOfLines={1}
          >
            {workspace.branch ?? workspace.name}
          </Text>
        )}
        {workspace.diffStat !== null ? (
          <View style={styles.diffGroup}>
            <Text style={[styles.diffText, { color: colors.statusSuccess, fontSize: typography.sm, lineHeight: typography.smLineHeight }]}>
              +{workspace.diffStat.additions}
            </Text>
            <Text style={[styles.diffText, { color: colors.statusDanger, fontSize: typography.sm, lineHeight: typography.smLineHeight }]}>
              -{workspace.diffStat.deletions}
            </Text>
          </View>
        ) : null}
      </View>
      {props.trailingAction ?? (workspace.kind === "worktree" && props.onOpenWorkspace ? (
        <TooltipIconButton icon="ArrowUpRight" iconSize={12} iconColor={colors.foregroundMuted}
          tooltip={`打开工作区 ${workspace.name}`} colors={colors} fontSize={typography.sm}
          onPress={() => props.onOpenWorkspace?.(workspace.id, hostId)} />
      ) : null)}
    </View>
  );
}

function ActivityStepList(props: {
  activities: readonly Activity[];
  nowMs: number;
  colors: PluginHostProps["theme"]["colors"];
  typography: ActivityTypography;
  allExpanded: boolean;
  expandAllGeneration: number;
  onCopy(text: string, label?: string): void;
}) {
  const {
    activities,
    nowMs,
    colors,
    typography,
    allExpanded,
    expandAllGeneration,
    onCopy,
  } = props;
  const [toggledKeys, setToggledKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [showAllSteps, setShowAllSteps] = useState(allExpanded);

  useEffect(() => {
    setToggledKeys(new Set());
    setShowAllSteps(allExpanded);
  }, [allExpanded, expandAllGeneration]);

  const toggleKey = useCallback((key: string) => {
    setToggledKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  if (activities.length === 0) {
    return (
      <Text
        style={[
          styles.mutedHint,
          styles.indented,
          {
            color: colors.foregroundMuted,
            fontSize: typography.sm,
            lineHeight: typography.smLineHeight,
          },
        ]}
      >
        暂无工具步骤
      </Text>
    );
  }

  const showingAll = allExpanded || showAllSteps;
  const hasMoreSteps = activities.length > INITIAL_VISIBLE_STEPS;
  const visibleActivities =
    hasMoreSteps && !showingAll ? activities.slice(0, INITIAL_VISIBLE_STEPS) : activities;
  const remainingCount = activities.length - visibleActivities.length;

  return (
    <View style={[styles.stepTimeline, { borderLeftColor: colors.border }]}>
      {visibleActivities.map((activity) => {
        const isFailed = activity.outcome === "failed";
        const isStarted = activity.outcome === "started";
        const dotColor = isFailed
          ? colors.statusDanger
          : isStarted
            ? colors.accent
            : colors.foregroundMuted;
        const compactSummary = formatCompactActivitySummary(activity);
        const fullBody = activity.summary.length > 0 ? activity.summary : activity.toolName;
        const errorText = isFailed
          ? activity.error ?? "工具返回失败（无详细错误输出）"
          : undefined;
        const editDetail = activity.edit;
        // 全部展开或失败步骤默认展开，单条点击仍可局部覆盖。
        const defaultOpen = allExpanded || isFailed;
        const stepOpen = toggledKeys.has(activity.key) ? !defaultOpen : defaultOpen;
        const copyPayload = (() => {
          if (editDetail !== undefined) {
            const editCopy = formatActivityEditCopy(editDetail);
            if (editCopy.length > 0) return editCopy;
          }
          return errorText !== undefined ? `${fullBody}\n原因：${errorText}` : fullBody;
        })();
        const relTime = formatCompactRelativeTime(activity.at, nowMs);

        return (
          <View key={activity.key} style={styles.stepItem}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={stepOpen ? "收起步骤详情" : "展开步骤详情"}
              onPress={() => toggleKey(activity.key)}
              style={({ pressed }) => [
                styles.stepCompactRow,
                pressed ? { backgroundColor: colors.surface1 } : null,
              ]}
            >
              <View
                style={[
                  styles.stepDot,
                  { backgroundColor: dotColor, opacity: isFailed || isStarted ? 1 : 0.45 },
                ]}
              />
              <Text
                style={[
                  styles.stepVerb,
                  {
                    color: isFailed ? colors.statusDanger : colors.foreground,
                    fontSize: typography.content,
                    lineHeight: typography.contentLineHeight,
                  },
                ]}
                numberOfLines={1}
              >
                {activityDisplayLabel(activity)}
              </Text>
              <Text
                style={[
                  styles.stepCompactSummary,
                  {
                    color: colors.foregroundMuted,
                    fontSize: typography.content,
                    lineHeight: typography.contentLineHeight,
                  },
                ]}
                numberOfLines={1}
              >
                {compactSummary}
              </Text>
              {relTime.length > 0 ? (
                <Text
                  style={[
                    styles.stepTime,
                    {
                      color: colors.foregroundMuted,
                      fontSize: typography.sm,
                      lineHeight: typography.smLineHeight,
                    },
                  ]}
                >
                  {relTime}
                </Text>
              ) : null}
            </Pressable>

            {stepOpen ? (
              <View style={styles.stepDetailBody}>
                {editDetail !== undefined && !editDetail.missingContent ? (
                  <EditDetailView
                    detail={editDetail}
                    colors={colors}
                    typography={typography}
                  />
                ) : (
                  <Text
                    selectable
                    style={[
                      styles.stepFullText,
                      {
                        color: colors.foregroundMuted,
                        fontSize: typography.content,
                        lineHeight: typography.contentLineHeight,
                      },
                    ]}
                  >
                    {editDetail !== undefined
                      ? `${fullBody}\n${activityEditMissingHint(editDetail)}`
                      : fullBody}
                  </Text>
                )}
                {editDetail !== undefined && !editDetail.missingContent ? (
                  <EditDetailStats detail={editDetail} colors={colors} typography={typography} />
                ) : null}
                {errorText !== undefined ? (
                  <Text
                    selectable
                    style={[
                      styles.stepErrorText,
                      {
                        color: colors.statusDanger,
                        fontSize: typography.sm,
                        lineHeight: typography.smLineHeight,
                      },
                    ]}
                  >
                    原因：{errorText}
                  </Text>
                ) : null}
                <View style={styles.stepDetailActions}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="复制步骤内容"
                    onPress={() => onCopy(copyPayload, "步骤内容")}
                    style={({ pressed }) => [
                      styles.subtleInlineAction,
                      pressed ? { backgroundColor: colors.surface1 } : null,
                    ]}
                  >
                    <Icon name="Copy" size={11} color={colors.foregroundMuted} />
                    <Text
                      style={[
                        styles.subtleActionText,
                        {
                          color: colors.foregroundMuted,
                          fontSize: typography.sm,
                          lineHeight: typography.smLineHeight,
                        },
                      ]}
                    >
                      复制
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : null}
          </View>
        );
      })}

      {hasMoreSteps && !allExpanded ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={showAllSteps ? "仅显示最近 10 条步骤" : `展开其余 ${remainingCount} 条步骤`}
          onPress={() => setShowAllSteps((value) => !value)}
          style={({ pressed }) => [
            styles.moreStepsButton,
            pressed ? { backgroundColor: colors.surface1 } : null,
          ]}
        >
          <Icon
            name={showAllSteps ? "ChevronUp" : "ChevronDown"}
            size={11}
            color={colors.foregroundMuted}
          />
          <Text
            style={[
              styles.subtleActionText,
              {
                color: colors.foregroundMuted,
                fontSize: typography.sm,
                lineHeight: typography.smLineHeight,
              },
            ]}
          >
            {showAllSteps
              ? `收起为最近 ${INITIAL_VISIBLE_STEPS} 条`
              : `显示其余 ${remainingCount} 条`}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

interface RowSummaryLine {
  icon?: string;
  iconColor?: string;
  text: string;
  textColor: string;
  maxLines: number;
  copyPayload?: string;
  copyLabel?: string;
  secondaryError?: string;
  kind?: "latestMessage";
}

function skipText(reason: CleanupTicketPreview["skipReason"], detail: string | null): string {
  if (reason === null) return "";
  return detail === null ? CLEANUP_SKIP_LABELS[reason] : `${CLEANUP_SKIP_LABELS[reason]}：${detail}`;
}

function batchSkipText(preview: CleanupTicketPreview): string {
  if (preview.batchSkipReason === null) return "";
  return preview.batchSkipDetail === null
    ? CLEANUP_SKIP_LABELS[preview.batchSkipReason]
    : `${CLEANUP_SKIP_LABELS[preview.batchSkipReason]}：${preview.batchSkipDetail}`;
}

interface CleanupRowState {
  busy: boolean;
  onCleanup(): void;
}

function resultSummary(result: CleanupResult): string {
  if (result.removed) return "已清理";
  const reason = skipText(result.skipReason, result.skipDetail) || result.warnings.join("、") || "清理失败";
  return result.remaining.length ? `${reason} · 剩余：${result.remaining.join("、")}` : reason;
}

function CleanupConfirmModal(props: {
  open: boolean;
  title: string;
  previews: readonly CleanupTicketPreview[];
  results: readonly CleanupResult[];
  busy: boolean;
  colors: PluginHostProps["theme"]["colors"];
  smallFont: number;
  microFont: number;
  onClose(): void;
  onConfirm(): void;
}) {
  const { open, title, previews, results, busy, colors, smallFont, microFont, onClose, onConfirm } = props;
  const resultById = new Map(results.map((result) => [result.ticketId, result]));
  const removable = previews.filter((preview) => preview.removable && preview.batchSkipReason === null);
  const skipped = previews.filter((preview) => !preview.removable || preview.batchSkipReason !== null);

  return (
    <Modal title={title} open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <Modal.Content>
        <ScrollView style={styles.cleanupModalScroll} contentContainerStyle={styles.cleanupModalContent}>
          {previews.length === 0 ? (
            <Text style={[styles.mutedHint, { color: colors.foregroundMuted, fontSize: smallFont }]}>
              正在预检…
            </Text>
          ) : (
            previews.map((preview) => {
              const result = resultById.get(preview.ticketId);
              const skip =
                preview.skipReason !== null
                  ? skipText(preview.skipReason, preview.skipDetail)
                  : batchSkipText(preview);
              const status = result !== undefined ? resultSummary(result) : skip;
              return (
                <View key={preview.ticketId} style={[styles.cleanupModalRow, { borderColor: colors.border }]}>
                  <Text style={[styles.cleanupModalTitle, { color: colors.foreground, fontSize: smallFont }]}>
                    {preview.ticketId}
                  </Text>
                  {status.length > 0 ? (
                    <Text style={[styles.cleanupModalStatus, { color: colors.statusWarning, fontSize: microFont }]}>
                      {status}
                    </Text>
                  ) : (
                    <Text style={[styles.cleanupModalStatus, { color: colors.foregroundMuted, fontSize: microFont }]}>
                      {preview.sessionCount} 个会话 · {preview.branch !== null ? `分支 ${preview.branch}` : "共享工作区子会话"}
                      {preview.baseBranch !== null ? ` · 基线 ${preview.baseBranch}` : ""}
                    </Text>
                  )}
                </View>
              );
            })
          )}
        </ScrollView>
        <View style={styles.cleanupModalActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭清理确认"
            disabled={busy}
            onPress={onClose}
            style={({ pressed }) => [
              styles.cleanupButton,
              {
                backgroundColor: pressed ? colors.surface2 : colors.surface1,
                borderColor: colors.border,
              },
            ]}
          >
            <Text style={[styles.cleanupButtonText, { color: colors.foreground, fontSize: smallFont }]}>
              {results.length ? "关闭" : "取消"}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="确认清理"
            disabled={busy || results.length > 0 || removable.length === 0}
            onPress={onConfirm}
            style={({ pressed }) => [
              styles.cleanupButton,
              {
                backgroundColor: colors.accent,
                borderColor: colors.accent,
                opacity: busy || results.length > 0 || removable.length === 0 ? 0.5 : pressed ? 0.85 : 1,
              },
            ]}
          >
            <Text style={[styles.cleanupButtonText, { color: colors.accentForeground, fontSize: smallFont }]}>
              {busy ? "清理中…" : results.length ? "已执行" : `确认清理（${removable.length}）`}
            </Text>
          </Pressable>
        </View>
        {skipped.length > 0 ? (
          <Text style={[styles.cleanupModalHint, { color: colors.foregroundMuted, fontSize: microFont }]}>
            另有 {skipped.length} 张工单不满足条件，将跳过或需单票处理。
          </Text>
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

function editLineStyle(
  line: EditLine,
  colors: PluginHostProps["theme"]["colors"],
): { color: string } {
  if (line.kind === "add") return { color: colors.statusSuccess };
  if (line.kind === "remove") return { color: colors.statusDanger };
  if (line.kind === "hunk") return { color: colors.accent };
  if (line.kind === "meta") return { color: colors.foregroundMuted };
  return { color: colors.foreground };
}

function EditDetailView(props: {
  detail: ActivityEditDetail;
  colors: PluginHostProps["theme"]["colors"];
  typography: ActivityTypography;
}) {
  const { detail, colors, typography } = props;
  return (
    <View style={styles.editDetail}>
      {detail.files.map((file, fileIndex) => (
        <View key={`${file.filePath}:${fileIndex}`} style={styles.editFileBlock}>
          <Text
            selectable
            style={[
              styles.editFileHeader,
              {
                color: colors.foreground,
                fontSize: typography.sm,
                lineHeight: typography.smLineHeight,
              },
            ]}
          >
            {file.filePath}
          </Text>
          <Text
            style={[
              styles.editFileMeta,
              {
                color: colors.foregroundMuted,
                fontSize: typography.sm,
                lineHeight: typography.smLineHeight,
              },
            ]}
          >
            {formatFileChangeSummary(file)}
          </Text>
          <View style={styles.editDiffLines}>
            {file.lines.map((line, lineIndex) => (
              <Text
                key={`${file.filePath}:${fileIndex}:${lineIndex}`}
                selectable
                style={[
                  styles.editDiffLine,
                  {
                    ...editLineStyle(line, colors),
                    fontSize: typography.code,
                    lineHeight: typography.codeLineHeight,
                    fontFamily: typography.monoFontFamily,
                  },
                ]}
              >
                {formatEditLine(line)}
              </Text>
            ))}
          </View>
        </View>
      ))}
    </View>
  );
}

function EditDetailStats(props: {
  detail: ActivityEditDetail;
  colors: PluginHostProps["theme"]["colors"];
  typography: ActivityTypography;
}) {
  const { detail, colors, typography } = props;
  return (
    <Text
      selectable
      style={[
        styles.editFilePathText,
        {
          color: colors.foregroundMuted,
          fontSize: typography.sm,
          lineHeight: typography.smLineHeight,
        },
      ]}
    >
      {formatEditChangeSummary(detail)}

    </Text>
  );
}

function buildRowSummaryLine(
  row: ActivityRow,
  expanded: boolean,
  colors: PluginHostProps["theme"]["colors"],
): RowSummaryLine | null {
  const latest = latestActivity(row.recent);
  const latestFailed = latestFailedActivity(row.recent);
  const failureReason = row.lastError ?? latestFailed?.error ?? latest?.error;

  if (row.runState === "waiting_permission") {
    return {
      icon: "ShieldAlert",
      iconColor: colors.statusWarning,
      text: `等待授权 · ${row.pendingPermissions} 项`,
      textColor: colors.statusWarning,
      maxLines: 1,
    };
  }

  if (row.runState === "failed") {
    const reason = failureReason ?? "执行失败（无详细错误输出）";
    return {
      icon: "AlertCircle",
      iconColor: colors.statusDanger,
      text: reason,
      textColor: colors.statusDanger,
      maxLines: expanded ? 0 : 2,
      copyPayload: reason,
      copyLabel: "失败原因",
    };
  }

  if (row.runState === "running") {
    if (latest !== undefined) {
      const compact = formatCompactActivitySummary(latest);
      const isFailedStep = latest.outcome === "failed";
      const secondaryError = isFailedStep
        ? latest.error ?? "工具返回失败（无详细错误输出）"
        : undefined;
      return {
        icon: isFailedStep ? "AlertCircle" : categoryIconName(latest.category),
        iconColor: isFailedStep
          ? colors.statusDanger
          : latest.outcome === "started"
            ? colors.accent
            : colors.foregroundMuted,
        text: compact,
        textColor: colors.foregroundMuted,
        maxLines: expanded ? 0 : 1,
        copyPayload: secondaryError !== undefined ? `${latest.summary}\n原因：${secondaryError}` : latest.summary,
        copyLabel: "当前步骤",
        ...(secondaryError !== undefined ? { secondaryError } : {}),
      };
    }
    if (row.latestMessage !== undefined) {
      return {
        text: row.latestMessage,
        textColor: colors.foregroundMuted,
        maxLines: 2,
        copyPayload: row.latestMessage,
        copyLabel: "回复内容",
        kind: "latestMessage",
      };
    }
    return {
      text: "等待首个步骤…",
      textColor: colors.foregroundMuted,
      maxLines: 1,
    };
  }

  if (!expanded && latestFailed !== undefined) {
    const text = `失败（${activityDisplayLabel(latestFailed)}）：${latestFailed.error ?? latestFailed.summary}`;
    return {
      icon: "AlertCircle",
      iconColor: colors.statusDanger,
      text,
      textColor: colors.statusDanger,
      maxLines: 2,
      copyPayload: text,
      copyLabel: "失败原因",
    };
  }

  if (row.latestMessage !== undefined) {
    return {
      text: row.latestMessage,
      textColor: colors.foregroundMuted,
      maxLines: 2,
      copyPayload: row.latestMessage,
      copyLabel: "回复内容",
      kind: "latestMessage",
    };
  }

  return null;
}

function SessionRow(props: {
  row: ActivityRow;
  nowMs: number;
  colors: PluginHostProps["theme"]["colors"];
  typography: ActivityTypography;
  inlineTicketRef?: string;
  workspace?: WorkspaceSummary | null;
  expanded: boolean;
  onToggleExpand(agentId: string): void;
  onPreview(row: ActivityRow): void;
  onOpen(agentId: string, hostId: string): void;
  onOpenWorkspace?(workspaceId: string, hostId: string): void;
  onCopy(text: string, label?: string): void;
  cleanupAction?: ReactNode;
}) {
  const {
    row,
    nowMs,
    colors,
    typography,
    inlineTicketRef,
    workspace,
    expanded,
    onCopy,
  } = props;
  const [allStepsExpanded, setAllStepsExpanded] = useState(false);
  const [expandAllGeneration, setExpandAllGeneration] = useState(0);
  const [messageExpanded, setMessageExpanded] = useState(false);

  useEffect(() => {
    if (!expanded) {
      setAllStepsExpanded(false);
    }
  }, [expanded]);

  const toggleAllSteps = useCallback(() => {
    setAllStepsExpanded((value) => !value);
    setExpandAllGeneration((value) => value + 1);
  }, []);

  const durationText = formatCompactDuration(
    row.startedAt,
    nowMs,
    row.runState === "ended" || row.runState === "failed" ? row.lastActivityAt : undefined,
  );
  const statusColor = stateAccentColor(row.runState, colors);
  const rightMetaText =
    row.runState === "failed"
      ? durationText.length > 0
        ? `失败 · ${durationText}`
        : "失败"
      : durationText;

  // 收起态省略 thinking 档位，优先保证完整工单号与模型名不截断；展开后显示全部元信息。
  const metaParts = [
    ...(inlineTicketRef !== undefined ? [inlineTicketRef] : []),
    row.modelLabel,
    ...(expanded && row.thinkingOptionId ? [row.thinkingOptionId] : []),
  ];
  const countsText = formatCountsText(row.counts);
  const summaryLine = buildRowSummaryLine(row, expanded, colors);
  const latestMessage = row.latestMessage;
  const isLatestMessageSummary =
    summaryLine?.kind === "latestMessage" && latestMessage !== undefined;
  const canExpandMessage =
    isLatestMessageSummary &&
    latestMessage !== undefined &&
    (latestMessage.length > 80 || latestMessage.includes("\n"));
  const summaryMaxLines = isLatestMessageSummary && messageExpanded ? 0 : (summaryLine?.maxLines ?? 0);

  // 通过负外边距放置左侧细色条，保持所有条目的状态圆点严格纵向对齐。
  const exceptionBarStyle =
    row.runState === "waiting_permission"
      ? { borderLeftWidth: 2, borderLeftColor: colors.statusWarning, marginLeft: -10, paddingLeft: 8 }
      : row.runState === "failed"
        ? { borderLeftWidth: 2, borderLeftColor: colors.statusDanger, marginLeft: -10, paddingLeft: 8 }
        : null;

  return (
    <View style={[styles.sessionRow, exceptionBarStyle]}>
      <View style={styles.sessionTitleRow}>
        <StatusDot runState={row.runState} colors={colors} />
        <Text
          selectable
          style={[
            styles.sessionTitle,
            {
              color: colors.foreground,
              fontSize: typography.base,
              lineHeight: typography.baseLineHeight,
            },
          ]}
          numberOfLines={expanded ? undefined : 1}
        >
          {formatAgentTitle(row)}
        </Text>
        {rightMetaText.length > 0 ? (
          <Text
            style={[
              styles.rightMeta,
              {
                color:
                  row.runState === "failed"
                    ? statusColor
                    : colors.foregroundMuted,
                fontSize: typography.sm,
                lineHeight: typography.smLineHeight,
              },
            ]}
          >
            {rightMetaText}
          </Text>
        ) : null}
        {!workspace ? props.cleanupAction : null}
      </View>

      <View style={[styles.metaRow, styles.indented]}>
        <View style={[styles.roleChip, { backgroundColor: colors.surface1 }]}>
          <Text
            style={[
              styles.roleChipText,
              {
                color: colors.foreground,
                fontSize: typography.sm,
                lineHeight: typography.smLineHeight,
              },
            ]}
          >
            {roleLabel(row.role)}
          </Text>
        </View>
        <Text
          selectable
          style={[
            styles.metaLine,
            {
              color: colors.foregroundMuted,
              fontSize: typography.sm,
              lineHeight: typography.smLineHeight,
            },
          ]}
          numberOfLines={1}
        >
          {metaParts.join(" · ")}
        </Text>
      </View>

      {workspace !== undefined && workspace !== null ? (
        <WorkspaceInlineLine
          workspace={workspace}
          hostId={row.hostId}
          colors={colors}
          typography={typography}
          indented
          onOpenWorkspaceByBranch={props.onOpenWorkspace}
          onOpenWorkspace={props.onOpenWorkspace}
          trailingAction={props.cleanupAction}
        />
      ) : null}

      {summaryLine !== null ? (
        <View style={[styles.summaryBlock, styles.indented]}>
          <View style={styles.summaryLineRow}>
            {summaryLine.icon !== undefined ? (
              <View style={styles.summaryIconSlot}>
                <Icon
                  name={summaryLine.icon}
                  size={12}
                  color={summaryLine.iconColor ?? colors.foregroundMuted}
                />
              </View>
            ) : null}
            <Text
              selectable
              style={[
                styles.summaryLineText,
                {
                  color: summaryLine.textColor,
                  fontSize: typography.content,
                  lineHeight: typography.contentLineHeight,
                },
              ]}
              numberOfLines={summaryMaxLines > 0 ? summaryMaxLines : undefined}
            >
              {summaryLine.text}
            </Text>
          </View>
          {canExpandMessage ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={messageExpanded ? "收起正文" : "展开全文"}
              onPress={() => setMessageExpanded((value) => !value)}
              style={({ pressed }) => [
                styles.subtleInlineAction,
                pressed ? { backgroundColor: colors.surface1 } : null,
              ]}
            >
              <Icon
                name={messageExpanded ? "ChevronUp" : "ChevronDown"}
                size={11}
                color={colors.foregroundMuted}
              />
              <Text
                style={[
                  styles.subtleActionText,
                  {
                    color: colors.foregroundMuted,
                    fontSize: typography.sm,
                    lineHeight: typography.smLineHeight,
                  },
                ]}
              >
                {messageExpanded ? "收起正文" : "展开全文"}
              </Text>
            </Pressable>
          ) : null}
          {summaryLine.secondaryError !== undefined ? (
            <Text
              selectable
              style={[
                styles.stepErrorText,
                summaryLine.icon !== undefined ? styles.summarySubIndent : null,
                {
                  color: colors.statusDanger,
                  fontSize: typography.sm,
                  lineHeight: typography.smLineHeight,
                },
              ]}
              numberOfLines={expanded ? undefined : 1}
            >
              原因：{summaryLine.secondaryError}
            </Text>
          ) : null}
        </View>
      ) : null}

      <View style={[styles.footerRow, styles.indented]}>
        <View style={styles.footerLeft}>
          {row.recent.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={expanded ? "收起步骤详情" : "展开步骤详情"}
              onPress={() => props.onToggleExpand(row.sessionRef)}
              style={({ pressed }) => [
                styles.stepsTrigger,
                pressed ? { backgroundColor: colors.surface1 } : null,
              ]}
            >
              <Icon
                name={expanded ? "ChevronDown" : "ChevronRight"}
                size={12}
                color={colors.foregroundMuted}
              />
              <Text
                style={[
                  styles.stepsTriggerText,
                  {
                    color: colors.foregroundMuted,
                    fontSize: typography.sm,
                    lineHeight: typography.smLineHeight,
                  },
                ]}
              >
                {row.recent.length} 步
              </Text>
            </Pressable>
          ) : null}
          <Text
            style={[
              styles.countsText,
              {
                color: row.counts.failed > 0 ? colors.statusDanger : colors.foregroundMuted,
                fontSize: typography.sm,
                lineHeight: typography.smLineHeight,
              },
            ]}
            numberOfLines={1}
          >
            {countsText.length > 0 ? countsText : formatObservationText(row)}
          </Text>
        </View>

        <View style={styles.footerActions}>
          {expanded && row.recent.length > 0 ? (
            <TooltipIconButton
              icon={allStepsExpanded ? "ChevronsUp" : "ChevronsDown"}
              iconColor={allStepsExpanded ? colors.accent : colors.foregroundMuted}
              tooltip={allStepsExpanded ? "收起全部指令" : "展开全部指令"}
              colors={colors}
              fontSize={typography.sm}
              onPress={toggleAllSteps}
            />
          ) : null}
          {expanded && summaryLine?.copyPayload !== undefined && summaryLine.copyPayload.length > 0 ? (
            <TooltipIconButton
              icon="Copy"
              iconColor={colors.foregroundMuted}
              tooltip={`复制${summaryLine.copyLabel ?? "内容"}`}
              colors={colors}
              fontSize={typography.sm}
              onPress={() => onCopy(summaryLine.copyPayload ?? "", summaryLine.copyLabel)}
            />
          ) : null}
          <TooltipIconButton
            icon="Eye"
            iconColor={colors.foregroundMuted}
            tooltip="侧边栏预览"
            colors={colors}
            fontSize={typography.sm}
            onPress={() => props.onPreview(row)}
          />
          {row.runState === "waiting_permission" ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={formatRowActionText(row)}
              onPress={() => props.onOpen(row.sessionRef, row.hostId)}
              style={({ pressed }) => [
                styles.urgentAction,
                pressed ? { backgroundColor: colors.surface1 } : null,
              ]}
            >
              <Text
                style={[
                  styles.urgentActionText,
                  {
                    color: colors.statusWarning,
                    fontSize: typography.sm,
                    lineHeight: typography.smLineHeight,
                  },
                ]}
              >
                {formatRowActionText(row)}
              </Text>
              <Icon name="ArrowUpRight" size={12} color={colors.statusWarning} />
            </Pressable>
          ) : (
            <TooltipIconButton
              icon="ArrowUpRight"
              iconColor={colors.foregroundMuted}
              tooltip="在新标签打开"
              colors={colors}
              fontSize={typography.sm}
              onPress={() => props.onOpen(row.sessionRef, row.hostId)}
            />
          )}
        </View>
      </View>

      {expanded ? (
        <ActivityStepList
          activities={row.recent}
          nowMs={nowMs}
          colors={colors}
          typography={typography}
          allExpanded={allStepsExpanded}
          expandAllGeneration={expandAllGeneration}
          onCopy={onCopy}
        />
      ) : null}
    </View>
  );
}

function TicketGroupSection(props: {
  group: TicketGroup;
  currentWorkspaceId: string;
  hostId: string;
  nowMs: number;
  colors: PluginHostProps["theme"]["colors"];
  typography: ActivityTypography;
  collapsible?: boolean;
  collapsed?: boolean;
  onToggleCollapse?(): void;
  expandedStepIds: ReadonlySet<string>;
  onToggleStepExpand(agentId: string): void;
  onPreview(row: ActivityRow): void;
  onOpenAgent(agentId: string, hostId: string): void;
  onOpenWorkspace?(workspaceId: string, hostId: string): void;
  onCopy(text: string, label?: string): void;
  cleanupState?: CleanupRowState;
}) {
  const { group, currentWorkspaceId, hostId, colors, typography } = props;
  const [showInactiveInActiveGroup, setShowInactiveInActiveGroup] = useState(false);
  const workspace = group.workspace;
  const showWorkspace = shouldShowGroupWorkspace(workspace, currentWorkspaceId);
  const isCollapsed = props.collapsible === true && props.collapsed === true;
  const activeRows = group.rows.filter((row) => isActiveRunState(row.runState));
  const inactiveRows = group.rows.filter((row) => !isActiveRunState(row.runState));
  const hasMixedActiveAndInactive = activeRows.length > 0 && inactiveRows.length > 0;
  const visibleRows = hasMixedActiveAndInactive && !showInactiveInActiveGroup ? activeRows : group.rows;
  const failedCount = group.rows.filter((row) => row.runState === "failed").length;

  const microFont = typography.sm;
  const cleanupAction =
    props.cleanupState === undefined ? undefined : (
      <TooltipIconButton
        icon="Trash2"
        iconColor={colors.foregroundMuted}
        busy={props.cleanupState.busy}
        tooltip="清理此工单资源"
        colors={colors}
        fontSize={microFont}
        onPress={props.cleanupState.onCleanup}
      />
    );

  // 单会话工单（无论活跃或历史）直接扁平渲染，避免多点一层工单折叠壳。
  if (group.rows.length === 1 && visibleRows[0] !== undefined) {
    return (
      <SessionRow
        row={visibleRows[0]}
        nowMs={props.nowMs}
        colors={colors}
        typography={typography}
        cleanupAction={cleanupAction}
        inlineTicketRef={group.ticketRef}
        workspace={showWorkspace ? workspace : null}
        expanded={props.expandedStepIds.has(visibleRows[0].sessionRef)}
        onToggleExpand={props.onToggleStepExpand}
        onPreview={props.onPreview}
        onOpen={props.onOpenAgent}
        onOpenWorkspace={props.onOpenWorkspace}
        onCopy={props.onCopy}
      />
    );
  }

  const headerLine = (
    <View style={styles.groupHeaderRow}>
      <Icon
        name={props.collapsible ? (isCollapsed ? "ChevronRight" : "ChevronDown") : "FolderGit2"}
        size={13}
        color={colors.foregroundMuted}
      />
      <Text
        selectable={!props.collapsible}
        style={[styles.groupTitle, { color: colors.foreground, fontSize: typography.base, lineHeight: typography.baseLineHeight }]}
        numberOfLines={1}
      >
        {group.ticketRef}
      </Text>
      {failedCount > 0 ? (
        <Text style={[styles.rightMeta, { color: colors.statusDanger, fontSize: typography.sm, lineHeight: typography.smLineHeight }]}>
          {failedCount} 失败
        </Text>
      ) : null}
      <Text style={[styles.groupCount, { color: colors.foregroundMuted, fontSize: typography.sm, lineHeight: typography.smLineHeight }]}>
        {group.rows.length}
      </Text>
      {cleanupAction}
    </View>
  );

  const collapsibleHeader = (
    <View style={styles.groupHeaderBlock}>
      <View style={styles.groupHeaderRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${isCollapsed ? "展开" : "收起"}工单 ${group.ticketRef}`}
          onPress={props.onToggleCollapse}
          style={({ pressed }) => [
            styles.collapsibleGroupTrigger,
            styles.groupHeaderTrigger,
            pressed ? { backgroundColor: colors.surface1 } : null,
          ]}
        >
          <Icon
            name={isCollapsed ? "ChevronRight" : "ChevronDown"}
            size={13}
            color={colors.foregroundMuted}
          />
          <Text
            style={[styles.groupTitle, { color: colors.foreground, fontSize: typography.sm }]}
            numberOfLines={1}
          >
            {group.ticketRef}
          </Text>
          {failedCount > 0 ? (
            <Text style={[styles.rightMeta, { color: colors.statusDanger, fontSize: microFont }]}>
              {failedCount} 失败
            </Text>
          ) : null}
          <Text style={[styles.groupCount, { color: colors.foregroundMuted, fontSize: microFont }]}>
            {group.rows.length}
          </Text>
        </Pressable>
        {cleanupAction}
      </View>
      {showWorkspace && workspace !== null ? (
        <WorkspaceInlineLine
          workspace={workspace}
          hostId={hostId}
          colors={colors}
          typography={typography}
          indented
          onOpenWorkspaceByBranch={props.onOpenWorkspace}
        />
      ) : null}
    </View>
  );

  return (
    <View style={styles.groupSection}>
      {props.collapsible ? (
        collapsibleHeader
      ) : (
        <View style={styles.groupHeaderBlock}>
          {headerLine}
          {showWorkspace && workspace !== null ? (
            <WorkspaceInlineLine
              workspace={workspace}
              hostId={hostId}
              colors={colors}
              typography={typography}
              indented
              onOpenWorkspaceByBranch={props.onOpenWorkspace}
              onOpenWorkspace={props.onOpenWorkspace}
            />
          ) : null}
        </View>
      )}

      {!isCollapsed ? (
        <View style={[styles.groupRows, props.collapsible ? styles.collapsibleGroupBody : null]}>
          {visibleRows.map((row) => (
            <SessionRow
              key={row.sessionRef}
              row={row}
              nowMs={props.nowMs}
              colors={colors}
              typography={typography}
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
              style={({ pressed }) => [
                styles.moreStepsButton,
                styles.indented,
                pressed ? { backgroundColor: colors.surface1 } : null,
              ]}
            >
              <Icon
                name={showInactiveInActiveGroup ? "ChevronDown" : "ChevronRight"}
                size={11}
                color={colors.foregroundMuted}
              />
              <Text
                style={[
                  styles.subtleActionText,
                  {
                    color: colors.foregroundMuted,
                    fontSize: typography.sm,
                    lineHeight: typography.smLineHeight,
                  },
                ]}
              >
                {showInactiveInActiveGroup
                  ? `收起历史会话（${inactiveRows.length}）`
                  : `其余会话（${inactiveRows.length}）`}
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
  currentWorkspaceId: string;
  hostId: string;
  nowMs: number;
  colors: PluginHostProps["theme"]["colors"];
  typography: ActivityTypography;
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
      <Text
        style={[
          styles.mutedHint,
          styles.indented,
          {
            color: props.colors.foregroundMuted,
            fontSize: props.typography.sm,
            lineHeight: props.typography.smLineHeight,
          },
        ]}
      >
        正在加载…
      </Text>
    );
  }
  return (
    <View style={styles.otherLeadItems}>
      {groups.map((group) => (
        <TicketGroupSection
          key={group.ticketRef}
          group={group}
          currentWorkspaceId={props.currentWorkspaceId}
          hostId={props.hostId}
          nowMs={props.nowMs}
          colors={props.colors}
          typography={props.typography}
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

function SectionDisclosure(props: {
  label: string;
  trailingText?: string;
  trailingColor?: string;
  open: boolean;
  onPress(): void;
  colors: PluginHostProps["theme"]["colors"];
  typography: ActivityTypography;
}) {
  const { colors, open, label, trailingText, trailingColor, typography } = props;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.sectionDisclosure,
        pressed ? { backgroundColor: colors.surface1 } : null,
      ]}
    >
      <Icon name={open ? "ChevronDown" : "ChevronRight"} size={12} color={colors.foregroundMuted} />
      <Text
        style={[
          styles.sectionDisclosureTitle,
          {
            color: colors.foregroundMuted,
            fontSize: typography.sm,
            lineHeight: typography.smLineHeight,
          },
        ]}
        numberOfLines={1}
      >
        {label}
      </Text>
      {trailingText !== undefined ? (
        <Text
          style={[
            styles.rightMeta,
            {
              color: trailingColor ?? colors.foregroundMuted,
              fontSize: typography.sm,
              lineHeight: typography.smLineHeight,
            },
          ]}
        >
          {trailingText}
        </Text>
      ) : null}
    </Pressable>
  );
}

function ActivityPreview(props: {
  row: ActivityRow;
  nowMs: number;
  colors: PluginHostProps["theme"]["colors"];
  typography: ActivityTypography;
  onBack(): void;
  onOpen(agentId: string, hostId: string): void;
  onCopy(text: string, label?: string): void;
}) {
  const { row, nowMs, colors, typography, onBack, onOpen, onCopy } = props;
  const canEmbedChat = typeof AgentChat === "function";

  return (
    <View style={[styles.previewRoot, { backgroundColor: colors.surface0 }]}>
      <View style={[styles.previewBar, { borderBottomColor: colors.border, backgroundColor: colors.surface0 }]}>
        <TooltipIconButton
          icon="ChevronLeft"
          iconSize={15}
          iconColor={colors.foreground}
          tooltip="返回协作列表"
          tooltipAlign="left"
          tooltipPosition="bottom"
          colors={colors}
          fontSize={typography.sm}
          onPress={onBack}
        />

        <View style={styles.previewTitleGroup}>
          <Text
            style={[
              styles.sessionTitle,
              {
                color: colors.foreground,
                fontSize: typography.base,
                lineHeight: typography.baseLineHeight,
              },
            ]}
            numberOfLines={1}
          >
            {formatAgentTitle(row)}
          </Text>
          <Text
            style={[
              styles.metaLine,
              {
                color: colors.foregroundMuted,
                fontSize: typography.sm,
                lineHeight: typography.smLineHeight,
              },
            ]}
            numberOfLines={1}
          >
            {roleLabel(row.role)} · {row.ticketRef} · {row.modelLabel}
          </Text>
        </View>

        <TooltipIconButton
          icon="ArrowUpRight"
          iconSize={14}
          iconColor={row.runState === "waiting_permission" ? colors.statusWarning : colors.foregroundMuted}
          tooltip={row.runState === "waiting_permission" ? "前往处理" : "在新标签打开"}
          tooltipAlign="right"
          tooltipPosition="bottom"
          colors={colors}
          fontSize={typography.sm}
          onPress={() => onOpen(row.sessionRef, row.hostId)}
        />
      </View>

      {canEmbedChat ? (
        <View style={styles.chatContainer}>
          <AgentChat agentId={row.sessionRef} hostId={row.hostId} composer={false} />
        </View>
      ) : (
        <ScrollView style={styles.page} contentContainerStyle={styles.fallbackContent}>
          {row.latestMessage !== undefined ? (
            <View style={styles.fallbackMessage}>
              <Text
                style={[
                  styles.mutedHint,
                  {
                    color: colors.foregroundMuted,
                    fontSize: typography.sm,
                    lineHeight: typography.smLineHeight,
                  },
                ]}
              >
                最近回复
              </Text>
              <Text
                selectable
                style={[
                  styles.summaryLineText,
                  {
                    color: colors.foreground,
                    fontSize: typography.content,
                    lineHeight: typography.contentLineHeight,
                  },
                ]}
              >
                {row.latestMessage}
              </Text>
            </View>
          ) : null}
          <ActivityStepList
            activities={row.recent}
            nowMs={nowMs}
            colors={colors}
            typography={typography}
            allExpanded={false}
            expandAllGeneration={0}
            onCopy={onCopy}
          />
        </ScrollView>
      )}
    </View>
  );
}

export function ActivityView(props: ActivityViewProps) {
  const colors = props.theme.colors;
  const typography = resolveActivityTypography(props.theme, props.layout.platform);
  const horizontalPadding = props.layout.compact ? 12 : 16;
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
  const microFont = typography.sm;
  const cleanup = useCleanup(props.leadAgentId);
  const toast = useToast();

  const nowMs = useNow(1000);
  const [previewRow, setPreviewRow] = useState<ActivityRow | null>(null);
  const [expandedStepIds, setExpandedStepIds] = useState<ReadonlySet<string>>(() => new Set());
  const [cleanupTargets, setCleanupTargets] = useState<readonly CleanupTicketPreview[] | null>(null);
  const [cleanupResults, setCleanupResults] = useState<readonly CleanupResult[]>([]);
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [panelState, setPanelState] = useState<ActivityPanelState>(() =>
    parseActivityPanelState(props.tab?.state),
  );
  const panelStateRef = useRef(panelState);
  panelStateRef.current = panelState;
  const setTabState = props.tab?.setState;
  const rawTabState = props.tab?.state;
  const parsedTabState = useMemo(() => parseActivityPanelState(rawTabState), [rawTabState]);
  const parsedTabStateKey = useMemo(() => JSON.stringify(parsedTabState), [parsedTabState]);
  const previousTabStateKeyRef = useRef(parsedTabStateKey);

  useEffect(() => {
    if (parsedTabStateKey === previousTabStateKeyRef.current) return;
    previousTabStateKeyRef.current = parsedTabStateKey;
    if (JSON.stringify(panelStateRef.current) === parsedTabStateKey) return;
    panelStateRef.current = parsedTabState;
    setPanelState(parsedTabState);
  }, [parsedTabState, parsedTabStateKey]);

  const updatePanelState = useCallback(
    (update: (current: ActivityPanelState) => ActivityPanelState) => {
      const next = update(panelStateRef.current);
      if (next === panelStateRef.current) return;
      panelStateRef.current = next;
      setPanelState(next);
      setTabState?.(next);
    },
    [setTabState],
  );

  const leadHistory = getLeadHistoryState(panelState, props.leadAgentId);
  const historyOpen = leadHistory.historyOpen;
  const expandedHistoryTickets = leadHistory.expandedHistoryTickets;
  const otherLeadsOpen = panelState.otherLeadsOpen;
  const expandedOtherLeads = panelState.expandedOtherLeads;

  const { active: activeGroups, historical: historicalGroups } = useMemo(
    () => partitionTicketGroups(groups),
    [groups],
  );

  const historicalFailedCount = useMemo(
    () =>
      historicalGroups.reduce(
        (total, group) => total + group.rows.filter((row) => row.runState === "failed").length,
        0,
      ),
    [historicalGroups],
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

  const toggleHistory = useCallback(() => {
    if (props.leadAgentId === null) return;
    const leadAgentId = props.leadAgentId;
    updatePanelState((current) => toggleHistoryOpen(current, leadAgentId));
  }, [props.leadAgentId, updatePanelState]);

  const toggleHistoryTicket = useCallback(
    (ticketRef: string) => {
      if (props.leadAgentId === null) return;
      const leadAgentId = props.leadAgentId;
      updatePanelState((current) => togglePanelHistoryTicket(current, leadAgentId, ticketRef));
    },
    [props.leadAgentId, updatePanelState],
  );

  const toggleOtherLeads = useCallback(() => {
    updatePanelState(toggleOtherLeadsOpen);
  }, [updatePanelState]);

  const toggleOtherLead = useCallback(
    (leadId: string) => {
      updatePanelState((current) => toggleExpandedOtherLead(current, leadId));
    },
    [updatePanelState],
  );

  const leadRef = useRef(props.leadAgentId);
  leadRef.current = props.leadAgentId;
  useEffect(() => {
    setCleanupTargets(null);
    setCleanupResults([]);
  }, [props.leadAgentId]);

  const openBatchCleanup = useCallback(async () => {
    if (props.leadAgentId === null) return;
    setCleanupResults([]);
    setCleanupBusy(true);
    try {
      const ticketIds = historicalGroups.map((group) => group.ticketRef);
      const plan = await cleanup.plan({ leadAgentId: props.leadAgentId, ticketIds });
      if (leadRef.current !== props.leadAgentId) return;
      if (!plan.tickets.length) throw new Error("没有可核验的历史工单");
      const failed = new Set(historicalGroups.filter((group) => group.runState === "failed").map((group) => group.ticketRef));
      setCleanupTargets(plan.tickets.map((ticket) => failed.has(ticket.ticketId)
        ? { ...ticket, batchSkipReason: "single_only" as const } : ticket));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setCleanupBusy(false);
    }
  }, [cleanup, historicalGroups, props.leadAgentId, toast]);

  const runSingleCleanup = useCallback(
    async (ticketId: string) => {
      setCleanupBusy(true);
      try {
        const [result] = await cleanup.execute([ticketId], false);
        toast.show(result.removed ? "已清理" : resultSummary(result), {
          variant: result.removed ? "success" : "warning",
        });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setCleanupBusy(false);
      }
    },
    [cleanup, toast],
  );

  const closeCleanup = useCallback(() => {
    if (cleanupBusy) return;
    setCleanupTargets(null);
    setCleanupResults([]);
  }, [cleanupBusy]);

  const confirmCleanup = useCallback(async () => {
    if (cleanupTargets === null || cleanupTargets.length === 0) return;
    setCleanupBusy(true);
    try {
      const removable = cleanupTargets.filter(
        (preview) => preview.removable && preview.batchSkipReason === null,
      );
      if (!removable.length || cleanupResults.length) return;
      const results = await cleanup.execute(removable.map((preview) => preview.ticketId), true);
      setCleanupResults(results);
      const removed = results.filter((result) => result.removed).length;
      if (removed === results.length) {
        setCleanupTargets(null);
      }
      toast.show(removable.length === 1 ? resultSummary(results[0]) : `已清理 ${removed} 张工单`, {
        variant: removed > 0 ? "success" : "warning",
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setCleanupBusy(false);
    }
  }, [cleanup, cleanupTargets, cleanupResults, toast]);

  const cleanupStates = useMemo(() => {
    const map = new Map<string, CleanupRowState>();
    for (const group of historicalGroups) {
      const ticketId = group.ticketRef;
      map.set(ticketId, {
        busy: cleanupBusy,
        onCleanup: () => void runSingleCleanup(ticketId),
      });
    }
    return map;
  }, [cleanupBusy, historicalGroups, runSingleCleanup]);

  if (livePreviewRow !== null) {
    return (
      <ActivityPreview
        row={livePreviewRow}
        nowMs={nowMs}
        colors={colors}
        typography={typography}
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
      contentContainerStyle={styles.content}
    >
      <View style={[styles.panelHeader, { paddingHorizontal: horizontalPadding }]}>
        <View style={styles.listTitleRow}>
          <Text
            style={[
              styles.title,
              {
                color: colors.foreground,
                fontSize: typography.base,
                lineHeight: typography.baseLineHeight,
              },
            ]}
          >
            Fusion 协作
          </Text>
          <HeaderStatusBadge summary={summary} colors={colors} typography={typography} />
        </View>
        {leadHeading ? (
          <Text
            style={[
              styles.leadSubtitle,
              {
                color: colors.foregroundMuted,
                fontSize: typography.sm,
                lineHeight: typography.smLineHeight,
              },
            ]}
            numberOfLines={1}
          >
            {leadHeading}
          </Text>
        ) : null}
        {snapshot.connection === "interrupted" ? (
          <Text style={[styles.mutedHint, { color: colors.statusWarning, fontSize: typography.sm, lineHeight: typography.smLineHeight }]}>
            连接已中断，当前展示最后一次同步快照
          </Text>
        ) : null}
      </View>

      <Hairline color={colors.border} />

      {activeGroups.length > 0 ? (
        <View style={styles.activeList}>
          {activeGroups.map((group, index) => (
            <View key={group.ticketRef}>
              {index > 0 ? <Hairline color={colors.border} inset={horizontalPadding} /> : null}
              <View style={[styles.itemContainer, { paddingHorizontal: horizontalPadding }]}>
                <TicketGroupSection
                  group={group}
                  currentWorkspaceId={props.workspaceId}
                  hostId={props.host.id}
                  nowMs={nowMs}
                  colors={colors}
                  typography={typography}
                  expandedStepIds={expandedStepIds}
                  onToggleStepExpand={toggleStepExpand}
                  onPreview={setPreviewRow}
                  onOpenAgent={props.openAgent}
                  onOpenWorkspace={props.openWorkspace}
                  onCopy={copy}
                />
              </View>
            </View>
          ))}
        </View>
      ) : (
        <View style={[styles.emptyState, { paddingHorizontal: horizontalPadding }]}>
          <Text
            style={[
              styles.mutedHint,
              {
                color: colors.foregroundMuted,
                fontSize: typography.sm,
                lineHeight: typography.smLineHeight,
              },
            ]}
          >
            {historicalGroups.length > 0
              ? "当前暂无运行中的协作任务"
              : "当前会话暂无协作委派子会话"}
          </Text>
        </View>
      )}

      {cleanup.error ? (
        <Pressable onPress={() => void cleanup.refresh()}>
          <Text style={{ color: colors.statusWarning, fontSize: typography.sm }}>读取清理记录失败，点击重试：{cleanup.error}</Text>
        </Pressable>
      ) : null}
      {cleanup.results.map((result) => (
        <View key={result.ticketId} style={[styles.cleanupBlock, { paddingHorizontal: horizontalPadding }]}>
          <Text selectable style={[styles.cleanupMessage, { color: colors.statusWarning, fontSize: typography.sm }]}>
            {result.ticketId} · {resultSummary(result)}
          </Text>
          <Pressable accessibilityRole="button" disabled={cleanupBusy} style={styles.cleanupAction}
            onPress={() => void runSingleCleanup(result.ticketId)}>
            <Text style={[styles.cleanupActionText, { color: colors.accent, fontSize: typography.sm }]}>
              {cleanupBusy ? "处理中…" : "重试清理"}
            </Text>
          </Pressable>
        </View>
      ))}
      {historicalGroups.length > 0 ? (
        <View>
          <Hairline color={colors.border} />
          <View style={[styles.disclosureSection, { paddingHorizontal: horizontalPadding }]}>
            <View style={styles.historyHeaderRow}>
              <View style={styles.historyHeaderMain}>
                <SectionDisclosure
                  label="历史工单"
                  trailingText={
                    historicalFailedCount > 0
                      ? `${historicalFailedCount} 失败 · ${historicalGroups.length}`
                      : String(historicalGroups.length)
                  }
                  trailingColor={
                    historicalFailedCount > 0 ? colors.statusDanger : colors.foregroundMuted
                  }
                  open={historyOpen}
                  onPress={toggleHistory}
                  colors={colors}
                  typography={typography}
                />
              </View>
              <TooltipIconButton
                icon="Trash2"
                iconColor={colors.foregroundMuted}
                busy={cleanupBusy}
                tooltip="清理全部历史工单"
                colors={colors}
                fontSize={microFont}
                onPress={() => {
                  void openBatchCleanup();
                }}
              />
            </View>
            {historyOpen ? (
              <View style={styles.disclosureBody}>
                {historicalGroups.map((group, index) => (
                  <View key={group.ticketRef}>
                    {index > 0 ? <Hairline color={colors.border} /> : null}
                    <View style={styles.historicalItemWrap}>
                      <TicketGroupSection
                        group={group}
                        currentWorkspaceId={props.workspaceId}
                        hostId={props.host.id}
                        nowMs={nowMs}
                        colors={colors}
                        typography={typography}
                        collapsible
                        collapsed={!expandedHistoryTickets.includes(group.ticketRef)}
                        onToggleCollapse={() => toggleHistoryTicket(group.ticketRef)}
                        expandedStepIds={expandedStepIds}
                        onToggleStepExpand={toggleStepExpand}
                        onPreview={setPreviewRow}
                        onOpenAgent={props.openAgent}
                        onOpenWorkspace={props.openWorkspace}
                        onCopy={copy}
                        cleanupState={cleanupStates.get(group.ticketRef)}
                      />
                    </View>
                  </View>
                ))}
              </View>
            ) : null}
          </View>
        </View>
      ) : null}

      {otherLeads.length > 0 ? (
        <View>
          <Hairline color={colors.border} />
          <View style={[styles.disclosureSection, { paddingHorizontal: horizontalPadding }]}>
            <SectionDisclosure
              label="工作区其他会话"
              trailingText={
                otherLeadsActiveCount > 0
                  ? `${otherLeadsActiveCount} 活跃`
                  : String(otherLeads.length)
              }
              trailingColor={otherLeadsActiveCount > 0 ? colors.accent : colors.foregroundMuted}
              open={otherLeadsOpen}
              onPress={toggleOtherLeads}
              colors={colors}
              typography={typography}
            />
            {otherLeadsOpen ? (
              <View style={styles.disclosureBody}>
                {otherLeads.map((lead) => {
                  const expanded = expandedOtherLeads.includes(lead.leadAgentId);
                  const leadBadgeParts: string[] = [];
                  if (lead.waitingPermission > 0) leadBadgeParts.push(`${lead.waitingPermission} 待授权`);
                  if (lead.running > 0) leadBadgeParts.push(`${lead.running} 运行中`);
                  if (lead.failed > 0 && leadBadgeParts.length === 0) leadBadgeParts.push(`${lead.failed} 失败`);
                  const leadBadge =
                    leadBadgeParts.length > 0
                      ? leadBadgeParts.join(" · ")
                      : `${lead.ticketCount}`;
                  return (
                    <View key={lead.leadAgentId} style={styles.otherLeadBlock}>
                      <View style={styles.otherLeadRow}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`${expanded ? "收起" : "展开"} ${lead.title}`}
                          onPress={() => toggleOtherLead(lead.leadAgentId)}
                          style={({ pressed }) => [
                            styles.otherLeadTrigger,
                            pressed ? { backgroundColor: colors.surface1 } : null,
                          ]}
                        >
                          <Icon
                            name={expanded ? "ChevronDown" : "ChevronRight"}
                            size={12}
                            color={colors.foregroundMuted}
                          />
                          <Text
                            style={[
                              styles.groupTitle,
                              {
                                color: colors.foreground,
                                fontSize: typography.base,
                                lineHeight: typography.baseLineHeight,
                              },
                            ]}
                            numberOfLines={1}
                          >
                            {lead.title}
                          </Text>
                          <Text
                            style={[
                              styles.rightMeta,
                              {
                                color:
                                  lead.waitingPermission > 0
                                    ? colors.statusWarning
                                    : lead.running > 0
                                      ? colors.accent
                                      : colors.foregroundMuted,
                                fontSize: typography.sm,
                                lineHeight: typography.smLineHeight,
                              },
                            ]}
                          >
                            {leadBadge}
                          </Text>
                        </Pressable>
                        <TooltipIconButton
                          icon="ArrowUpRight"
                          iconSize={12}
                          iconColor={colors.foregroundMuted}
                          tooltip="切换到该主会话"
                          colors={colors}
                          fontSize={typography.sm}
                          onPress={() => props.openAgent(lead.leadAgentId, props.host.id)}
                        />
                      </View>
                      {expanded ? (
                        <OtherLeadExpandedBody
                          lead={lead}
                          currentWorkspaceId={props.workspaceId}
                          hostId={props.host.id}
                          nowMs={nowMs}
                          colors={colors}
                          typography={typography}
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
        </View>
      ) : null}

      <View style={[styles.footnoteWrap, { paddingHorizontal: horizontalPadding }]}>
        <Text
          style={[
            styles.footnote,
            {
              color: colors.foregroundMuted,
              fontSize: typography.sm,
              lineHeight: typography.smLineHeight,
            },
          ]}
        >
          {groups.length} 工单 · {snapshot.rows.length} 会话 · 更新于{" "}
          {formatRelativeTime(snapshot.observedAt, nowMs)}
        </Text>
      </View>
      <CleanupConfirmModal
        open={cleanupTargets !== null}
        title={cleanupTargets !== null && cleanupTargets.length > 1 ? "清理历史工单" : "清理工单"}
        previews={cleanupTargets ?? []}
        results={cleanupResults}
        busy={cleanupBusy}
        colors={colors}
        smallFont={typography.base}
        microFont={microFont}
        onClose={closeCleanup}
        onConfirm={() => {
          void confirmCleanup();
        }}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  content: { paddingBottom: 20 },
  fallbackContent: { padding: 14, gap: 12 },
  fallbackMessage: { gap: 4 },
  hairline: {
    height: StyleSheet.hairlineWidth,
    opacity: 0.65,
  },
  panelHeader: {
    paddingTop: 14,
    paddingBottom: 12,
    gap: 4,
  },
  listTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  title: { fontWeight: "600" },
  headerStatusRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  tinyDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  headerStatusText: {
    fontWeight: "500",
  },
  leadSubtitle: {
    lineHeight: 16,
    opacity: 0.72,
  },
  mutedHint: {
    lineHeight: 17,
    opacity: 0.75,
  },
  activeList: {},
  itemContainer: {
    paddingVertical: 14,
  },
  emptyState: {
    paddingVertical: 22,
  },
  disclosureSection: {
    paddingTop: 8,
    paddingBottom: 8,
  },
  sectionDisclosure: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 6,
    paddingHorizontal: 4,
    marginHorizontal: -4,
    borderRadius: 6,
  },
  sectionDisclosureTitle: {
    flex: 1,
    fontWeight: "500",
    opacity: 0.85,
  },
  disclosureBody: {
    paddingTop: 4,
  },
  historicalItemWrap: {
    paddingVertical: 10,
  },
  historyHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  historyHeaderMain: {
    flex: 1,
    minWidth: 0,
  },
  groupSection: { gap: 10 },
  groupHeaderBlock: { gap: 4 },
  groupHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  groupTitle: { flex: 1, fontWeight: "600" },
  groupCount: { fontWeight: "400", opacity: 0.7, flexShrink: 0 },
  groupHeaderTrigger: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    minWidth: 0,
  },
  collapsibleGroupTrigger: {
    paddingVertical: 4,
    paddingHorizontal: 4,
    marginHorizontal: -4,
    borderRadius: 6,
    gap: 4,
  },
  collapsibleGroupBody: {
    paddingLeft: 10,
    paddingTop: 4,
  },
  groupRows: { gap: 14 },
  sessionRow: { gap: 5 },
  sessionTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  dotSlot: {
    width: 14,
    height: 14,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  dotHalo: {
    position: "absolute",
    width: 12,
    height: 12,
    borderRadius: 6,
    opacity: 0.22,
  },
  dotCore: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  sessionTitle: { flex: 1, fontWeight: "600", lineHeight: 19 },
  rightMeta: { fontWeight: "500", flexShrink: 0, opacity: 0.75 },
  indented: { paddingLeft: 22 },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  roleChip: {
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 4,
    flexShrink: 0,
  },
  roleChipText: {
    fontWeight: "500",
    lineHeight: 14,
    opacity: 0.85,
  },
  metaLine: {
    flex: 1,
    lineHeight: 15,
    opacity: 0.78,
  },
  workspaceLine: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  workspaceMeta: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minWidth: 0,
  },
  branchText: { flexShrink: 1, lineHeight: 15, opacity: 0.8 },
  diffGroup: { flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 },
  diffText: { fontWeight: "500" },
  summaryBlock: {
    gap: 3,
    paddingTop: 2,
  },
  summaryLineRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
  },
  summaryIconSlot: {
    paddingTop: 2,
    flexShrink: 0,
    opacity: 0.85,
  },
  summaryLineText: {
    flex: 1,
    lineHeight: 17,
    opacity: 0.88,
  },
  summarySubIndent: { paddingLeft: 18 },
  cleanupBlock: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    paddingTop: 2,
  },
  cleanupMessage: {
    flexShrink: 1,
    lineHeight: 16,
  },
  cleanupAction: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingVertical: 2,
    paddingHorizontal: 4,
    borderRadius: 4,
  },
  cleanupActionText: {
    fontWeight: "500",
  },
  cleanupModalScroll: {
    maxHeight: 320,
  },
  cleanupModalContent: {
    gap: 8,
  },
  cleanupModalRow: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 2,
  },
  cleanupModalTitle: {
    fontWeight: "600",
  },
  cleanupModalStatus: {
    lineHeight: 16,
  },
  cleanupModalActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
    paddingTop: 8,
  },
  cleanupButton: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  cleanupButtonText: {
    fontWeight: "600",
  },
  cleanupModalHint: {
    lineHeight: 16,
  },
  footerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingTop: 2,
  },
  footerLeft: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minWidth: 0,
  },
  stepsTrigger: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingVertical: 2,
    paddingHorizontal: 4,
    marginLeft: -4,
    borderRadius: 4,
    flexShrink: 0,
  },
  stepsTriggerText: {
    fontWeight: "500",
    opacity: 0.88,
  },
  countsText: {
    flexShrink: 1,
    lineHeight: 15,
    opacity: 0.68,
  },
  footerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    flexShrink: 0,
  },
  iconButton: {
    padding: 5,
    borderRadius: 5,
    alignItems: "center",
    justifyContent: "center",
  },
  compactIconButton: {
    padding: 2,
    borderRadius: 4,
    alignItems: "center",
    justifyContent: "center",
  },
  tooltipAnchor: {
    position: "relative",
    zIndex: 1,
  },
  tooltipAnchorActive: {
    zIndex: 50,
  },
  tooltipBubble: {
    position: "absolute",
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
    zIndex: 50,
  },
  tooltipTop: {
    bottom: "100%",
    marginBottom: 6,
  },
  tooltipBottom: {
    top: "100%",
    marginTop: 6,
  },
  tooltipRight: {
    right: 0,
  },
  tooltipLeft: {
    left: 0,
  },
  tooltipText: {
    fontWeight: "500",
    lineHeight: 14,
  },
  urgentAction: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingHorizontal: 6,
    paddingVertical: 3,
    borderRadius: 5,
  },
  urgentActionText: {
    fontWeight: "600",
  },
  stepTimeline: {
    borderLeftWidth: 1,
    marginLeft: 6,
    paddingLeft: 14,
    marginTop: 8,
    gap: 4,
  },
  stepItem: { gap: 4 },
  stepCompactRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 3,
    paddingHorizontal: 4,
    marginHorizontal: -4,
    borderRadius: 5,
  },
  stepDot: {
    width: 5,
    height: 5,
    borderRadius: 2.5,
    flexShrink: 0,
  },
  stepVerb: {
    fontWeight: "500",
    opacity: 0.82,
    flexShrink: 0,
    maxWidth: 112,
  },
  stepCompactSummary: {
    flex: 1,
    opacity: 0.72,
  },
  stepTime: {
    opacity: 0.58,
    flexShrink: 0,
  },
  stepDetailBody: {
    paddingLeft: 11,
    paddingBottom: 4,
    gap: 3,
  },
  editDetail: { gap: 6 },
  editFileBlock: {
    gap: 3,
    backgroundColor: "rgba(127,127,127,0.08)",
    borderRadius: 6,
    padding: 8,
  },
  editFileHeader: {
    fontWeight: "600",
  },
  editFileMeta: {
    fontWeight: "500",
    opacity: 0.72,
  },
  editDiffLines: { gap: 1 },
  editDiffLine: {
    flexShrink: 1,
    minWidth: 0,
  },
  editFilePathText: {
    opacity: 0.7,
  },
  stepFullText: {
    lineHeight: 16,
    opacity: 0.85,
  },
  stepErrorText: {
    lineHeight: 16,
    fontWeight: "500",
  },
  stepDetailActions: {
    flexDirection: "row",
    alignItems: "center",
    paddingTop: 1,
  },
  subtleInlineAction: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingVertical: 2,
    paddingHorizontal: 4,
    marginLeft: -4,
    borderRadius: 4,
  },
  subtleActionText: {
    fontWeight: "500",
    opacity: 0.75,
  },
  moreStepsButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingVertical: 4,
    paddingHorizontal: 4,
    marginLeft: -4,
    borderRadius: 4,
    alignSelf: "flex-start",
  },
  otherLeadBlock: { gap: 6, paddingVertical: 4 },
  otherLeadRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  otherLeadTrigger: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
    paddingVertical: 4,
    paddingHorizontal: 4,
    marginHorizontal: -4,
    borderRadius: 6,
  },
  otherLeadItems: {
    paddingLeft: 10,
    gap: 10,
  },
  footnoteWrap: {
    paddingTop: 12,
  },
  footnote: {
    lineHeight: 15,
    opacity: 0.55,
  },
  previewRoot: { flex: 1 },
  previewBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  previewTitleGroup: { flex: 1, minWidth: 0, gap: 1 },
  chatContainer: { flex: 1, minHeight: 0 },
});
