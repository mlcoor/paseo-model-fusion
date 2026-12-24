import type {
  AgentToolContext,
  AgentToolDefinition,
  PluginServerContext,
  PluginSettings,
} from "@getpaseo/plugin/server";
import { allowedFusionTool } from "./fusion-tools.ts";
import { takeCompletion } from "./fusion-events.ts";
import { transitionTicketStatus } from "./policy.ts";
import {
  buildOrchestratorInstructions,
  REPORT_LIMITS,
  resolveInstructionsEnabled,
  ROUTER_TOOL_NAMES,
} from "../shared/instructions.ts";
import { isZhLocale, type AppLocale } from "../shared/locale.ts";
import { DEFAULT_ROUTER_SETTINGS } from "../shared/settings.ts";
import {
  buildRoleCandidates,
  isContextOverflowError,
  isOutputTruncationError,
  isQuotaOrUnavailableError,
  selectNextFallback,
} from "../shared/quota.ts";
import type { RouterSettings, RouterSettingsSchema } from "./settings";
import type { RouterStateStore } from "./state-store";
import type { FusionService } from "./fusion.ts";
import { ROUTER_LABELS, ROUTER_ROLES } from "./types.ts";
import type { ActiveRun, RouterRole, SessionFailureKind, TicketSession } from "./types";
import type { RouterPaseoAccessor, RouterWatchdog } from "./watchdog";

type RouterPaseo = AgentToolContext["paseo"];

export interface RouterHookDependencies {
  settings: PluginSettings<RouterSettingsSchema>;
  stateStore: RouterStateStore;
  watchdog: RouterWatchdog;
  tools: AgentToolDefinition[];
  paseoAccessor: RouterPaseoAccessor;
  fusionService?: FusionService;
  locale?: AppLocale;
}

interface MetadataCarrier {
  metadata: Record<string, unknown>;
}

function metadataString(agent: MetadataCarrier, key: string): string | undefined {
  const value = agent.metadata[key];
  return typeof value === "string" ? value : undefined;
}

function isRouterRole(value: string): value is RouterRole {
  return ROUTER_ROLES.some((role) => role === value);
}

function isDelegated(agent: MetadataCarrier): boolean {
  return agent.metadata[ROUTER_LABELS.delegated] !== undefined;
}

function delegatedRole(agent: MetadataCarrier): RouterRole | undefined {
  const value = metadataString(agent, ROUTER_LABELS.role);
  if (value === undefined || !isRouterRole(value)) return undefined;
  return value;
}

async function readSettingsOrDefault(
  settings: PluginSettings<RouterSettingsSchema>,
): Promise<RouterSettings> {
  try {
    const state = await settings.read();
    return state.status === "ready" ? state.values : DEFAULT_ROUTER_SETTINGS;
  } catch (error) {
    // 配置读取异常时继续打开会话，按默认配置挂载指引。
    console.warn("paseo-model-fusion settings read failed on agent.open.before", error);
    return DEFAULT_ROUTER_SETTINGS;
  }
}

const MAX_FORWARD_CHARS = REPORT_LIMITS.maxChars;
const MAX_STORED_FAILURE_CHARS = 240;

export interface TurnFailureClassification {
  kind?: SessionFailureKind;
  message?: string;
}

export interface FailureRecoveryHintInput {
  settings: RouterSettings | undefined;
  session: TicketSession | undefined;
  role: RouterRole;
  ticketId: string;
  failureKind: SessionFailureKind | undefined;
  errorText: string;
}

function normalizeFailureMessage(text: string): string | undefined {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length === 0) return undefined;
  if (compact.length <= MAX_STORED_FAILURE_CHARS) return compact;
  return `${compact.slice(0, MAX_STORED_FAILURE_CHARS)}…`;
}

export function formatOutcomeError(error: { message: string; code?: string }): string {
  const message = error.message.trim();
  const code = error.code?.trim();
  if (message.length === 0) return code !== undefined && code.length > 0 ? `code: ${code}` : "";
  if (code !== undefined && code.length > 0 && !message.includes(code)) {
    return `${message} (code: ${code})`;
  }
  return message;
}

export function classifyTurnFailure(
  outcomeErrorText: string,
  summaryText: string,
): TurnFailureClassification {
  const overflow =
    isContextOverflowError(outcomeErrorText) || isContextOverflowError(summaryText);
  const truncated =
    !overflow &&
    (isOutputTruncationError(outcomeErrorText) || isOutputTruncationError(summaryText));
  const rawMessage = outcomeErrorText.trim().length > 0 ? outcomeErrorText : summaryText;
  const message = normalizeFailureMessage(rawMessage);
  const kind: SessionFailureKind | undefined = overflow
    ? "context_overflow"
    : truncated
      ? "output_truncated"
      : undefined;
  return {
    ...(kind !== undefined ? { kind } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

function applySessionFailureState(
  session: TicketSession,
  consecutiveFailures: number,
  failure: TurnFailureClassification,
): TicketSession {
  const {
    lastFailureKind: _prevKind,
    lastFailureMessage: _prevMessage,
    ...rest
  } = session;
  return {
    ...rest,
    consecutiveFailures,
    ...(failure.kind !== undefined ? { lastFailureKind: failure.kind } : {}),
    ...(failure.message !== undefined ? { lastFailureMessage: failure.message } : {}),
  };
}

const MALFORMED_TOOL_MARKUP_PATTERN =
  /<\/?[｜|]+DSML[｜|]+[^>]*>|<\/?(?:function_calls|invoke)\b[^>]*>/i;

export function sanitizeAssistantReply(text: string): {
  text: string;
  malformedToolMarkup: boolean;
} {
  // 清理上游模型泄漏的思考块（含未闭合前缀/尾部）以及畸形工具调用标签。
  let cleaned = text
    .replace(/<thinking>[\s\S]*?<\/thinking>\s*/g, "")
    .replace(/^[\s\S]*?<\/thinking>\s*/, "")
    .replace(/<thinking>[\s\S]*$/g, "");
  const malformedToolMarkup = MALFORMED_TOOL_MARKUP_PATTERN.test(cleaned);
  if (malformedToolMarkup) {
    cleaned = cleaned.replace(
      /<\/?[｜|]+DSML[｜|]+[\s\S]*$|<\/?(?:function_calls|invoke)\b[\s\S]*$/i,
      "",
    );
  }
  return { text: cleaned.trim(), malformedToolMarkup };
}

async function readLatestTurnSummary(
  paseo: RouterPaseo,
  agentId: string,
  turnId: string | null,
  includeErrorsWithAssistant: boolean,
  locale: AppLocale,
): Promise<string> {
  try {
    const page = await paseo.agents
      .ref(agentId)
      .timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    const entries =
      turnId === null ? page.entries : page.entries.filter((entry) => entry.turnId === turnId);
    let lastAssistant = "";
    let malformedDetected = false;
    const errors: string[] = [];
    for (const entry of entries) {
      if (entry.item.type === "assistant_message") {
        const sanitized = sanitizeAssistantReply(entry.item.text);
        if (sanitized.malformedToolMarkup) malformedDetected = true;
        if (sanitized.text.length > 0) {
          lastAssistant = sanitized.text;
          malformedDetected = sanitized.malformedToolMarkup;
        }
      } else if (entry.item.type === "error" && entry.item.message.length > 0) {
        errors.push(`[error] ${entry.item.message}`);
      }
    }
    const parts: string[] = [];
    if (lastAssistant.length > 0) {
      parts.push(lastAssistant);
      if (includeErrorsWithAssistant) parts.push(...errors);
    } else {
      parts.push(...errors);
    }
    if (malformedDetected) {
      parts.push(
        isZhLocale(locale)
          ? "[诊断提示：该回合输出包含异常工具调用标签，存在单次格式中断]"
          : "[Diagnostic: turn output contained malformed tool-call markup indicating a formatting interruption]",
      );
    }
    const joined = parts.join("\n").trim();
    if (joined.length <= MAX_FORWARD_CHARS) return joined;
    const suffix = isZhLocale(locale)
      ? "\n[已截断，请用 get_agent_activity 查看完整输出]"
      : "\n[Truncated; read full output via get_agent_activity]";
    return `${joined.slice(0, MAX_FORWARD_CHARS)}${suffix}`;
  } catch (error) {
    console.error("paseo-model-fusion read latest turn summary failed", error);
    return "";
  }
}

async function forwardTurnNotice(
  paseo: RouterPaseo,
  run: ActiveRun,
  text: string,
): Promise<void> {
  if (run.parentAgentId === null) return;
  try {
    await paseo.agents.ref(run.parentAgentId).send(text, { activeTurnBehavior: "queue" });
  } catch (error) {
    console.error("paseo-model-fusion forward completion failed", error);
  }
}

export function buildFailureRecoveryHint(
  input: FailureRecoveryHintInput,
  locale: AppLocale = "zh-CN",
): string {
  const hasNextFallback =
    input.settings !== undefined &&
    selectNextFallback(
      buildRoleCandidates(input.settings, input.role),
      input.session?.profile ?? input.settings.roles[input.role],
      input.session?.triedProfiles ?? [],
    ) !== undefined;
  const zh = isZhLocale(locale);
  const fallbackCall = `${ROUTER_TOOL_NAMES.delegate}({ ticketId: "${input.ticketId}", role: "${input.role}", prompt: "...", useFallback: true })`;

  if (input.failureKind === "context_overflow") {
    const freshCall = `${ROUTER_TOOL_NAMES.delegate}({ ticketId: "${input.ticketId}", role: "${input.role}", prompt: "...", handoff: "..." })`;
    return zh
      ? `\n\n检测到输入上下文溢出（prompt is too long）；原 worktree 修改保留，请同票重开新会话接续（${freshCall}），禁止继续向该超长会话发送消息。`
      : `\n\nInput context overflow detected (prompt is too long); existing worktree changes are preserved—start a fresh same-ticket session (${freshCall}) instead of continuing the oversized session.`;
  }

  if (input.failureKind === "output_truncated") {
    if (hasNextFallback) {
      return zh
        ? `\n\n检测到单步输出截断（max_output_tokens）；当前角色存在未尝试的备用模型，切换备用模型需调用 ${fallbackCall}。`
        : `\n\nSingle-step output truncation detected (max_output_tokens); an untried fallback model is configured for this role—switch via ${fallbackCall}.`;
    }
    return zh
      ? "\n\n检测到单步输出截断（max_output_tokens）。"
      : "\n\nSingle-step output truncation detected (max_output_tokens).";
  }

  if (!hasNextFallback || !isQuotaOrUnavailableError(input.errorText)) return "";
  return zh
    ? `\n\n检测到额度/可用性错误；当前角色存在未尝试的备用模型，切换备用模型需调用 ${fallbackCall}。`
    : `\n\nQuota or availability error detected; an untried fallback model is configured for this role—switch via ${fallbackCall}.`;
}

async function updateTicketSession(
  stateStore: RouterStateStore,
  ticketId: string,
  agentId: string,
  update: (session: TicketSession) => TicketSession,
): Promise<void> {
  await stateStore.update((state) => {
    const ticket = state.tickets[ticketId];
    if (ticket === undefined) return;
    const session = ticket.sessions[agentId];
    if (session === undefined) return;
    state.tickets[ticketId] = {
      ...ticket,
      sessions: { ...ticket.sessions, [agentId]: update(session) },
      updatedAt: new Date().toISOString(),
    };
  });
}

const FUSION_FAILURE_MAX_CHARS = 200;

function summarizeFusionFailure(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const compact = raw.replace(/\s+/g, " ").trim();
  if (compact.length === 0) return "未知错误";
  if (compact.length <= FUSION_FAILURE_MAX_CHARS) return compact;
  return `${compact.slice(0, FUSION_FAILURE_MAX_CHARS)}…`;
}

async function recordFusionTurnSafely(input: {
  fusionService: FusionService | undefined;
  ticketId: string;
  agentId: string;
  now: string;
  outcome: "completed" | "failed" | "canceled";
}): Promise<void> {
  if (input.fusionService === undefined) return;
  try {
    await input.fusionService.recordTurn({
      ticketId: input.ticketId,
      agentId: input.agentId,
      now: input.now,
      outcome: input.outcome,
    });
  } catch (error) {
    console.error(
      `paseo-model-fusion recordTurn failed ticket=${input.ticketId} agent=${input.agentId} outcome=${input.outcome}`,
      summarizeFusionFailure(error),
    );
  }
}

export function registerRouterHooks(
  server: PluginServerContext,
  deps: RouterHookDependencies,
): () => void {
  const locale = deps.locale ?? "zh-CN";
  const cleanups: Array<() => void> = [];

  cleanups.push(
    server.addHook("agent.open.before", async ({ request }, context) => {
      deps.paseoAccessor.set(context.paseo);
      if (request.purpose !== "interactive") return undefined;
      if (request.labels[ROUTER_LABELS.delegated] !== undefined) {
        const review = request.labels[ROUTER_LABELS.role] === "review";
        const allowed = deps.tools.filter((tool) => allowedFusionTool(tool.name, true, review));
        return { ...request, tools: [...request.tools, ...allowed] };
      }

      const settings = await readSettingsOrDefault(deps.settings);
      // Paseo 0.21.6 reports capabilities.tools=false for pi even though pi receives mcp__paseo tools.
      const tools = [...request.tools, ...deps.tools.filter(tool => allowedFusionTool(tool.name, false, false))];
      const instructionsEnabled = resolveInstructionsEnabled(
        settings.autoInstructions,
        request.metadata[ROUTER_LABELS.instructions],
      );
      const appendSystemPrompt =
        instructionsEnabled && request.capabilities.appendSystemPrompt
          ? [...(request.appendSystemPrompt ?? []), buildOrchestratorInstructions(settings, locale)]
          : request.appendSystemPrompt;
      return { ...request, tools, appendSystemPrompt };
    }),
  );

  cleanups.push(
    server.addHook("agent.turn.before", async ({ agent }, context) => {
      deps.paseoAccessor.set(context.paseo);
      if (!isDelegated(agent)) return;
      const ticketId = metadataString(agent, ROUTER_LABELS.ticket);
      const role = delegatedRole(agent);
      if (ticketId === undefined || role === undefined) return;

      const now = new Date().toISOString();
      await deps.stateStore.update((state) => {
        const ticket = state.tickets[ticketId];
        const consecutiveFailures = ticket?.sessions[agent.id]?.consecutiveFailures ?? 0;
        if (
          deps.fusionService !== undefined &&
          (!ticket?.sessions[agent.id] ||
            ticket.cleanedAt ||
            ticket.parentAgentId !== agent.parentAgentId ||
            ticket.sessions[agent.id].role !== role ||
            ticket.sessions[agent.id].workspaceId !== agent.workspaceId)
        ) {
          return;
        }
        const existing = state.activeRuns[agent.id];
        const resolvedParent = existing?.parentAgentId ?? agent.parentAgentId;
        const run: ActiveRun =
          existing !== undefined
            ? {
                ...existing,
                ...(resolvedParent !== null ? { parentAgentId: resolvedParent } : {}),
                lastActivityAt: now,
                turnStartedAt: now,
                consecutiveFailures,
              }
            : {
                ticketId,
                role,
                agentId: agent.id,
                ...(agent.workspaceId !== null ? { workspaceId: agent.workspaceId } : {}),
                parentAgentId: resolvedParent,
                startedAt: now,
                lastActivityAt: now,
                turnStartedAt: now,
                consecutiveFailures,
              };
        state.activeRuns[agent.id] = run;
        if (ticket === undefined) return;
        state.tickets[ticketId] = {
          ...ticket,
          status: transitionTicketStatus(ticket.status, { type: "turn_started", role }, false),
          updatedAt: now,
        };
      });
    }),
  );

  cleanups.push(
    server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, context) => {
      deps.paseoAccessor.set(context.paseo);
      const settingsState = await deps.settings.read();
      const settings = settingsState.status === "ready" ? settingsState.values : undefined;
      const now = new Date().toISOString();
      if (!isDelegated(agent)) return;
      const ticketId = metadataString(agent, ROUTER_LABELS.ticket);
      const role = delegatedRole(agent);
      if (ticketId === undefined || role === undefined) return;

      const [existing, ticket] = await Promise.all([
        deps.stateStore.getActiveRun(agent.id),
        deps.stateStore.getTicket(ticketId),
      ]);
      const run: ActiveRun = existing ?? {
        ticketId,
        role,
        agentId: agent.id,
        ...(agent.workspaceId !== null ? { workspaceId: agent.workspaceId } : {}),
        parentAgentId: agent.parentAgentId,
        startedAt: now,
        lastActivityAt: now,
        consecutiveFailures: 0,
      };
      const session = ticket?.sessions[agent.id];
      if (
        deps.fusionService !== undefined &&
        (!session ||
          ticket?.cleanedAt ||
          ticket?.parentAgentId !== agent.parentAgentId ||
          session.role !== role ||
          session.workspaceId !== agent.workspaceId)
      ) {
        return;
      }
      const report = deps.fusionService?.reports.get(agent.id);
      deps.fusionService?.reports.delete(agent.id);

      if (outcome.kind === "completed") {
        await recordFusionTurnSafely({
          fusionService: deps.fusionService,
          ticketId,
          agentId: agent.id,
          now,
          outcome: "completed",
        });
        await deps.stateStore.update((state) => {
          const currentTicket = state.tickets[ticketId];
          delete state.activeRuns[agent.id];
          if (currentTicket === undefined) return;
          const nextSessions = { ...currentTicket.sessions };
          const currentSession = nextSessions[agent.id];
          if (currentSession !== undefined) {
            const {
              lastFailureAlertAt: _clearedAlert,
              lastFailureKind: _clearedKind,
              lastFailureMessage: _clearedMessage,
              ...rest
            } = currentSession;
            nextSessions[agent.id] = { ...rest, consecutiveFailures: 0 };
          }
          const hasOtherActiveRuns = Object.values(state.activeRuns).some(
            (active) => active.ticketId === ticketId,
          );
          state.tickets[ticketId] = {
            ...currentTicket,
            status: transitionTicketStatus(
              currentTicket.status,
              "turn_completed",
              hasOtherActiveRuns,
            ),
            sessions: nextSessions,
            updatedAt: now,
          };
        });
        const forward = deps.fusionService
          ? await deps.fusionService
              .update((state) =>
                takeCompletion(
                  state.tickets[ticketId],
                  agent.id,
                  turnId ?? existing?.turnStartedAt,
                  Boolean(report),
                ),
              )
              .catch(() => true)
          : true;
        if (forward && settings?.watchdog.forwardCompletion === true) {
          const summary = report ?? await readLatestTurnSummary(context.paseo, agent.id, turnId, false, locale);
          const zh = isZhLocale(locale);
          const origin = report !== undefined ? (zh ? "（附 fusion_report 成果回报）" : " (with fusion_report result)") : "";
          const body =
            report !== undefined
              ? `\n\n[${zh ? "fusion_report 成果回报" : "fusion_report result"}]\n${report}`
              : summary.length > 0
                ? `\n\n${summary}`
                : "";
          const headline = zh
            ? `委派任务 ${run.ticketId}（${run.role}，agent ${run.agentId}）本轮已完成${origin}。`
            : `Delegated task ${run.ticketId} (${run.role}, agent ${run.agentId}) completed this turn${origin}.`;
          await forwardTurnNotice(context.paseo, run, `${headline}${body}`);
        }
        return;
      }
      if (outcome.kind === "canceled") {
        await recordFusionTurnSafely({
          fusionService: deps.fusionService,
          ticketId,
          agentId: agent.id,
          now,
          outcome: "canceled",
        });
        await deps.stateStore.update((state) => {
          const currentTicket = state.tickets[ticketId];
          delete state.activeRuns[agent.id];
          if (currentTicket === undefined) return;
          const hasOtherActiveRuns = Object.values(state.activeRuns).some(
            (active) => active.ticketId === ticketId,
          );
          state.tickets[ticketId] = {
            ...currentTicket,
            status: transitionTicketStatus(
              currentTicket.status,
              "turn_canceled",
              hasOtherActiveRuns,
            ),
            updatedAt: now,
          };
        });
        if (settings?.watchdog.forwardCompletion === true) {
          const zh = isZhLocale(locale);
          const reportBody =
            report !== undefined
              ? `\n\n[${zh ? "已提交的 fusion_report 成果" : "Submitted fusion_report result"}]\n${report}`
              : "";
          const headline = zh
            ? `委派任务 ${run.ticketId}（${run.role}，agent ${run.agentId}）已取消。`
            : `Delegated task ${run.ticketId} (${run.role}, agent ${run.agentId}) was canceled.`;
          await forwardTurnNotice(context.paseo, run, `${headline}${reportBody}`);
        }
        return;
      }

      const outcomeErrorText = formatOutcomeError(outcome.error);
      await recordFusionTurnSafely({
        fusionService: deps.fusionService,
        ticketId,
        agentId: agent.id,
        now,
        outcome: "failed",
      });
      let failure = classifyTurnFailure(outcomeErrorText, "");
      const consecutiveFailures =
        (session?.consecutiveFailures ?? existing?.consecutiveFailures ?? 0) + 1;
      const failedRun: ActiveRun = {
        ...run,
        consecutiveFailures,
        lastActivityAt: now,
      };
      await deps.stateStore.update((state) => {
        const currentTicket = state.tickets[ticketId];
        delete state.activeRuns[agent.id];
        if (currentTicket === undefined) return;
        const nextSessions = { ...currentTicket.sessions };
        const currentSession = nextSessions[agent.id];
        if (currentSession !== undefined) {
          nextSessions[agent.id] = applySessionFailureState(
            currentSession,
            consecutiveFailures,
            failure,
          );
        }
        const hasOtherActiveRuns = Object.values(state.activeRuns).some(
          (active) => active.ticketId === ticketId,
        );
        state.tickets[ticketId] = {
          ...currentTicket,
          status: transitionTicketStatus(
            currentTicket.status,
            "turn_failed",
            hasOtherActiveRuns,
          ),
          sessions: nextSessions,
          updatedAt: now,
        };
      });
      let lastFailureAlertAt = session?.lastFailureAlertAt;
      if (
        settings !== undefined &&
        consecutiveFailures >= settings.watchdog.maxConsecutiveFailures
      ) {
        if (lastFailureAlertAt !== undefined) {
          failedRun.lastAlertAt = {
            ...failedRun.lastAlertAt,
            consecutive_failures: lastFailureAlertAt,
          };
        }
        const sent = await deps.watchdog.emitAlert(failedRun, "consecutive_failures");
        if (sent) {
          lastFailureAlertAt =
            failedRun.lastAlertAt?.consecutive_failures ?? lastFailureAlertAt;
          if (lastFailureAlertAt !== undefined) {
            await updateTicketSession(deps.stateStore, ticketId, agent.id, (current) => ({
              ...current,
              lastFailureAlertAt,
            }));
          }
        }
      }
      const needSummary =
        settings?.watchdog.forwardCompletion === true || failure.kind === undefined;
      const summary = needSummary
        ? await readLatestTurnSummary(context.paseo, agent.id, turnId, true, locale)
        : "";
      if (summary.length > 0) {
        const refined = classifyTurnFailure(outcomeErrorText, summary);
        if (refined.kind !== failure.kind || refined.message !== failure.message) {
          failure = refined;
          await updateTicketSession(deps.stateStore, ticketId, agent.id, (current) =>
            applySessionFailureState(current, current.consecutiveFailures, refined),
          );
        }
      }
      if (settings?.watchdog.forwardCompletion === true) {
        const bodyText =
          summary.length > 0
            ? summary
            : outcomeErrorText.length > 0
              ? `[error] ${outcomeErrorText}`
              : "";
        const body = bodyText.length > 0 ? `\n\n${bodyText}` : "";
        const errorText = [outcomeErrorText, summary]
          .filter((part) => part.length > 0)
          .join("\n");
        const hint = buildFailureRecoveryHint(
          {
            settings,
            session,
            role,
            ticketId,
            failureKind: failure.kind,
            errorText,
          },
          locale,
        );
        const zh = isZhLocale(locale);
        const reportSection =
          report !== undefined
            ? `\n\n[${zh ? "已提交的 fusion_report 成果" : "Submitted fusion_report result"}]\n${report}`
            : "";
        const headline = zh
          ? `委派任务 ${failedRun.ticketId}（${failedRun.role}，agent ${failedRun.agentId}）执行失败，连续失败 ${failedRun.consecutiveFailures} 次。`
          : `Delegated task ${failedRun.ticketId} (${failedRun.role}, agent ${failedRun.agentId}) failed (${failedRun.consecutiveFailures} consecutive failures).`;
        await forwardTurnNotice(
          context.paseo,
          failedRun,
          `${headline}${body}${reportSection}${hint}`,
        );
      }
    }),
  );

  cleanups.push(
    server.addHook("agent.close.after", async ({ agent }, context) => {
      deps.paseoAccessor.set(context.paseo);
      if (!isDelegated(agent)) return;
      deps.fusionService?.reports.delete(agent.id);
      await deps.stateStore.deleteActiveRun(agent.id);
    }),
  );

  cleanups.push(
    server.addHook("agent.archive.after", async ({ agent }, context) => {
      deps.paseoAccessor.set(context.paseo);
      if (!isDelegated(agent)) return;
      const ticketId = metadataString(agent, ROUTER_LABELS.ticket);
      const now = new Date().toISOString();
      await deps.stateStore.update((state) => {
        delete state.activeRuns[agent.id];
        if (ticketId === undefined) return;
        const ticket = state.tickets[ticketId];
        if (ticket === undefined) return;
        const hasOtherActiveRuns = Object.values(state.activeRuns).some(
          (run) => run.ticketId === ticketId,
        );
        state.tickets[ticketId] = {
          ...ticket,
          status: transitionTicketStatus(ticket.status, "agent_archived", hasOtherActiveRuns),
          updatedAt: now,
        };
      });
    }),
  );

  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
