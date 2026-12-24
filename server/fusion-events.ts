import { createHash } from "node:crypto";
import {
  FUSION_LIMITS,
  type FusionEventKind,
  type FusionTicketRecord,
} from "./fusion-state.ts";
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
  now: string;
}

function isPendingAskKind(kind: FusionEventKind | undefined): kind is "ask" | "checkpoint" {
  return kind === "ask" || kind === "checkpoint";
}

function digest(values: unknown[]) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

function validateBinding(record: FusionTicketRecord, event: CollaborationEvent) {
  const { ticket, session, sender, kind } = event;
  assertTicketNotTerminal(ticket);
  const binding = record.sessions?.[session.agentId];
  if (
    !binding ||
    record.ticketId !== ticket.ticketId ||
    !ticket.parentAgentId ||
    ticket.parentAgentId !== record.parentAgentId ||
    sender !== (kind === "steer" ? ticket.parentAgentId : session.agentId) ||
    ticket.sessions[session.agentId]?.agentId !== binding.agentId ||
    binding.role !== session.role ||
    binding.scopeId !== session.workspaceId ||
    binding.modelProvider !== session.profile.provider ||
    binding.model !== session.profile.model ||
    binding.sessionGeneration > record.sessionGeneration
  ) {
    throw new Error("工单、主控或会话绑定不匹配");
  }
  return binding;
}

export function reserveEvent(record: FusionTicketRecord, event: CollaborationEvent) {
  const binding = validateBinding(record, event);
  const { sender, kind, eventId, now, session } = event;
  const key = digest([
    record.ticketCreationId,
    record.ticketId,
    binding.sessionGeneration,
    sender,
    eventId,
  ]);
  const summaryDigest = digest([kind, event.text, event.mode]);
  const prior = record.events?.[key];
  if (prior) {
    if (prior.summaryDigest !== summaryDigest) throw new Error("同一 eventId 的内容不一致");
    const state = record.deliveries?.[key]?.state ?? "recorded";
    return { key, duplicate: true, state };
  }
  if (Object.keys(record.events ?? {}).length >= 256) throw new Error("工单协作事件已达上限");
  const outstanding = Object.values(record.pending ?? {}).filter(
    (item) =>
      item.agentId === session.agentId &&
      item.sessionGeneration === binding.sessionGeneration &&
      item.state !== "resolved",
  );
  const pending = outstanding[0];
  if (kind === "steer") {
    if (session.role === "impl" && binding.scopeId !== event.ticket.workspaceId) {
      throw new Error("实现会话工作区与工单不一致，请新派会话");
    }
    if (pending) pending.replyKey = key;
  } else if (kind !== "result") {
    if (record.wakeups >= FUSION_LIMITS.maxWakeupsPerTicket) {
      throw new Error("唤醒预算已耗尽，请通过终稿说明");
    }
    if (isPendingAskKind(kind) && outstanding.length >= FUSION_LIMITS.maxPendingPerSession) {
      throw new Error("当前会话已有待裁决或待复核问题，请等待主控答复");
    }
    record.wakeups += 1;
    if (isPendingAskKind(kind)) {
      (record.pending ??= {})[key] = {
        eventKey: key,
        agentId: session.agentId,
        kind,
        sessionGeneration: binding.sessionGeneration,
        state: "open",
        createdAt: now,
        updatedAt: now,
      };
    }
  }
  (record.events ??= {})[key] = { eventKey: key, kind, summaryDigest, createdAt: now };
  record.updatedAt = now;
  if (kind !== "result") {
    (record.deliveries ??= {})[key] = {
      eventKey: key,
      state: "sending",
      agentId: session.agentId,
      createdAt: now,
      updatedAt: now,
    };
  }
  return { key, duplicate: false, state: kind === "result" ? "recorded" : "sending" };
}

export function finishDelivery(
  record: FusionTicketRecord,
  key: string,
  agentId: string,
  submitted: boolean,
  now: string,
) {
  const delivery = record.deliveries?.[key];
  const binding = record.sessions?.[agentId];
  if (!binding || delivery?.state !== "sending") throw new Error("投递预留不存在");
  const kind = record.events?.[key]?.kind;
  delivery.state = submitted ? "submitted" : "failed";
  record.updatedAt = delivery.updatedAt = now;
  if (!submitted) {
    // 发送失败时退回唤醒计数并解除待决绑定，避免单次发送异常锁死整票。
    if (isPendingAskKind(kind) || kind === "objection") {
      record.wakeups = Math.max(0, record.wakeups - 1);
    }
    if (isPendingAskKind(kind) && record.pending?.[key] !== undefined) {
      delete record.pending[key];
    }
    if (kind === "steer") {
      const pending = Object.values(record.pending ?? {}).find((item) => item.replyKey === key);
      if (pending) {
        delete pending.replyKey;
        pending.state = "open";
        pending.updatedAt = now;
      }
    }
    return;
  }
  if (isPendingAskKind(kind) || kind === "objection") binding.notice = kind;
  if (kind === "steer") {
    const pending = Object.values(record.pending ?? {}).find((item) => item.replyKey === key);
    if (pending) {
      pending.state = "resolved";
      pending.updatedAt = now;
    }
  }
}

export function takeCompletion(
  record: FusionTicketRecord | undefined,
  agentId: string,
  turnKey: string | undefined,
  hasReport: boolean,
) {
  const binding = record?.sessions?.[agentId];
  if (!binding) return true;
  if (binding.lastCompletion && (!turnKey || turnKey === binding.lastCompletion)) return false;
  binding.lastCompletion = turnKey ?? "unidentified";
  const notice = binding.notice;
  delete binding.notice;
  return notice !== "ask" && notice !== "checkpoint" && (!notice || hasReport);
}
