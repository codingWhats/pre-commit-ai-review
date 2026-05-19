import { describe, expect, it } from "bun:test";
import {
  createReviewCommit,
  type GitCommandRunner,
  popTrackedWorkingTreeChanges,
  readCommitDiff,
  readCommitFilePaths,
  readCommitMessage,
  readCurrentCommitId,
  readTrackedWorkingTreeFilePaths,
  readWorkingTreeDiff,
  resetReviewCommitToUserCommit,
  stashTrackedWorkingTreeChanges,
} from "../../src/review/git.ts";
import { gitError } from "../../src/types/errors.ts";
import { err, ok } from "../../src/types/result.ts";

describe("git review helpers", () => {
  it("reads the current commit id and committed diff without using a shell", () => {
    const recordedCommands: string[][] = [];
    const runCommand: GitCommandRunner = (args, workDir) => {
      recordedCommands.push([...args, workDir]);
      if (args[0] === "rev-parse") {
        return ok({ exitCode: 0, stdout: "abc123\n", stderr: "" });
      }

      return ok({ exitCode: 0, stdout: "diff --git a/file.ts b/file.ts\n+fix\n", stderr: "" });
    };

    expect(readCurrentCommitId("/repo", runCommand)).toEqual(ok("abc123"));
    expect(readCommitDiff("/repo", "abc123", runCommand)).toEqual(
      ok("diff --git a/file.ts b/file.ts\n+fix\n"),
    );
    expect(recordedCommands).toEqual([
      ["rev-parse", "HEAD", "/repo"],
      ["show", "--format=", "--no-ext-diff", "abc123", "--", "/repo"],
    ]);
  });

  it("reads a commit message", () => {
    const recordedCommands: string[][] = [];
    const runCommand: GitCommandRunner = (args, workDir) => {
      recordedCommands.push([...args, workDir]);
      return ok({ exitCode: 0, stdout: "feat: user commit\n\nbody\n", stderr: "" });
    };

    expect(readCommitMessage("/repo", "abc123", runCommand)).toEqual(
      ok("feat: user commit\n\nbody\n"),
    );
    expect(recordedCommands).toEqual([["log", "-1", "--format=%B", "abc123", "/repo"]]);
  });

  it("creates a review commit with only reviewed paths and can reset it back to the user commit", () => {
    const recordedCommands: Array<{
      readonly args: readonly string[];
      readonly workDir: string;
    }> = [];
    const runCommand: GitCommandRunner = (args, workDir) => {
      recordedCommands.push({ args, workDir });
      if (args[0] === "rev-parse") {
        return ok({ exitCode: 0, stdout: "review456\n", stderr: "" });
      }

      return ok({ exitCode: 0, stdout: "", stderr: "" });
    };

    expect(createReviewCommit("/repo", ["src/app.ts"], "user123", runCommand)).toEqual(
      ok("review456"),
    );
    expect(resetReviewCommitToUserCommit("/repo", "user123", "mixed", runCommand)).toEqual(
      ok(undefined),
    );
    expect(recordedCommands).toEqual([
      {
        args: [
          "commit",
          "--only",
          "-m",
          "chore: apply AI review fixes",
          "-m",
          "Reviewed commit: user123",
          "--",
          "src/app.ts",
        ],
        workDir: "/repo",
      },
      { args: ["rev-parse", "HEAD"], workDir: "/repo" },
      { args: ["reset", "--mixed", "user123"], workDir: "/repo" },
    ]);
  });

  it("stashes tracked working tree changes for unrelated paths and restores them later", () => {
    const recordedCommands: string[][] = [];
    let latestStashReads = 0;
    const runCommand: GitCommandRunner = (args, workDir) => {
      recordedCommands.push([...args, workDir]);
      if (args[0] === "stash" && args[1] === "list" && args.includes("-1")) {
        latestStashReads += 1;
        return ok({
          exitCode: 0,
          stdout: latestStashReads === 1 ? "older-stash-oid\n" : "created-stash-oid\n",
          stderr: "",
        });
      }

      if (args[0] === "stash" && args[1] === "list") {
        return ok({
          exitCode: 0,
          stdout: "stash@{0}\0newer-stash-oid\nstash@{1}\0created-stash-oid\n",
          stderr: "",
        });
      }

      return ok({ exitCode: 0, stdout: "", stderr: "" });
    };

    expect(
      stashTrackedWorkingTreeChanges("/repo", ["src/local.ts"], "review:user123", runCommand),
    ).toEqual(ok("created-stash-oid"));
    expect(popTrackedWorkingTreeChanges("/repo", "created-stash-oid", runCommand)).toEqual(
      ok(undefined),
    );
    expect(recordedCommands).toEqual([
      ["stash", "list", "-1", "--format=%H", "/repo"],
      ["stash", "push", "--message", "review:user123", "--", "src/local.ts", "/repo"],
      ["stash", "list", "-1", "--format=%H", "/repo"],
      ["stash", "list", "--format=%gd%x00%H", "/repo"],
      ["stash", "pop", "--index", "stash@{1}", "/repo"],
    ]);
  });

  it("errors when stash push does not create a new stash entry", () => {
    const result = stashTrackedWorkingTreeChanges("/repo", ["src/local.ts"], "review:user123", () =>
      ok({ exitCode: 0, stdout: "same-stash-oid\n", stderr: "" }),
    );

    expect(result).toEqual(err(gitError("git stash push did not create a new stash entry")));
  });

  it("returns committed file paths for a commit", () => {
    const result = readCommitFilePaths("/repo", "abc123", () =>
      ok({ exitCode: 0, stdout: "src/a.ts\n\nsrc/b.ts\n", stderr: "" }),
    );

    expect(result).toEqual(ok(["src/a.ts", "src/b.ts"]));
  });

  it("reads tracked working tree file paths from unstaged and staged changes", () => {
    const recordedCommands: string[][] = [];
    const runCommand: GitCommandRunner = (args, workDir) => {
      recordedCommands.push([...args, workDir]);
      if (args.includes("--cached")) {
        return ok({ exitCode: 0, stdout: "src/b.ts\nsrc/a.ts\n", stderr: "" });
      }

      return ok({ exitCode: 0, stdout: "src/a.ts\n", stderr: "" });
    };

    const result = readTrackedWorkingTreeFilePaths("/repo", runCommand);

    expect(result).toEqual(ok(["src/a.ts", "src/b.ts"]));
    expect(recordedCommands).toEqual([
      ["diff", "--name-only", "--", "/repo"],
      ["diff", "--cached", "--name-only", "--", "/repo"],
    ]);
  });

  it("reads working tree diff for committed files", () => {
    const recordedCommands: string[][] = [];
    const runCommand: GitCommandRunner = (args, workDir) => {
      recordedCommands.push([...args, workDir]);
      return ok({ exitCode: 0, stdout: "diff --git a/src/a.ts b/src/a.ts\n+fix\n", stderr: "" });
    };

    const result = readWorkingTreeDiff("/repo", ["src/a.ts", "src/b.ts"], runCommand);

    expect(result).toEqual(ok("diff --git a/src/a.ts b/src/a.ts\n+fix\n"));
    expect(recordedCommands).toEqual([["diff", "HEAD", "--", "src/a.ts", "src/b.ts", "/repo"]]);
  });

  it("surfaces non-zero git command failures", () => {
    const result = readCommitDiff("/repo", "abc123", () =>
      ok({ exitCode: 128, stdout: "", stderr: "not a git repository" }),
    );

    expect(result).toEqual(err(gitError("not a git repository")));
  });
});
