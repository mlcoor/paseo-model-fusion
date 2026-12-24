import { randomUUID } from "node:crypto";
import { defineAgentTool, type AgentToolContext, type AgentToolResult } from "@getpaseo/plugin/server";
import { z } from "zod";
import { REPORT_LIMITS, ROUTER_TOOL_NAMES } from "../shared/instructions.ts";
import { isZhLocale, type AppLocale } from "../shared/locale.ts";
import { allowsRouting, resolveGuidance } from "../shared/metadata.ts";
import { ROUTER_LABELS } from "./types.ts";
import type { RouterToolDependencies } from "./tools.ts";
import { assertCanResume, findSessionByAgentId, transitionTicketStatus } from "./policy.ts";
import { finishDelivery, reserveEvent, type CollaborationEvent } from "./fusion-events.ts";

const optionalEventId = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .optional()
  .describe("可选幂等事件编号（1–128 字符）；省略时自动生成，重试同一请求时可显式传入原编号");
const message = z
  .string()
  .trim()
  .min(1)
  .max(REPORT_LIMITS.maxChars)
  .describe(`最多 ${REPORT_LIMITS.maxChars} 字符，超长请压缩`);
const MAX_REPORT_CHARS = REPORT_LIMITS.maxChars + 1000;
const REPORT_TRUNCATED_SUFFIX = "\n[已截断，请用 get_agent_activity 查看完整输出]";

function appendReport(previous: string | undefined, text: string): string {
  const joined = previous ? `${previous}\n${text}` : text;
  if (joined.length <= MAX_REPORT_CHARS) return joined;
  const keep = MAX_REPORT_CHARS - REPORT_TRUNCATED_SUFFIX.length;
  return `${joined.slice(0, keep)}${REPORT_TRUNCATED_SUFFIX}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function allowedFusionTool(name: string, delegated: boolean, _review = false) {
  if (!delegated) return name !== ROUTER_TOOL_NAMES.report && name !== ROUTER_TOOL_NAMES.askLead;
  return name === ROUTER_TOOL_NAMES.report || name === ROUTER_TOOL_NAMES.askLead;
}

export const steerSchema = z.strictObject({
  agentId: z.string().min(1).describe("目标子会话 ID"),
  text: message,
  ticketId: z.string().min(1).optional().describe("可选工单 ID；省略时按 agentId 自动定位"),
  mode: z
    .enum(["queue", "steer"])
    .default("steer")
    .describe("默认 steer（目标运行中立即插队，不支持时自动降级 queue）；传 queue 等待本轮结束后执行"),
  eventId: optionalEventId,
  manual: z
    .boolean()
    .optional()
    .describe("协作指引关闭时，确认用户显式要求的手动发送"),
});

type Outgoing = Pick<CollaborationEvent, "kind" | "text" | "mode"> & {
  agentId: string;
  eventId?: string;
  ticketId?: string;
  manual?: boolean;
};

export async function collaborate(
  deps: RouterToolDependencies,
  context: AgentToolContext,
  input: Outgoing,
): Promise<AgentToolResult> {
  const { agent, paseo } = context;
  const locale: AppLocale = deps.locale ?? "zh-CN";
  const zh = isZhLocale(locale);
  const down = input.kind === "steer";
  const settings = await deps.settings.read();
  if (settings.status !== "ready") throw new Error("无法确认插件配置");
  if (down) {
    const guidance = resolveGuidance(settings.values, agent.metadata);
    if (!allowsRouting(guidance, input.manual)) {
      return {
        isError: true,
        text: zh
          ? `当前调用者的协作指引为关闭（off），已拒绝自动发送。未经用户明确要求禁止传 manual: true 调用 ${ROUTER_TOOL_NAMES.steer}。`
          : `Guidance mode is off for this caller; auto-send was rejected. Never pass manual: true to ${ROUTER_TOOL_NAMES.steer} without an explicit user request.`,
      };
    }
    await deps.ensureReconciled(paseo);
  }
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
    if (
      agent.id !== lead ||
      (input.ticketId !== undefined && input.ticketId !== ticketId) ||
      agent.metadata[ROUTER_LABELS.delegated] !== undefined
    ) {
      throw new Error("仅所属主控可发送下行消息");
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
    if (current.status !== "idle" && current.status !== "running") {
      throw new Error("目标会话不可用，请用 fusion_delegate 新派");
    }
    if ((current.status === "running") !== Boolean(active)) {
      throw new Error("回合状态变化，请重新核对");
    }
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
  const resolvedEventId = input.eventId ?? randomUUID();
  const fusion = deps.fusionService;
  if (!fusion) {
    if (!down) throw new Error("协作服务不可用");
    const target = paseo.agents.ref(agentId);
    const mode = active ? input.mode : "queue";
    await target.send(input.text, { activeTurnBehavior: mode });
    if (!active) {
      await deps.stateStore.update((draft) => {
        const currentTicket = draft.tickets[ticketId];
        if (currentTicket !== undefined) {
          draft.tickets[ticketId] = {
            ...currentTicket,
            status: transitionTicketStatus(currentTicket.status, { type: "turn_started", role }, false),
            updatedAt: now,
          };
        }
        draft.activeRuns[agentId] = {
          ticketId,
          role,
          agentId,
          parentAgentId: lead,
          workspaceId,
          startedAt: now,
          lastActivityAt: now,
          turnStartedAt: now,
          consecutiveFailures: session.consecutiveFailures,
        };
      });
    }
    return { text: JSON.stringify({ ticketId, agentId, role, mode, state: "submitted" }) };
  }

  const reserved = await fusion.update((draft) => {
    const record = draft.tickets[ticketId];
    if (!record) throw new Error("工单缺少协作记录");
    return reserveEvent(record, {
      ticket,
      session,
      sender: agent.id,
      eventId: resolvedEventId,
      kind: input.kind,
      text: input.text,
      mode: input.mode,
      now,
    });
  });
  if (reserved.duplicate) {
    return { text: JSON.stringify(reserved), isError: reserved.state === "failed" };
  }
  if (input.kind === "result") {
    const previous = fusion.reports.get(agentId);
    fusion.reports.set(agentId, appendReport(previous, input.text));
    return { text: JSON.stringify(reserved) };
  }

  const target = paseo.agents.ref(down ? agentId : lead);
  const header = down
    ? zh ? "主控指导" : "Lead Guidance"
    : input.kind === "checkpoint"
      ? zh ? "检查点复核" : "Checkpoint Review"
      : input.kind === "ask"
        ? zh ? "待裁决" : "Decision Needed"
        : zh ? "搭档异议" : "Partner Objection";
  const hint =
    input.kind === "checkpoint"
      ? zh
        ? `可直接用 ${ROUTER_TOOL_NAMES.steer}({ agentId: "${agentId}", text: "..." }) 放行，或先派发 ${ROUTER_TOOL_NAMES.delegate}({ ticketId: "${ticketId}", role: "review", reviewScope: "checkpoint", prompt: "..." }) 复核后再答复。`
        : `Steer directly via ${ROUTER_TOOL_NAMES.steer}({ agentId: "${agentId}", text: "..." }) to proceed, or dispatch ${ROUTER_TOOL_NAMES.delegate}({ ticketId: "${ticketId}", role: "review", reviewScope: "checkpoint", prompt: "..." }) first.`
      : input.kind === "ask"
        ? zh
          ? `请用 ${ROUTER_TOOL_NAMES.steer}({ agentId: "${agentId}", text: "..." }) 答复。`
          : `Reply via ${ROUTER_TOOL_NAMES.steer}({ agentId: "${agentId}", text: "..." }).`
        : "";
  const body = zh
    ? `[${header}] 工单 ${ticketId}，搭档 ${agentId}。${hint}\n${input.text}`
    : `[${header}] Ticket ${ticketId}, partner ${agentId}. ${hint}\n${input.text}`;
  let mode = active ? input.mode : "queue";
  const send = () => target.send(body, { messageId: reserved.key, activeTurnBehavior: mode });
  let submitted = false;
  let sendError: unknown;
  const addedRun = down && !active;
  const previousStatus = ticket.status;
  try {
    if (addedRun) {
      await deps.stateStore.update((draft) => {
        const currentTicket = draft.tickets[ticketId];
        if (currentTicket !== undefined) {
          draft.tickets[ticketId] = {
            ...currentTicket,
            status: transitionTicketStatus(currentTicket.status, { type: "turn_started", role }, false),
            updatedAt: now,
          };
        }
        draft.activeRuns[agentId] = {
          ticketId,
          role,
          agentId,
          parentAgentId: lead,
          workspaceId,
          startedAt: now,
          lastActivityAt: now,
          turnStartedAt: now,
          consecutiveFailures: session.consecutiveFailures,
        };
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
  } catch (error) {
    sendError = error;
    if (addedRun) {
      // 发送失败时同步恢复工单状态，避免留下无活跃运行的 running 态。
      await deps.stateStore
        .update((draft) => {
          delete draft.activeRuns[agentId];
          const currentTicket = draft.tickets[ticketId];
          if (currentTicket === undefined) return;
          const hasOtherActiveRuns = Object.values(draft.activeRuns).some(
            (run) => run.ticketId === ticketId,
          );
          if (!hasOtherActiveRuns) {
            draft.tickets[ticketId] = {
              ...currentTicket,
              status: previousStatus,
              updatedAt: new Date().toISOString(),
            };
          }
        })
        .catch(() => undefined);
    }
  } finally {
    await fusion
      .update((draft) =>
        finishDelivery(draft.tickets[ticketId], reserved.key, agentId, submitted, new Date().toISOString()),
      )
      .catch((error) => {
        console.error("paseo-model-fusion finishDelivery failed", error);
      });
  }
  if (!submitted) {
    return {
      isError: true,
      text: `消息发送失败：${errorMessage(sendError)}；请核对原会话状态后决定重试或通过 ${ROUTER_TOOL_NAMES.delegate} 新派子会话。`,
    };
  }
  return { text: JSON.stringify({ ticketId, agentId, key: reserved.key, state: "submitted", mode }) };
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
      description:
        "向所属主控提交实质成果或异议。成果随终稿合并，异议单独通知。禁止进度打卡。",
      input: z.strictObject({
        eventId: optionalEventId,
        kind: z.enum(["result", "objection"]),
        summary: message,
        evidence: z.string().max(1000).optional().describe("证据定位，最多 1000 字符"),
      }),
      execute: (input, context) =>
        execute(context, {
          agentId: context.agent.id,
          ...(input.eventId !== undefined ? { eventId: input.eventId } : {}),
          kind: input.kind,
          text: [input.summary, input.evidence].filter(Boolean).join("\n"),
          mode: "queue",
        }),
    }),
    defineAgentTool({
      name: ROUTER_TOOL_NAMES.askLead,
      description:
        "遇到必须裁决的阻塞问题（decision）或到达中途检查点需复核（checkpoint）时调用。提交后结束回合，等待主控通过 fusion_steer 答复，禁止轮询。",
      input: z.strictObject({
        eventId: optionalEventId,
        kind: z
          .enum(["decision", "checkpoint"])
          .default("decision")
          .describe("decision：阻塞性技术裁决（默认）；checkpoint：中途检查点交审，允许主控在放行前派发只读 review 复核"),
        question: message,
        options: z.array(z.string().trim().min(1).max(300)).max(5).optional(),
        recommendation: z.string().max(500).optional(),
      }),
      execute: (input, context) =>
        execute(context, {
          agentId: context.agent.id,
          ...(input.eventId !== undefined ? { eventId: input.eventId } : {}),
          kind: input.kind === "checkpoint" ? "checkpoint" : "ask",
          text: [input.question, ...(input.options ?? []), input.recommendation].filter(Boolean).join("\n"),
          mode: "queue",
        }),
    }),
    defineAgentTool({
      name: ROUTER_TOOL_NAMES.steer,
      description:
        "向已有子会话发送续接指令、追问、补充指导或答复待决请示（空闲时自动唤起，运行中默认 steer 立即插队、传 queue 等待本轮结束后执行；若该会话存在待决请示将自动结清）。协作指引关闭时仅支持用户显式要求的 manual: true 调用。",
      input: steerSchema,
      execute: (input, context) =>
        execute(context, {
          agentId: input.agentId,
          ...(input.ticketId !== undefined ? { ticketId: input.ticketId } : {}),
          ...(input.eventId !== undefined ? { eventId: input.eventId } : {}),
          ...(input.manual !== undefined ? { manual: input.manual } : {}),
          text: input.text,
          mode: input.mode,
          kind: "steer",
        }),
    }),
  ];
}
