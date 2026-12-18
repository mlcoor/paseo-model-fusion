import { defineAgentTool } from "@getpaseo/plugin/server";
import type { AgentToolContext, AgentToolDefinition, PluginSettings } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  deleteMergedBranch,
  findWorktreeByDirectory,
  inspectWorktreeForCleanup,
  readWorktreeEntries,
} from "./cleanup";
import { assertCanDelegate, assertCanReview, resolveResumeProfile } from "./policy";
import { buildDelegatedPrompt } from "./prompts";
import type { RouterSettings, RouterSettingsSchema } from "./settings";
import type { RouterStateStore } from "./state-store";
import { ROUTER_LABELS, ROUTER_ROLES } from "./types";
import type { ActiveRun, RoleProfile, RouterRole, TicketRecord, TicketSession } from "./types";
import type { RouterPaseoAccessor } from "./watchdog";

type RouterPaseo = AgentToolContext["paseo"];
type WorkspaceHandle = ReturnType<RouterPaseo["workspaces"]["ref"]>;

export interface RouterToolDependencies {
  settings: PluginSettings<RouterSettingsSchema>;
  stateStore: RouterStateStore;
  paseoAccessor: RouterPaseoAccessor;
  ensureReconciled: (paseo: RouterPaseo) => Promise<void>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readSettings(settings: PluginSettings<RouterSettingsSchema>): Promise<RouterSettings> {
  const state = await settings.read();
  if (state.status !== "ready") throw new Error(`插件配置不可用：${state.error}`);
  return state.values;
}

function toAgentConfig(profile: RoleProfile) {
  return {
    provider: `${profile.provider}/${profile.model}`,
    ...(profile.modeId !== undefined ? { modeId: profile.modeId } : {}),
    ...(profile.thinkingOptionId !== undefined ? { thinkingOptionId: profile.thinkingOptionId } : {}),
    ...(profile.features !== undefined ? { options: profile.features } : {}),
  };
}

function routerTags(ticketId: string, role: RouterRole): Record<string, string> {
  return {
    [ROUTER_LABELS.delegated]: "true",
    [ROUTER_LABELS.ticket]: ticketId,
    [ROUTER_LABELS.role]: role,
  };
}

async function resolveWorkspaceDirectory(handle: WorkspaceHandle): Promise<string> {
  if (handle.directory !== null) return handle.directory;
  const refreshed = await handle.refresh();
  const directory = refreshed?.workspaceDirectory ?? handle.directory;
  if (directory === null || directory === undefined) {
    throw new Error(`工作区 ${handle.id} 缺少目录`);
  }
  return directory;
}

interface CreateRouterAgentInput {
  paseo: RouterPaseo;
  context: AgentToolContext;
  ticketId: string;
  role: RouterRole;
  title: string;
  prompt: string;
  profile: RoleProfile;
  cwd: string;
}

async function createRouterAgent(input: CreateRouterAgentInput): Promise<string> {
  const tags = routerTags(input.ticketId, input.role);
  const handle = await input.paseo.agents.create({
    config: toAgentConfig(input.profile),
    cwd: input.cwd,
    parent: input.context.agent.id,
    title: input.title,
    prompt: input.prompt,
    labels: tags,
    metadata: tags,
  });
  return handle.id;
}

function ticketPromptInput(
  ticket: TicketRecord,
  role: RouterRole,
  prompt: string,
): {
  ticketId: string;
  role: RouterRole;
  title: string;
  prompt: string;
  baseBranch?: string;
  branchName?: string;
} {
  return {
    ticketId: ticket.ticketId,
    role,
    title: ticket.title,
    prompt,
    ...(ticket.baseBranch !== undefined ? { baseBranch: ticket.baseBranch } : {}),
    ...(ticket.branchName !== undefined ? { branchName: ticket.branchName } : {}),
  };
}

export function createRouterTools(deps: RouterToolDependencies): AgentToolDefinition[] {
  let queue: Promise<void> = Promise.resolve();
  const runExclusive = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = queue.then(operation, operation);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const roleSchema = z
    .enum(ROUTER_ROLES)
    .describe("Role that selects the provider, model, and mode.");
  const ticketIdSchema = z.string().min(1).describe("Ticket identifier.");

  const routeDelegateTool = defineAgentTool({
    name: "route_delegate",
    title: "Delegate ticket",
    description: "Delegate a ticket to a role-specific agent and its workspace.",
    input: z.object({
      ticketId: ticketIdSchema,
      role: roleSchema,
      title: z.string().min(1).describe("Short ticket title."),
      prompt: z.string().min(1).describe("Task prompt for the delegated agent."),
      baseBranch: z.string().min(1).optional().describe("Branch the workspace starts from."),
      branchName: z.string().min(1).optional().describe("Branch name for the delegated workspace."),
      sourceCwd: z
        .string()
        .min(1)
        .optional()
        .describe("Source git repository checkout path for creating a new impl worktree; defaults to caller cwd."),
    }),
    execute: async (input, context) => {
      deps.paseoAccessor.set(context.paseo);
      let newWorkspaceId: string | undefined;
      try {
        return await runExclusive(async () => {
          await deps.ensureReconciled(context.paseo);
          const settings = await readSettings(deps.settings);
          const existingTicket = await deps.stateStore.getTicket(input.ticketId);
          const runs = await deps.stateStore.listActiveRuns();
          assertCanDelegate(runs, input.role, settings.limits, {
            ticketId: input.ticketId,
            ...(existingTicket !== undefined ? { existingTicket } : {}),
          });

          const profile = settings.roles[input.role];
          const baseBranch = input.baseBranch ?? existingTicket?.baseBranch;
          const branchName = input.branchName ?? existingTicket?.branchName;
          const now = new Date().toISOString();

          let workspaceId: string | undefined;
          let cwd: string;
          if (input.role === "impl") {
            if (existingTicket?.workspaceId !== undefined) {
              workspaceId = existingTicket.workspaceId;
              cwd = await resolveWorkspaceDirectory(context.paseo.workspaces.ref(workspaceId));
            } else {
              const handle = await context.paseo.workspaces.create({
                source: {
                  kind: "worktree",
                  cwd: input.sourceCwd ?? context.agent.cwd,
                  action: "branch-off",
                  ...(baseBranch !== undefined ? { baseBranch } : {}),
                  ...(branchName !== undefined ? { branchName } : {}),
                },
                background: true,
                title: input.title,
              });
              workspaceId = handle.id;
              newWorkspaceId = handle.id;
              cwd = await resolveWorkspaceDirectory(handle);
            }
          } else {
            workspaceId = context.agent.workspaceId ?? undefined;
            if (workspaceId === undefined) {
              throw new Error("调用方缺少工作区，无法委派只读任务");
            }
            cwd = context.agent.cwd;
          }

          const prompt = buildDelegatedPrompt({
            ticketId: input.ticketId,
            role: input.role,
            title: input.title,
            prompt: input.prompt,
            ...(baseBranch !== undefined ? { baseBranch } : {}),
            ...(branchName !== undefined ? { branchName } : {}),
          });
          const agentId = await createRouterAgent({
            paseo: context.paseo,
            context,
            ticketId: input.ticketId,
            role: input.role,
            title: input.title,
            prompt,
            profile,
            cwd,
          });

          const session: TicketSession = {
            agentId,
            profile,
            consecutiveFailures: 0,
            ...(workspaceId !== undefined ? { workspaceId } : {}),
          };
          const ticketWorkspaceId =
            existingTicket?.workspaceId ?? (input.role === "impl" ? workspaceId : undefined);
          const ticket: TicketRecord = {
            ticketId: input.ticketId,
            title: input.title,
            status: "running",
            sessions: { ...(existingTicket?.sessions ?? {}), [input.role]: session },
            ...(ticketWorkspaceId !== undefined ? { workspaceId: ticketWorkspaceId } : {}),
            reviewRounds: existingTicket?.reviewRounds ?? 0,
            ...(baseBranch !== undefined ? { baseBranch } : {}),
            ...(branchName !== undefined ? { branchName } : {}),
            createdAt: existingTicket?.createdAt ?? now,
            updatedAt: now,
          };
          const run: ActiveRun = {
            ticketId: input.ticketId,
            role: input.role,
            agentId,
            ...(workspaceId !== undefined ? { workspaceId } : {}),
            parentAgentId: context.agent.id,
            startedAt: now,
            lastActivityAt: now,
            turnStartedAt: now,
            consecutiveFailures: 0,
          };
          await deps.stateStore.upsertTicket(ticket);
          await deps.stateStore.setActiveRun(run);
          return {
            text: JSON.stringify({
              ticketId: input.ticketId,
              role: input.role,
              agentId,
              ...(workspaceId !== undefined ? { workspaceId } : {}),
              profile,
            }),
          };
        });
      } catch (error) {
        let text = errorMessage(error);
        if (newWorkspaceId !== undefined) {
          try {
            await context.paseo.workspaces.ref(newWorkspaceId).archive();
          } catch (rollbackError) {
            console.error("paseo-model-router workspace rollback failed", rollbackError);
            text = `${text}（回滚新工作区 ${newWorkspaceId} 失败，请手动清理）`;
          }
        }
        return { isError: true, text };
      }
    },
  });

  const routeReviewTool = defineAgentTool({
    name: "route_review",
    title: "Route review",
    description: "Send a ticket to the review role and wait for its verdict.",
    input: z.object({
      ticketId: ticketIdSchema,
      prompt: z.string().min(1).describe("Review instructions and context."),
    }),
    execute: async (input, context) => {
      deps.paseoAccessor.set(context.paseo);
      try {
        return await runExclusive(async () => {
          await deps.ensureReconciled(context.paseo);
          const settings = await readSettings(deps.settings);
          const ticket = await deps.stateStore.getTicket(input.ticketId);
          if (ticket === undefined) throw new Error(`工单不存在：${input.ticketId}`);
          if (ticket.reviewRounds >= settings.limits.maxReviewRounds) {
            await deps.stateStore.upsertTicket({
              ...ticket,
              status: "suspended",
              updatedAt: new Date().toISOString(),
            });
            return {
              isError: true,
              text: `工单 ${input.ticketId} 复审轮次已达上限（${ticket.reviewRounds}/${settings.limits.maxReviewRounds}），已挂起该工单交用户裁决；建议转推其他无依赖工单。`,
            };
          }
          const runs = await deps.stateStore.listActiveRuns();
          assertCanReview(ticket, runs, settings.limits.maxReviewRounds);
          const workspaceId = ticket.workspaceId;
          if (workspaceId === undefined) {
            throw new Error(`工单 ${input.ticketId} 缺少 impl 托管工作区，无法发起审查`);
          }

          const now = new Date().toISOString();
          const existingSession = ticket.sessions.review;
          let agentId: string;
          let session: TicketSession;
          if (existingSession !== undefined) {
            agentId = existingSession.agentId;
            await context.paseo.agents
              .ref(agentId)
              .send(input.prompt, { activeTurnBehavior: "queue" });
            session = existingSession;
          } else {
            const profile = settings.roles.review;
            const cwd = await resolveWorkspaceDirectory(context.paseo.workspaces.ref(workspaceId));
            const prompt = buildDelegatedPrompt(ticketPromptInput(ticket, "review", input.prompt));
            agentId = await createRouterAgent({
              paseo: context.paseo,
              context,
              ticketId: input.ticketId,
              role: "review",
              title: `${ticket.title} [review]`,
              prompt,
              profile,
              cwd,
            });
            session = { agentId, profile, workspaceId, consecutiveFailures: 0 };
          }

          const updatedTicket: TicketRecord = {
            ...ticket,
            status: "review",
            sessions: { ...ticket.sessions, review: session },
            reviewRounds: ticket.reviewRounds + 1,
            updatedAt: now,
          };
          await deps.stateStore.upsertTicket(updatedTicket);
          const existingRun = await deps.stateStore.getActiveRun(agentId);
          const run: ActiveRun =
            existingRun !== undefined
              ? {
                  ...existingRun,
                  ticketId: input.ticketId,
                  role: "review",
                  workspaceId,
                  parentAgentId: context.agent.id,
                  lastActivityAt: now,
                  turnStartedAt: now,
                  consecutiveFailures: session.consecutiveFailures,
                }
              : {
                  ticketId: input.ticketId,
                  role: "review",
                  agentId,
                  workspaceId,
                  parentAgentId: context.agent.id,
                  startedAt: now,
                  lastActivityAt: now,
                  turnStartedAt: now,
                  consecutiveFailures: session.consecutiveFailures,
                };
          await deps.stateStore.setActiveRun(run);
          return {
            text: JSON.stringify({
              ticketId: input.ticketId,
              role: "review",
              agentId,
              workspaceId,
              reviewRounds: updatedTicket.reviewRounds,
              profile: session.profile,
            }),
          };
        });
      } catch (error) {
        return { isError: true, text: errorMessage(error) };
      }
    },
  });

  const routeResumeTool = defineAgentTool({
    name: "route_resume",
    title: "Resume ticket",
    description: "Resume a ticket with a role, optionally recreating or upgrading its agent.",
    input: z.object({
      ticketId: ticketIdSchema,
      role: roleSchema,
      prompt: z.string().min(1).describe("Follow-up prompt for the agent."),
      recreate: z.boolean().optional().describe("Create a fresh agent instead of resuming."),
      approvedUpgrade: z
        .boolean()
        .optional()
        .describe("Confirm that the ticket may switch model or provider."),
      targetModel: z.string().min(1).optional().describe("Model to use after an approved upgrade."),
      targetProvider: z
        .string()
        .min(1)
        .optional()
        .describe("Provider to use after an approved upgrade."),
    }),
    execute: async (input, context) => {
      deps.paseoAccessor.set(context.paseo);
      try {
        return await runExclusive(async () => {
          await deps.ensureReconciled(context.paseo);
          const settings = await readSettings(deps.settings);
          const ticket = await deps.stateStore.getTicket(input.ticketId);
          if (ticket === undefined) throw new Error(`工单不存在：${input.ticketId}`);
          const existingSession = ticket.sessions[input.role];
          if (existingSession === undefined) {
            throw new Error(`工单 ${input.ticketId} 没有 ${input.role} 会话，无法续办`);
          }
          const runs = await deps.stateStore.listActiveRuns();
          const existingRun = runs.find((run) => run.agentId === existingSession.agentId);
          if (existingRun === undefined) assertCanDelegate(runs, input.role, settings.limits);

          const now = new Date().toISOString();
          const workspaceId = existingSession.workspaceId ?? ticket.workspaceId;
          if (input.recreate !== true) {
            try {
              await context.paseo.agents
                .ref(existingSession.agentId)
                .send(input.prompt, { activeTurnBehavior: "queue" });
            } catch (error) {
              throw new Error(
                `续办发送失败：${errorMessage(error)}；可传 recreate: true 按原角色同一 Profile 重建接手会话。`,
              );
            }
            const run: ActiveRun =
              existingRun !== undefined
                ? {
                    ...existingRun,
                    ticketId: input.ticketId,
                    role: input.role,
                    ...(workspaceId !== undefined ? { workspaceId } : {}),
                    parentAgentId: context.agent.id,
                    lastActivityAt: now,
                    turnStartedAt: now,
                    consecutiveFailures: existingSession.consecutiveFailures,
                  }
                : {
                    ticketId: input.ticketId,
                    role: input.role,
                    agentId: existingSession.agentId,
                    ...(workspaceId !== undefined ? { workspaceId } : {}),
                    parentAgentId: context.agent.id,
                    startedAt: now,
                    lastActivityAt: now,
                    turnStartedAt: now,
                    consecutiveFailures: existingSession.consecutiveFailures,
                  };
            await deps.stateStore.upsertTicket({
              ...ticket,
              status: input.role === "review" ? "review" : "running",
              updatedAt: now,
            });
            await deps.stateStore.setActiveRun(run);
            return {
              text: JSON.stringify({
                ticketId: input.ticketId,
                role: input.role,
                agentId: existingSession.agentId,
                ...(workspaceId !== undefined ? { workspaceId } : {}),
                recreated: false,
                profile: existingSession.profile,
              }),
            };
          }

          const profile = resolveResumeProfile(existingSession.profile, {
            ...(input.targetModel !== undefined ? { targetModel: input.targetModel } : {}),
            ...(input.targetProvider !== undefined ? { targetProvider: input.targetProvider } : {}),
            ...(input.approvedUpgrade !== undefined
              ? { approvedUpgrade: input.approvedUpgrade }
              : {}),
          });
          const cwd =
            workspaceId !== undefined
              ? await resolveWorkspaceDirectory(context.paseo.workspaces.ref(workspaceId))
              : context.agent.cwd;
          const prompt = buildDelegatedPrompt(ticketPromptInput(ticket, input.role, input.prompt));
          const agentId = await createRouterAgent({
            paseo: context.paseo,
            context,
            ticketId: input.ticketId,
            role: input.role,
            title: `${ticket.title} [${input.role}]`,
            prompt,
            profile,
            cwd,
          });
          const session: TicketSession = {
            agentId,
            profile,
            consecutiveFailures: existingSession.consecutiveFailures,
            ...(existingSession.lastFailureAlertAt !== undefined
              ? { lastFailureAlertAt: existingSession.lastFailureAlertAt }
              : {}),
            ...(workspaceId !== undefined ? { workspaceId } : {}),
          };
          await deps.stateStore.upsertTicket({
            ...ticket,
            status: input.role === "review" ? "review" : "running",
            sessions: { ...ticket.sessions, [input.role]: session },
            updatedAt: now,
          });
          if (existingSession.agentId !== agentId) {
            await deps.stateStore.deleteActiveRun(existingSession.agentId);
          }
          const run: ActiveRun = {
            ticketId: input.ticketId,
            role: input.role,
            agentId,
            ...(workspaceId !== undefined ? { workspaceId } : {}),
            parentAgentId: context.agent.id,
            startedAt: now,
            lastActivityAt: now,
            turnStartedAt: now,
            consecutiveFailures: session.consecutiveFailures,
          };
          await deps.stateStore.setActiveRun(run);
          return {
            text: JSON.stringify({
              ticketId: input.ticketId,
              role: input.role,
              agentId,
              ...(workspaceId !== undefined ? { workspaceId } : {}),
              recreated: true,
              profile,
            }),
          };
        });
      } catch (error) {
        return { isError: true, text: errorMessage(error) };
      }
    },
  });

  const routeCleanupTool = defineAgentTool({
    name: "route_cleanup",
    title: "Cleanup ticket",
    description: "Safely archive a merged, clean ticket workspace and delete its branch.",
    input: z.object({
      ticketId: ticketIdSchema,
      targetBranch: z
        .string()
        .min(1)
        .describe("Merge target ref such as main, refs/heads/main, or origin/main."),
      dryRun: z
        .boolean()
        .default(false)
        .describe("Run all checks without archiving the workspace or deleting the branch."),
    }),
    execute: async (input, context) => {
      deps.paseoAccessor.set(context.paseo);
      try {
        return await runExclusive(async () => {
          await deps.ensureReconciled(context.paseo);
          const ticket = await deps.stateStore.getTicket(input.ticketId);
          if (ticket === undefined) throw new Error(`工单不存在：${input.ticketId}`);
          const workspaceId = ticket.workspaceId;
          if (workspaceId === undefined) {
            throw new Error(`工单 ${input.ticketId} 缺少 workspaceId，无法回收`);
          }

          const runs = await deps.stateStore.listActiveRuns();
          const activeRun = runs.find((run) => run.ticketId === input.ticketId);
          if (activeRun !== undefined) {
            throw new Error(
              `工单 ${input.ticketId} 仍有活跃任务（agentId：${activeRun.agentId}），请等待结束后再回收`,
            );
          }
          const activeAgents = await context.paseo.agents.list({
            scope: "active",
            includeBackground: true,
            filter: { includeArchived: false },
          });
          const busyAgent = activeAgents.entries.find((entry) => {
            const agent = entry.agent;
            if (agent.workspaceId !== workspaceId) return false;
            if (agent.archivedAt !== undefined && agent.archivedAt !== null) return false;
            return agent.status === "running" || agent.status === "initializing";
          });
          if (busyAgent !== undefined) {
            throw new Error(
              `工作区 ${workspaceId} 仍有运行中的 agent（${busyAgent.agent.id}，状态 ${busyAgent.agent.status}），无法回收`,
            );
          }

          const directory = await resolveWorkspaceDirectory(
            context.paseo.workspaces.ref(workspaceId),
          );
          const inspection = await inspectWorktreeForCleanup(directory, input.targetBranch);
          const checks = {
            ticketExists: true,
            workspaceIdPresent: true,
            noActiveRuns: true,
            noBusyAgents: true,
            branch: inspection.branch,
            mergedInto: input.targetBranch,
            clean: true,
          };
          if (input.dryRun) {
            return {
              text: JSON.stringify({
                ticketId: input.ticketId,
                workspaceId,
                branch: inspection.branch,
                directory,
                targetBranch: input.targetBranch,
                dryRun: true,
                checks,
                branchDeleted: false,
                warnings: [],
              }),
            };
          }

          await context.paseo.workspaces.ref(workspaceId).archive();
          const entries = await readWorktreeEntries(inspection.commonRepoDir);
          if (findWorktreeByDirectory(entries, directory) !== undefined) {
            throw new Error(`归档后目录仍存在于 worktree 列表：${directory}，已中止且未强制删除`);
          }
          const branchResult = await deleteMergedBranch(
            inspection.commonRepoDir,
            inspection.branch,
          );
          const warnings =
            branchResult.warning !== undefined ? [branchResult.warning] : [];
          const now = new Date().toISOString();
          const updatedTicket: TicketRecord = {
            ticketId: ticket.ticketId,
            title: ticket.title,
            status: ticket.status === "suspended" ? "suspended" : "completed",
            sessions: ticket.sessions,
            reviewRounds: ticket.reviewRounds,
            ...(ticket.baseBranch !== undefined ? { baseBranch: ticket.baseBranch } : {}),
            ...(ticket.branchName !== undefined ? { branchName: ticket.branchName } : {}),
            createdAt: ticket.createdAt,
            updatedAt: now,
            cleanedAt: now,
          };
          await deps.stateStore.upsertTicket(updatedTicket);
          return {
            text: JSON.stringify({
              ticketId: input.ticketId,
              workspaceId,
              branch: inspection.branch,
              directory,
              targetBranch: input.targetBranch,
              dryRun: false,
              checks,
              branchDeleted: branchResult.deleted,
              warnings,
            }),
          };
        });
      } catch (error) {
        return { isError: true, text: errorMessage(error) };
      }
    },
  });

  const routeStatusTool = defineAgentTool({
    name: "route_status",
    title: "Routing status",
    description: "Report routing status for one ticket or all tickets.",
    input: z.object({
      ticketId: ticketIdSchema.optional().describe("Ticket to inspect; omit to list all tickets."),
    }),
    execute: async (input, context) => {
      deps.paseoAccessor.set(context.paseo);
      try {
        const state = await deps.stateStore.load();
        if (input.ticketId !== undefined) {
          const ticket = state.tickets[input.ticketId];
          if (ticket === undefined) throw new Error(`工单不存在：${input.ticketId}`);
          const activeRuns = Object.values(state.activeRuns).filter(
            (run) => run.ticketId === input.ticketId,
          );
          return { text: JSON.stringify({ ticket, activeRuns }) };
        }
        return {
          text: JSON.stringify({
            tickets: Object.values(state.tickets),
            activeRuns: Object.values(state.activeRuns),
          }),
        };
      } catch (error) {
        return { isError: true, text: errorMessage(error) };
      }
    },
  });

  return [
    routeDelegateTool,
    routeReviewTool,
    routeResumeTool,
    routeCleanupTool,
    routeStatusTool,
  ];
}
