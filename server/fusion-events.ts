import { createHash } from "node:crypto";
import { FUSION_LIMITS, hasUncertainFusionRecords, type FusionEventKind, type FusionTicketRecord } from "./fusion-state.ts";
import { assertTicketNotTerminal } from "./policy.ts";
import type { TicketRecord, TicketSession } from "./types.ts";

export interface CollaborationEvent {
  ticket: TicketRecord;
  session: TicketSession;
  sender: string;
  eventId: string;
  kind: FusionEventKind;
  text: string;
  mode: "queue" | "steer";
  replyTo?: string;
  consumed?: string;
  now: string;
}

function digest(values: unknown[]) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

function validateBinding(record: FusionTicketRecord, event: CollaborationEvent) {
  const { ticket, session, sender, kind } = event;
  assertTicketNotTerminal(ticket);
  const binding = record.sessions?.[session.agentId];
  if (!binding || record.mode !== "fusion" || record.ticketId !== ticket.ticketId ||
      !ticket.parentAgentId || ticket.parentAgentId !== record.parentAgentId ||
      sender !== (kind === "steer" ? ticket.parentAgentId : session.agentId) ||
      ticket.sessions[session.agentId]?.agentId !== binding.agentId || binding.role !== session.role ||
      binding.scopeId !== session.workspaceId || binding.modelProvider !== session.profile.provider ||
      binding.model !== session.profile.model || binding.sessionGeneration > record.sessionGeneration) {
    throw new Error("工单、主控或会话绑定不匹配");
  }
  if (session.role === "review" && kind !== "result") throw new Error("审查会话仅可提交成果");
  if (session.role === "impl" && Object.values(record.sessions ?? {}).some(other =>
    other.role === "impl" && other.sessionGeneration > binding.sessionGeneration)) {
    throw new Error("实现会话已被新一代会话替代");
  }
  return binding;
}

export function reserveEvent(record: FusionTicketRecord, event: CollaborationEvent) {
  const binding = validateBinding(record, event);
  const { sender, kind, eventId, now, replyTo, consumed, session } = event;
  const key = digest([record.ticketCreationId, record.ticketId, binding.sessionGeneration, sender, eventId]);
  const summaryDigest = digest([kind, event.text, event.mode, replyTo, consumed]);
  const prior = record.events?.[key];
  if (prior) {
    if (prior.summaryDigest !== summaryDigest) throw new Error("同一 eventId 的内容不一致");
    const state = record.deliveries?.[key]?.state;
    return { key, duplicate: true, state: state === "sending" ? "unknown" : state ?? "recorded" };
  }
  if (hasUncertainFusionRecords(record)) throw new Error("协作状态不确定，请人工核对，禁止重发");
  if (Object.keys(record.events ?? {}).length >= 256) throw new Error("工单协作事件已达上限");
  const outstanding = Object.values(record.pending ?? {}).filter(p => p.agentId === session.agentId &&
    p.sessionGeneration === binding.sessionGeneration && p.state !== "resolved");
  const pending = outstanding[0];
  if (consumed) {
    if (pending?.state !== "submitted" || pending.replyKey !== consumed) throw new Error("消费回执与答复不匹配");
    pending.state = "resolved";
    pending.updatedAt = now;
  }
  if (kind === "steer") {
    if (pending && (pending.eventKey !== replyTo || pending.state !== "open")) throw new Error("请关联尚未答复的待决项，禁止重复答复");
    if (replyTo && !pending) throw new Error("待决项不属于目标会话");
    if (session.role === "impl") {
      if (event.ticket.reviewRounds || session.consecutiveFailures || session.lastFailureKind ||
          binding.scopeId !== event.ticket.workspaceId) throw new Error("仅允许复用健康的同范围审前实现会话");
      if (binding.reuseCount >= FUSION_LIMITS.maxImplReuses) throw new Error("实现会话复用次数已耗尽");
      binding.reuseCount++;
      record.implReuses++;
    }
    if (pending) pending.replyKey = key;
  } else if (kind !== "result") {
    if (record.wakeups >= FUSION_LIMITS.maxWakeupsPerTicket) throw new Error("唤醒预算已耗尽，请通过终稿请求人工处理");
    if (kind === "ask" && session.role === "impl" &&
        (event.ticket.reviewRounds || binding.reuseCount >= FUSION_LIMITS.maxImplReuses)) {
      throw new Error("当前实现会话无法继续复用，请通过终稿说明阻塞原因，由主控新派");
    }
    if (kind === "ask" && outstanding.length >= FUSION_LIMITS.maxPendingPerSession && !consumed) throw new Error("已有待决项");
    record.wakeups++;
    if (kind === "ask") {
      (record.pending ??= {})[key] = { eventKey: key, agentId: session.agentId, kind,
        sessionGeneration: binding.sessionGeneration, state: "open", createdAt: now, updatedAt: now };
    }
  }
  (record.events ??= {})[key] = { eventKey: key, kind, summaryDigest, createdAt: now };
  record.updatedAt = now;
  if (kind !== "result") {
    (record.deliveries ??= {})[key] = { eventKey: key, state: "sending", createdAt: now, updatedAt: now };
  }
  return { key, duplicate: false, state: kind === "result" ? "recorded" : "sending" };
}

export function finishDelivery(record: FusionTicketRecord, key: string, agentId: string, submitted: boolean, now: string) {
  const delivery = record.deliveries?.[key];
  const binding = record.sessions?.[agentId];
  if (!binding || delivery?.state !== "sending") throw new Error("投递预留不存在，请人工核对");
  const kind = record.events?.[key]?.kind;
  delivery.state = submitted ? "submitted" : "unknown";
  record.updatedAt = delivery.updatedAt = now;
  if (submitted && (kind === "ask" || kind === "objection")) binding.notice = kind;
  const pending = Object.values(record.pending ?? {}).find(p => p.replyKey === key || p.eventKey === key);
  if (!pending) return;
  if (!submitted) pending.state = "unknown";
  else if (kind === "steer") pending.state = "submitted";
  pending.updatedAt = now;
}

export function takeCompletion(record: FusionTicketRecord | undefined, agentId: string, turnKey: string | undefined, hasReport: boolean) {
  const binding = record?.sessions?.[agentId];
  if (!binding) return true;
  if (binding.lastCompletion && (!turnKey || turnKey === binding.lastCompletion)) return false;
  binding.lastCompletion = turnKey ?? "unidentified";
  const notice = binding.notice;
  delete binding.notice;
  return notice !== "ask" && (!notice || hasReport);
}
