import { describe, expect, it } from "bun:test";
import { buildReviewReportMarkdown, writeReviewReport } from "../../src/review/report.ts";
import { ok } from "../../src/types/result.ts";

describe("review reports", () => {
  it("formats committed code, review changes, and error summary as markdown", () => {
    const markdown = buildReviewReportMarkdown({
      userCommitId: "user123",
      reviewCommitId: "review456",
      committedFilePaths: ["src/app.ts"],
      committedDiff: "diff --git a/src/app.ts b/src/app.ts\n+throw new Error('boom')\n",
      reviewDiff: "diff --git a/src/app.ts b/src/app.ts\n-throw new Error('boom')\n",
      comments: "Removed the unconditional throw.",
      errorSummary: "Unconditional throw blocks startup.",
      applyDecision: "applied",
    });

    expect(markdown).toContain("# AI Post-Commit Review Report");
    expect(markdown).toContain("User commit: user123");
    expect(markdown).toContain("Review commit: review456");
    expect(markdown).toContain("## 本次提交的代码");
    expect(markdown).toContain("src/app.ts");
    expect(markdown).toContain("```diff\ndiff --git a/src/app.ts b/src/app.ts");
    expect(markdown).toContain("## Review 的修改点");
    expect(markdown).toContain("Removed the unconditional throw.");
    expect(markdown).toContain("## 错误点总结");
    expect(markdown).toContain("Unconditional throw blocks startup.");
    expect(markdown).toContain("修改已移动到未暂存工作区");
  });

  it("writes reports under the repository root so they can be git-managed", async () => {
    let createdDirectory = "";
    let writtenPath = "";

    const result = await writeReviewReport(
      "/repo/subdir",
      {
        userCommitId: "user123",
        reviewCommitId: null,
        committedFilePaths: ["src/app.ts"],
        committedDiff: "diff --git a/src/app.ts b/src/app.ts\n+fix\n",
        reviewDiff: "",
        comments: "No issues found.",
        errorSummary: "No issues found.",
        applyDecision: "pending",
      },
      {
        dependencies: {
          now: () => new Date("2026-04-30T12:34:56.789Z"),
          runGitCommand(args, workDir) {
            expect(args).toEqual(["rev-parse", "--show-toplevel"]);
            expect(workDir).toBe("/repo/subdir");
            return ok({ exitCode: 0, stdout: "/repo\n", stderr: "" });
          },
          mkdir(path) {
            createdDirectory = path;
            return Promise.resolve();
          },
          writeTextFile(path) {
            writtenPath = path;
            return Promise.resolve();
          },
        },
      },
    );

    expect(result).toEqual(ok("/repo/pre-commit-ai-review/reports/review-20260430T123456-789Z.md"));
    expect(createdDirectory).toBe("/repo/pre-commit-ai-review/reports");
    expect(writtenPath).toBe("/repo/pre-commit-ai-review/reports/review-20260430T123456-789Z.md");
  });
});
