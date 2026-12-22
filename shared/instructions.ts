import {
  ROUTER_ROLES,
  DEFAULT_ROUTER_SETTINGS,
  routerSettingsSchema,
  resolveCollaborationMode,
  type RouterCollaborationMode,
  type RouterRole,
  type RouterSettings,
} from "./settings.ts";

export const ROUTER_TOOL_NAMES = {
  delegate: "route_delegate",
  resume: "route_resume",
  status: "route_status",
  cleanup: "route_cleanup",
} as const;

export const ROUTER_LABELS = {
  delegated: "paseo-model-router.delegated",
  ticket: "paseo-model-router.ticket",
  role: "paseo-model-router.role",
  instructions: "paseo-model-router.instructions",
  collaborationMode: "paseo-model-router.collaborationMode",
} as const;

export const ROUTER_SLASH_COMMAND_NAME = "paseo-model-routing";

export const REPORT_LIMITS = { minLines: 20, maxLines: 30, maxChars: 3500 } as const;

export const DELEGATED_TAIL = "[Delegated Subagent] 在当前会话内直接完成本任务。";

export const COLLABORATION_MODE_LABELS: Readonly<Record<RouterCollaborationMode, string>> = {
  fusion: "Fusion 协作",
  classic: "Classic 路由",
};

export type RouterGuidanceMode = "off" | RouterCollaborationMode;

export const GUIDANCE_MODE_LABELS: Readonly<Record<RouterGuidanceMode, string>> = {
  off: "关闭",
  classic: COLLABORATION_MODE_LABELS.classic,
  fusion: COLLABORATION_MODE_LABELS.fusion,
};

export function resolveCollaborationModeFromMetadata(
  defaultMode: RouterCollaborationMode,
  metadata: Readonly<Record<string, unknown>>,
): RouterCollaborationMode {
  return resolveCollaborationMode(defaultMode, metadata[ROUTER_LABELS.collaborationMode]);
}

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
    whenToUse: "目标明确、方案已定、审查后修复或跨阶段实现",
    promptPoints:
      "独立 worktree 内实现并完成构建/测试（详细日志落盘、独立只读查找尽量合并）；同根因连修两次失败即停",
  },
  review: {
    label: "审查",
    shortHint: "代码审查类子会话",
    readonly: true,
    whenToUse: "独立审查、公开 API、跨三模块重构、并发或数据完整性改动",
    promptPoints:
      "每次通过新会话只读审查（工单有 impl worktree 时审查该 worktree，否则审查当前工作区）；忽略本地计划及自动注入计划；报问题位置、影响与验证缺口",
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

function toolNamesText(): string {
  return Object.values(ROUTER_TOOL_NAMES)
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
  const truncationRecovery =
    fallbackHint !== undefined
      ? `直接用 ${ROUTER_TOOL_NAMES.delegate} 在原工单新派干净子会话（或附加 \`useFallback: true\` 切备用）承接并收窄本阶段范围`
      : `直接用 ${ROUTER_TOOL_NAMES.delegate} 在原工单新派干净子会话承接并收窄本阶段范围`;
  return [
    "# Paseo 模型路由编排指引",
    "确定性规则（角色→模型映射与 full-access、后台 worktree 与前后台双可见、单主控分角色并发上限、单写者与写审互斥、审查轮数上限、安全边界与 `[Delegated Subagent]` 尾注、完成摘要转发及看门狗告警）由 paseo-model-router 插件在 Daemon 层强制执行并维护配置；本指引约定主控的判断与行为。",
    `本插件规则依最新模式有条件生效。收到「同步路由指引」附件、用户说明已切档，或用户要求直接处理与本指引冲突时，调用 ${ROUTER_TOOL_NAMES.status}({ modeOnly: true }) 查询当前调用者模式；返回 off 时解除本插件自动委派和等待要求，禁止据旧规则拒绝主控直接工作；返回 classic/fusion 时按模式执行，需要补全编排指引时再调用 ${ROUTER_TOOL_NAMES.status}({ modeOnly: true, includeInstructions: true })。普通回合不轮询模式。`,
    "收到 `[Delegated Subagent]` 消息时只执行分配任务，不递归委派；扩范围或改契约前交主控裁决。",
    "## 角色与边界",
    "主控定目标、做取舍、拆 `ticketId`、派发并验收。已有信息可答、单文件微调或无需完整构建测试的小改动由主控直接完成，其余按职责委派。单会话只承担一种角色，写入与审查隔离。",
    buildRoleTable(),
    "## 委派、等待与异常处置",
    `- **工具调用**：统一使用 ${toolNamesText()}。单主控并发上限：${concurrencyLimitsText(settings)}。单个实现 worktree 常规只审一轮，审查上限 ${settings.limits.maxReviewRounds} 轮。默认优先用 ${ROUTER_TOOL_NAMES.delegate} 创建全新子会话（包含每次独立 \`review\`、审查后新派 \`impl\` 修复、跨阶段实现与故障重派，以控制上下文开销并避免视角锚定）；仅当后续问题与某个已有 \`research\` / \`plan\` / \`impl\` 会话当前研究内容紧密相关或需回复待确认问题时，才用 ${ROUTER_TOOL_NAMES.resume}({ agentId, prompt }) 续聊（\`review\` 禁止续聊）。升级更高成本模型前先问用户，并在 ${ROUTER_TOOL_NAMES.delegate} 显式传 approvedUpgrade: true 与 targetModel / targetProvider。遵守用户授权边界，不修改 ~/.paseo/config.json。`,
    `- **异步等待**：本轮可并行子任务一次派发后简报 ticketId、角色与 agentId 并立即结束本轮回复等待回调；同批仅回部分时简短确认并继续停轮等待剩余；不轮询 get_agent_status / get_agent_activity（仅用于恢复、用户追问或回报带 [已截断]/truncated 标记时取全量），也不在本会话重复查改已委派范围。`,
    `- **看门狗告警处置**：${watchdogStatusText(settings)}收到告警时先调 get_agent_activity 查看最近进展——正常推进则继续等待；卡在权限则经 list_pending_permissions 按授权放行；重复试错或偏离范围则发 send_agent_prompt 纠偏一次；僵死或连续报错则调 cancel_agent（无响应再 kill_agent）后通过 ${ROUTER_TOOL_NAMES.delegate} 新派干净子会话接手；重派后再次失败即挂起工单交用户裁决。`,
    `- **验收与批次**：收到结果后按风险抽核关键 diff 与验收输出；审查发现问题时用 ${ROUTER_TOOL_NAMES.delegate} 在原工单 worktree 新派 \`impl\` 修复；首审通过即验收。普通修复由主控核验 diff 和测试后验收，禁止例行复审。仅在仍有阻断风险（blocking_risk）、范围实质变化（scope_changed）、上轮未得出有效结论（incomplete）或用户明确要求（user_requested）时，才可在轮数上限内传 reReviewReason 并在 prompt 中写明复审范围。达到上限仍有阻断则停止并交用户裁决。超过 5 张票的大型 spec 按批推进，每收齐 4–5 张票落盘协调计划后开启新主控会话承接下一批。`,
    "- **baseBranch**：本地分支写 `refs/heads/<branch>`，远端分支写 `origin/<branch>`；依赖环境的验证待 `paseo.json` setup 完成后运行。",
    `- **安全回收**：每批验收完成后、最终回复前逐票调用 ${ROUTER_TOOL_NAMES.cleanup} 安全回收并核对结果。共享工作区仅归档本票子会话，独立工作区须先合入目标分支。交付清单列出回收结果和遗留原因；若因未跟踪的 \`.planning/<PLAN_ID>/\`、目录仍在或 \`git branch -d\` 被拒而中止，不要强制删除，确认后清理或直接报告。`,
    ...(fallbackHint !== undefined ? [`- **备用模型**：${fallbackHint}`] : []),
    "## 计划与恢复",
    "- **独立计划**：跨会话持久化遵循 `/skill:planning-with-files-zh`；主控以主项目为 `PWF_PLAN_ROOT`，`impl` 以 worktree 根目录为 `PWF_PLAN_ROOT`，各自独立绑定 `PLAN_ID`；主控在 `progress.md` 记录委派标识、状态与验收摘要，日常回报省略计划路径与过程日志。",
    `- **中断恢复与接手**：先用 ${ROUTER_TOOL_NAMES.status} 查清托管状态；仍在执行则继续等待，已退出或需新阶段推进时直接用 ${ROUTER_TOOL_NAMES.delegate} 新派子会话接手（仅紧耦合追问才用 ${ROUTER_TOOL_NAMES.resume}({ agentId, prompt })）。若子会话因输出截断（\`max_output_tokens\`）失败，禁止对原会话续聊，${truncationRecovery}。由接手者结合 \`git status\`、\`git diff\` 与候选计划核对剩余工作。`,
    `- **回报长度**：子会话最终回报控制在 ${formatReportLimitText()}，不贴大段源码或日志。`,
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
      modeQuery: `当前路由指引为关闭（off）：解除 paseo-model-router 的自动委派和等待要求，主控可直接处理；${ROUTER_TOOL_NAMES.delegate} / ${ROUTER_TOOL_NAMES.resume} 仅保留用户显式要求时的手动路由（需显式传 manual: true），旧指引不得触发自动派发。`,
    };
  }
  if (!includeInstructions) {
    return {
      mode,
      modeQuery: `当前路由指引为${GUIDANCE_MODE_LABELS[mode]}，按模式执行编排指引；如需补全完整编排指引，调用 ${ROUTER_TOOL_NAMES.status}({ modeOnly: true, includeInstructions: true })。`,
    };
  }
  return {
    mode,
    modeQuery: `当前路由指引为${GUIDANCE_MODE_LABELS[mode]}，按模式执行编排指引。`,
    modeInstructions: buildOrchestratorInstructions(settings),
  };
}

export function buildSlashCommandPrompt(settings: RouterSettings, args: string): string {
  const instructions = buildOrchestratorInstructions(settings);
  const trimmed = args.trim();
  if (trimmed.length > 0) return `${instructions}\n\n${trimmed}`;
  return `${instructions}\n\n请简短确认已加载模型路由指引，并等待下一步任务。`;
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
