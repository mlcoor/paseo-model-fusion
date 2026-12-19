import {
  ROUTER_ROLES,
  DEFAULT_ROUTER_SETTINGS,
  routerSettingsSchema,
  type InstructionMode,
  type RouterRole,
  type RouterSettings,
} from "./settings.ts";

export const ROUTER_TOOL_NAMES = {
  delegate: "route_delegate",
  review: "route_review",
  resume: "route_resume",
  status: "route_status",
  cleanup: "route_cleanup",
} as const;

export const ROUTER_LABELS = {
  delegated: "paseo-model-router.delegated",
  ticket: "paseo-model-router.ticket",
  role: "paseo-model-router.role",
  fullGuide: "paseo-model-router.full-guide",
} as const;

export const ROUTER_SLASH_COMMAND_NAME = "paseo-model-routing";

export const REPORT_LIMITS = { minLines: 20, maxLines: 30, maxChars: 3500 } as const;

export const DELEGATED_TAIL = "[Delegated Subagent] 在当前会话内直接完成本任务。";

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
    whenToUse: "目标明确、方案已定或可沿用现有模式",
    promptPoints:
      "独立 worktree 内实现并完成构建/测试（详细日志落盘、独立只读查找尽量合并）；同根因连修两次失败即停",
  },
  review: {
    label: "审查",
    shortHint: "代码审查类子会话",
    readonly: true,
    whenToUse: "独立审查、公开 API、跨三模块重构、并发或数据完整性改动",
    promptPoints:
      "在对应 impl worktree 只读审查；忽略本地计划及自动注入计划；报问题位置、影响与验证缺口",
  },
};

export function resolveEffectiveInstructionMode(
  defaultMode: InstructionMode,
  metadataOverride: unknown,
): InstructionMode {
  if (metadataOverride === true) return "full";
  if (metadataOverride === false) return "off";
  return defaultMode;
}

export function formatInstructionModePillLabel(mode: InstructionMode): string {
  switch (mode) {
    case "full":
      return "路由指引：完整";
    case "compact":
      return "路由指引：精简";
    case "off":
      return "路由指引：关";
  }
}

export function formatInstructionModeName(mode: InstructionMode): string {
  switch (mode) {
    case "full":
      return "完整";
    case "compact":
      return "精简";
    case "off":
      return "关闭";
  }
}

export function toggleFullGuideOverride(
  defaultMode: InstructionMode,
  metadataOverride: unknown,
): boolean | null {
  const effective = resolveEffectiveInstructionMode(defaultMode, metadataOverride);
  if (effective === "full") {
    return defaultMode === "full" ? false : null;
  }
  return true;
}

export function formatReportLimitText(): string {
  return `${REPORT_LIMITS.minLines}–${REPORT_LIMITS.maxLines} 行且不超过 ${REPORT_LIMITS.maxChars.toLocaleString("en-US")} 字`;
}

function toolNamesText(): string {
  return Object.values(ROUTER_TOOL_NAMES)
    .map((name) => `\`${name}\``)
    .join("、");
}

function roleListText(): string {
  return ROUTER_ROLES.map((role) => `${ROLE_CATALOG[role].label}(${role})`).join("、");
}

export function buildCompactOrchestratorInstructions(settings: RouterSettings): string {
  const lines = [
    `模型路由（paseo-model-router）已启用，本会话挂载 ${toolNamesText()}。`,
    "收到 `[Delegated Subagent]` 消息时只执行分配任务，不递归委派。",
    `主控定目标、做取舍、拆 ticketId 并验收；已有信息可答或单文件微调直接完成，其余按 ${roleListText()} 委派。`,
    `派发后立即结束本轮等待回调；同批仅部分返回时继续停轮等待，不轮询（仅恢复、追问或回报截断时查 ${ROUTER_TOOL_NAMES.status} 或 get_agent_activity）。`,
    "收到看门狗告警时先查 get_agent_activity 确认进展，再决定继续等待、纠偏、cancel_agent 重建或挂起工单。",
    `单主控写入与审查并发上限 ${settings.limits.maxConcurrentWriteReview}、调研并发上限 ${settings.limits.maxConcurrentResearch}，复审上限 ${settings.limits.maxReviewRounds} 轮。`,
    `升级更高成本模型前先询问用户，并在 ${ROUTER_TOOL_NAMES.resume} 显式传 approvedUpgrade: true。`,
    `中断恢复先查 ${ROUTER_TOOL_NAMES.status}，再决定续办或按原 Profile 重建；research/plan/impl 用 ${ROUTER_TOOL_NAMES.resume}(..., recreate: true)，review 用 ${ROUTER_TOOL_NAMES.review}(..., recreate: true)。`,
    "遵守用户授权边界，不修改 ~/.paseo/config.json。",
    `子会话回报控制在 ${formatReportLimitText()}；需完整编排规范时可执行 /${ROUTER_SLASH_COMMAND_NAME}。`,
  ];
  return lines.join("\n");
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

function fallbackHintText(settings: RouterSettings): string | undefined {
  const hasFallback = ROUTER_ROLES.some((role) => settings.roleFallbacks[role].length > 0);
  if (!hasFallback && settings.limits.minRemainingQuotaPct <= 0) return undefined;
  return `备用模型回退：research / plan / impl 用 ${ROUTER_TOOL_NAMES.resume}(..., recreate: true, useFallback: true)，review 用 ${ROUTER_TOOL_NAMES.review}(..., recreate: true, useFallback: true)，按顺序切换未尝试的备用候选；配额阈值 ${settings.limits.minRemainingQuotaPct}%，剩余配额小于等于该值即视为耗尽。`;
}

export function buildFullOrchestratorInstructions(settings: RouterSettings): string {
  const fallbackHint = fallbackHintText(settings);
  return [
    "# Paseo 模型路由完整编排指引",
    "确定性规则（角色→模型映射与 full-access、后台 worktree 与前后台双可见、并发上限、串行写/审互斥、复审轮数、同 Profile 重建、安全边界与 `[Delegated Subagent]` 尾注、完成摘要转发及看门狗告警）由 paseo-model-router 插件在 Daemon 层强制执行并维护配置；本指引约定主控的判断与行为。",
    "收到 `[Delegated Subagent]` 消息时只执行分配任务，不递归委派；扩范围或改契约前交主控裁决。",
    "## 角色与边界",
    "主控定目标、做取舍、拆 `ticketId`、派发并验收。已有信息可答、单文件微调或无需完整构建测试的小改动由主控直接完成，其余按职责委派。单会话只承担一种角色，写入与审查隔离。",
    buildRoleTable(),
    "## 委派、等待与异常处置",
    `- **工具调用**：统一使用 ${toolNamesText()}。单主控写入与审查并发上限 ${settings.limits.maxConcurrentWriteReview}，调研并发上限 ${settings.limits.maxConcurrentResearch}，复审上限 ${settings.limits.maxReviewRounds} 轮。升级更高成本模型前先问用户，并在 ${ROUTER_TOOL_NAMES.resume} 显式传 approvedUpgrade: true。`,
    `- **异步等待**：本轮可并行子任务一次派发后简报 ticketId、角色与 agentId 并立即结束本轮回复等待回调；同批仅回部分时简短确认并继续停轮等待剩余；不轮询 get_agent_status / get_agent_activity（仅用于恢复、用户追问或回报带 [已截断]/truncated 标记时取全量），也不在本会话重复查改已委派范围。`,
    `- **看门狗告警处置**：${watchdogStatusText(settings)}收到告警时先调 get_agent_activity 查看最近进展——正常推进则继续等待；卡在权限则经 list_pending_permissions 按授权放行；重复试错或偏离范围则发 send_agent_prompt 纠偏一次；僵死或连续报错则调 cancel_agent（无响应再 kill_agent）并按原 Profile 重建：research / plan / impl 用 ${ROUTER_TOOL_NAMES.resume}(..., recreate: true)，review 用 ${ROUTER_TOOL_NAMES.review}(..., recreate: true)；重建后再次失败即挂起工单交用户裁决。`,
    `- **验收与批次**：收到结果后按风险抽核关键 diff 与验收输出；复审第 ${settings.limits.maxReviewRounds} 轮仍有阻断即停并挂起该工单，转推其他无依赖工单后汇总交用户裁决。超过 5 张票的大型 spec 按批推进，每收齐 4–5 张票落盘协调计划后开启新主控会话承接下一批。`,
    "- **baseBranch**：本地分支写 `refs/heads/<branch>`，远端分支写 `origin/<branch>`；依赖环境的验证待 `paseo.json` setup 完成后运行。",
    `- **安全回收**：确认真正交付完成后调用 ${ROUTER_TOOL_NAMES.cleanup} 安全回收；若因未跟踪的 \`.planning/<PLAN_ID>/\`、目录仍在或 \`git branch -d\` 被拒而中止，不要强制删除，确认后清理或直接报告。`,
    ...(fallbackHint !== undefined ? [`- **备用模型**：${fallbackHint}`] : []),
    "## 计划与恢复",
    "- **独立计划**：跨会话持久化遵循 `/skill:planning-with-files-zh`；主控以主项目为 `PWF_PLAN_ROOT`，`impl` 以 worktree 根目录为 `PWF_PLAN_ROOT`，各自独立绑定 `PLAN_ID`；主控在 `progress.md` 记录委派标识、状态与验收摘要，日常回报省略计划路径与过程日志。",
    `- **中断恢复与接手**：先用 ${ROUTER_TOOL_NAMES.status} 查清托管状态；仍在执行则继续等待，已退出或不可续用则续办或按原 Profile 重建：research / plan / impl 用 ${ROUTER_TOOL_NAMES.resume}(..., recreate: true)，review 用 ${ROUTER_TOOL_NAMES.review}(..., recreate: true)。由接手者结合 \`git status\`、\`git diff\` 与候选计划核对剩余工作。`,
    `- **回报长度**：子会话最终回报控制在 ${formatReportLimitText()}，不贴大段源码或日志。`,
  ].join("\n\n");
}

export function buildSlashCommandPrompt(settings: RouterSettings, args: string): string {
  const full = buildFullOrchestratorInstructions(settings);
  const trimmed = args.trim();
  if (trimmed.length > 0) return `${full}\n\n${trimmed}`;
  return `${full}\n\n请简短确认已加载模型路由指引，并等待下一步任务。`;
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
