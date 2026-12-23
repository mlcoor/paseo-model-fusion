# Model Fusion

Model Fusion lets a single orchestrator agent in Paseo delegate research, planning, implementation, and code review across separate providers and models, coordinate with delegated sidekicks through structured Fusion collaboration tools, inspect live ticket progress in the Explorer sidebar, and enforce per-role concurrency, workspace isolation, fallback, watchdog supervision, and safe cleanup in the daemon.

## How it works

When an interactive non-delegated session opens, the plugin mounts five lead tools (`fusion_delegate`, `fusion_resume`, `fusion_status`, `fusion_cleanup`, and `fusion_steer`). When collaboration guidance is enabled and the provider supports `appendSystemPrompt`, the plugin appends orchestration instructions generated from the current host settings.

Delegation follows a fresh-session-first workflow across four roles:

- `research` and `plan` run read-only in the caller's workspace.
- `impl` branches off into a dedicated background Git worktree (subsequent fixes reuse the ticket's worktree in a fresh session).
- `review` runs read-only inside the ticket's implementation worktree, or falls back to the caller's workspace when no implementation worktree exists.

`fusion_delegate` creates every new subagent session across all four roles, including initial work, each independent review, post-review fixes, fallback switching, and approved model upgrades. `fusion_resume` sends a tightly coupled follow-up prompt to an existing non-review session identified by `agentId`. `fusion_steer` lets the owning lead guide an active or idle non-review sidekick or reply to a pending question. Delegated sessions receive `fusion_report` to submit structured results or objections, and non-review delegates also receive `fusion_ask_lead` to escalate blocking decisions.

Dispatch and resume calls persist ticket and active-run state and return immediately without blocking on model execution. When a delegated turn finishes, cancels, or fails, the plugin updates state and queues a summary of the latest turn back to the parent orchestrator.

A daemon watchdog reconciles active runs on startup and polls on a fixed interval to detect silence timeouts, turn-duration limits, and consecutive failures, sending alerts to the parent orchestrator with per-alert cooldowns. When multiple profiles are configured for a role, the plugin checks cached provider readiness and usage snapshots and falls back to the next candidate when a provider is disabled, unready, at or below the quota threshold, or returns an explicit quota or availability error during agent creation.

Merging does not trigger cleanup. In the history section, a single trash icon runs safe cleanup first; when skipped due to a dirty worktree or an unmerged branch, a secondary confirmation dialog allows explicitly force-cleaning that single ticket (discarding worktree changes and force-deleting the branch, while still blocking main repository roots, base branches, and active or permission-waiting sessions). Batch cleanup requires confirmation and always stays in safe mode, skipping failed, suspended, dirty, or unmerged tickets. Pending resources can be retried after reopening the panel. The lead calls `fusion_cleanup` only on explicit request, always in safe mode: it verifies there are no active runs or busy agents in the ticket workspace, confirms the branch is merged into the target branch and the worktree is clean, archives the workspace, and deletes the merged branch with `git branch -d`. For shared-workspace tickets without an implementation worktree, `fusion_cleanup` archives only the idle sessions belonging to that ticket. Client UI surfaces support both English (`en`) and Simplified Chinese (`zh-CN`), following Paseo's app language.

## Setup

### Requirements

- Paseo `>= 0.21.6` with plugins enabled on the host.
- Git available on `PATH` for implementation worktrees and cleanup checks.
- At least one configured Agent Provider on the Paseo host (tested with Antigravity, Codex, and Pi).
- Supported on operating systems supported by Paseo with Git installed.

### Initial configuration

1. Open **Settings > Plugins > Model Fusion**.
2. Replace the built-in placeholder profiles for `research`, `plan`, `impl`, and `review` with providers, models, permission modes, and thinking options available on the host.
3. Optionally configure ordered fallback models, quota fallback threshold, per-role concurrency limits, worktree review-round limits, and watchdog intervals.

No separate accounts or API keys are required beyond the providers already configured in Paseo.

### Controlling collaboration guidance

- **Default injection**: Enabled by default (`autoInstructions: true`) for new interactive sessions whose provider supports `appendSystemPrompt`.
- **Composer toggle** switches between On (highlighted, default) and Off. Drafts and new workspaces use the selection from the first message. In existing sessions, delegation and resume tools check the saved state on each call. A removable reminder on the next message prompts the agent to check the state via `fusion_status({ modeOnly: true })`. Switching states sends no message and leaves running tasks alone.
- **Slash command**: `/paseo-model-fusion [task]` immediately injects the current collaboration instructions into an existing attachment-free session and queues the optional task prompt.

## Capabilities, settings, data, permissions, and limits

### Capabilities

- **Agent tools**: `fusion_delegate`, `fusion_resume`, `fusion_status`, `fusion_cleanup`, and `fusion_steer` for leads; `fusion_report` for delegates; `fusion_ask_lead` for non-review delegates.
- **Server hooks**: `agent.open.before`, `agent.turn.before`, `agent.turn.after`, `agent.close.after`, `agent.archive.after`.
- **Client UI**: Host settings screen (`Settings > Plugins > Model Fusion`), composer toggle (`Model Fusion` / `Fusion 协作`), `/paseo-model-fusion` slash command, and a workspace Explorer sidebar panel (`Model Fusion` / `Fusion 协作`) toggled from a composer pill or Command Center item, localized in English (`en`) and Simplified Chinese (`zh-CN`).

### Host settings

- `autoInstructions` (default `true`): Automatically append collaboration instructions on interactive session open.
- `roles` (`research`, `plan`, `impl`, `review`): Primary provider, model, optional `modeId`, optional `thinkingOptionId`, and optional provider `features`.
- `roleFallbacks`: Ordered fallback profiles per role (default empty).
- `limits`: `maxConcurrentByRole` (`research: 6`, `plan: 3`, `impl: 5`, `review: 5`), `maxReviewRounds` (`2`), `minRemainingQuotaPct` (`0`).
- `watchdog`: `enabled` (`true`), `pollIntervalMinutes` (`2`), `silenceTimeoutMinutes` (`20`), `maxTurnMinutes` (`120`), `maxConsecutiveFailures` (`3`), `alertCooldownMinutes` (`30`), `forwardCompletion` (`true`).

### Data access and storage

- Persists ticket records, active-run state, and collaboration event bindings locally at `~/.paseo/plugin-data/paseo-model-fusion/state.json` and `fusion-state.json` with atomic writes and strict v1 schema validation. Corrupted state files fail explicitly instead of silently resetting.
- Does not modify `~/.paseo/config.json`.
- Reads Paseo provider snapshots, usage reports (cached in memory for 30 seconds), workspace and agent status, and delegated agent timelines to evaluate fallback eligibility, reconcile state, render the Explorer sidebar, and forward completion summaries.
- Runs local Git commands against ticket worktrees during `fusion_cleanup`.
- Sends prompts and forwarded notices only through the Paseo host and its configured Agent Providers; makes no direct outbound network requests of its own.

### Permissions and limits

- Lead tools are mounted only on interactive non-delegated sessions. Delegated subagents cannot recursively delegate or message sibling subagents.
- Concurrency limits apply per orchestrator (`parentAgentId`) and per role independently.
- Single-writer and writer/reviewer mutual exclusion apply globally per ticket and workspace against active runs; a single implementation worktree permits one active review at a time.
- `fusion_resume` is forbidden for `review` sessions and for sessions whose latest turn failed due to output truncation (`max_output_tokens`); start a fresh session via `fusion_delegate` instead.
- For tickets with a dedicated implementation worktree, reaching `maxReviewRounds` suspends the ticket until manual intervention (only `fusion_cleanup` remains permitted).
- Switching model or provider via `fusion_delegate` requires `approvedUpgrade: true` with `targetModel` or `targetProvider`, except when stepping through configured `roleFallbacks` with `useFallback: true`.
- Forwarded turn summaries are truncated at 3,500 characters.
- `/paseo-model-fusion` is available only in existing sessions without attachments; use the composer toggle for drafts, new workspaces, and sessions with attachments.
- `fusion_cleanup` aborts without force-deleting if the worktree has uncommitted or untracked files, is on a detached HEAD, still has active runs or busy agents, or has not been merged into the target branch.
