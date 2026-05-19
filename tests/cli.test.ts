import { describe, expect, it } from "bun:test";
import { runCli } from "../src/cli.ts";
import type { Config } from "../src/config/config.ts";
import type { PreCommitReviewOptions } from "../src/review/pre-commit.ts";
import { configError } from "../src/types/errors.ts";
import { err, ok } from "../src/types/result.ts";

const config: Config = {
  defaultAgent: "codex",
  logLevel: "info",
  agentTimeoutMs: 600_000,
  claudePath: "claude",
  codexPath: "codex",
  geminiPath: "gemini",
};

function createOutput() {
  const chunks: string[] = [];
  return {
    output: {
      write(text: string) {
        chunks.push(text);
      },
    },
    text() {
      return chunks.join("");
    },
  };
}

describe("runCli", () => {
  it("reviews the provided repository path and prints agent comments", async () => {
    const stdout = createOutput();
    const stderr = createOutput();
    let reviewedWorkDir = "";

    const exitCode = await runCli(["--agent", "claude", "/repo"], {
      cwd: () => "/cwd",
      stdout: stdout.output,
      stderr: stderr.output,
      loadConfig: () => ok(config),
      runPreCommitReview(options) {
        reviewedWorkDir = options.workDir;
        expect(options.agent).toBe("claude");
        return Promise.resolve(
          ok({ skipped: false, commitAllowed: true, comments: "review complete" }),
        );
      },
    });

    expect(exitCode).toBe(0);
    expect(reviewedWorkDir).toBe("/repo");
    expect(stdout.text()).toBe("review complete\n");
    expect(stderr.text()).toBe("");
  });

  it("prints the package version without loading review config", async () => {
    const stdout = createOutput();

    const exitCode = await runCli(["--version"], {
      cwd: () => "/cwd",
      stdout: stdout.output,
      stderr: createOutput().output,
      loadVersion: () => Promise.resolve(ok("1.2.3")),
      loadConfig: () => err(configError("should not load config")),
      runPreCommitReview() {
        return Promise.resolve(err(configError("should not run review")));
      },
    });

    expect(exitCode).toBe(0);
    expect(stdout.text()).toBe("1.2.3\n");
  });

  it("uses the current working directory when no repository path is provided", async () => {
    let reviewedWorkDir = "";

    const exitCode = await runCli([], {
      cwd: () => "/cwd",
      stdout: createOutput().output,
      stderr: createOutput().output,
      loadConfig: () => ok(config),
      runPreCommitReview(options) {
        reviewedWorkDir = options.workDir;
        return Promise.resolve(
          ok({ skipped: true, commitAllowed: true, comments: "No committed changes to review." }),
        );
      },
    });

    expect(exitCode).toBe(0);
    expect(reviewedWorkDir).toBe("/cwd");
  });

  it("returns 0 for completed review output so git commit is not blocked", async () => {
    const stdout = createOutput();
    const stderr = createOutput();

    const exitCode = await runCli([], {
      cwd: () => "/cwd",
      stdout: stdout.output,
      stderr: stderr.output,
      loadConfig: () => ok(config),
      runPreCommitReview() {
        return Promise.resolve(
          ok({
            skipped: false,
            commitAllowed: false,
            comments: "AI review completed after the user commit.",
          }),
        );
      },
    });

    expect(exitCode).toBe(0);
    expect(stdout.text()).toBe("AI review completed after the user commit.\n");
    expect(stderr.text()).toBe("");
  });

  it("prints codex conversation and thinking while suppressing raw jsonl and noisy notices", async () => {
    const stdout = createOutput();
    const stderr = createOutput();
    let onReviewStatus: PreCommitReviewOptions["onReviewStatus"];
    let onAgentOutput: PreCommitReviewOptions["onAgentOutput"];

    const exitCode = await runCli([], {
      cwd: () => "/cwd",
      stdout: stdout.output,
      stderr: stderr.output,
      loadConfig: () => ok(config),
      runPreCommitReview(options) {
        onReviewStatus = options.onReviewStatus;
        onAgentOutput = options.onAgentOutput;
        options.onReviewStatus?.({
          kind: "reviewing_commit",
          agent: "codex",
          commitId: "abcdef1234567890",
          fileCount: 2,
        });
        options.onAgentOutput?.({
          stream: "stdout",
          text: [
            '{"type":"thread.started","thread_id":"thread-123"}',
            '{"type":"item.completed","item":{"type":"agent_message","text":"我先确认当前提交。"}}',
            '{"type":"error","message":"Reconnecting... 2/5"}',
            '{"type":"item.completed","item":{"type":"agent_message","text":"未发现需要修改的问题。"}}',
            "",
          ].join("\n"),
        });
        options.onReviewStatus?.({ kind: "no_changes" });
        return Promise.resolve(
          ok({ skipped: false, commitAllowed: true, comments: "review complete" }),
        );
      },
    });

    expect(exitCode).toBe(0);
    expect(onReviewStatus).toBeDefined();
    expect(onAgentOutput).toBeDefined();
    expect(stdout.text()).toBe("review complete\n");
    expect(stderr.text()).toBe(
      [
        "AI review: reviewing commit abcdef123456 (2 files) with codex...",
        "AI review: codex conversation thread-123",
        "AI review: codex thinking 我先确认当前提交。",
        "AI review: no changes needed.",
        "",
      ].join("\n"),
    );
    expect(stderr.text()).not.toContain("thread.started");
    expect(stderr.text()).not.toContain("Reconnecting... 2/5");
    expect(stderr.text()).not.toContain("未发现需要修改的问题。");
  });

  it("animates a spinner while waiting for AI review", async () => {
    const stdout = createOutput();
    const stderr = createOutput();
    let tick = () => {};
    let intervalCleared = false;

    const exitCode = await runCli([], {
      cwd: () => "/cwd",
      stdout: stdout.output,
      stderr: stderr.output,
      progress: {
        enabled: true,
        setInterval(handler) {
          tick = handler;
          return globalThis.setInterval(() => {}, 60_000);
        },
        clearInterval(timerId) {
          intervalCleared = true;
          globalThis.clearInterval(timerId);
        },
      },
      loadConfig: () => ok(config),
      runPreCommitReview(options) {
        options.onReviewStatus?.({
          kind: "reviewing_commit",
          agent: "codex",
          commitId: "abcdef1234567890",
          fileCount: 2,
        });
        tick();
        options.onReviewStatus?.({ kind: "no_changes" });
        return Promise.resolve(ok({ skipped: false, commitAllowed: true, comments: "done" }));
      },
    });

    expect(exitCode).toBe(0);
    expect(stdout.text()).toBe("done\n");
    expect(intervalCleared).toBe(true);
    expect(stderr.text()).toContain("\r| AI review: waiting for codex...");
    expect(stderr.text()).toContain("\r/ AI review: waiting for codex...");
    expect(stderr.text()).toContain("\r\u001b[2KAI review: no changes needed.\n");
  });

  it("prints key review status when AI changes are created and applied", async () => {
    const stdout = createOutput();
    const stderr = createOutput();

    const exitCode = await runCli([], {
      cwd: () => "/cwd",
      stdout: stdout.output,
      stderr: stderr.output,
      loadConfig: () => ok(config),
      runPreCommitReview(options) {
        options.onReviewStatus?.({
          kind: "reviewing_commit",
          agent: "claude",
          commitId: "user123456789012",
          fileCount: 1,
        });
        options.onReviewStatus?.({
          kind: "review_commit_created",
          commitId: "review456789012",
        });
        options.onReviewStatus?.({
          kind: "report_written",
          path: "/cwd/pre-commit-ai-review/reports/report.md",
        });
        options.onReviewStatus?.({ kind: "applied" });
        return Promise.resolve(ok({ skipped: false, commitAllowed: true, comments: "done" }));
      },
    });

    expect(exitCode).toBe(0);
    expect(stdout.text()).toBe("done\n");
    expect(stderr.text()).toBe(
      [
        "AI review: reviewing commit user12345678 (1 file) with claude...",
        "AI review: created review commit review456789.",
        "AI review: report saved.",
        "AI review: changes moved to working tree.",
        "",
      ].join("\n"),
    );
  });

  it("prompts whether to apply AI changes to the working tree", async () => {
    const prompts: string[] = [];
    const accepted: { value: boolean | null } = { value: null };

    const exitCode = await runCli([], {
      cwd: () => "/cwd",
      stdout: createOutput().output,
      stderr: createOutput().output,
      loadConfig: () => ok(config),
      prompt(message) {
        prompts.push(message);
        return Promise.resolve(ok("N"));
      },
      async runPreCommitReview(options) {
        const answer = await options.confirmApplyReviewChanges?.({
          workDir: "/cwd",
          userCommitId: "user123",
          reviewCommitId: "review456",
          committedFilePaths: ["src/app.ts"],
          reviewDiff: "diff --git a/src/app.ts b/src/app.ts\n+fix\n",
          comments: "Applied a fix.",
          reportPath: "/cwd/pre-commit-ai-review/reports/report.md",
        });
        accepted.value = answer?.unwrapOr(true) ?? null;
        return ok({ skipped: false, commitAllowed: true, comments: "review complete" });
      },
    });

    expect(exitCode).toBe(0);
    expect(prompts).toEqual([
      "AI review report: /cwd/pre-commit-ai-review/reports/report.md\nAI review created local commit review456. Apply it to the unstaged working tree? [Y/n] ",
    ]);
    expect(accepted.value).toBe(false);
  });

  it("uses the controlling terminal when stdin is not interactive instead of defaulting to no", async () => {
    const prompts: string[] = [];
    const accepted: { value: boolean | null } = { value: null };

    const exitCode = await runCli([], {
      cwd: () => "/cwd",
      stdout: createOutput().output,
      stderr: createOutput().output,
      loadConfig: () => ok(config),
      terminalPrompt: {
        stdinIsTty: () => false,
        readStdinLine() {
          return Promise.resolve(err(configError("stdin should not be used")));
        },
        readTtyLine(message) {
          prompts.push(message);
          return Promise.resolve(ok("Y"));
        },
      },
      async runPreCommitReview(options) {
        const answer = await options.confirmApplyReviewChanges?.({
          workDir: "/cwd",
          userCommitId: "user123",
          reviewCommitId: "review456",
          committedFilePaths: ["src/app.ts"],
          reviewDiff: "diff --git a/src/app.ts b/src/app.ts\n+fix\n",
          comments: "Applied a fix.",
          reportPath: "/cwd/pre-commit-ai-review/reports/report.md",
        });
        accepted.value = answer?.unwrapOr(false) ?? null;
        return ok({ skipped: false, commitAllowed: true, comments: "review complete" });
      },
    });

    expect(exitCode).toBe(0);
    expect(prompts).toEqual([
      "AI review report: /cwd/pre-commit-ai-review/reports/report.md\nAI review created local commit review456. Apply it to the unstaged working tree? [Y/n] ",
    ]);
    expect(accepted.value).toBe(true);
  });

  it("returns a usage error for unsupported agents", async () => {
    const stderr = createOutput();

    const exitCode = await runCli(["--agent", "openai"], {
      cwd: () => "/cwd",
      stdout: createOutput().output,
      stderr: stderr.output,
      loadConfig: () => ok(config),
      runPreCommitReview() {
        return Promise.resolve(err(configError("should not run")));
      },
    });

    expect(exitCode).toBe(2);
    expect(stderr.text()).toContain("Unsupported agent");
  });

  it("prints global command usage", async () => {
    const stdout = createOutput();

    const exitCode = await runCli(["--help"], {
      cwd: () => "/cwd",
      stdout: stdout.output,
      stderr: createOutput().output,
      loadConfig: () => ok(config),
      runPreCommitReview() {
        return Promise.resolve(err(configError("should not run")));
      },
    });

    expect(exitCode).toBe(0);
    expect(stdout.text()).toContain("Usage: pre-commit-ai-review [options] [repo]");
  });
});
