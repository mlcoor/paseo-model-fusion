import { ROUTER_TOOL_NAMES } from "../shared/instructions.ts";
import { isZhLocale, type AppLocale } from "../shared/locale.ts";
import type { FusionStateStore, FusionTicketRecord } from "./fusion-state.ts";
import type { RouterSettings } from "./settings";
import type { TicketRecord } from "./types";

export function collaborationReminder(
  record: FusionTicketRecord,
  ticket: TicketRecord | undefined,
  settings: RouterSettings["watchdog"],
  nowMs: number,
  locale: AppLocale = "zh-CN",
): string | undefined {
  if (
    !settings.enabled ||
    !ticket?.parentAgentId ||
    ticket.parentAgentId !== record.parentAgentId ||
    ticket.ticketId !== record.ticketId ||
    ticket.cleanedAt ||
    ticket.cleanupPending ||
    !["open", "running", "review"].includes(ticket.status)
  ) {
    return;
  }
  const last = record.lastCollaborationAlertAt ? Date.parse(record.lastCollaborationAlertAt) : 0;
  if (nowMs - last < settings.alertCooldownMinutes * 60_000) return;
  const due = (at: string) => {
    const threshold = Date.parse(at) + settings.silenceTimeoutMinutes * 60_000;
    return threshold > last && threshold <= nowMs;
  };
  const issues: string[] = [];
  for (const item of Object.values(record.pending ?? {})) {
    const session = record.sessions?.[item.agentId];
    if (
      !session ||
      !ticket.sessions[item.agentId] ||
      session.sessionGeneration !== item.sessionGeneration ||
      !due(item.updatedAt) ||
      item.state === "resolved"
    ) {
      continue;
    }
    const isCheckpoint = item.kind === "checkpoint";
    issues.push(
      isZhLocale(locale)
        ? isCheckpoint
          ? `${item.agentId} 等待检查点复核，可先派 review(checkpoint) 核查或直接用 ${ROUTER_TOOL_NAMES.steer} 放行`
          : `${item.agentId} 等待裁决，必须确认后用 ${ROUTER_TOOL_NAMES.steer} 答复`
        : isCheckpoint
          ? `${item.agentId} is awaiting checkpoint review; dispatch review(checkpoint) or steer via ${ROUTER_TOOL_NAMES.steer} to proceed`
          : `${item.agentId} is awaiting a decision; verify and reply via ${ROUTER_TOOL_NAMES.steer}`,
    );
  }
  if (!issues.length) return;
  return isZhLocale(locale)
    ? `[看门狗协作提醒] 必须先查 ${ROUTER_TOOL_NAMES.status}({ ticketId: ${JSON.stringify(ticket.ticketId)} })。${issues.join("；")}`
    : `[Watchdog Collaboration Reminder] First inspect ${ROUTER_TOOL_NAMES.status}({ ticketId: ${JSON.stringify(ticket.ticketId)} }). ${issues.join("; ")}`;
}

export async function reserveReminder(
  store: FusionStateStore,
  record: FusionTicketRecord,
  ticket: TicketRecord,
  settings: RouterSettings["watchdog"],
  nowMs: number,
  locale: AppLocale = "zh-CN",
) {
  // 仅在告警到期时加锁，复核期间可能已结清或清票的记录。
  return store.update((state) => {
    const current = state.tickets[record.ticketId];
    if (!current || current.ticketCreationId !== record.ticketCreationId) return;
    const message = collaborationReminder(current, ticket, settings, nowMs, locale);
    if (message) current.lastCollaborationAlertAt = new Date(nowMs).toISOString();
    return message;
  });
}
