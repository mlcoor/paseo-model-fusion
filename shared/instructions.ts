import {
  ROUTER_ROLES,
  DEFAULT_ROUTER_SETTINGS,
  routerSettingsSchema,
  type RouterRole,
  type RouterSettings,
} from "./settings.ts";
import { isZhLocale, type AppLocale } from "./locale.ts";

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
export const DELEGATED_TAIL_EN =
  "[Delegated Subagent] Complete this task directly within the current session.";

export function delegatedTailText(locale: AppLocale): string {
  return isZhLocale(locale) ? DELEGATED_TAIL : DELEGATED_TAIL_EN;
}

export type RouterGuidanceMode = "off" | "on";

export const GUIDANCE_MODE_LABELS: Readonly<Record<RouterGuidanceMode, string>> = {
  off: "关闭",
  on: "开启",
};

const GUIDANCE_MODE_LABELS_EN: Readonly<Record<RouterGuidanceMode, string>> = {
  off: "Off",
  on: "On",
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
      "只读（工单已有 impl worktree 时检查该 worktree）；涉及工作区外非敏感路径时必须在提示词中写明范围；区分事实与推断，输出 `file:line` 证据与未决项",
  },
  plan: {
    label: "规划",
    shortHint: "方案设计类子会话",
    readonly: true,
    whenToUse: "架构、跨模块契约、生命周期、拆分或详细方案",
    promptPoints:
      "只读（工单已有 impl worktree 时基于该 worktree 规划）；高风险/并发任务输出结构化实施契约（基线、目标符号、状态转换与并发不变量、异常路径、验证矩阵与升级条件）",
  },
  impl: {
    label: "实现",
    shortHint: "写入/修复类子会话",
    readonly: false,
    whenToUse: "功能开发、问题修复或跨阶段实现",
    promptPoints:
      "在独立 worktree 内完成实现与验证；详细测试日志落盘，回报核心结论与变更",
  },
  review: {
    label: "审查",
    shortHint: "代码审查类子会话",
    readonly: true,
    whenToUse: "代码审查、架构风险或边界条件核查",
    promptPoints:
      "只读审查（工单有 impl worktree 时审查该 worktree，否则审查当前工作区）；同一个实现只做一次审查；FIX 按局部实现缺陷 / 契约理解偏差 / 设计级缺陷分类并报验证缺口",
  },
};

const ROLE_CATALOG_EN: Readonly<Record<RouterRole, RoleCatalogEntry>> = {
  research: {
    label: "Research",
    shortHint: "Read-only investigation subsession",
    readonly: true,
    whenToUse: "Missing facts, root cause, or heavy source/docs/log reading",
    promptPoints:
      "Read-only (inspects the ticket's impl worktree when present); must explicitly scope any non-sensitive paths outside the workspace in the prompt; separate facts from inferences, output `file:line` evidence and open questions",
  },
  plan: {
    label: "Plan",
    shortHint: "Architecture and design subsession",
    readonly: true,
    whenToUse: "Architecture, cross-module contracts, lifecycles, breakdown, or detailed design",
    promptPoints:
      "Read-only (plans against the ticket's impl worktree when present); for high-risk/concurrency work output a structured contract (baseline, target symbols, state transitions & concurrency invariants, edge paths, verification matrix, escalation triggers)",
  },
  impl: {
    label: "Impl",
    shortHint: "Implementation and fix subsession",
    readonly: false,
    whenToUse: "Feature development, bug fixes, or multi-stage implementation",
    promptPoints:
      "Implement and verify in an isolated worktree; write verbose test logs to disk and report key conclusions and changes",
  },
  review: {
    label: "Review",
    shortHint: "Code review subsession",
    readonly: true,
    whenToUse: "Code review, architectural risks, or edge-case verification",
    promptPoints:
      "Read-only review (inspect the ticket's impl worktree when present, otherwise the current workspace); review each implementation only once; classify FIX blockers into local_bug / contract_drift / design_flaw with verification gaps",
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

export function formatReportLimitText(locale: AppLocale = "zh-CN"): string {
  const maxChars = REPORT_LIMITS.maxChars.toLocaleString("en-US");
  if (isZhLocale(locale)) {
    return `${REPORT_LIMITS.minLines}–${REPORT_LIMITS.maxLines} 行且不超过 ${maxChars} 字`;
  }
  return `${REPORT_LIMITS.minLines}–${REPORT_LIMITS.maxLines} lines and at most ${maxChars} characters`;
}

function leadToolNamesText(locale: AppLocale): string {
  const sep = isZhLocale(locale) ? "、" : ", ";
  return [
    ROUTER_TOOL_NAMES.delegate,
    ROUTER_TOOL_NAMES.status,
    ROUTER_TOOL_NAMES.cleanup,
    ROUTER_TOOL_NAMES.steer,
  ]
    .map((name) => `\`${name}\``)
    .join(sep);
}

function buildRoleTable(locale: AppLocale): string {
  const catalog = isZhLocale(locale) ? ROLE_CATALOG : ROLE_CATALOG_EN;
  const rows = ROUTER_ROLES.map((role) => {
    const entry = catalog[role];
    if (isZhLocale(locale)) {
      const kind = entry.readonly ? "只读" : "可写";
      return `| \`${role}\`（${entry.label}，${kind}） | ${entry.whenToUse} | ${entry.promptPoints} |`;
    }
    const kind = entry.readonly ? "read-only" : "writable";
    return `| \`${role}\` (${entry.label}, ${kind}) | ${entry.whenToUse} | ${entry.promptPoints} |`;
  });
  const header = isZhLocale(locale)
    ? "| 角色 | 适用场景 | 提示词要点 |"
    : "| Role | Use Case | Prompt Requirements |";
  return [header, "| --- | --- | --- |", ...rows].join("\n");
}

function watchdogStatusText(settings: RouterSettings, locale: AppLocale): string {
  if (!settings.watchdog.enabled) {
    return isZhLocale(locale) ? "看门狗已关闭。" : "Watchdog is disabled.";
  }
  if (isZhLocale(locale)) {
    return `看门狗已启用，每 ${settings.watchdog.pollIntervalMinutes} 分钟巡检一次；静默超过 ${settings.watchdog.silenceTimeoutMinutes} 分钟、单轮超过 ${settings.watchdog.maxTurnMinutes} 分钟或连续失败 ${settings.watchdog.maxConsecutiveFailures} 次触发告警。`;
  }
  return `Watchdog is enabled, polling every ${settings.watchdog.pollIntervalMinutes} min; alerts trigger after ${settings.watchdog.silenceTimeoutMinutes} min of silence, ${settings.watchdog.maxTurnMinutes} min in a single turn, or ${settings.watchdog.maxConsecutiveFailures} consecutive failures.`;
}

function concurrencyLimitsText(settings: RouterSettings, locale: AppLocale): string {
  const byRole = settings.limits.maxConcurrentByRole;
  const sep = isZhLocale(locale) ? "、" : ", ";
  return [
    `research ${byRole.research}`,
    `plan ${byRole.plan}`,
    `impl ${byRole.impl}`,
    `review ${byRole.review}`,
  ].join(sep);
}

function fallbackHintText(settings: RouterSettings, locale: AppLocale): string | undefined {
  const hasFallback = ROUTER_ROLES.some((role) => settings.roleFallbacks[role].length > 0);
  if (!hasFallback && settings.limits.minRemainingQuotaPct <= 0) return undefined;
  if (isZhLocale(locale)) {
    return `调用 ${ROUTER_TOOL_NAMES.delegate}(..., useFallback: true) 按顺序切换该工单该角色未尝试的备用候选；配额阈值 ${settings.limits.minRemainingQuotaPct}%，剩余配额小于等于该值视为耗尽。`;
  }
  return `Call ${ROUTER_TOOL_NAMES.delegate}(..., useFallback: true) to advance through untried fallback candidates for the ticket and role; quota threshold is ${settings.limits.minRemainingQuotaPct}% (remaining quota <= threshold counts as exhausted).`;
}

export function buildOrchestratorInstructions(
  settings: RouterSettings,
  locale: AppLocale = "zh-CN",
): string {
  const fallbackHint = fallbackHintText(settings, locale);
  if (isZhLocale(locale)) {
    return [
      "# Paseo 模型协作编排指引",
      `paseo-model-fusion 用于通过 \`${ROUTER_TOOL_NAMES.delegate}\` 按角色将调研、规划、实现、审查任务拆给对应模型的子会话并行执行；Daemon 负责角色模型映射、独立 \`impl\` worktree、单主控分角色并发控制、同工作区单写者与写审互斥、完成摘要回传及看门狗告警。`,
      "## 规则",
      `- **状态同步**：收到「同步协作指引」附件或用户说明已切档时，必须先调用 ${ROUTER_TOOL_NAMES.status}({ modeOnly: true }) 核对状态；返回 off 时停止按本指引委派，返回 on 且缺少完整指引时必须调用 ${ROUTER_TOOL_NAMES.status}({ modeOnly: true, includeInstructions: true })。普通回合禁止轮询状态。`,
      `- **委派原则**：主控负责理解需求、拆分任务、协调依赖、技术裁决与最终验收；实质性调研、方案设计、功能开发、缺陷修复与独立审查默认必须通过 \`${ROUTER_TOOL_NAMES.delegate}\` 委派（单个完整任务可单票委派，无需人为拆碎）。仅已有信息即可回答的问题、少量只读核实、范围明确且低风险的局部修改可由主控直接完成；当对话从咨询转向实现，或执行中出现跨模块影响、关键假设验证、复杂调试与系统性测试时，必须重新判断并转为委派。`,
      `- **任务粒度与分批**：一票对应一个最终验收目标，一批对应一个可独立验证的变更闭环，单批目标 20–45 分钟。按风险分层推进：局部明确改动直接派 \`impl\`；涉及跨模块状态机、并发契约或多文件协议改造且尚无精确到符号级的实施方案时，先派只读 \`plan\` 定稿结构化实施契约，再派 \`impl\` 按图施工。预计超过 45 分钟、含多个独立验收点或跨越不同契约边界时事前拆批串行派发；紧密耦合的实现与单测合并同批，禁止按文件、函数或命令机械拆碎。独立 worktree 分支上每批验证通过后允许并鼓励即刻提交批次 commit，禁止以“最终验收前统一提交”为由跨多批累积未提交 diff。同一个实现只做一次审查：高风险或契约变更批次结束后可派发 \`review\`（\`reviewScope: "checkpoint"\`）仅审本批增量 diff（\`PASS\`/\`FIX\`/\`STOP\`），常规批次由主控直审放行，全票完成后执行终局 \`review\`（\`reviewScope: "full"\`）。\`review\` 报 \`FIX\` 时按类型分流：局部实现缺陷与契约理解偏差定点派 \`impl\` 修复；设计级缺陷（并发竞态、所有权/生命周期假设失效、同不变量连犯两轮或修 A 坏 B）回退 \`plan\` 基于工单 worktree 重新裁决，或经用户确认对核心并发函数升配模型、外围适配与单测仍交 \`impl\`。单批核心契约风险高时可为 \`impl\` 传入 \`checkpoint\`（≤400 字，单批最多 1 个），到点由 \`impl\` 调 \`${ROUTER_TOOL_NAMES.askLead}({ kind: "checkpoint" })\` 暂停交审。同阶段短澄清、小修与答复 \`[待裁决]\` / \`[检查点复核]\` 使用 \`${ROUTER_TOOL_NAMES.steer}\`；阶段完成、探索发散或上下文过长时，等旧写者退出后同票调用 \`${ROUTER_TOOL_NAMES.delegate}\` 重开新会话复用 worktree，并通过 \`handoff\`（≤1,500 字）与 \`acceptance\`（≤500 字）传递交接上下文。`,
      "- **子会话边界**：收到 `[Delegated Subagent]` 消息时必须直接完成分配任务，禁止递归委派。",
      `- **双向交互**：子会话之间不互通，仅与主控通信。发往已委派子会话的续接、追问、纠偏、跨任务上下文同步与请示答复，必须通过 \`${ROUTER_TOOL_NAMES.steer}\` 发送，禁止调用 \`send_agent_prompt\` 绕过。收到 \`[待裁决]\` 时必须通过 \`${ROUTER_TOOL_NAMES.steer}\` 答复（未结清前同票无法派发 \`review\`）；收到 \`[检查点复核]\` 时，可直接 \`${ROUTER_TOOL_NAMES.steer}\` 放行，或先派发只读 \`review\`（\`reviewScope: "checkpoint"\`）复核当前 worktree 后再用 \`${ROUTER_TOOL_NAMES.steer}\` 放行并结清检查点。`,
      `- **异步等待**：派发子任务后必须汇报 \`ticketId\`、角色与 \`agentId\` 并结束本轮，由完成回调、上行消息（\`[待裁决]\` / \`[搭档异议]\`）与看门狗推进；禁止循环轮询或 \`sleep\` 等待子会话完成，禁止在本会话内重复执行已委派范围的查改。`,
      `- **模型切换**：未经用户确认禁止显式切换模型；获确认后必须在 \`${ROUTER_TOOL_NAMES.delegate}\` 传 \`approvedUpgrade: true\` 与 \`targetModel\` / \`targetProvider\`。`,
      `- **告警核查**：收到看门狗告警或会话中断时，必须先调用 \`${ROUTER_TOOL_NAMES.status}\` 或 \`get_agent_activity\` 核实进展。`,
      `- **分支与清理**：\`baseBranch\` 本地分支必须写 \`refs/heads/<branch>\`，远端分支必须写 \`origin/<branch>\`。禁止未经用户明确要求调用 \`${ROUTER_TOOL_NAMES.cleanup}\`（共享工作区只归档本票会话，独立 worktree 归档后保留分支）。禁止修改 \`~/.paseo/config.json\`。`,
      "## 角色",
      buildRoleTable(locale),
      "## 工具与机制",
      `- **工具与并发**：主控工具为 ${leadToolNamesText(locale)}；单主控并发上限：${concurrencyLimitsText(settings, locale)}。\`${ROUTER_TOOL_NAMES.delegate}\` 创建新子会话（支持可选 \`handoff\`、\`acceptance\`、\`checkpoint\`、\`reviewScope\` 与 \`impl\` 复用同仓库 worktree 的 \`workspaceId\`）；\`${ROUTER_TOOL_NAMES.steer}({ agentId, text })\` 向已有子会话发送续接、追问、纠偏或答复待决请示（空闲时自动唤起，运行中默认 \`steer\` 立即插队、传 \`mode: "queue"\` 排队等待本轮结束，存在待决请示时自动结清）；\`${ROUTER_TOOL_NAMES.status}({ compact: true })\` 仅返回活跃运行、最近阶段与待决摘要。`,
      `- **看门狗**：${watchdogStatusText(settings, locale)}`,
      ...(fallbackHint !== undefined ? [`- **备用模型**：${fallbackHint}`] : []),
      `- **回报截断**：子会话终稿上限为 ${formatReportLimitText(locale)}；自动转发超过 ${REPORT_LIMITS.maxChars.toLocaleString("en-US")} 字会截断，完整内容通过 \`get_agent_activity\` 获取。`,
    ].join("\n\n");
  }

  return [
    "# Paseo Model Fusion Orchestration Guide",
    `paseo-model-fusion splits research, planning, implementation, and review work across role-mapped subsessions via \`${ROUTER_TOOL_NAMES.delegate}\`; the Daemon enforces role-to-model mapping, isolated \`impl\` worktrees, per-lead concurrency limits, single-writer and write-review exclusion per workspace, completion forwarding, and watchdog alerts.`,
    "## Rules",
    `- **Mode sync**: When receiving the "Sync Fusion guidance" attachment or a user notice of a mode switch, you must first call ${ROUTER_TOOL_NAMES.status}({ modeOnly: true }); stop delegating under this guide when it returns \`off\`, and call ${ROUTER_TOOL_NAMES.status}({ modeOnly: true, includeInstructions: true }) when it returns \`on\` without full instructions. Do not poll status in normal turns.`,
    `- **Delegation policy**: The lead owns requirements, task breakdown, dependency coordination, technical decisions, and final acceptance; substantive research, design, implementation, bug fixes, and independent review must be delegated via \`${ROUTER_TOOL_NAMES.delegate}\` by default (a single self-contained task may use one ticket without artificial splitting). The lead may directly handle questions answerable from existing context, brief read-only checks, and well-scoped low-risk edits; when a conversation shifts from discussion to implementation, or execution expands to cross-module impact, key hypothesis verification, complex debugging, or systematic testing, re-evaluate and switch to delegation.`,
    `- **Batch sizing & handoff**: One ticket maps to one final acceptance goal, and each batch covers one independently verifiable change loop targeting 20–45 min. Tier work by risk: send well-scoped local edits straight to \`impl\`; for cross-module state-machine, concurrency-contract, or multi-file protocol changes without a symbol-level design, dispatch a read-only \`plan\` first to settle a structured implementation contract and feed it to \`impl\`. Pre-split into sequential batches when work is expected to exceed 45 min, spans multiple independent acceptance points, or crosses distinct contract boundaries; keep tightly coupled code and unit tests in the same batch and never split mechanically by file, function, or command. On isolated worktree branches, allow and encourage a batch commit once each batch passes verification, and never forbid intermediate commits until final acceptance across multiple batches. Review each implementation only once: for high-risk or contract-changing batches, dispatch \`review\` with \`reviewScope: "checkpoint"\` to inspect only that batch's incremental diff (\`PASS\`/\`FIX\`/\`STOP\`), let the lead verify routine batches directly, and run a final \`review\` (\`reviewScope: "full"\`) once all batches finish. Route \`review\` \`FIX\` findings by class: send \`local_bug\` and \`contract_drift\` to targeted \`impl\` fixes; route \`design_flaw\` (concurrency race, broken ownership/lifecycle assumption, repeated invariant failure, or fixing A breaks B) back to \`plan\` on the ticket's worktree or request user-approved model upgrade for core concurrency functions while keeping peripheral wiring and tests on \`impl\`. For a single batch with high core-contract risk, pass \`checkpoint\` (<= 400 chars, at most one per batch) to \`impl\` so it pauses via \`${ROUTER_TOOL_NAMES.askLead}({ kind: "checkpoint" })\` for verification. Use \`${ROUTER_TOOL_NAMES.steer}\` for in-phase clarifications, short fixes, and \`[Decision Needed]\` / \`[Checkpoint Review]\` replies; when a phase finishes, exploration diverges, or context grows long, wait for the active writer to finish and start a fresh same-ticket session via \`${ROUTER_TOOL_NAMES.delegate}\` reusing the worktree with \`handoff\` (<= 1,500 chars) and \`acceptance\` (<= 500 chars).`,
    "- **Subsession boundary**: When receiving `[Delegated Subagent]`, you must complete the assigned task directly; never delegate recursively.",
    `- **Bidirectional collaboration**: Subsessions cannot contact each other and communicate only with their lead. All follow-ups, clarifications, steering, cross-task context sync, and decision replies to delegated subsessions must go through \`${ROUTER_TOOL_NAMES.steer}\`; never bypass it with \`send_agent_prompt\`. When receiving \`[Decision Needed]\` / \`[待裁决]\`, you must reply via \`${ROUTER_TOOL_NAMES.steer}\` (the ticket cannot start \`review\` until resolved); when receiving \`[Checkpoint Review]\` / \`[检查点复核]\`, steer directly to proceed or dispatch a read-only \`review\` (\`reviewScope: "checkpoint"\`) on the paused worktree before steering to clear the checkpoint.`,
    "- **Async waiting**: After dispatching subsessions, report `ticketId`, role, and `agentId` and end the turn; completion callbacks, upward messages (`[Decision Needed]` / `[Partner Objection]`), and the watchdog drive progress. Never poll in a loop or `sleep` waiting for completion, and never duplicate work already delegated in the lead session.",
    `- **Model upgrade**: Never switch models explicitly without user approval; once approved, you must pass \`approvedUpgrade: true\` with \`targetModel\` / \`targetProvider\` to \`${ROUTER_TOOL_NAMES.delegate}\`.`,
    `- **Alert inspection**: On watchdog alerts or session interruptions, you must first inspect progress with \`${ROUTER_TOOL_NAMES.status}\` or \`get_agent_activity\`.`,
    `- **Branches & cleanup**: \`baseBranch\` must use \`refs/heads/<branch>\` for local branches and \`origin/<branch>\` for remote branches. Never call \`${ROUTER_TOOL_NAMES.cleanup}\` unless explicitly requested by the user (shared workspaces archive only ticket sessions; isolated worktrees archive the worktree and retain the branch). Never modify \`~/.paseo/config.json\`.`,
    "## Roles",
    buildRoleTable(locale),
    "## Tools & Mechanics",
    `- **Tools & concurrency**: Lead tools are ${leadToolNamesText(locale)}; per-lead concurrency limits: ${concurrencyLimitsText(settings, locale)}. \`${ROUTER_TOOL_NAMES.delegate}\` creates a new subsession (with optional \`handoff\`, \`acceptance\`, \`checkpoint\`, \`reviewScope\`, and \`workspaceId\` for reusing an existing same-repo worktree in \`impl\`); \`${ROUTER_TOOL_NAMES.steer}({ agentId, text })\` sends follow-ups, clarifications, steering, or decision replies to an existing subsession (wakes idle sessions automatically; defaults to \`steer\` to inject into a running turn, passes \`mode: "queue"\` to wait until the turn ends, and resolves open decisions automatically); \`${ROUTER_TOOL_NAMES.status}({ compact: true })\` returns only active runs, latest phase summaries, and open decisions.`,
    `- **Watchdog**: ${watchdogStatusText(settings, locale)}`,
    ...(fallbackHint !== undefined ? [`- **Fallback**: ${fallbackHint}`] : []),
    `- **Report truncation**: Subsession final reports are capped at ${formatReportLimitText(locale)}; auto-forwarded summaries truncate at ${REPORT_LIMITS.maxChars.toLocaleString("en-US")} characters; read the full output via \`get_agent_activity\`.`,
  ].join("\n\n");
}

export function buildGuidanceModeQuery(
  mode: RouterGuidanceMode,
  settings: RouterSettings,
  includeInstructions: boolean,
  locale: AppLocale = "zh-CN",
): { mode: RouterGuidanceMode; modeQuery: string; modeInstructions?: string } {
  if (mode === "off") {
    return {
      mode,
      modeQuery: isZhLocale(locale)
        ? `当前协作指引为关闭（off）：停止按本插件指引委派与等待；禁止自动派发；仅在用户显式要求时调用 ${ROUTER_TOOL_NAMES.delegate} / ${ROUTER_TOOL_NAMES.steer}，且必须传 manual: true。`
        : `Guidance mode is Off (off): stop delegating and waiting under this plugin; never auto-dispatch; call ${ROUTER_TOOL_NAMES.delegate} / ${ROUTER_TOOL_NAMES.steer} only when explicitly requested by the user with manual: true.`,
    };
  }
  const label = isZhLocale(locale) ? GUIDANCE_MODE_LABELS[mode] : GUIDANCE_MODE_LABELS_EN[mode];
  if (!includeInstructions) {
    return {
      mode,
      modeQuery: isZhLocale(locale)
        ? `当前协作指引为${label}（on），按编排指引执行；缺少完整编排指引时必须调用 ${ROUTER_TOOL_NAMES.status}({ modeOnly: true, includeInstructions: true })。`
        : `Guidance mode is ${label} (on). Follow the orchestration guide; call ${ROUTER_TOOL_NAMES.status}({ modeOnly: true, includeInstructions: true }) if full instructions are missing.`,
    };
  }
  return {
    mode,
    modeQuery: isZhLocale(locale)
      ? `当前协作指引为${label}（on），按编排指引执行。`
      : `Guidance mode is ${label} (on). Follow the orchestration guide.`,
    modeInstructions: buildOrchestratorInstructions(settings, locale),
  };
}

export function buildSlashCommandPrompt(
  settings: RouterSettings,
  args: string,
  locale: AppLocale = "zh-CN",
): string {
  const instructions = buildOrchestratorInstructions(settings, locale);
  const trimmed = args.trim();
  if (trimmed.length > 0) return `${instructions}\n\n${trimmed}`;
  const ack = isZhLocale(locale)
    ? "请简短确认已加载模型协作指引，并等待下一步任务。"
    : "Briefly confirm that the Model Fusion orchestration guide is loaded and wait for the next task.";
  return `${instructions}\n\n${ack}`;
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
