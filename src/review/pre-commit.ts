import { parseCodexReviewComments } from "../agents/codex.ts";
import { spawnAgent as spawnAgentProcess } from "../agents/runner.ts";
import type {
  AgentConfig,
  AgentKind,
  AgentOutputHandler,
  AgentProcess,
  AgentResult,
  AgentType,
} from "../agents/types.ts";
import type { Config } from "../config/config.ts";
import type { AppError } from "../types/errors.ts";
import { agentError, gitError } from "../types/errors.ts";
import type { Result } from "../types/result.ts";
import { err, fromPromise, ok } from "../types/result.ts";
import {
  createReviewCommit as createGitReviewCommit,
  popTrackedWorkingTreeChanges as popGitTrackedWorkingTreeChanges,
  type ReviewCommitResetMode,
  readCommitDiff as readGitCommitDiff,
  readCommitFilePaths as readGitCommitFilePaths,
  readCommitMessage as readGitCommitMessage,
  readCurrentCommitId as readGitCurrentCommitId,
  readTrackedWorkingTreeFilePaths as readGitTrackedWorkingTreeFilePaths,
  readWorkingTreeDiff as readGitWorkingTreeDiff,
  resetReviewCommitToUserCommit as resetGitReviewCommitToUserCommit,
  stashTrackedWorkingTreeChanges as stashGitTrackedWorkingTreeChanges,
} from "./git.ts";
import {
  type ReviewApplyDecision,
  type ReviewReportInput,
  writeReviewReport as writeReviewReportFile,
} from "./report.ts";

export interface ReviewChangePrompt {
  readonly workDir: string;
  readonly userCommitId: string;
  readonly reviewCommitId: string;
  readonly committedFilePaths: readonly string[];
  readonly reviewDiff: string;
  readonly comments: string;
  readonly reportPath: string | null;
}

export type ConfirmApplyReviewChanges = (
  change: ReviewChangePrompt,
) => Promise<Result<boolean, AppError>>;

export type ReviewStatus =
  | {
      readonly kind: "reviewing_commit";
      readonly agent: AgentKind;
      readonly commitId: string;
      readonly fileCount: number;
    }
  | {
      readonly kind: "no_changes";
    }
  | {
      readonly kind: "review_commit_created";
      readonly commitId: string;
    }
  | {
      readonly kind: "report_written";
      readonly path: string;
    }
  | {
      readonly kind: "applied";
    }
  | {
      readonly kind: "rejected";
    }
  | {
      readonly kind: "discarded";
    };

export type ReviewStatusHandler = (status: ReviewStatus) => void;

export interface PreCommitReviewOptions {
  readonly workDir: string;
  readonly config: Config;
  readonly agent?: AgentKind | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly onAgentOutput?: AgentOutputHandler | undefined;
  readonly onReviewStatus?: ReviewStatusHandler | undefined;
  readonly confirmApplyReviewChanges?: ConfirmApplyReviewChanges | undefined;
}

export interface PreCommitReviewResult {
  readonly skipped: boolean;
  readonly commitAllowed: boolean;
  readonly comments: string;
}

export interface PreCommitReviewDependencies {
  readonly readCurrentCommitId: (workDir: string) => Result<string, AppError>;
  readonly readCommitMessage: (workDir: string, commitId: string) => Result<string, AppError>;
  readonly readCommitDiff: (workDir: string, commitId: string) => Result<string, AppError>;
  readonly readCommitFilePaths: (
    workDir: string,
    commitId: string,
  ) => Result<readonly string[], AppError>;
  readonly readTrackedWorkingTreeFilePaths: (
    workDir: string,
  ) => Result<readonly string[], AppError>;
  readonly readWorkingTreeDiff: (
    workDir: string,
    filePaths: readonly string[],
  ) => Result<string, AppError>;
  readonly stashTrackedWorkingTreeChanges: (
    workDir: string,
    filePaths: readonly string[],
    message: string,
  ) => Result<string | null, AppError>;
  readonly popTrackedWorkingTreeChanges: (
    workDir: string,
    stashOid: string,
  ) => Result<void, AppError>;
  readonly spawnAgent: (config: AgentConfig) => Result<AgentProcess, AppError>;
  readonly createReviewCommit: (
    workDir: string,
    filePaths: readonly string[],
    userCommitId: string,
  ) => Result<string, AppError>;
  readonly resetReviewCommitToUserCommit: (
    workDir: string,
    userCommitId: string,
    mode: ReviewCommitResetMode,
  ) => Result<void, AppError>;
  readonly writeReviewReport?: (
    workDir: string,
    report: ReviewReportInput,
    reportPath?: string | undefined,
  ) => Promise<Result<string, AppError>>;
}

const PRE_COMMIT_SYSTEM_PROMPT = [
  "You are a post-commit code reviewer running inside a local git repository.",
  "Review only the committed changes provided by the user prompt.",
  "If code is clearly unsuitable, edit the affected files directly.",
  "Keep edits narrow and limited to files that are part of the reviewed commit.",
  "Do not stage files or change the git index.",
  "Leave all fixes as working tree edits for the review tool to commit separately.",
  "Do not create commits, branches, tags, or pull requests.",
  "Do not wait for interactive input.",
  "Print concise review comments describing what you changed or why the commit is acceptable.",
].join("\n");

const defaultDependencies: PreCommitReviewDependencies = {
  readCurrentCommitId: readGitCurrentCommitId,
  readCommitMessage: readGitCommitMessage,
  readCommitDiff: readGitCommitDiff,
  readCommitFilePaths: readGitCommitFilePaths,
  readTrackedWorkingTreeFilePaths: readGitTrackedWorkingTreeFilePaths,
  readWorkingTreeDiff: readGitWorkingTreeDiff,
  stashTrackedWorkingTreeChanges: stashGitTrackedWorkingTreeChanges,
  popTrackedWorkingTreeChanges: popGitTrackedWorkingTreeChanges,
  spawnAgent: spawnAgentProcess,
  createReviewCommit: createGitReviewCommit,
  resetReviewCommitToUserCommit: resetGitReviewCommitToUserCommit,
  writeReviewReport(workDir, report, reportPath) {
    return writeReviewReportFile(workDir, report, { reportPath });
  },
};

function agentTypeFor(kind: AgentKind, model?: string, effort?: string): AgentType {
  switch (kind) {
    case "claude":
      return { kind, model, effort };
    case "codex":
      return { kind, model, effort };
    case "gemini":
      return { kind, model, effort };
  }
}

function buildAgentEnv(config: Config): Readonly<Record<string, string>> {
  return {
    CLAUDE_PATH: config.claudePath,
    CODEX_PATH: config.codexPath,
    GEMINI_PATH: config.geminiPath,
  };
}

function buildReviewPrompt(
  userCommitId: string,
  committedFilePaths: readonly string[],
  committedDiff: string,
): string {
  const fileList = committedFilePaths.length > 0 ? committedFilePaths.join("\n") : "(none)";

  return [
    "Review the current commit after git commit has already completed.",
    "",
    `User commit id: ${userCommitId}`,
    "",
    "Requirements:",
    "- Fix clearly incorrect, unsafe, or low-quality code directly in the working tree.",
    "- Leave acceptable code unchanged.",
    "- Do not run git add or otherwise stage your edits.",
    "- The review tool will create a temporary local commit from your edits.",
    "- The developer will decide whether that temporary commit should be moved back into the working tree.",
    "- Keep comments specific and actionable.",
    "- Do not modify files outside the committed file list.",
    "",
    "Committed files:",
    fileList,
    "",
    "Committed diff:",
    "```diff",
    committedDiff,
    "```",
  ].join("\n");
}

function rawCommentsFromResult(result: AgentResult): string {
  const stdout = result.stdout.trim();
  const stderr = result.stderr.trim();

  if (stdout.length > 0 && stderr.length > 0) {
    return `${stdout}\n${stderr}`;
  }

  if (stdout.length > 0) {
    return stdout;
  }

  if (stderr.length > 0) {
    return stderr;
  }

  return "AI review completed without comments.";
}

function commentsFromResult(result: AgentResult, agentKind: AgentKind): string {
  switch (agentKind) {
    case "codex": {
      const comments = parseCodexReviewComments(result.stdout);
      return comments ?? rawCommentsFromResult(result);
    }
    case "claude":
      return rawCommentsFromResult(result);
    case "gemini":
      return rawCommentsFromResult(result);
  }
}

function commentsWithAppliedNotice(comments: string): string {
  return [
    comments,
    "",
    "AI review changes were moved to the unstaged working tree; inspect and commit them if desired.",
  ].join("\n");
}

function commentsWithRejectedNotice(comments: string): string {
  return [
    comments,
    "",
    "AI review changes were discarded and the temporary review commit was deleted.",
  ].join("\n");
}

function commentsWithNotPromptedNotice(comments: string): string {
  return [
    comments,
    "",
    "AI review changes were discarded because no apply prompt was configured.",
  ].join("\n");
}

function commentsWithReportPath(comments: string, reportPath: string): string {
  return [comments, "", `AI review report: ${reportPath}`].join("\n");
}

function shouldAppendReportPathToComments(options: PreCommitReviewOptions): boolean {
  return options.confirmApplyReviewChanges === undefined;
}

function emitReviewStatus(options: PreCommitReviewOptions, status: ReviewStatus): void {
  options.onReviewStatus?.(status);
}

function isTemporaryReviewCommitMessage(message: string): boolean {
  const normalized = message.trim();
  return (
    normalized.startsWith("chore: apply AI review fixes") && normalized.includes("Reviewed commit:")
  );
}

function validateAgentResult(
  result: AgentResult,
  agentKind: AgentKind,
): Result<AgentResult, AppError> {
  if (result.exitCode === 0) {
    return ok(result);
  }

  const stderr = result.stderr.trim();
  const stdout = result.stdout.trim();
  return err(
    agentError(
      stderr || stdout || `Agent exited with code ${result.exitCode}`,
      agentKind,
      result.exitCode,
    ),
  );
}

async function awaitAgentResult(
  process: AgentProcess,
  agentKind: AgentKind,
): Promise<Result<AgentResult, AppError>> {
  return fromPromise(process.result, () =>
    agentError("Agent process promise rejected", agentKind, -1),
  ).match(
    (value) => value,
    (error) => err(error),
  );
}

async function determineApplyDecision(
  options: PreCommitReviewOptions,
  dependencies: PreCommitReviewDependencies,
  userCommitId: string,
  reviewCommitId: string,
  committedFilePaths: readonly string[],
  reviewDiff: string,
  comments: string,
  reportPath: string | null,
): Promise<Result<ReviewApplyDecision, AppError>> {
  if (options.confirmApplyReviewChanges === undefined) {
    const resetResult = dependencies.resetReviewCommitToUserCommit(
      options.workDir,
      userCommitId,
      "hard",
    );
    if (resetResult.isErr()) {
      return err(resetResult.error);
    }

    emitReviewStatus(options, { kind: "discarded" });
    return ok("not_prompted");
  }

  const confirmation = await options.confirmApplyReviewChanges({
    workDir: options.workDir,
    userCommitId,
    reviewCommitId,
    committedFilePaths,
    reviewDiff,
    comments,
    reportPath,
  });
  if (confirmation.isErr()) {
    const resetResult = dependencies.resetReviewCommitToUserCommit(
      options.workDir,
      userCommitId,
      "hard",
    );
    if (resetResult.isErr()) {
      return err(resetResult.error);
    }

    return err(confirmation.error);
  }

  if (confirmation.value) {
    const resetResult = dependencies.resetReviewCommitToUserCommit(
      options.workDir,
      userCommitId,
      "mixed",
    );
    if (resetResult.isErr()) {
      return err(resetResult.error);
    }

    emitReviewStatus(options, { kind: "applied" });
    return ok("applied");
  }

  const resetResult = dependencies.resetReviewCommitToUserCommit(
    options.workDir,
    userCommitId,
    "hard",
  );
  if (resetResult.isErr()) {
    return err(resetResult.error);
  }

  emitReviewStatus(options, { kind: "rejected" });
  return ok("rejected");
}

function reviewOutcomeComments(comments: string, applyDecision: ReviewApplyDecision): string {
  switch (applyDecision) {
    case "pending":
      return comments;
    case "not_needed":
      return comments;
    case "not_prompted":
      return commentsWithNotPromptedNotice(comments);
    case "applied":
      return commentsWithAppliedNotice(comments);
    case "rejected":
      return commentsWithRejectedNotice(comments);
  }
}

async function writeReportIfConfigured(
  dependencies: PreCommitReviewDependencies,
  workDir: string,
  report: ReviewReportInput,
  reportPath?: string | undefined,
): Promise<Result<string | null, AppError>> {
  if (dependencies.writeReviewReport === undefined) {
    return ok(null);
  }

  const reportResult = await dependencies.writeReviewReport(workDir, report, reportPath);
  if (reportResult.isErr()) {
    return err(reportResult.error);
  }

  return ok(reportResult.value);
}

interface CommitReviewSource {
  readonly userCommitId: string;
  readonly committedDiff: string;
  readonly committedFilePaths: readonly string[];
  readonly initialWorkingTreeDiff: string;
  readonly unrelatedTrackedFilePaths: readonly string[];
}

type LoadCommitReviewSourceResult =
  | {
      readonly kind: "skipped";
    }
  | {
      readonly kind: "review_commit";
    }
  | {
      readonly kind: "dirty";
    }
  | {
      readonly kind: "ready";
      readonly source: CommitReviewSource;
    };

function loadCommitReviewSource(
  workDir: string,
  dependencies: PreCommitReviewDependencies,
): Result<LoadCommitReviewSourceResult, AppError> {
  const userCommitIdResult = dependencies.readCurrentCommitId(workDir);
  if (userCommitIdResult.isErr()) {
    return err(userCommitIdResult.error);
  }

  const commitMessageResult = dependencies.readCommitMessage(workDir, userCommitIdResult.value);
  if (commitMessageResult.isErr()) {
    return err(commitMessageResult.error);
  }

  if (isTemporaryReviewCommitMessage(commitMessageResult.value)) {
    return ok({ kind: "review_commit" });
  }

  const committedDiffResult = dependencies.readCommitDiff(workDir, userCommitIdResult.value);
  if (committedDiffResult.isErr()) {
    return err(committedDiffResult.error);
  }

  if (committedDiffResult.value.trim().length === 0) {
    return ok({ kind: "skipped" });
  }

  const committedFilePathsResult = dependencies.readCommitFilePaths(
    workDir,
    userCommitIdResult.value,
  );
  if (committedFilePathsResult.isErr()) {
    return err(committedFilePathsResult.error);
  }

  const initialWorkingTreeDiffResult = dependencies.readWorkingTreeDiff(
    workDir,
    committedFilePathsResult.value,
  );
  if (initialWorkingTreeDiffResult.isErr()) {
    return err(initialWorkingTreeDiffResult.error);
  }

  if (initialWorkingTreeDiffResult.value.trim().length > 0) {
    return ok({ kind: "dirty" });
  }

  const trackedWorkingTreeFilePathsResult = dependencies.readTrackedWorkingTreeFilePaths(workDir);
  if (trackedWorkingTreeFilePathsResult.isErr()) {
    return err(trackedWorkingTreeFilePathsResult.error);
  }

  const committedFilePathSet = new Set(committedFilePathsResult.value);
  const unrelatedTrackedFilePaths = trackedWorkingTreeFilePathsResult.value.filter(
    (filePath) => !committedFilePathSet.has(filePath),
  );

  return ok({
    kind: "ready",
    source: {
      userCommitId: userCommitIdResult.value,
      committedDiff: committedDiffResult.value,
      committedFilePaths: committedFilePathsResult.value,
      initialWorkingTreeDiff: initialWorkingTreeDiffResult.value,
      unrelatedTrackedFilePaths,
    },
  });
}

function reviewStashMessage(userCommitId: string): string {
  return `review:${userCommitId}`;
}

async function runAgentReview(
  options: PreCommitReviewOptions,
  dependencies: PreCommitReviewDependencies,
  source: CommitReviewSource,
  agentKind: AgentKind,
): Promise<Result<string, AppError>> {
  const spawnResult = dependencies.spawnAgent({
    agent: agentTypeFor(agentKind, options.model, options.effort),
    workDir: options.workDir,
    prompt: buildReviewPrompt(source.userCommitId, source.committedFilePaths, source.committedDiff),
    systemPrompt: PRE_COMMIT_SYSTEM_PROMPT,
    env: buildAgentEnv(options.config),
    timeoutMs: options.config.agentTimeoutMs,
    onOutput: options.onAgentOutput,
  });
  if (spawnResult.isErr()) {
    return err(spawnResult.error);
  }

  const agentResult = await awaitAgentResult(spawnResult.value, agentKind);
  if (agentResult.isErr()) {
    return err(agentResult.error);
  }

  const validatedAgentResult = validateAgentResult(agentResult.value, agentKind);
  if (validatedAgentResult.isErr()) {
    return err(validatedAgentResult.error);
  }

  return ok(commentsFromResult(validatedAgentResult.value, agentKind));
}

function discardAgentReviewChanges(
  options: PreCommitReviewOptions,
  dependencies: PreCommitReviewDependencies,
  userCommitId: string,
): Result<void, AppError> {
  return dependencies.resetReviewCommitToUserCommit(options.workDir, userCommitId, "hard");
}

function verifyAgentChangedOnlyCommittedFiles(
  options: PreCommitReviewOptions,
  dependencies: PreCommitReviewDependencies,
  source: CommitReviewSource,
  agentKind: AgentKind,
): Result<void, AppError> {
  const changedFilePathsResult = dependencies.readTrackedWorkingTreeFilePaths(options.workDir);
  if (changedFilePathsResult.isErr()) {
    return err(changedFilePathsResult.error);
  }

  const outOfScopeFilePaths = changedFilePathsResult.value.filter(
    (filePath) => !source.committedFilePaths.includes(filePath),
  );
  if (outOfScopeFilePaths.length === 0) {
    return ok(undefined);
  }

  const discardResult = discardAgentReviewChanges(options, dependencies, source.userCommitId);
  if (discardResult.isErr()) {
    return err(discardResult.error);
  }

  return err(
    agentError(
      `AI review modified files outside the reviewed commit: ${outOfScopeFilePaths.join(", ")}`,
      agentKind,
      -1,
    ),
  );
}

async function finishWithoutReviewCommit(
  options: PreCommitReviewOptions,
  comments: string,
): Promise<Result<PreCommitReviewResult, AppError>> {
  emitReviewStatus(options, { kind: "no_changes" });

  return ok({
    skipped: false,
    commitAllowed: true,
    comments,
  });
}

async function finishWithReviewCommit(
  options: PreCommitReviewOptions,
  dependencies: PreCommitReviewDependencies,
  source: CommitReviewSource,
  reviewDiff: string,
  comments: string,
): Promise<Result<PreCommitReviewResult, AppError>> {
  const reviewCommitIdResult = dependencies.createReviewCommit(
    options.workDir,
    source.committedFilePaths,
    source.userCommitId,
  );
  if (reviewCommitIdResult.isErr()) {
    const discardResult = discardAgentReviewChanges(options, dependencies, source.userCommitId);
    if (discardResult.isErr()) {
      return err(discardResult.error);
    }

    return err(reviewCommitIdResult.error);
  }

  emitReviewStatus(options, {
    kind: "review_commit_created",
    commitId: reviewCommitIdResult.value,
  });

  const pendingReportResult = await writeReportIfConfigured(dependencies, options.workDir, {
    userCommitId: source.userCommitId,
    reviewCommitId: reviewCommitIdResult.value,
    committedFilePaths: source.committedFilePaths,
    committedDiff: source.committedDiff,
    reviewDiff,
    comments,
    errorSummary: comments,
    applyDecision: "pending",
  });
  if (pendingReportResult.isErr()) {
    const discardResult = discardAgentReviewChanges(options, dependencies, source.userCommitId);
    if (discardResult.isErr()) {
      return err(discardResult.error);
    }

    return err(pendingReportResult.error);
  }

  if (pendingReportResult.value !== null) {
    emitReviewStatus(options, { kind: "report_written", path: pendingReportResult.value });
  }

  const applyDecision = await determineApplyDecision(
    options,
    dependencies,
    source.userCommitId,
    reviewCommitIdResult.value,
    source.committedFilePaths,
    reviewDiff,
    comments,
    pendingReportResult.value,
  );
  if (applyDecision.isErr()) {
    return err(applyDecision.error);
  }

  const outcomeComments = reviewOutcomeComments(comments, applyDecision.value);
  const reportResult = await writeReportIfConfigured(
    dependencies,
    options.workDir,
    {
      userCommitId: source.userCommitId,
      reviewCommitId: reviewCommitIdResult.value,
      committedFilePaths: source.committedFilePaths,
      committedDiff: source.committedDiff,
      reviewDiff,
      comments,
      errorSummary: comments,
      applyDecision: applyDecision.value,
    },
    pendingReportResult.value ?? undefined,
  );
  if (reportResult.isErr()) {
    return err(reportResult.error);
  }

  const finalComments =
    reportResult.value === null || !shouldAppendReportPathToComments(options)
      ? outcomeComments
      : commentsWithReportPath(outcomeComments, reportResult.value);

  return ok({
    skipped: false,
    commitAllowed: true,
    comments: finalComments,
  });
}

function restoreStashedTrackedChanges(
  options: PreCommitReviewOptions,
  dependencies: PreCommitReviewDependencies,
  stashOid: string | null,
  originalError?: AppError | undefined,
): Result<void, AppError> {
  if (stashOid === null) {
    return ok(undefined);
  }

  const popResult = dependencies.popTrackedWorkingTreeChanges(options.workDir, stashOid);
  if (popResult.isErr()) {
    const message =
      originalError === undefined
        ? `Failed to restore stashed working tree changes: ${popResult.error.message}`
        : `Failed to restore stashed working tree changes: ${popResult.error.message}. Original review error: ${originalError.message}`;
    return err(gitError(message));
  }

  return ok(undefined);
}

async function runReadyCommitReview(
  options: PreCommitReviewOptions,
  dependencies: PreCommitReviewDependencies,
  source: CommitReviewSource,
): Promise<Result<PreCommitReviewResult, AppError>> {
  const agentKind = options.agent ?? options.config.defaultAgent;
  emitReviewStatus(options, {
    kind: "reviewing_commit",
    agent: agentKind,
    commitId: source.userCommitId,
    fileCount: source.committedFilePaths.length,
  });

  const commentsResult = await runAgentReview(options, dependencies, source, agentKind);
  if (commentsResult.isErr()) {
    return err(commentsResult.error);
  }

  const scopeResult = verifyAgentChangedOnlyCommittedFiles(
    options,
    dependencies,
    source,
    agentKind,
  );
  if (scopeResult.isErr()) {
    return err(scopeResult.error);
  }

  const reviewWorkingTreeDiffResult = dependencies.readWorkingTreeDiff(
    options.workDir,
    source.committedFilePaths,
  );
  if (reviewWorkingTreeDiffResult.isErr()) {
    return err(reviewWorkingTreeDiffResult.error);
  }

  if (reviewWorkingTreeDiffResult.value === source.initialWorkingTreeDiff) {
    return await finishWithoutReviewCommit(options, commentsResult.value);
  }

  return await finishWithReviewCommit(
    options,
    dependencies,
    source,
    reviewWorkingTreeDiffResult.value,
    commentsResult.value,
  );
}

export async function runPreCommitReview(
  options: PreCommitReviewOptions,
  dependencies: PreCommitReviewDependencies = defaultDependencies,
): Promise<Result<PreCommitReviewResult, AppError>> {
  const sourceResult = loadCommitReviewSource(options.workDir, dependencies);
  if (sourceResult.isErr()) {
    return err(sourceResult.error);
  }

  switch (sourceResult.value.kind) {
    case "skipped":
      return ok({
        skipped: true,
        commitAllowed: true,
        comments: "No committed changes to review.",
      });
    case "review_commit":
      return ok({
        skipped: true,
        commitAllowed: true,
        comments: "AI review skipped for the temporary review commit.",
      });
    case "dirty":
      return ok({
        skipped: true,
        commitAllowed: true,
        comments:
          "AI review skipped because committed files already have working tree changes. Commit was left untouched.",
      });
    case "ready":
      break;
  }

  const source = sourceResult.value.source;
  const stashOidResult = dependencies.stashTrackedWorkingTreeChanges(
    options.workDir,
    source.unrelatedTrackedFilePaths,
    reviewStashMessage(source.userCommitId),
  );
  if (stashOidResult.isErr()) {
    return err(stashOidResult.error);
  }

  const reviewResult = await runReadyCommitReview(options, dependencies, source);
  const restoreResult = restoreStashedTrackedChanges(
    options,
    dependencies,
    stashOidResult.value,
    reviewResult.isErr() ? reviewResult.error : undefined,
  );
  if (restoreResult.isErr()) {
    return err(restoreResult.error);
  }

  return reviewResult;
}
