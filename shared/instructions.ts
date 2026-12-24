import {
  ROUTER_ROLES,
  DEFAULT_ROUTER_SETTINGS,
  routerSettingsSchema,
  type RouterRole,
  type RouterSettings,
} from "./settings.ts";

export const ROUTER_TOOL_NAMES = {
  delegate: "fusion_delegate",
  status: "fusion_status",
  cleanup: "fusion_cleanup",
  report: "fusion_report",
  askLead: "fusion_ask_lead",
  steer: "fusion_steer",
} as const;

export const ROUTER_LABELS = {
  delegated: "paseo-model-fusion.delegated",
  ticket: "paseo-model-fusion.ticket",
  role: "paseo-model-fusion.role",
  instructions: "paseo-model-fusion.instructions",
} as const;

export const ROUTER_SLASH_COMMAND_NAME = "paseo-model-fusion";

export const REPORT_LIMITS = { minLines: 20, maxLines: 30, maxChars: 3500 } as const;

export const DELEGATED_TAIL = "[Delegated Subagent] 在当前会话内直接完成本任务。";

export type RouterGuidanceMode = "off" | "on";

export const GUIDANCE_MODE_LABELS: Readonly<Record<RouterGuidanceMode, string>> = {
  off: "关闭",
  on: "开启",
};

export interface RoleCatalogEntry {
  label: string;
  shortHint: string;
  readonly: boolean;
  whenToUse: string;
  promptPoints: string;
}

export const ROLE_CATALOG: Readonly<Record<RouterRole, RoleCatalogEntry>> = {
  research: {
    label: "调研",
    shortHint: "只读调查类子会话",
    readonly: true,
    whenToUse: "缺事实、根因或需大量读源码/文档/日志",
    promptPoints:
      "只读；如需读取工作区外非敏感路径，在提示词中明确范围；区分事实与推断，输出 `file:line` 证据与未决项",
  },
  plan: {
    label: "规划",
    shortHint: "方案设计类子会话",
    readonly: true,
    whenToUse: "架构、跨模块契约、生命周期、拆分或详细方案",
    promptPoints: "只读；输出推荐方案、约束与接口、实施顺序、风险与验收条件",
  },
  impl: {
    label: "实现",
    shortHint: "写入/修复类子会话",
    readonly: false,
    whenToUse: "功能开发、问题修复或跨阶段实现",
    promptPoints:
      "在独立 worktree 内完成实现与验证（详细测试日志落盘，回报核心结论与变更）",
  },
  review: {
    label: "审查",
    shortHint: "代码审查类子会话",
    readonly: true,
    whenToUse: "代码审查、架构风险或边界条件核查",
    promptPoints:
      "只读审查（工单有 impl worktree 时审查该 worktree，否则审查当前工作区）；报问题位置、影响与验证缺口",
  },
};

export function resolveInstructionsEnabled(
  defaultEnabled: boolean,
  metadataOverride: unknown,
): boolean {
  if (metadataOverride === true) return true;
  if (metadataOverride === false) return false;
  return defaultEnabled;
}

export function toggleInstructionsOverride(
  defaultEnabled: boolean,
  nextEnabled: boolean,
): boolean | null {
  return nextEnabled === defaultEnabled ? null : nextEnabled;
}

export function formatReportLimitText(): string {
  return `${REPORT_LIMITS.minLines}–${REPORT_LIMITS.maxLines} 行且不超过 ${REPORT_LIMITS.maxChars.toLocaleString("en-US")} 字`;
}

function leadToolNamesText(): string {
  return [
    ROUTER_TOOL_NAMES.delegate,
    ROUTER_TOOL_NAMES.status,
    ROUTER_TOOL_NAMES.cleanup,
    ROUTER_TOOL_NAMES.steer,
  ]
    .map((name) => `\`${name}\``)
    .join("、");
}

function buildRoleTable(): string {
  const rows = ROUTER_ROLES.map((role) => {
    const entry = ROLE_CATALOG[role];
    const kind = entry.readonly ? "只读" : "可写";
    return `| \`${role}\`（${entry.label}，${kind}） | ${entry.whenToUse} | ${entry.promptPoints} |`;
  });
  return ["| 角色 | 适用场景 | 提示词要点 |", "| --- | --- | --- |", ...rows].join("\n");
}

function watchdogStatusText(settings: RouterSettings): string {
  const enabledText = settings.watchdog.enabled ? "已启用" : "已关闭";
  return `看门狗${enabledText}，每 ${settings.watchdog.pollIntervalMinutes} 分钟巡检一次；静默超过 ${settings.watchdog.silenceTimeoutMinutes} 分钟、单轮超过 ${settings.watchdog.maxTurnMinutes} 分钟或连续失败 ${settings.watchdog.maxConsecutiveFailures} 次触发告警。`;
}

function concurrencyLimitsText(settings: RouterSettings): string {
  const byRole = settings.limits.maxConcurrentByRole;
  return `research ${byRole.research}、plan ${byRole.plan}、impl ${byRole.impl}、review ${byRole.review}`;
}

function fallbackHintText(settings: RouterSettings): string | undefined {
  const hasFallback = ROUTER_ROLES.some((role) => settings.roleFallbacks[role].length > 0);
  if (!hasFallback && settings.limits.minRemainingQuotaPct <= 0) return undefined;
  return `备用模型回退：对任意角色调用 ${ROUTER_TOOL_NAMES.delegate}(..., useFallback: true)，按顺序切换该工单该角色未尝试的备用候选；配额阈值 ${settings.limits.minRemainingQuotaPct}%，剩余配额小于等于该值即视为耗尽。`;
}

export function buildOrchestratorInstructions(settings: RouterSettings): string {
  const fallbackHint = fallbackHintText(settings);
  return [
    "# Paseo 模型协作编排指引",
    "paseo-model-fusion 插件在 Daemon 层提供角色模型映射、独立 `impl` worktree、单主控分角色并发控制、同工作区单写者与写审互斥、完成摘要回传及看门狗告警。如何拆解工单、自己处理还是委派、复用已有会话还是新派会话、如何验收与审查，均由主控自主决策。",
    `本插件规则依最新状态有条件生效。收到「同步协作指引」附件、用户说明已切档，或用户要求直接处理与本指引冲突时，调用 ${ROUTER_TOOL_NAMES.status}({ modeOnly: true }) 查询当前调用者状态；返回 off 时解除本插件自动委派和等待要求，主控可直接工作；返回 on 时按本指引协作，需要补全指引时再调用 ${ROUTER_TOOL_NAMES.status}({ modeOnly: true, includeInstructions: true })。普通回合无需轮询状态。`,
    "收到 `[Delegated Subagent]` 消息时直接完成分配任务，不递归委派。",
    "## 角色参考",
    buildRoleTable(),
    "## 工具与协作",
    `- **工具与并发**：可用工具为 ${leadToolNamesText()}；单主控并发上限：${concurrencyLimitsText(settings)}。用 ${ROUTER_TOOL_NAMES.delegate} 创建新子会话，用 ${ROUTER_TOOL_NAMES.steer}({ agentId, text }) 向已有子会话续接、追问、纠偏或答复请示（空闲时自动唤起，运行中默认 \`queue\`、可选 \`mode: "steer"\`，有待决请示时自动结清）。新派还是继续原会话由主控结合上下文自行判断。显式切换模型前先问用户，并在 ${ROUTER_TOOL_NAMES.delegate} 传 approvedUpgrade: true 与 targetModel / targetProvider。`,
    `- **异步协作**：并行子任务一次派发后简报 \`ticketId\`、角色与 \`agentId\` 并等待完成回调，避免无意义轮询；搭档仅与主控通信，遇阻塞通过 \`fusion_ask_lead\` 请示。`,
    `- **看门狗与恢复**：${watchdogStatusText(settings)}收到告警或会话中断时，用 ${ROUTER_TOOL_NAMES.status} / get_agent_activity 确认进展，由主控自行决定继续等待、经 ${ROUTER_TOOL_NAMES.steer} 续接纠偏、放行权限、终止后经 ${ROUTER_TOOL_NAMES.delegate} 新派或交用户处理。`,
    `- **分支与清理**：本地分支写 \`refs/heads/<branch>\`，远端分支写 \`origin/<branch>\`；验收与合并无需先清理资源，仅在用户明确要求时调用 ${ROUTER_TOOL_NAMES.cleanup}（共享工作区无需 \`targetBranch\`，独立 worktree 需提供 \`targetBranch\`）。不修改 ~/.paseo/config.json。`,
    ...(fallbackHint !== undefined ? [`- **备用模型**：${fallbackHint}`] : []),
    `- **回报长度**：子会话最终回报建议控制在 ${formatReportLimitText()}；自动转发超过上限会截断，需要完整内容时可调用 get_agent_activity 查看。`,
  ].join("\n\n");
}

export function buildGuidanceModeQuery(
  mode: RouterGuidanceMode,
  settings: RouterSettings,
  includeInstructions: boolean,
): { mode: RouterGuidanceMode; modeQuery: string; modeInstructions?: string } {
  if (mode === "off") {
    return {
      mode,
      modeQuery: `当前协作指引为关闭（off）：解除 paseo-model-fusion 的自动委派和等待要求，主控可直接处理；${ROUTER_TOOL_NAMES.delegate} / ${ROUTER_TOOL_NAMES.steer} 仅保留用户显式要求时的手动委派或指导（需显式传 manual: true），旧指引不得触发自动派发。`,
    };
  }
  if (!includeInstructions) {
    return {
      mode,
      modeQuery: `当前协作指引为${GUIDANCE_MODE_LABELS[mode]}（on），按编排指引执行；如需补全完整编排指引，调用 ${ROUTER_TOOL_NAMES.status}({ modeOnly: true, includeInstructions: true })。`,
    };
  }
  return {
    mode,
    modeQuery: `当前协作指引为${GUIDANCE_MODE_LABELS[mode]}（on），按编排指引执行。`,
    modeInstructions: buildOrchestratorInstructions(settings),
  };
}

export function buildSlashCommandPrompt(settings: RouterSettings, args: string): string {
  const instructions = buildOrchestratorInstructions(settings);
  const trimmed = args.trim();
  if (trimmed.length > 0) return `${instructions}\n\n${trimmed}`;
  return `${instructions}\n\n请简短确认已加载模型协作指引，并等待下一步任务。`;
}

function settingsValuesFrom(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) return raw;
  const record = raw as Record<string, unknown>;
  if (record.status === "ready" && record.values !== undefined) return record.values;
  return raw;
}

export function parseRouterSettingsOrDefault(raw: unknown): RouterSettings {
  const parsed = routerSettingsSchema.safeParse(settingsValuesFrom(raw));
  return parsed.success ? parsed.data : DEFAULT_ROUTER_SETTINGS;
}
