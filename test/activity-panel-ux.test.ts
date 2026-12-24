import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { describeToolCallError, isSummaryTextExpandable } from "../client/activity/model.ts";
import {
  MAX_HISTORY_LEADS,
  getLeadHistoryState,
  parseActivityPanelState,
  toggleExpandedOtherLead,
  toggleHistoryOpen,
  toggleHistoryTicket,
  toggleOtherLeadsOpen,
  type ActivityPanelState,
} from "../client/activity/panel-state.ts";

function shellFailure(output: string | undefined, exitCode?: number | null) {
  return describeToolCallError({
    type: "tool_call",
    callId: "sh-test",
    name: "bash",
    status: "failed",
    error: null,
    detail: { type: "shell", command: "grep foo | head -40 && grep bar", output, exitCode },
  });
}

describe("shell failure extraction", () => {
  it("ignores prior normal stdout when a compound command exits non-zero", () => {
    const output = [
      "docs/a.md:12: matched line one",
      "docs/a.md:18: matched line two",
      "Command exited with code 1",
    ].join("\n");
    assert.equal(shellFailure(output), "退出码 1");
  });

  it("extracts explicit fatal and error lines together with the exit code", () => {
    const output = [
      "line 1",
      "fatal: bad object badref",
      "error: failed to resolve reference",
      "Command exited with code 128",
    ].join("\n");
    assert.equal(
      shellFailure(output),
      "退出码 128：fatal: bad object badref | error: failed to resolve reference",
    );
  });

  it("extracts a no-such-file error line with the exit code", () => {
    const output = "head: shared/instructions.ts: No such file or directory\nCommand exited with code 1";
    assert.equal(
      shellFailure(output),
      "退出码 1：head: shared/instructions.ts: No such file or directory",
    );
  });

  it("keeps only the exit code when exitCode is present alongside multiline stdout", () => {
    const output = [
      "ok 1 - first case",
      "ok 2 - second case",
      "ok 3 - third case",
      "ok 4 - fourth case",
    ].join("\n");
    assert.equal(shellFailure(output, 1), "退出码 1");
  });

  it("falls back to a short single-line message when no exit code is available", () => {
    assert.equal(shellFailure("timed out while waiting for lock"), "timed out while waiting for lock");
  });
});

describe("activity panel state", () => {
  it("falls back to defaults for corrupt or legacy input", () => {
    const defaults: ActivityPanelState = {
      otherLeadsOpen: false,
      expandedOtherLeads: [],
      historyByLead: {},
    };
    assert.deepEqual(parseActivityPanelState(undefined), defaults);
    assert.deepEqual(parseActivityPanelState(null), defaults);
    assert.deepEqual(parseActivityPanelState("{not json"), defaults);
    assert.deepEqual(parseActivityPanelState(42), defaults);
    assert.deepEqual(
      parseActivityPanelState({
        otherLeadsOpen: "yes",
        expandedOtherLeads: [1, "lead-b", "lead-b", ""],
        historyByLead: {
          "lead-a": { historyOpen: "nope", expandedHistoryTickets: ["T1", 2] },
          broken: null,
        },
      }),
      {
        otherLeadsOpen: false,
        expandedOtherLeads: ["lead-b"],
        historyByLead: {
          "lead-a": { historyOpen: false, expandedHistoryTickets: ["T1"] },
        },
      },
    );
  });

  it("keeps workspace-level other-lead expansion across lead switches", () => {
    let state = parseActivityPanelState(undefined);
    state = toggleOtherLeadsOpen(state);
    state = toggleExpandedOtherLead(state, "lead-b");
    const parsed = parseActivityPanelState(JSON.parse(JSON.stringify(state)));
    assert.equal(parsed.otherLeadsOpen, true);
    assert.deepEqual(parsed.expandedOtherLeads, ["lead-b"]);
  });

  it("remembers history expansion per lead and restores it on return", () => {
    let state = parseActivityPanelState(undefined);
    state = toggleHistoryOpen(state, "lead-a");
    state = toggleHistoryTicket(state, "lead-a", "T1");
    assert.equal(getLeadHistoryState(state, "lead-a").historyOpen, true);
    assert.deepEqual(getLeadHistoryState(state, "lead-a").expandedHistoryTickets, ["T1"]);

    const leadB = getLeadHistoryState(state, "lead-b");
    assert.equal(leadB.historyOpen, false);
    assert.deepEqual(leadB.expandedHistoryTickets, []);

    state = toggleHistoryOpen(state, "lead-b");
    state = toggleHistoryTicket(state, "lead-b", "T2");
    state = toggleHistoryTicket(state, "lead-b", "T2");
    assert.equal(getLeadHistoryState(state, "lead-a").historyOpen, true);
    assert.deepEqual(getLeadHistoryState(state, "lead-a").expandedHistoryTickets, ["T1"]);
    assert.equal(getLeadHistoryState(state, "lead-b").historyOpen, true);
    assert.deepEqual(getLeadHistoryState(state, "lead-b").expandedHistoryTickets, []);
  });

  it("evicts the oldest lead history beyond capacity", () => {
    let state = parseActivityPanelState(undefined);
    for (let index = 0; index < MAX_HISTORY_LEADS + 3; index += 1) {
      state = toggleHistoryOpen(state, `lead-${index}`);
    }
    const keys = Object.keys(state.historyByLead);
    assert.equal(keys.length, MAX_HISTORY_LEADS);
    assert.equal(keys[0], "lead-3");
    assert.equal(keys[keys.length - 1], `lead-${MAX_HISTORY_LEADS + 2}`);
    assert.equal(getLeadHistoryState(state, "lead-0").historyOpen, false);
    assert.equal(getLeadHistoryState(state, "lead-3").historyOpen, true);
  });
});

describe("summary line expandability", () => {
  it("marks long single-line commands, shortened paths, and failed steps as expandable", () => {
    assert.equal(isSummaryTextExpandable("git status", "git status", 1), false);
    assert.equal(
      isSummaryTextExpandable(
        "cat node_modules/@getpaseo/plugin/dist/client/ui.d.ts",
        "cat node_modules/@getpaseo/plugin/dist/client/ui.d.ts",
        1,
      ),
      true,
    );
    assert.equal(
      isSummaryTextExpandable("git status", "cd /repo/worktree && git status", 1),
      true,
    );
    assert.equal(
      isSummaryTextExpandable("…/activity/ActivityView.tsx", "/repo/client/activity/ActivityView.tsx", 1),
      true,
    );
    assert.equal(isSummaryTextExpandable("npm test", "npm test", 1, "退出码 1"), true);
    assert.equal(isSummaryTextExpandable("查询当前主控状态和已派发工单进展", "查询当前主控状态和已派发工单进展", 1), true);
  });

  it("handles two-line summaries for replies and failure reasons", () => {
    assert.equal(isSummaryTextExpandable("已完成审查。", "已完成审查。", 2), false);
    assert.equal(isSummaryTextExpandable("第一行\n第二行", "第一行\n第二行", 2), true);
    assert.equal(
      isSummaryTextExpandable(
        "已完成审查，发现若干边界条件和布局溢出问题需要继续跟进处理。",
        "已完成审查，发现若干边界条件和布局溢出问题需要继续跟进处理。",
        2,
      ),
      true,
    );
    assert.equal(isSummaryTextExpandable("anything", "anything", 0), false);
  });
});
