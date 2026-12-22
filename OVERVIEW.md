# Model router

Model router lets a single orchestrator agent in Paseo delegate research, planning, implementation, and code review across separate providers and models, while enforcing per-role concurrency, workspace isolation, fallback, watchdog supervision, and safe worktree cleanup in the daemon.

## How it works

When an interactive non-delegated session opens, the plugin mounts five lead tools (`route_delegate`, `route_resume`, `route_status`, `route_cleanup`, and `route_steer`). When routing instructions are enabled and the provider supports `appendSystemPrompt`, the plugin appends orchestration instructions generated from the current host settings.

Delegation follows a fresh-session-first workflow across four roles:

- `research` and `plan` run read-only in the caller's workspace.
- `impl` branches off into a dedicated background Git worktree (subsequent fixes reuse the ticket's worktree in a fresh session).
- `review` runs read-only inside the ticket's implementation worktree, or falls back to the caller's workspace when no implementation worktree exists.

`route_delegate` creates every new subagent session across all four roles, including initial work, each independent review, post-review fixes, fallback switching, and approved model upgrades. `route_resume` sends a tightly coupled follow-up prompt to an existing non-review session identified by `agentId`.

Dispatch and resume calls persist ticket and active-run state and return immediately without blocking on model execution. When a delegated turn finishes, cancels, or fails, the plugin updates state and queues a summary of the latest turn back to the parent orchestrator.

A daemon watchdog reconciles active runs on startup and polls on a fixed interval to detect silence timeouts, turn-duration limits, and consecutive failures, sending alerts to the parent orchestrator with per-alert cooldowns. When multiple profiles are configured for a role, the plugin checks cached provider readiness and usage snapshots and falls back to the next candidate when a provider is disabled, unready, at or below the quota threshold, or returns an explicit quota or availability error during agent creation.

After changes are merged, `route_cleanup` verifies there are no active runs or busy agents in the ticket workspace, confirms the branch is merged into the target branch and the worktree is clean, archives the workspace, and deletes the merged branch with `git branch -d`.

## Setup

### Requirements

- Paseo `>= 0.21.6` with plugins enabled on the host.
- Git available on `PATH` for implementation worktrees and cleanup checks.
- At least one configured Agent Provider on the Paseo host (tested with Antigravity, Codex, and Pi).
- Supported on operating systems supported by Paseo with Git installed.

### Initial configuration

1. Open **Settings > Plugins > Model router**.
2. Replace the built-in placeholder profiles for `research`, `plan`, `impl`, and `review` with providers, models, permission modes, and thinking options available on the host.
3. Optionally configure ordered fallback models, quota fallback threshold, per-role concurrency limits, worktree review-round limits, and watchdog intervals.

No separate accounts or API keys are required beyond the providers already configured in Paseo.

### Controlling routing instructions

- **Default injection**: Enabled by default (`autoInstructions: true`) for new interactive sessions whose provider supports `appendSystemPrompt`.
- **Composer selector** offers Off, Classic, and Fusion (default). Drafts and new workspaces use the selection from the first message. In existing sessions, routing tools check the saved mode on each call. A removable reminder on the next message prompts the agent to check the mode. Switching modes sends no message and leaves running tasks alone.
- **Slash command**: `/paseo-model-routing [task]` immediately injects the current routing instructions into an existing attachment-free session and queues the optional task prompt.

## Capabilities, settings, data, permissions, and limits

### Capabilities

- **Agent tools**: `route_delegate`, `route_resume`, `route_status`, `route_cleanup`, `route_steer`. Fusion delegates can use `route_report`. Non-review delegates can also use `route_ask_lead`.
- **Server hooks**: `agent.open.before`, `agent.turn.before`, `agent.turn.after`, `agent.close.after`, `agent.archive.after`.
- **Client UI**: Host settings screen (`Settings > Plugins > Model router`), composer selector (`路由指引`), `/paseo-model-routing` slash command, and a workspace Explorer sidebar panel (`Fusion 协作`) toggled from a composer pill or Command Center item.

### Host settings

- `autoInstructions` (default `true`): Automatically append routing instructions on interactive session open.
- `roles` (`research`, `plan`, `impl`, `review`): Primary provider, model, optional `modeId`, optional `thinkingOptionId`, and optional provider `features`.
- `roleFallbacks`: Ordered fallback profiles per role (default empty).
- `limits`: `maxConcurrentByRole` (`research: 6`, `plan: 3`, `impl: 5`, `review: 5`), `maxReviewRounds` (`2`), `minRemainingQuotaPct` (`0`).
- `watchdog`: `enabled` (`true`), `pollIntervalMinutes` (`2`), `silenceTimeoutMinutes` (`20`), `maxTurnMinutes` (`120`), `maxConsecutiveFailures` (`3`), `alertCooldownMinutes` (`30`), `forwardCompletion` (`true`).

### Data access and storage

- Persists ticket records (indexing multiple sessions per ticket by `agentId`) and active-run state locally at `~/.paseo/plugin-data/paseo-model-router/state.json` with atomic writes and strict v1 schema validation. Corrupted state files fail explicitly instead of silently resetting.
- Does not modify `~/.paseo/config.json`.
- Reads Paseo provider snapshots, usage reports (cached in memory for 30 seconds), workspace and agent status, and the latest turn timeline of delegated agents to evaluate fallback eligibility, reconcile state, and forward completion summaries.
- Runs local Git commands against ticket worktrees during `route_cleanup`.
- Sends prompts and forwarded notices only through the Paseo host and its configured Agent Providers; makes no direct outbound network requests of its own.

### Permissions and limits

- Routing tools are mounted only on interactive non-delegated sessions. Delegated subagents cannot recursively delegate.
- Concurrency limits apply per orchestrator (`parentAgentId`) and per role independently.
- Single-writer and writer/reviewer mutual exclusion apply globally per ticket and workspace against active runs; multiple read-only `review` sessions may run in parallel on the same workspace.
- `route_resume` is forbidden for `review` sessions and for sessions whose latest turn failed due to output truncation (`max_output_tokens`); start a fresh session via `route_delegate` instead.
- For tickets with a dedicated implementation worktree, reaching `maxReviewRounds` suspends the ticket until manual intervention (only `route_cleanup` remains permitted).
- Switching model or provider via `route_delegate` requires `approvedUpgrade: true` with `targetModel` or `targetProvider`, except when stepping through configured `roleFallbacks` with `useFallback: true`.
- Forwarded turn summaries are truncated at 3,500 characters.
- `/paseo-model-routing` is available only in existing sessions without attachments; use the composer selector for drafts, new workspaces, and sessions with attachments.
- `route_cleanup` aborts without force-deleting if the worktree has uncommitted or untracked files, is on a detached HEAD, still has active runs or busy agents, or has not been merged into the target branch.
