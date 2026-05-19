import type { AppError } from "../types/errors.ts";
import { gitError } from "../types/errors.ts";
import type { Result } from "../types/result.ts";
import { err, fromThrowable, ok } from "../types/result.ts";

export interface GitCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface GitCommandOptions {
  readonly stdin?: string | undefined;
}

export type GitCommandRunner = (
  args: readonly string[],
  workDir: string,
  options?: GitCommandOptions,
) => Result<GitCommandResult, AppError>;

const textDecoder = new TextDecoder();

function formatUnknownError(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function commandFailure(args: readonly string[], result: GitCommandResult): AppError {
  const message = result.stderr.trim() || result.stdout.trim() || `git ${args.join(" ")} failed`;
  return gitError(message);
}

function readLatestStashOid(
  workDir: string,
  runCommand: GitCommandRunner,
): Result<string | null, AppError> {
  const args = ["stash", "list", "-1", "--format=%H"];
  const result = runCommand(args, workDir);
  if (result.isErr()) {
    return err(result.error);
  }

  if (result.value.exitCode !== 0) {
    return err(commandFailure(args, result.value));
  }

  const oid = result.value.stdout.trim();
  return ok(oid.length === 0 ? null : oid);
}

function resolveStashRefByOid(
  workDir: string,
  stashOid: string,
  runCommand: GitCommandRunner,
): Result<string, AppError> {
  const args = ["stash", "list", "--format=%gd%x00%H"];
  const result = runCommand(args, workDir);
  if (result.isErr()) {
    return err(result.error);
  }

  if (result.value.exitCode !== 0) {
    return err(commandFailure(args, result.value));
  }

  for (const line of result.value.stdout.split("\n")) {
    const separatorIndex = line.indexOf("\0");
    if (separatorIndex < 1) {
      continue;
    }

    const ref = line.slice(0, separatorIndex).trim();
    const oid = line.slice(separatorIndex + 1).trim();
    if (oid === stashOid && ref.length > 0) {
      return ok(ref);
    }
  }

  return err(gitError(`Cannot find stashed working tree changes: ${stashOid}`));
}

export function runGitCommand(
  args: readonly string[],
  workDir: string,
  options: GitCommandOptions = {},
): Result<GitCommandResult, AppError> {
  return fromThrowable(
    () =>
      Bun.spawnSync(["git", ...args], {
        cwd: workDir,
        stdin: options.stdin === undefined ? "ignore" : new Blob([options.stdin]),
        stdout: "pipe",
        stderr: "pipe",
      }),
    (cause) => gitError(`Failed to run git ${args.join(" ")}: ${formatUnknownError(cause)}`),
  )().map((process) => ({
    exitCode: process.exitCode,
    stdout: textDecoder.decode(process.stdout),
    stderr: textDecoder.decode(process.stderr),
  }));
}

export function readCurrentCommitId(
  workDir: string,
  runCommand: GitCommandRunner = runGitCommand,
): Result<string, AppError> {
  const args = ["rev-parse", "HEAD"];
  const result = runCommand(args, workDir);
  if (result.isErr()) {
    return err(result.error);
  }

  if (result.value.exitCode !== 0) {
    return err(commandFailure(args, result.value));
  }

  const commitId = result.value.stdout.trim();
  if (commitId.length === 0) {
    return err(gitError("git rev-parse HEAD returned an empty commit id"));
  }

  return ok(commitId);
}

export function readCommitDiff(
  workDir: string,
  commitId: string,
  runCommand: GitCommandRunner = runGitCommand,
): Result<string, AppError> {
  const args = ["show", "--format=", "--no-ext-diff", commitId, "--"];
  const result = runCommand(args, workDir);
  if (result.isErr()) {
    return err(result.error);
  }

  if (result.value.exitCode !== 0) {
    return err(commandFailure(args, result.value));
  }

  return ok(result.value.stdout);
}

export function readCommitMessage(
  workDir: string,
  commitId: string,
  runCommand: GitCommandRunner = runGitCommand,
): Result<string, AppError> {
  const args = ["log", "-1", "--format=%B", commitId];
  const result = runCommand(args, workDir);
  if (result.isErr()) {
    return err(result.error);
  }

  if (result.value.exitCode !== 0) {
    return err(commandFailure(args, result.value));
  }

  return ok(result.value.stdout);
}

export function readCommitFilePaths(
  workDir: string,
  commitId: string,
  runCommand: GitCommandRunner = runGitCommand,
): Result<readonly string[], AppError> {
  const args = ["show", "--format=", "--name-only", "--diff-filter=ACMRD", commitId, "--"];
  const result = runCommand(args, workDir);
  if (result.isErr()) {
    return err(result.error);
  }

  if (result.value.exitCode !== 0) {
    return err(commandFailure(args, result.value));
  }

  return ok(
    result.value.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
  );
}

function lines(text: string): readonly string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function readTrackedWorkingTreeFilePaths(
  workDir: string,
  runCommand: GitCommandRunner = runGitCommand,
): Result<readonly string[], AppError> {
  const unstagedArgs = ["diff", "--name-only", "--"];
  const unstagedResult = runCommand(unstagedArgs, workDir);
  if (unstagedResult.isErr()) {
    return err(unstagedResult.error);
  }

  if (unstagedResult.value.exitCode !== 0) {
    return err(commandFailure(unstagedArgs, unstagedResult.value));
  }

  const stagedArgs = ["diff", "--cached", "--name-only", "--"];
  const stagedResult = runCommand(stagedArgs, workDir);
  if (stagedResult.isErr()) {
    return err(stagedResult.error);
  }

  if (stagedResult.value.exitCode !== 0) {
    return err(commandFailure(stagedArgs, stagedResult.value));
  }

  return ok(
    Array.from(
      new Set([...lines(unstagedResult.value.stdout), ...lines(stagedResult.value.stdout)]),
    ),
  );
}

export function createReviewCommit(
  workDir: string,
  filePaths: readonly string[],
  userCommitId: string,
  runCommand: GitCommandRunner = runGitCommand,
): Result<string, AppError> {
  if (filePaths.length === 0) {
    return err(gitError("Cannot create an AI review commit without file paths"));
  }

  const commitArgs = [
    "commit",
    "--only",
    "-m",
    "chore: apply AI review fixes",
    "-m",
    `Reviewed commit: ${userCommitId}`,
    "--",
    ...filePaths,
  ];
  const commitResult = runCommand(commitArgs, workDir);
  if (commitResult.isErr()) {
    return err(commitResult.error);
  }

  if (commitResult.value.exitCode !== 0) {
    return err(commandFailure(commitArgs, commitResult.value));
  }

  return readCurrentCommitId(workDir, runCommand);
}

export function stashTrackedWorkingTreeChanges(
  workDir: string,
  filePaths: readonly string[],
  message: string,
  runCommand: GitCommandRunner = runGitCommand,
): Result<string | null, AppError> {
  if (filePaths.length === 0) {
    return ok(null);
  }

  const beforeStashOidResult = readLatestStashOid(workDir, runCommand);
  if (beforeStashOidResult.isErr()) {
    return err(beforeStashOidResult.error);
  }

  const pushArgs = ["stash", "push", "--message", message, "--", ...filePaths];
  const pushResult = runCommand(pushArgs, workDir);
  if (pushResult.isErr()) {
    return err(pushResult.error);
  }

  if (pushResult.value.exitCode !== 0) {
    return err(commandFailure(pushArgs, pushResult.value));
  }

  const afterStashOidResult = readLatestStashOid(workDir, runCommand);
  if (afterStashOidResult.isErr()) {
    return err(afterStashOidResult.error);
  }

  if (afterStashOidResult.value === null) {
    return err(gitError("git stash push did not produce a stash reference"));
  }

  if (afterStashOidResult.value === beforeStashOidResult.value) {
    return err(gitError("git stash push did not create a new stash entry"));
  }

  return ok(afterStashOidResult.value);
}

export function popTrackedWorkingTreeChanges(
  workDir: string,
  stashOid: string,
  runCommand: GitCommandRunner = runGitCommand,
): Result<void, AppError> {
  if (stashOid.trim().length === 0) {
    return err(gitError("Cannot restore tracked working tree changes without a stash reference"));
  }

  const stashRefResult = resolveStashRefByOid(workDir, stashOid.trim(), runCommand);
  if (stashRefResult.isErr()) {
    return err(stashRefResult.error);
  }

  const args = ["stash", "pop", "--index", stashRefResult.value];
  const result = runCommand(args, workDir);
  if (result.isErr()) {
    return err(result.error);
  }

  if (result.value.exitCode !== 0) {
    return err(commandFailure(args, result.value));
  }

  return ok(undefined);
}

export type ReviewCommitResetMode = "mixed" | "hard";

export function resetReviewCommitToUserCommit(
  workDir: string,
  userCommitId: string,
  mode: ReviewCommitResetMode,
  runCommand: GitCommandRunner = runGitCommand,
): Result<void, AppError> {
  const args = ["reset", `--${mode}`, userCommitId];
  const result = runCommand(args, workDir);
  if (result.isErr()) {
    return err(result.error);
  }

  if (result.value.exitCode !== 0) {
    return err(commandFailure(args, result.value));
  }

  return ok(undefined);
}

export function readWorkingTreeDiff(
  workDir: string,
  filePaths: readonly string[],
  runCommand: GitCommandRunner = runGitCommand,
): Result<string, AppError> {
  if (filePaths.length === 0) {
    return ok("");
  }

  const args = ["diff", "HEAD", "--", ...filePaths];
  const result = runCommand(args, workDir);
  if (result.isErr()) {
    return err(result.error);
  }

  if (result.value.exitCode !== 0) {
    return err(commandFailure(args, result.value));
  }

  return ok(result.value.stdout);
}
