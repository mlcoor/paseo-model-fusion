import type { FusionStateStore, FusionTicketRecord } from "./fusion-state.ts";
import type { RouterSettings } from "./settings";
import type { TicketRecord } from "./types";

export function collaborationReminder(
  record: FusionTicketRecord,
  ticket: TicketRecord | undefined,
  settings: RouterSettings["watchdog"],
  nowMs: number,
): string | undefined {
  if (!settings.enabled || !ticket?.parentAgentId || ticket.parentAgentId !== record.parentAgentId ||
      ticket.ticketId !== record.ticketId || ticket.cleanedAt || ticket.cleanupPending ||
      !["open", "running", "review"].includes(ticket.status)) return;
  const last = record.lastCollaborationAlertAt ? Date.parse(record.lastCollaborationAlertAt) : 0;
  if (nowMs - last < settings.alertCooldownMinutes * 60_000) return;
  const due = (at: string) => {
    const threshold = Date.parse(at) + settings.silenceTimeoutMinutes * 60_000;
    return threshold > last && threshold <= nowMs;
  };
  const uncertain = Object.values(record.deliveries ?? {}).filter(d => d.state === "unknown" || d.state === "sending");
  const issues: string[] = [];
  for (const delivery of uncertain) {
    if (due(delivery.updatedAt)) issues.push(`${delivery.agentId ?? "历史会话"} 投递结果不明：核对原会话，禁止重发`);
  }
  // 不确定投递会冻结整票，不能同时建议主控发送答复。
  if (!uncertain.length && !record.frozen) {
    for (const item of Object.values(record.pending ?? {})) {
      const session = record.sessions?.[item.agentId];
      if (!session || !ticket.sessions[item.agentId] || session.sessionGeneration !== item.sessionGeneration ||
          !due(item.updatedAt) || item.state === "resolved") continue;
      if (item.state === "open") issues.push(`${item.agentId} 等待裁决，确认仍为 open 后用 fusion_steer 答复`);
      if (item.state === "submitted") issues.push(`${item.agentId} 答复未确认消费，核对原会话后再确认，禁止重发`);
      if (item.state === "unknown") issues.push(`${item.agentId} 投递结果不明，禁止重发`);
    }
  }
  if (!issues.length) return;
  return `[看门狗协作提醒] 请先查 fusion_status({ ticketId: ${JSON.stringify(ticket.ticketId)} })。${issues.join("；")}`;
}

export async function reserveReminder(
  store: FusionStateStore,
  record: FusionTicketRecord,
  ticket: TicketRecord,
  settings: RouterSettings["watchdog"],
  nowMs: number,
) {
  // 仅在告警到期时加锁，复核期间可能已结清或清票的记录。
  return store.update(state => {
    const current = state.tickets[record.ticketId];
    if (!current || current.ticketCreationId !== record.ticketCreationId) return;
    const message = collaborationReminder(current, ticket, settings, nowMs);
    if (message) current.lastCollaborationAlertAt = new Date(nowMs).toISOString();
    return message;
  });
}
