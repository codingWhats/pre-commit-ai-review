import { describe, expect, it } from "bun:test";
import type { AgentConfig, AgentProcess, AgentResult } from "../../src/agents/types.ts";
import type { Config } from "../../src/config/config.ts";
import {
  type PreCommitReviewDependencies,
  runPreCommitReview,
} from "../../src/review/pre-commit.ts";
import type { ReviewReportInput } from "../../src/review/report.ts";
import { agentError, configError } from "../../src/types/errors.ts";
import { err, ok } from "../../src/types/result.ts";

const config: Config = {
  defaultAgent: "codex",
  logLevel: "info",
  agentTimeoutMs: 600_000,
  claudePath: "claude",
  codexPath: "codex",
  geminiPath: "gemini",
};

const committedDiff = "diff --git a/index.js b/index.js\n+throw Error('错误')\n";
const reviewDiff = "diff --git a/index.js b/index.js\n-throw Error('错误')\n";

function createAgentProcess(result: AgentResult): AgentProcess {
  return {
    pid: 123,
    result: Promise.resolve(ok(result)),
    kill() {},
  };
}

function createDependencies(
  overrides: Partial<PreCommitReviewDependencies> = {},
): PreCommitReviewDependencies {
  return {
    readCurrentCommitId: () => ok("user123"),
    readCommitMessage: () => ok("feat: user commit\n"),
    readCommitDiff: () => ok(committedDiff),
    readCommitFilePaths: () => ok(["index.js"]),
    readTrackedWorkingTreeFilePaths: () => ok([]),
    readWorkingTreeDiff: () => ok(""),
    spawnAgent() {
      return ok(
        createAgentProcess({
          exitCode: 0,
          sessionId: "codex-session-1",
          stdout: "No issues found.",
          stderr: "",
          durationMs: 20,
        }),
      );
    },
    createReviewCommit: () => ok("review456"),
    resetReviewCommitToUserCommit: () => ok(undefined),
    stashTrackedWorkingTreeChanges: () => ok(null),
    popTrackedWorkingTreeChanges: () => ok(undefined),
    ...overrides,
  };
}

describe("runPreCommitReview", () => {
  it("skips agent review when the current commit has no diff", async () => {
    let spawnCalls = 0;

    const result = await runPreCommitReview(
      { workDir: "/repo", config },
      createDependencies({
        readCommitDiff: () => ok(""),
        readCommitFilePaths: () => ok([]),
        spawnAgent() {
          spawnCalls += 1;
          return err(agentError("should not spawn", "codex", -1));
        },
      }),
    );

    expect(result).toEqual(
      ok({
        skipped: true,
        commitAllowed: true,
        comments: "No committed changes to review.",
      }),
    );
    expect(spawnCalls).toBe(0);
  });

  it("skips agent review for the temporary review commit", async () => {
    let spawnCalls = 0;

    const result = await runPreCommitReview(
      { workDir: "/repo", config },
      createDependencies({
        readCommitMessage: () => ok("chore: apply AI review fixes\n\nReviewed commit: user123\n"),
        spawnAgent() {
          spawnCalls += 1;
          return err(agentError("should not spawn", "codex", -1));
        },
      }),
    );

    expect(result).toEqual(
      ok({
        skipped: true,
        commitAllowed: true,
        comments: "AI review skipped for the temporary review commit.",
      }),
    );
    expect(spawnCalls).toBe(0);
  });

  it("reviews the current commit with the configured agent", async () => {
    const capturedConfig: { value: AgentConfig | null } = { value: null };
    const streamedOutput: string[] = [];

    const result = await runPreCommitReview(
      {
        workDir: "/repo",
        config,
        onAgentOutput(chunk) {
          streamedOutput.push(`${chunk.stream}:${chunk.text}`);
        },
      },
      createDependencies({
        spawnAgent(agentConfig) {
          capturedConfig.value = agentConfig;
          agentConfig.onOutput?.({ stream: "stdout", text: "Reviewing HEAD\n" });
          return ok(
            createAgentProcess({
              exitCode: 0,
              sessionId: "codex-session-1",
              stdout: "Reviewed current commit.",
              stderr: "",
              durationMs: 20,
            }),
          );
        },
      }),
    );

    expect(result).toEqual(
      ok({
        skipped: false,
        commitAllowed: true,
        comments: "Reviewed current commit.",
      }),
    );

    const agentConfig = capturedConfig.value;
    expect(agentConfig).not.toBeNull();
    if (agentConfig === null) {
      return;
    }

    expect(agentConfig.agent.kind).toBe("codex");
    expect(agentConfig.workDir).toBe("/repo");
    expect(agentConfig.systemPrompt).toContain("post-commit code reviewer");
    expect(agentConfig.systemPrompt).toContain("Do not stage files");
    expect(agentConfig.prompt).toContain("User commit id: user123");
    expect(agentConfig.prompt).toContain("Committed files:");
    expect(agentConfig.prompt).toContain("index.js");
    expect(agentConfig.prompt).toContain("Committed diff:");
    expect(agentConfig.prompt).toContain(committedDiff);
    expect(streamedOutput).toEqual(["stdout:Reviewing HEAD\n"]);
  });

  it("skips review when committed files already have working tree changes", async () => {
    let spawnCalls = 0;

    const result = await runPreCommitReview(
      { workDir: "/repo", config },
      createDependencies({
        readWorkingTreeDiff: () => ok("diff --git a/index.js b/index.js\n+local edit\n"),
        spawnAgent() {
          spawnCalls += 1;
          return err(agentError("should not spawn", "codex", -1));
        },
      }),
    );

    expect(result).toEqual(
      ok({
        skipped: true,
        commitAllowed: true,
        comments:
          "AI review skipped because committed files already have working tree changes. Commit was left untouched.",
      }),
    );
    expect(spawnCalls).toBe(0);
  });

  it("reviews the committed files even when unrelated tracked files are already dirty", async () => {
    let spawnCalls = 0;
    let trackedReads = 0;
    const events: string[] = [];

    const result = await runPreCommitReview(
      { workDir: "/repo", config },
      createDependencies({
        readTrackedWorkingTreeFilePaths() {
          trackedReads += 1;
          return trackedReads === 1 ? ok(["src/local.ts"]) : ok([]);
        },
        stashTrackedWorkingTreeChanges(_workDir, filePaths, message) {
          events.push(`stash:${message}:${filePaths.join(",")}`);
          return ok("stash-oid");
        },
        popTrackedWorkingTreeChanges(_workDir, stashOid) {
          events.push(`pop:${stashOid}`);
          return ok(undefined);
        },
        spawnAgent() {
          spawnCalls += 1;
          return ok(
            createAgentProcess({
              exitCode: 0,
              sessionId: "codex-session-1",
              stdout: "No issues found.",
              stderr: "",
              durationMs: 20,
            }),
          );
        },
      }),
    );

    expect(result).toEqual(
      ok({
        skipped: false,
        commitAllowed: true,
        comments: "No issues found.",
      }),
    );
    expect(spawnCalls).toBe(1);
    expect(events).toEqual(["stash:review:user123:src/local.ts", "pop:stash-oid"]);
  });

  it("restores unrelated tracked changes after an accepted review", async () => {
    let diffReads = 0;
    let trackedReads = 0;
    const events: string[] = [];

    const result = await runPreCommitReview(
      {
        workDir: "/repo",
        config,
        confirmApplyReviewChanges() {
          return Promise.resolve(ok(true));
        },
      },
      createDependencies({
        readTrackedWorkingTreeFilePaths() {
          trackedReads += 1;
          return trackedReads === 1 ? ok(["src/local.ts"]) : ok([]);
        },
        readWorkingTreeDiff() {
          diffReads += 1;
          return diffReads === 1 ? ok("") : ok(reviewDiff);
        },
        stashTrackedWorkingTreeChanges(_workDir, filePaths, message) {
          events.push(`stash:${message}:${filePaths.join(",")}`);
          return ok("stash-oid");
        },
        popTrackedWorkingTreeChanges(_workDir, stashOid) {
          events.push(`pop:${stashOid}`);
          return ok(undefined);
        },
        resetReviewCommitToUserCommit(_workDir, userCommitId, mode) {
          events.push(`reset:${mode}:${userCommitId}`);
          return ok(undefined);
        },
      }),
    );

    expect(result).toEqual(
      ok({
        skipped: false,
        commitAllowed: true,
        comments:
          "No issues found.\n\nAI review changes were moved to the unstaged working tree; inspect and commit them if desired.",
      }),
    );
    expect(events).toEqual([
      "stash:review:user123:src/local.ts",
      "reset:mixed:user123",
      "pop:stash-oid",
    ]);
  });

  it("prints Codex final review comments instead of jsonl event output", async () => {
    const result = await runPreCommitReview(
      { workDir: "/repo", config },
      createDependencies({
        spawnAgent() {
          return ok(
            createAgentProcess({
              exitCode: 0,
              sessionId: "codex-session-1",
              stdout: [
                '{"type":"thread.started","thread_id":"thread-123"}',
                '{"type":"item.completed","item":{"type":"agent_message","text":"我先确认当前提交。"}}',
                '{"type":"item.completed","item":{"type":"agent_message","text":"未发现需要修改的问题。"}}',
                '{"type":"turn.completed"}',
              ].join("\n"),
              stderr:
                "2026-04-27T08:04:48Z ERROR codex_core::session: failed to record rollout items",
              durationMs: 20,
            }),
          );
        },
      }),
    );

    expect(result).toEqual(
      ok({
        skipped: false,
        commitAllowed: true,
        comments: "未发现需要修改的问题。",
      }),
    );
  });

  it("does not write a report when no review commit is needed", async () => {
    const capturedReports: ReviewReportInput[] = [];
    const statuses: string[] = [];

    const result = await runPreCommitReview(
      {
        workDir: "/repo",
        config,
        onReviewStatus(status) {
          statuses.push(status.kind);
        },
      },
      createDependencies({
        writeReviewReport(_workDir, report) {
          capturedReports.push(report);
          return Promise.resolve(ok("/repo/pre-commit-ai-review/reports/report.md"));
        },
      }),
    );

    expect(result).toEqual(
      ok({
        skipped: false,
        commitAllowed: true,
        comments: "No issues found.",
      }),
    );
    expect(capturedReports).toEqual([]);
    expect(statuses).toEqual(["reviewing_commit", "no_changes"]);
  });

  it("creates a local review commit and moves it back to the work tree when accepted", async () => {
    let diffReads = 0;
    const capturedReports: ReviewReportInput[] = [];
    const events: string[] = [];

    const result = await runPreCommitReview(
      {
        workDir: "/repo",
        config,
        confirmApplyReviewChanges(change) {
          events.push(`confirm:${change.userCommitId}:${change.reviewCommitId}`);
          expect(change.committedFilePaths).toEqual(["index.js"]);
          expect(change.reviewDiff).toContain("-throw Error('错误')");
          return Promise.resolve(ok(true));
        },
      },
      createDependencies({
        readWorkingTreeDiff() {
          diffReads += 1;
          if (diffReads === 1) {
            return ok("");
          }

          return ok(reviewDiff);
        },
        spawnAgent() {
          return ok(
            createAgentProcess({
              exitCode: 0,
              sessionId: "codex-session-1",
              stdout: "Removed the unconditional throw.",
              stderr: "",
              durationMs: 20,
            }),
          );
        },
        createReviewCommit(_workDir, filePaths, userCommitId) {
          events.push(`commit:${userCommitId}:${filePaths.join(",")}`);
          return ok("review456");
        },
        resetReviewCommitToUserCommit(_workDir, userCommitId, mode) {
          events.push(`reset:${mode}:${userCommitId}`);
          return ok(undefined);
        },
        writeReviewReport(_workDir, report) {
          capturedReports.push(report);
          return Promise.resolve(ok("/repo/pre-commit-ai-review/reports/report.md"));
        },
      }),
    );

    expect(result).toEqual(
      ok({
        skipped: false,
        commitAllowed: true,
        comments:
          "Removed the unconditional throw.\n\nAI review changes were moved to the unstaged working tree; inspect and commit them if desired.",
      }),
    );
    expect(events).toEqual([
      "commit:user123:index.js",
      "confirm:user123:review456",
      "reset:mixed:user123",
    ]);
    expect(capturedReports.map((report) => report.applyDecision)).toEqual(["pending", "applied"]);
    expect(capturedReports.at(-1)).toEqual({
      userCommitId: "user123",
      reviewCommitId: "review456",
      committedFilePaths: ["index.js"],
      committedDiff,
      reviewDiff,
      comments: "Removed the unconditional throw.",
      errorSummary: "Removed the unconditional throw.",
      applyDecision: "applied",
    });
  });

  it("discards agent changes and errors when the agent modifies files outside the commit", async () => {
    let trackedReads = 0;
    const events: string[] = [];

    const result = await runPreCommitReview(
      { workDir: "/repo", config },
      createDependencies({
        readTrackedWorkingTreeFilePaths() {
          trackedReads += 1;
          return trackedReads === 1 ? ok([]) : ok(["index.js", "src/outside.ts"]);
        },
        spawnAgent() {
          return ok(
            createAgentProcess({
              exitCode: 0,
              sessionId: "codex-session-1",
              stdout: "Changed an unrelated file.",
              stderr: "",
              durationMs: 20,
            }),
          );
        },
        createReviewCommit() {
          events.push("commit");
          return ok("review456");
        },
        resetReviewCommitToUserCommit(_workDir, userCommitId, mode) {
          events.push(`reset:${mode}:${userCommitId}`);
          return ok(undefined);
        },
      }),
    );

    expect(result).toEqual(
      err(
        agentError(
          "AI review modified files outside the reviewed commit: src/outside.ts",
          "codex",
          -1,
        ),
      ),
    );
    expect(events).toEqual(["reset:hard:user123"]);
  });

  it("deletes the local review commit when the apply prompt fails", async () => {
    let diffReads = 0;
    const resets: string[] = [];

    const result = await runPreCommitReview(
      {
        workDir: "/repo",
        config,
        confirmApplyReviewChanges() {
          return Promise.resolve(err(configError("Invalid answer. Use Y or N.")));
        },
      },
      createDependencies({
        readWorkingTreeDiff() {
          diffReads += 1;
          return diffReads === 1 ? ok("") : ok(reviewDiff);
        },
        resetReviewCommitToUserCommit(_workDir, userCommitId, mode) {
          resets.push(`${mode}:${userCommitId}`);
          return ok(undefined);
        },
      }),
    );

    expect(result).toEqual(err(configError("Invalid answer. Use Y or N.")));
    expect(resets).toEqual(["hard:user123"]);
  });

  it("deletes the local review commit when rejected", async () => {
    let diffReads = 0;
    const resets: string[] = [];

    const result = await runPreCommitReview(
      {
        workDir: "/repo",
        config,
        confirmApplyReviewChanges() {
          return Promise.resolve(ok(false));
        },
      },
      createDependencies({
        readWorkingTreeDiff() {
          diffReads += 1;
          return diffReads === 1 ? ok("") : ok(reviewDiff);
        },
        spawnAgent() {
          return ok(
            createAgentProcess({
              exitCode: 0,
              sessionId: "codex-session-1",
              stdout: "Removed the unconditional throw.",
              stderr: "",
              durationMs: 20,
            }),
          );
        },
        resetReviewCommitToUserCommit(_workDir, userCommitId, mode) {
          resets.push(`${mode}:${userCommitId}`);
          return ok(undefined);
        },
      }),
    );

    expect(result).toEqual(
      ok({
        skipped: false,
        commitAllowed: true,
        comments:
          "Removed the unconditional throw.\n\nAI review changes were discarded and the temporary review commit was deleted.",
      }),
    );
    expect(resets).toEqual(["hard:user123"]);
  });

  it("deletes the local review commit when no apply prompt is configured", async () => {
    let diffReads = 0;
    const resets: string[] = [];

    const result = await runPreCommitReview(
      { workDir: "/repo", config },
      createDependencies({
        readWorkingTreeDiff() {
          diffReads += 1;
          return diffReads === 1 ? ok("") : ok(reviewDiff);
        },
        resetReviewCommitToUserCommit(_workDir, userCommitId, mode) {
          resets.push(`${mode}:${userCommitId}`);
          return ok(undefined);
        },
      }),
    );

    expect(result).toEqual(
      ok({
        skipped: false,
        commitAllowed: true,
        comments:
          "No issues found.\n\nAI review changes were discarded because no apply prompt was configured.",
      }),
    );
    expect(resets).toEqual(["hard:user123"]);
  });

  it("returns an error when the agent review command fails", async () => {
    const result = await runPreCommitReview(
      { workDir: "/repo", config },
      createDependencies({
        spawnAgent() {
          return ok(
            createAgentProcess({
              exitCode: 2,
              sessionId: null,
              stdout: "review comments",
              stderr: "review failed",
              durationMs: 20,
            }),
          );
        },
      }),
    );

    expect(result).toEqual(err(agentError("review failed", "codex", 2)));
  });
});
