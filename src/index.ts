#!/usr/bin/env bun
import { runCli } from "./cli.ts";

export { runPreCommitReview } from "./review/pre-commit.ts";
export { runCli };

if (import.meta.main) {
  const exitCode = await runCli(process.argv.slice(2));
  process.exit(exitCode);
}
