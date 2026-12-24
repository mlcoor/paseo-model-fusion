import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginHostProps, PluginTab } from "@getpaseo/plugin/client";
import { useTranslation } from "@getpaseo/plugin/client";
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
  isSummaryTextExpandable,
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
  cleanupSkipLabel,
  isForceableCleanupSkipReason,
  type CleanupResult,
  type CleanupTicketPreview,
} from "../../shared/cleanup.ts";
import { isZhLocale, resolveAppLocale, type AppLocale } from "../../shared/locale.ts";
import { fusionMessages, type FusionTranslator } from "../i18n/messages";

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
  const { t } = useTranslation(fusionMessages);
  return useCallback(
    (text: string, label?: string) => {
      if (text.length === 0) return;
      void copyText(text).then(
        () =>
          toast.show(
            label ? t("activity.copiedWithLabel", { label }) : t("activity.copied"),
            { variant: "success" },
          ),
        () => toast.error(t("activity.copyFailed")),
      );
    },
    [t, toast],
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
  const { t } = useTranslation(fusionMessages);
  if (summary.waitingPermission > 0) {
    return (
      <View style={styles.headerStatusRow}>
        <View style={[styles.tinyDot, { backgroundColor: colors.statusWarning }]} />
        <Text style={[styles.headerStatusText, { color: colors.statusWarning, fontSize: typography.sm, lineHeight: typography.smLineHeight }]}>
          {t("activity.headerWaitingPermission", { count: summary.waitingPermission })}
        </Text>
        {summary.running > 0 ? (
          <Text style={[styles.headerStatusText, { color: colors.foregroundMuted, fontSize: typography.sm, lineHeight: typography.smLineHeight }]}>
            {t("activity.headerRunningSuffix", { count: summary.running })}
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
          {t("activity.headerRunning", { count: summary.running })}
        </Text>
      </View>
    );
  }
  if (summary.failed > 0) {
    return (
      <View style={styles.headerStatusRow}>
        <View style={[styles.tinyDot, { backgroundColor: colors.statusDanger }]} />
        <Text style={[styles.headerStatusText, { color: colors.statusDanger, fontSize: typography.sm, lineHeight: typography.smLineHeight }]}>
          {t("activity.headerFailed", { count: summary.failed })}
        </Text>
      </View>
    );
  }
  if (summary.ended > 0) {
    return (
      <Text style={[styles.headerStatusText, { color: colors.foregroundMuted, fontSize: typography.sm, lineHeight: typography.smLineHeight }]}>
        {t("activity.headerEnded", { count: summary.ended })}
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
  onOpenWorkspaceByBranch?: (workspaceId: string, hostId: string) => void;
  trailingAction?: ReactNode;
}) {
  const { workspace, hostId, colors, typography, indented, onOpenWorkspaceByBranch } = props;
  const { t } = useTranslation(fusionMessages);
  return (
    <View style={[styles.workspaceLine, indented ? styles.indented : null]}>
      <View style={styles.workspaceMeta}>
        <Icon name="GitBranch" size={11} color={colors.foregroundMuted} />
        {onOpenWorkspaceByBranch !== undefined ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("activity.openBranchWorkspace", {
              branch: workspace.branch ?? workspace.name,
            })}
            onPress={() => onOpenWorkspaceByBranch(workspace.id, hostId)}
            style={({ pressed }) => [
              styles.branchTrigger,
              pressed ? { backgroundColor: colors.surface1 } : null,
            ]}
          >
            <Text
              selectable
              style={[
                styles.branchText,
                { color: colors.accent, fontSize: typography.sm, lineHeight: typography.smLineHeight },
              ]}
              numberOfLines={1}
            >
              {workspace.branch ?? workspace.name}
            </Text>
          </Pressable>
        ) : (
          <Text
            selectable
            style={[
              styles.branchText,
              { color: colors.foregroundMuted, fontSize: typography.sm, lineHeight: typography.smLineHeight },
            ]}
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
      {props.trailingAction ?? null}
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
  const { locale, t } = useTranslation(fusionMessages);
  const appLocale = resolveAppLocale(locale);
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
        {t("activity.noSteps")}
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
          ? activity.error ?? t("activity.toolFailedNoDetail")
          : undefined;
        const editDetail = activity.edit;
        // 全部展开或失败步骤默认展开，单条点击仍可局部覆盖。
        const defaultOpen = allExpanded || isFailed;
        const stepOpen = toggledKeys.has(activity.key) ? !defaultOpen : defaultOpen;
        const copyPayload = (() => {
          if (editDetail !== undefined) {
            const editCopy = formatActivityEditCopy(editDetail, appLocale);
            if (editCopy.length > 0) return editCopy;
          }
          return errorText !== undefined
            ? `${fullBody}\n${t("activity.reasonPrefix", { reason: errorText })}`
            : fullBody;
        })();
        const relTime = formatCompactRelativeTime(activity.at, nowMs);

        return (
          <View key={activity.key} style={styles.stepItem}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={stepOpen ? t("activity.collapseStep") : t("activity.expandStep")}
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
                {activityDisplayLabel(activity, appLocale)}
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
                      ? `${fullBody}\n${activityEditMissingHint(editDetail, appLocale)}`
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
                    {t("activity.reasonPrefix", { reason: errorText })}
                  </Text>
                ) : null}
                <View style={styles.stepDetailActions}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("activity.copyStepAria")}
                    onPress={() => onCopy(copyPayload, t("activity.copyStepLabel"))}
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
                      {t("activity.copyAction")}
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
          accessibilityLabel={
            showAllSteps
              ? t("activity.collapseRecentStepsAria", { count: INITIAL_VISIBLE_STEPS })
              : t("activity.showRemainingStepsAria", { count: remainingCount })
          }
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
              ? t("activity.collapseRecentSteps", { count: INITIAL_VISIBLE_STEPS })
              : t("activity.showRemainingSteps", { count: remainingCount })}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

type SummaryLineKind = "currentStep" | "failedReason" | "failedStep" | "latestMessage" | "status";

interface RowSummaryLine {
  kind: SummaryLineKind;
  icon?: string;
  iconColor?: string;
  text: string;
  expandedText?: string;
  textColor: string;
  maxLines: number;
  expandable: boolean;
  copyPayload?: string;
  copyLabel?: string;
  secondaryError?: string;
}

function skipText(
  reason: CleanupTicketPreview["skipReason"],
  detail: string | null,
  locale: AppLocale,
): string {
  if (reason === null) return "";
  const label = cleanupSkipLabel(reason, locale);
  if (detail === null) return label;
  const separator = isZhLocale(locale) ? "：" : ": ";
  return `${label}${separator}${detail}`;
}

function batchSkipText(preview: CleanupTicketPreview, locale: AppLocale): string {
  if (preview.batchSkipReason === null) return "";
  const label = cleanupSkipLabel(preview.batchSkipReason, locale);
  if (preview.batchSkipDetail === null) return label;
  const separator = isZhLocale(locale) ? "：" : ": ";
  return `${label}${separator}${preview.batchSkipDetail}`;
}

interface CleanupRowState {
  busy: boolean;
  onCleanup(): void;
}

function resultSummary(
  result: CleanupResult,
  locale: AppLocale,
  t: FusionTranslator,
): string {
  if (result.removed) return t("cleanup.cleaned");
  const separator = isZhLocale(locale) ? "、" : ", ";
  const reason =
    skipText(result.skipReason, result.skipDetail, locale) ||
    result.warnings.join(separator) ||
    t("cleanup.failedFallback");
  return result.remaining.length > 0
    ? t("cleanup.remainingSuffix", { reason, items: result.remaining.join(separator) })
    : reason;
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
  const { locale, t } = useTranslation(fusionMessages);
  const appLocale = resolveAppLocale(locale);
  const resultById = new Map(results.map((result) => [result.ticketId, result]));
  const removable = previews.filter((preview) => preview.removable && preview.batchSkipReason === null);
  const skipped = previews.filter((preview) => !preview.removable || preview.batchSkipReason !== null);

  return (
    <Modal title={title} open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <Modal.Content>
        <ScrollView style={styles.cleanupModalScroll} contentContainerStyle={styles.cleanupModalContent}>
          {previews.length === 0 ? (
            <Text style={[styles.mutedHint, { color: colors.foregroundMuted, fontSize: smallFont }]}>
              {t("cleanup.checking")}
            </Text>
          ) : (
            previews.map((preview) => {
              const result = resultById.get(preview.ticketId);
              const skip =
                preview.skipReason !== null
                  ? skipText(preview.skipReason, preview.skipDetail, appLocale)
                  : batchSkipText(preview, appLocale);
              const status = result !== undefined ? resultSummary(result, appLocale, t) : skip;
              const baseSummary =
                preview.branch !== null
                  ? t("cleanup.previewBranch", { count: preview.sessionCount, branch: preview.branch })
                  : t("cleanup.previewShared", { count: preview.sessionCount });
              const baseSuffix =
                preview.baseBranch !== null
                  ? t("cleanup.previewBaseBranch", { baseBranch: preview.baseBranch })
                  : "";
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
                      {baseSummary}
                      {baseSuffix}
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
            accessibilityLabel={t("cleanup.closeAria")}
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
              {results.length ? t("cleanup.close") : t("cleanup.cancel")}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("cleanup.confirmAria")}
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
              {busy
                ? t("cleanup.cleaning")
                : results.length
                  ? t("cleanup.executed")
                  : t("cleanup.confirmCount", { count: removable.length })}
            </Text>
          </Pressable>
        </View>
        {skipped.length > 0 ? (
          <Text style={[styles.cleanupModalHint, { color: colors.foregroundMuted, fontSize: microFont }]}>
            {t("cleanup.skippedHint", { count: skipped.length })}
          </Text>
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

function ForceCleanupModal(props: {
  target: CleanupResult | null;
  busy: boolean;
  colors: PluginHostProps["theme"]["colors"];
  smallFont: number;
  microFont: number;
  onClose(): void;
  onConfirm(): void;
}) {
  const { target, busy, colors, smallFont, microFont, onClose, onConfirm } = props;
  const { locale, t } = useTranslation(fusionMessages);
  const appLocale = resolveAppLocale(locale);

  return (
    <Modal
      title={t("cleanup.forceModalTitle")}
      open={target !== null}
      onOpenChange={(next) => (next ? undefined : onClose())}
    >
      {target !== null ? (
        <Modal.Content>
          <ScrollView style={styles.cleanupModalScroll} contentContainerStyle={styles.cleanupModalContent}>
            <View style={[styles.cleanupModalRow, { borderColor: colors.border }]}>
              <Text selectable style={[styles.cleanupModalTitle, { color: colors.foreground, fontSize: smallFont }]}>
                {target.ticketId}
              </Text>
              <Text selectable style={[styles.cleanupModalStatus, { color: colors.statusWarning, fontSize: microFont }]}>
                {skipText(target.skipReason, target.skipDetail, appLocale)}
              </Text>
            </View>
            <Text style={[styles.cleanupModalHint, { color: colors.statusDanger, fontSize: microFont }]}>
              {t("cleanup.forceWarning")}
            </Text>
          </ScrollView>
          <View style={styles.cleanupModalActions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("cleanup.closeAria")}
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
                {t("cleanup.cancel")}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("cleanup.forceConfirmAria")}
              disabled={busy}
              onPress={onConfirm}
              style={({ pressed }) => [
                styles.cleanupButton,
                {
                  backgroundColor: pressed ? colors.surface2 : colors.surface1,
                  borderColor: colors.statusDanger,
                  opacity: busy ? 0.5 : 1,
                },
              ]}
            >
              <Text style={[styles.cleanupButtonText, { color: colors.statusDanger, fontSize: smallFont }]}>
                {busy ? t("cleanup.forceCleaning") : t("cleanup.forceConfirmButton")}
              </Text>
            </Pressable>
          </View>
        </Modal.Content>
      ) : null}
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
  const { locale } = useTranslation(fusionMessages);
  const appLocale = resolveAppLocale(locale);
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
            {formatFileChangeSummary(file, appLocale)}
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
  const { locale } = useTranslation(fusionMessages);
  const appLocale = resolveAppLocale(locale);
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
      {formatEditChangeSummary(detail, appLocale)}
    </Text>
  );
}

function buildRowSummaryLine(
  row: ActivityRow,
  expanded: boolean,
  colors: PluginHostProps["theme"]["colors"],
  locale: AppLocale,
  t: FusionTranslator,
): RowSummaryLine | null {
  const latest = latestActivity(row.recent);
  const latestFailed = latestFailedActivity(row.recent);
  const failureReason = row.lastError ?? latestFailed?.error ?? latest?.error;

  if (row.runState === "waiting_permission") {
    return {
      kind: "status",
      icon: "ShieldAlert",
      iconColor: colors.statusWarning,
      text: t("activity.waitingPermissionSummary", { count: row.pendingPermissions }),
      textColor: colors.statusWarning,
      maxLines: 1,
      expandable: false,
    };
  }

  if (row.runState === "failed") {
    const reason = failureReason ?? t("activity.failedNoDetail");
    return {
      kind: "failedReason",
      icon: "AlertCircle",
      iconColor: colors.statusDanger,
      text: reason,
      textColor: colors.statusDanger,
      maxLines: 2,
      expandable: isSummaryTextExpandable(reason, reason, 2),
      copyPayload: reason,
      copyLabel: t("activity.failedReasonLabel"),
    };
  }

  if (row.runState === "running") {
    if (latest !== undefined) {
      const compact = formatCompactActivitySummary(latest);
      const fullText = latest.summary.trim().length > 0 ? latest.summary.trim() : latest.toolName;
      const isFailedStep = latest.outcome === "failed";
      const secondaryError = isFailedStep
        ? latest.error ?? t("activity.toolFailedNoDetail")
        : undefined;
      return {
        kind: "currentStep",
        icon: isFailedStep ? "AlertCircle" : categoryIconName(latest.category),
        iconColor: isFailedStep
          ? colors.statusDanger
          : latest.outcome === "started"
            ? colors.accent
            : colors.foregroundMuted,
        text: compact,
        expandedText: fullText,
        textColor: colors.foregroundMuted,
        maxLines: 1,
        expandable: isSummaryTextExpandable(compact, fullText, 1, secondaryError),
        copyPayload:
          secondaryError !== undefined
            ? `${fullText}\n${t("activity.reasonPrefix", { reason: secondaryError })}`
            : fullText,
        copyLabel: t("activity.currentStepLabel"),
        ...(secondaryError !== undefined ? { secondaryError } : {}),
      };
    }
    if (row.latestMessage !== undefined) {
      return {
        kind: "latestMessage",
        text: row.latestMessage,
        textColor: colors.foregroundMuted,
        maxLines: 2,
        expandable: isSummaryTextExpandable(row.latestMessage, row.latestMessage, 2),
        copyPayload: row.latestMessage,
        copyLabel: t("activity.replyContentLabel"),
      };
    }
    return {
      kind: "status",
      text: t("activity.waitingFirstStep"),
      textColor: colors.foregroundMuted,
      maxLines: 1,
      expandable: false,
    };
  }

  if (!expanded && latestFailed !== undefined) {
    const text = t("activity.failedStepPrefix", {
      label: activityDisplayLabel(latestFailed, locale),
      detail: latestFailed.error ?? latestFailed.summary,
    });
    return {
      kind: "failedStep",
      icon: "AlertCircle",
      iconColor: colors.statusDanger,
      text,
      textColor: colors.statusDanger,
      maxLines: 2,
      expandable: isSummaryTextExpandable(text, text, 2),
      copyPayload: text,
      copyLabel: t("activity.failedReasonLabel"),
    };
  }

  if (row.latestMessage !== undefined) {
    return {
      kind: "latestMessage",
      text: row.latestMessage,
      textColor: colors.foregroundMuted,
      maxLines: 2,
      expandable: isSummaryTextExpandable(row.latestMessage, row.latestMessage, 2),
      copyPayload: row.latestMessage,
      copyLabel: t("activity.replyContentLabel"),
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
  const { locale, t } = useTranslation(fusionMessages);
  const appLocale = resolveAppLocale(locale);
  const [allStepsExpanded, setAllStepsExpanded] = useState(false);
  const [expandAllGeneration, setExpandAllGeneration] = useState(0);
  const [summaryExpanded, setSummaryExpanded] = useState(false);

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
        ? t("activity.failedWithDuration", { duration: durationText })
        : t("activity.failedStatus")
      : durationText;

  // 收起态省略 thinking 档位，优先保证完整工单号与模型名不截断；展开后显示全部元信息。
  const metaParts = [
    ...(inlineTicketRef !== undefined ? [inlineTicketRef] : []),
    row.modelLabel,
    ...(expanded && row.thinkingOptionId ? [row.thinkingOptionId] : []),
  ];
  const countsText = formatCountsText(row.counts, appLocale);
  const summaryLine = buildRowSummaryLine(row, expanded, colors, appLocale, t);
  const summaryKind = summaryLine?.kind ?? null;
  // 摘要类型切换（如从运行中步骤切到最终回复）时重置展开态，避免长正文自动铺开。
  useEffect(() => {
    setSummaryExpanded(false);
  }, [summaryKind]);
  const canExpandSummary = summaryLine?.expandable === true;
  const summaryMaxLines = canExpandSummary && summaryExpanded ? 0 : (summaryLine?.maxLines ?? 0);
  const summaryDisplayText =
    canExpandSummary && summaryExpanded
      ? (summaryLine?.expandedText ?? summaryLine?.text ?? "")
      : (summaryLine?.text ?? "");
  const summaryToggleTooltip =
    summaryLine?.kind === "currentStep"
      ? summaryExpanded
        ? t("activity.collapseCurrentStep")
        : t("activity.expandCurrentStep")
      : summaryExpanded
        ? t("activity.collapseFailedReason")
        : t("activity.expandFailedReason");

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
          {formatAgentTitle(row, appLocale)}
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
            {roleLabel(row.role, appLocale)}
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
          numberOfLines={expanded ? undefined : 1}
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
          trailingAction={props.cleanupAction}
        />
      ) : null}

      {summaryLine !== null ? (
        <View style={[styles.summaryBlock, styles.indented]}>
          <View style={styles.summaryLineRow}>
            {summaryLine.icon !== undefined ? (
              <View
                style={[
                  styles.summaryIconSlot,
                  { paddingTop: Math.max(2, Math.round((typography.contentLineHeight - 12) / 2)) },
                ]}
              >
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
              {summaryDisplayText}
            </Text>
            {canExpandSummary && summaryLine.kind !== "latestMessage" ? (
              <View
                style={[
                  styles.summaryExpandSlot,
                  { paddingTop: Math.max(0, Math.round((typography.contentLineHeight - 16) / 2)) },
                ]}
              >
                <TooltipIconButton
                  icon={summaryExpanded ? "ChevronUp" : "ChevronDown"}
                  iconSize={12}
                  iconColor={colors.foregroundMuted}
                  tooltip={summaryToggleTooltip}
                  compact
                  colors={colors}
                  fontSize={typography.sm}
                  onPress={() => setSummaryExpanded((value) => !value)}
                />
              </View>
            ) : null}
          </View>
          {canExpandSummary && summaryLine.kind === "latestMessage" ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                summaryExpanded ? t("activity.collapseMessage") : t("activity.expandMessage")
              }
              onPress={() => setSummaryExpanded((value) => !value)}
              style={({ pressed }) => [
                styles.subtleInlineAction,
                pressed ? { backgroundColor: colors.surface1 } : null,
              ]}
            >
              <Icon
                name={summaryExpanded ? "ChevronUp" : "ChevronDown"}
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
                {summaryExpanded ? t("activity.collapseMessage") : t("activity.expandMessage")}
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
              numberOfLines={summaryExpanded ? undefined : 1}
            >
              {t("activity.reasonPrefix", { reason: summaryLine.secondaryError })}
            </Text>
          ) : null}
        </View>
      ) : null}

      <View style={[styles.footerRow, styles.indented]}>
        <View style={styles.footerLeft}>
          {row.recent.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={expanded ? t("activity.collapseStep") : t("activity.expandStep")}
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
                {t("activity.stepsCount", { count: row.recent.length })}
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
            {countsText.length > 0 ? countsText : formatObservationText(row, appLocale)}
          </Text>
        </View>

        <View style={styles.footerActions}>
          {expanded && row.recent.length > 0 ? (
            <TooltipIconButton
              icon={allStepsExpanded ? "ChevronsUp" : "ChevronsDown"}
              iconColor={allStepsExpanded ? colors.accent : colors.foregroundMuted}
              tooltip={
                allStepsExpanded ? t("activity.collapseAllCommands") : t("activity.expandAllCommands")
              }
              colors={colors}
              fontSize={typography.sm}
              onPress={toggleAllSteps}
            />
          ) : null}
          {(expanded || summaryExpanded) && summaryLine?.copyPayload !== undefined && summaryLine.copyPayload.length > 0 ? (
            <TooltipIconButton
              icon="Copy"
              iconColor={colors.foregroundMuted}
              tooltip={t("activity.copyNamed", {
                label: summaryLine.copyLabel ?? t("activity.copyContentFallback"),
              })}
              colors={colors}
              fontSize={typography.sm}
              onPress={() => onCopy(summaryLine.copyPayload ?? "", summaryLine.copyLabel)}
            />
          ) : null}
          <TooltipIconButton
            icon="Eye"
            iconColor={colors.foregroundMuted}
            tooltip={t("activity.previewTooltip")}
            colors={colors}
            fontSize={typography.sm}
            onPress={() => props.onPreview(row)}
          />
          {row.runState === "waiting_permission" ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={formatRowActionText(row, appLocale)}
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
                {formatRowActionText(row, appLocale)}
              </Text>
              <Icon name="ArrowUpRight" size={12} color={colors.statusWarning} />
            </Pressable>
          ) : (
            <TooltipIconButton
              icon="ArrowUpRight"
              iconColor={colors.foregroundMuted}
              tooltip={t("activity.openInNewTab")}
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
  const { t } = useTranslation(fusionMessages);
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
        tooltip={t("cleanup.singleTooltip")}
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
          {t("activity.failedCount", { count: failedCount })}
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
          accessibilityLabel={
            isCollapsed
              ? t("activity.expandTicket", { ticket: group.ticketRef })
              : t("activity.collapseTicket", { ticket: group.ticketRef })
          }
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
            {group.ticketRef}
          </Text>
          {failedCount > 0 ? (
            <Text style={[styles.rightMeta, { color: colors.statusDanger, fontSize: microFont }]}>
              {t("activity.failedCount", { count: failedCount })}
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
                  ? t("activity.collapseInactiveSessions", { count: inactiveRows.length })
                  : t("activity.otherSessions", { count: inactiveRows.length })}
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
  const { t } = useTranslation(fusionMessages);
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
        {t("activity.loading")}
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
  const { locale, t } = useTranslation(fusionMessages);
  const appLocale = resolveAppLocale(locale);
  const canEmbedChat = typeof AgentChat === "function";

  return (
    <View style={[styles.previewRoot, { backgroundColor: colors.surface0 }]}>
      <View style={[styles.previewBar, { borderBottomColor: colors.border, backgroundColor: colors.surface0 }]}>
        <TooltipIconButton
          icon="ChevronLeft"
          iconSize={15}
          iconColor={colors.foreground}
          tooltip={t("activity.backToList")}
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
            {formatAgentTitle(row, appLocale)}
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
            {roleLabel(row.role, appLocale)} · {row.ticketRef} · {row.modelLabel}
          </Text>
        </View>

        <TooltipIconButton
          icon="ArrowUpRight"
          iconSize={14}
          iconColor={row.runState === "waiting_permission" ? colors.statusWarning : colors.foregroundMuted}
          tooltip={row.runState === "waiting_permission" ? t("activity.goHandle") : t("activity.openInNewTab")}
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
                {t("activity.latestReply")}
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
  const { locale, t } = useTranslation(fusionMessages);
  const appLocale = resolveAppLocale(locale);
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
  const cleanup = useCleanup(props.leadAgentId, appLocale, t("cleanup.missingLead"));
  const toast = useToast();

  const nowMs = useNow(1000);
  const [previewRow, setPreviewRow] = useState<ActivityRow | null>(null);
  const [expandedStepIds, setExpandedStepIds] = useState<ReadonlySet<string>>(() => new Set());
  const [cleanupTargets, setCleanupTargets] = useState<readonly CleanupTicketPreview[] | null>(null);
  const [cleanupResults, setCleanupResults] = useState<readonly CleanupResult[]>([]);
  const [forceCleanupTarget, setForceCleanupTarget] = useState<CleanupResult | null>(null);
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
    setForceCleanupTarget(null);
  }, [props.leadAgentId]);

  const openBatchCleanup = useCallback(async () => {
    if (props.leadAgentId === null) return;
    setCleanupResults([]);
    setCleanupBusy(true);
    try {
      const ticketIds = historicalGroups.map((group) => group.ticketRef);
      const plan = await cleanup.plan(ticketIds);
      if (leadRef.current !== props.leadAgentId) return;
      if (!plan.tickets.length) throw new Error(t("cleanup.noVerifiableHistory"));
      const failed = new Set(historicalGroups.filter((group) => group.runState === "failed").map((group) => group.ticketRef));
      setCleanupTargets(plan.tickets.map((ticket) => failed.has(ticket.ticketId)
        ? { ...ticket, batchSkipReason: "single_only" as const } : ticket));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setCleanupBusy(false);
    }
  }, [cleanup, historicalGroups, props.leadAgentId, t, toast]);

  const runSingleCleanup = useCallback(
    async (ticketId: string) => {
      setCleanupBusy(true);
      try {
        const result = await cleanup.runTicket(ticketId, false);
        if (result.removed) {
          toast.show(t("cleanup.cleaned"), { variant: "success" });
          return;
        }
        if (isForceableCleanupSkipReason(result.skipReason)) {
          setForceCleanupTarget(result);
          return;
        }
        toast.show(resultSummary(result, appLocale, t), { variant: "warning" });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setCleanupBusy(false);
      }
    },
    [appLocale, cleanup, t, toast],
  );

  const closeForceCleanup = useCallback(() => {
    if (cleanupBusy) return;
    setForceCleanupTarget(null);
  }, [cleanupBusy]);

  const confirmForceCleanup = useCallback(async () => {
    if (forceCleanupTarget === null) return;
    setCleanupBusy(true);
    try {
      const result = await cleanup.runTicket(forceCleanupTarget.ticketId, true);
      setForceCleanupTarget(null);
      toast.show(
        result.removed ? t("cleanup.forceCleaned") : resultSummary(result, appLocale, t),
        { variant: result.removed ? "success" : "warning" },
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setCleanupBusy(false);
    }
  }, [appLocale, cleanup, forceCleanupTarget, t, toast]);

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
      const results = await cleanup.runBatch(removable.map((preview) => preview.ticketId));
      setCleanupResults(results);
      const removed = results.filter((result) => result.removed).length;
      if (removed === results.length) {
        setCleanupTargets(null);
      }
      toast.show(
        removable.length === 1
          ? resultSummary(results[0], appLocale, t)
          : t("cleanup.batchDone", { count: removed }),
        { variant: removed > 0 ? "success" : "warning" },
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setCleanupBusy(false);
    }
  }, [appLocale, cleanup, cleanupTargets, cleanupResults, t, toast]);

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
                fontSize: typography.title,
                lineHeight: typography.titleLineHeight,
              },
            ]}
          >
            {t("activity.title")}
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
            {t("activity.connectionInterrupted")}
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
              ? t("activity.emptyNoActive")
              : t("activity.emptyNoDelegated")}
          </Text>
        </View>
      )}

      {cleanup.error ? (
        <Pressable onPress={() => void cleanup.refresh()}>
          <Text style={{ color: colors.statusWarning, fontSize: typography.sm }}>
            {t("cleanup.retryFailedLoad", { error: cleanup.error })}
          </Text>
        </Pressable>
      ) : null}
      {cleanup.results.map((result) => (
        <View key={result.ticketId} style={[styles.cleanupBlock, { paddingHorizontal: horizontalPadding }]}>
          <Text selectable style={[styles.cleanupMessage, { color: colors.statusWarning, fontSize: typography.sm }]}>
            {result.ticketId} · {resultSummary(result, appLocale, t)}
          </Text>
          <Pressable accessibilityRole="button" disabled={cleanupBusy} style={styles.cleanupAction}
            onPress={() => void runSingleCleanup(result.ticketId)}>
            <Text style={[styles.cleanupActionText, { color: colors.accent, fontSize: typography.sm }]}>
              {cleanupBusy ? t("cleanup.retrying") : t("cleanup.retryButton")}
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
                  label={t("activity.historySection")}
                  trailingText={
                    historicalFailedCount > 0
                      ? t("activity.historyFailedTrailing", {
                          failed: historicalFailedCount,
                          total: historicalGroups.length,
                        })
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
                tooltip={t("cleanup.batchTooltip")}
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
              label={t("activity.otherLeadsSection")}
              trailingText={
                otherLeadsActiveCount > 0
                  ? t("activity.otherLeadsActiveTrailing", { count: otherLeadsActiveCount })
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
                  if (lead.waitingPermission > 0) {
                    leadBadgeParts.push(t("activity.headerWaitingPermission", { count: lead.waitingPermission }));
                  }
                  if (lead.running > 0) {
                    leadBadgeParts.push(t("activity.headerRunning", { count: lead.running }));
                  }
                  if (lead.failed > 0 && leadBadgeParts.length === 0) {
                    leadBadgeParts.push(t("activity.headerFailed", { count: lead.failed }));
                  }
                  const leadBadge =
                    leadBadgeParts.length > 0
                      ? leadBadgeParts.join(" · ")
                      : `${lead.ticketCount}`;
                  return (
                    <View key={lead.leadAgentId} style={styles.otherLeadBlock}>
                      <View style={styles.otherLeadRow}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={
                            expanded
                              ? t("activity.collapseLead", { title: lead.title })
                              : t("activity.expandLead", { title: lead.title })
                          }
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
                          tooltip={t("activity.switchToLead")}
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
          {t("activity.footnote", {
            tickets: groups.length,
            sessions: snapshot.rows.length,
            time: formatRelativeTime(snapshot.observedAt, nowMs, appLocale),
          })}
        </Text>
      </View>
      <CleanupConfirmModal
        open={cleanupTargets !== null}
        title={
          cleanupTargets !== null && cleanupTargets.length > 1
            ? t("cleanup.modalTitleBatch")
            : t("cleanup.modalTitleSingle")
        }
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
      <ForceCleanupModal
        target={forceCleanupTarget}
        busy={cleanupBusy}
        colors={colors}
        smallFont={typography.base}
        microFont={microFont}
        onClose={closeForceCleanup}
        onConfirm={() => {
          void confirmForceCleanup();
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
    minWidth: 0,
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
    minWidth: 0,
  },
  sectionDisclosureTitle: {
    flex: 1,
    flexShrink: 1,
    minWidth: 0,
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
  groupSection: { gap: 10, minWidth: 0 },
  groupHeaderBlock: { gap: 4, minWidth: 0 },
  groupHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  groupTitle: { flex: 1, flexShrink: 1, minWidth: 0, fontWeight: "600" },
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
  groupRows: { gap: 14, minWidth: 0 },
  sessionRow: { gap: 5, minWidth: 0 },
  sessionTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minWidth: 0,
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
  sessionTitle: { flex: 1, flexShrink: 1, minWidth: 0, fontWeight: "600", lineHeight: 19 },
  rightMeta: { fontWeight: "500", flexShrink: 0, opacity: 0.75 },
  indented: { paddingLeft: 22 },
  metaRow: {
    flexDirection: "row",
    alignItems: "flex-start",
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
    flexShrink: 1,
    minWidth: 0,
    lineHeight: 15,
    opacity: 0.78,
  },
  workspaceLine: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    minWidth: 0,
  },
  workspaceMeta: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minWidth: 0,
  },
  branchTrigger: { flexShrink: 1, minWidth: 0, borderRadius: 4 },
  branchText: { flexShrink: 1, minWidth: 0, lineHeight: 15, opacity: 0.8 },
  diffGroup: { flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 },
  diffText: { fontWeight: "500" },
  summaryBlock: {
    gap: 3,
    paddingTop: 2,
    minWidth: 0,
  },
  summaryLineRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
    minWidth: 0,
  },
  summaryIconSlot: {
    paddingTop: 2,
    flexShrink: 0,
    opacity: 0.85,
  },
  summaryExpandSlot: {
    flexShrink: 0,
  },
  // 在横向 flex 行内显式声明 minWidth: 0，避免长不可断 token 撑破侧边栏宽度导致右侧裁切。
  summaryLineText: {
    flex: 1,
    flexShrink: 1,
    minWidth: 0,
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
    minWidth: 0,
  },
  stepItem: { gap: 4, minWidth: 0 },
  stepCompactRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 3,
    paddingHorizontal: 4,
    marginHorizontal: -4,
    borderRadius: 5,
    minWidth: 0,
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
    flexShrink: 1,
    minWidth: 0,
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
    minWidth: 0,
  },
  editDetail: { gap: 6, minWidth: 0 },
  editFileBlock: {
    gap: 3,
    backgroundColor: "rgba(127,127,127,0.08)",
    borderRadius: 6,
    padding: 8,
    minWidth: 0,
  },
  editFileHeader: {
    fontWeight: "600",
  },
  editFileMeta: {
    fontWeight: "500",
    opacity: 0.72,
  },
  editDiffLines: { gap: 1, minWidth: 0 },
  editDiffLine: {
    flexShrink: 1,
    minWidth: 0,
  },
  editFilePathText: {
    opacity: 0.7,
  },
  stepFullText: {
    minWidth: 0,
    lineHeight: 16,
    opacity: 0.85,
  },
  stepErrorText: {
    minWidth: 0,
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
  otherLeadBlock: { gap: 6, paddingVertical: 4, minWidth: 0 },
  otherLeadRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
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
    minWidth: 0,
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
