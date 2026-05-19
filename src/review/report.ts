import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { AppError } from "../types/errors.ts";
import { gitError } from "../types/errors.ts";
import type { Result } from "../types/result.ts";
import { err, fromPromise, ok } from "../types/result.ts";
import { type GitCommandRunner, runGitCommand } from "./git.ts";

export type ReviewApplyDecision =
  | "pending"
  | "not_needed"
  | "not_prompted"
  | "applied"
  | "rejected";

export interface ReviewReportInput {
  readonly userCommitId: string;
  readonly reviewCommitId: string | null;
  readonly committedFilePaths: readonly string[];
  readonly committedDiff: string;
  readonly reviewDiff: string;
  readonly comments: string;
  readonly errorSummary: string;
  readonly applyDecision: ReviewApplyDecision;
}

interface ReviewReportDependencies {
  readonly now: () => Date;
  readonly runGitCommand: GitCommandRunner;
  readonly mkdir: (path: string) => Promise<void>;
  readonly writeTextFile: (path: string, content: string) => Promise<void>;
}

export interface WriteReviewReportOptions {
  readonly reportPath?: string | undefined;
  readonly dependencies?: ReviewReportDependencies | undefined;
}

const defaultDependencies: ReviewReportDependencies = {
  now: () => new Date(),
  runGitCommand,
  mkdir: (path) => mkdir(path, { recursive: true }).then(() => undefined),
  writeTextFile: (path, content) => writeFile(path, content, "utf8"),
};

function textOrNone(text: string): string {
  const trimmed = text.trimEnd();
  return trimmed.length > 0 ? trimmed : "(none)";
}

function fileListOrNone(filePaths: readonly string[]): string {
  if (filePaths.length === 0) {
    return "(none)";
  }

  return filePaths.map((filePath) => `- ${filePath}`).join("\n");
}

function fencedBlock(language: string, text: string): string {
  return [`\`\`\`${language}`, textOrNone(text), "```"].join("\n");
}

function decisionText(decision: ReviewApplyDecision): string {
  switch (decision) {
    case "pending":
      return "待用户选择是否将 review commit 应用到未暂存工作区。";
    case "not_needed":
      return "未产生需要创建 review commit 的修改。";
    case "not_prompted":
      return "未配置应用提示，review commit 已删除且未应用。";
    case "applied":
      return "review commit 已删除，修改已移动到未暂存工作区。";
    case "rejected":
      return "用户选择不应用，review commit 已删除。";
  }
}

function reportTimestamp(date: Date): string {
  return date.toISOString().replaceAll("-", "").replaceAll(":", "").replace(".", "-");
}

function resolveReportPath(
  workDir: string,
  timestamp: string,
  runCommand: GitCommandRunner,
): Result<string, AppError> {
  const relativeReportPath = `pre-commit-ai-review/reports/review-${timestamp}.md`;
  const result = runCommand(["rev-parse", "--show-toplevel"], workDir);
  if (result.isErr()) {
    return err(result.error);
  }

  if (result.value.exitCode !== 0) {
    const message =
      result.value.stderr.trim() || result.value.stdout.trim() || "git rev-parse failed";
    return err(gitError(message));
  }

  const repositoryRoot = result.value.stdout.trim();
  if (repositoryRoot.length === 0) {
    return err(gitError("git rev-parse returned an empty repository root"));
  }

  const absoluteRoot = isAbsolute(repositoryRoot) ? repositoryRoot : join(workDir, repositoryRoot);
  return ok(join(absoluteRoot, relativeReportPath));
}

export function buildReviewReportMarkdown(input: ReviewReportInput): string {
  const errorSummary = input.errorSummary.trim();
  const reviewCommitId = input.reviewCommitId ?? "(none)";

  return [
    "# AI Post-Commit Review Report",
    "",
    "## Commit IDs",
    "",
    `- User commit: ${input.userCommitId}`,
    `- Review commit: ${reviewCommitId}`,
    "",
    "## 本次提交的代码",
    "",
    "### Committed files",
    "",
    fileListOrNone(input.committedFilePaths),
    "",
    "### Committed diff",
    "",
    fencedBlock("diff", input.committedDiff),
    "",
    "## Review 的修改点",
    "",
    fencedBlock("diff", input.reviewDiff),
    "",
    "### Review comments",
    "",
    textOrNone(input.comments),
    "",
    "## 错误点总结",
    "",
    errorSummary.length > 0 ? errorSummary : "未发现明确错误点。",
    "",
    "## 应用决策",
    "",
    decisionText(input.applyDecision),
    "",
  ].join("\n");
}

export async function writeReviewReport(
  workDir: string,
  input: ReviewReportInput,
  options: WriteReviewReportOptions = {},
): Promise<Result<string, AppError>> {
  const dependencies = options.dependencies ?? defaultDependencies;
  const reportPathResult =
    options.reportPath === undefined
      ? resolveReportPath(workDir, reportTimestamp(dependencies.now()), dependencies.runGitCommand)
      : ok(options.reportPath);
  if (reportPathResult.isErr()) {
    return err(reportPathResult.error);
  }

  const reportPath = reportPathResult.value;
  const mkdirResult = await fromPromise(dependencies.mkdir(dirname(reportPath)), (cause) =>
    gitError(`Failed to create review report directory: ${String(cause)}`),
  );
  if (mkdirResult.isErr()) {
    return err(mkdirResult.error);
  }

  const writeResult = await fromPromise(
    dependencies.writeTextFile(reportPath, buildReviewReportMarkdown(input)),
    (cause) => gitError(`Failed to write review report: ${String(cause)}`),
  );
  if (writeResult.isErr()) {
    return err(writeResult.error);
  }

  return ok(reportPath);
}
