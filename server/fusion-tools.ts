import { defineAgentTool, type AgentToolContext, type AgentToolResult } from "@getpaseo/plugin/server";
import { z } from "zod";
import { REPORT_LIMITS, ROUTER_TOOL_NAMES } from "../shared/instructions.ts";
import { ROUTER_LABELS } from "./types.ts";
import type { RouterToolDependencies } from "./tools.ts";
import { assertCanResume, findSessionByAgentId } from "./policy.ts";
import { finishDelivery, reserveEvent, type CollaborationEvent } from "./fusion-events.ts";

const eventId = z.string().trim().min(1).max(128);
const message = z.string().trim().min(1).max(REPORT_LIMITS.maxChars);
const key = z.string().regex(/^[a-f0-9]{64}$/);
const receipt = key.optional().describe("已实际处理的主控答复编号，只有确实消费了消息才填写");
const MAX_REPORT_CHARS = REPORT_LIMITS.maxChars + 1000;
const REPORT_TRUNCATED_SUFFIX = "\n[已截断，请用 get_agent_activity 查看完整输出]";

function appendReport(previous: string | undefined, text: string): string {
  const joined = previous ? `${previous}\n${text}` : text;
  if (joined.length <= MAX_REPORT_CHARS) return joined;
  const keep = MAX_REPORT_CHARS - REPORT_TRUNCATED_SUFFIX.length;
  return `${joined.slice(0, keep)}${REPORT_TRUNCATED_SUFFIX}`;
}

export function allowedFusionTool(name: string, delegated: boolean, review: boolean) {
  if (!delegated) return name !== ROUTER_TOOL_NAMES.report && name !== ROUTER_TOOL_NAMES.askLead;
  return name === ROUTER_TOOL_NAMES.report || (!review && name === ROUTER_TOOL_NAMES.askLead);
}

export const steerSchema = z.strictObject({
  ticketId: z.string().min(1),
  agentId: z.string().min(1),
  eventId,
  mode: z.enum(["queue", "steer"]).default("queue"),
  text: message,
  replyTo: key.optional().describe("答复待决问题时填写问题编号"),
});

type Outgoing = Pick<CollaborationEvent, "eventId" | "kind" | "text" | "mode" | "replyTo" | "consumed"> & {
  agentId: string;
  ticketId?: string;
};

export async function collaborate(
  deps: RouterToolDependencies,
  context: AgentToolContext,
  input: Outgoing,
): Promise<AgentToolResult> {
  const fusion = deps.fusionService;
  if (!fusion) throw new Error("协作服务不可用");
  const { agent, paseo } = context;
  const down = input.kind === "steer";
  const settings = await deps.settings.read();
  if (settings.status !== "ready") throw new Error("无法确认插件配置");
  if (down) await deps.ensureReconciled(paseo);
  const state = await deps.stateStore.load();
  const located = findSessionByAgentId(state, input.agentId);
  if (!located) throw new Error("未找到已绑定的子会话");
  const { ticket, session } = located;
  const { ticketId, parentAgentId: lead } = ticket;
  const { agentId, workspaceId, role } = session;
  const active = state.activeRuns[agentId];
  if (!lead || !workspaceId || (active && (active.ticketId !== ticketId || active.parentAgentId !== lead))) {
    throw new Error("协作归属不明确");
  }
  if (down) {
    if (agent.id !== lead || input.ticketId !== ticketId || agent.metadata[ROUTER_LABELS.delegated] !== undefined) {
      throw new Error("仅所属主控可指导");
    }
    assertCanResume(ticket, session, Object.values(state.activeRuns), settings.values.limits, agent.id);
    const current = (await paseo.agents.ref(agentId).refresh())?.agent;
    if (
      !current ||
      current.archivedAt ||
      current.workspaceId !== workspaceId ||
      current.labels?.["paseo.parent-agent-id"] !== lead ||
      current.metadata?.[ROUTER_LABELS.ticket] !== ticketId ||
      current.metadata?.[ROUTER_LABELS.role] !== role ||
      current.metadata?.[ROUTER_LABELS.delegated] !== "true" ||
      current.provider !== session.profile.provider ||
      current.model !== session.profile.model
    ) {
      throw new Error("目标会话已归档或工作区、模型、归属已变化");
    }
    if (current.status !== "idle" && current.status !== "running") throw new Error("目标会话不可用，请新派");
    if ((current.status === "running") !== Boolean(active)) throw new Error("回合状态变化，请重新核对");
  } else {
    if (
      agent.id !== agentId ||
      agent.parentAgentId !== lead ||
      agent.workspaceId !== workspaceId ||
      !active ||
      agent.metadata[ROUTER_LABELS.ticket] !== ticketId ||
      agent.metadata[ROUTER_LABELS.role] !== role ||
      agent.metadata[ROUTER_LABELS.delegated] !== "true"
    ) {
      throw new Error("仅本票执行中的搭档可上报");
    }
    const parent = (await paseo.agents.ref(lead).refresh())?.agent;
    if (!parent || parent.archivedAt) {
      throw new Error("所属主控已归档或不可用，请使用终稿说明");
    }
  }
  const now = new Date().toISOString();
  const reserved = await fusion.update((draft) => {
    const record = draft.tickets[ticketId];
    if (!record) throw new Error("工单缺少协作记录");
    return reserveEvent(record, { ...input, sender: agent.id, ticket, session, now });
  });
  if (reserved.duplicate) return { text: JSON.stringify(reserved), isError: reserved.state === "unknown" };
  if (input.kind === "result") {
    const previous = fusion.reports.get(agentId);
    fusion.reports.set(agentId, appendReport(previous, input.text));
    return { text: JSON.stringify(reserved) };
  }
  const target = paseo.agents.ref(down ? agentId : lead);
  const header = down
    ? "主控指导"
    : input.kind === "ask"
      ? `待裁决，请用 ${ROUTER_TOOL_NAMES.steer} 的 replyTo 关联编号`
      : "搭档异议";
  const body = `[${header}] 工单 ${ticketId}，搭档 ${agentId}，编号 ${reserved.key}\n${input.text}`;
  let mode = active ? input.mode : "queue";
  const send = () => target.send(body, { messageId: reserved.key, activeTurnBehavior: mode });
  let submitted = false;
  try {
    if (down && !active) {
      await deps.stateStore.setActiveRun({
        ticketId,
        role,
        agentId,
        parentAgentId: lead,
        workspaceId,
        startedAt: now,
        lastActivityAt: now,
        consecutiveFailures: session.consecutiveFailures,
      });
    }
    try {
      await send();
    } catch (error) {
      if (
        mode !== "steer" ||
        !(error instanceof Error) ||
        !error.message.startsWith("Update the Paseo host to steer a running turn")
      ) {
        throw error;
      }
      mode = "queue";
      await send();
    }
    submitted = true;
  } catch {
    return { isError: true, text: `投递结果不确定，禁止重发，请核对原会话。编号 ${reserved.key}` };
  } finally {
    await fusion
      .update((draft) => finishDelivery(draft.tickets[ticketId], reserved.key, agentId, submitted, new Date().toISOString()))
      .catch(() => {
        throw new Error(`投递状态写入失败，禁止重发，请核对编号 ${reserved.key}`);
      });
  }
  return { text: JSON.stringify({ key: reserved.key, state: "submitted", mode, received: "unknown" }) };
}

export function createFusionTools(
  deps: RouterToolDependencies,
  exclusive: <T>(operation: () => Promise<T>) => Promise<T>,
) {
  const execute = async (context: AgentToolContext, input: Outgoing) => {
    try {
      return await exclusive(() => collaborate(deps, context, input));
    } catch (error) {
      return { isError: true, text: error instanceof Error ? error.message : "协作失败" };
    }
  };
  return [
    defineAgentTool({
      name: ROUTER_TOOL_NAMES.report,
      description: "向所属主控提交实质成果或异议。成果随终稿合并，异议单独通知。禁止进度打卡。",
      input: z.strictObject({
        eventId,
        kind: z.enum(["result", "objection"]),
        summary: message,
        evidence: z.string().max(1000).optional(),
        consumed: receipt,
      }),
      execute: (input, context) =>
        execute(context, {
          agentId: context.agent.id,
          eventId: input.eventId,
          kind: input.kind,
          text: [input.summary, input.evidence].filter(Boolean).join("\n"),
          mode: "queue",
          consumed: input.consumed,
        }),
    }),
    defineAgentTool({
      name: ROUTER_TOOL_NAMES.askLead,
      description: "遇到必须裁决的阻塞问题才调用。提交后结束回合，等待主控答复，禁止轮询。",
      input: z.strictObject({
        eventId,
        question: message,
        options: z.array(z.string().trim().min(1).max(300)).max(5).optional(),
        recommendation: z.string().max(500).optional(),
        consumed: receipt,
      }),
      execute: (input, context) =>
        execute(context, {
          agentId: context.agent.id,
          eventId: input.eventId,
          kind: "ask",
          text: [input.question, ...(input.options ?? []), input.recommendation].filter(Boolean).join("\n"),
          mode: "queue",
          consumed: input.consumed,
        }),
    }),
    defineAgentTool({
      name: ROUTER_TOOL_NAMES.steer,
      description: "同票同范围指导或答复直属搭档，默认 queue。仅活跃回合可选 steer，不保证本轮送达。重试沿用 eventId。",
      input: steerSchema.partial({ eventId: true, text: true }).extend({
        confirmConsumed: key.optional().describe("主控核对原会话后确认已消费的答复编号，仅结清待决项，不发送消息"),
      }),
      execute: async (input, context) => {
        const { confirmConsumed, ...request } = input;
        if (!confirmConsumed) return execute(context, { ...steerSchema.parse(request), kind: "steer" });
        try {
          if (request.eventId || request.text || request.replyTo) throw new Error("确认消费时不得附带新消息");
          return await exclusive(async () => {
            const ticket = await deps.stateStore.getTicket(input.ticketId);
            const session = ticket?.sessions[input.agentId];
            if (
              !ticket ||
              ticket.cleanedAt ||
              ticket.parentAgentId !== context.agent.id ||
              !session ||
              session.role === "review" ||
              !deps.fusionService
            ) {
              throw new Error("无权确认此答复");
            }
            return deps.fusionService.update((state) => {
              const record = state.tickets[input.ticketId];
              const pending = Object.values(record?.pending ?? {}).find((item) => item.replyKey === confirmConsumed);
              if (
                !pending ||
                pending.agentId !== input.agentId ||
                pending.state !== "submitted" ||
                record.parentAgentId !== context.agent.id ||
                record.sessions?.[input.agentId]?.sessionGeneration !== pending.sessionGeneration
              ) {
                throw new Error("未找到当前会话已提交的关联答复");
              }
              pending.state = "resolved";
              pending.updatedAt = record.updatedAt = new Date().toISOString();
              return { text: JSON.stringify({ state: "resolved", sent: false }) };
            });
          });
        } catch (error) {
          return { isError: true, text: error instanceof Error ? error.message : "协作失败" };
        }
      },
    }),
  ];
}
