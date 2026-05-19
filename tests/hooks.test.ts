import { describe, expect, it } from "bun:test";
import { stat } from "node:fs/promises";

describe("git hooks", () => {
  it("runs AI review from the post-commit hook", async () => {
    const hookPath = ".githooks/post-commit";
    const hook = await Bun.file(hookPath).text();
    const hookStat = await stat(hookPath);

    expect(hook).toContain('"$BUN_BIN" src/index.ts');
    expect(hook).not.toContain('"$BUN_BIN" run check');
    expect(hookStat.mode & 0o111).not.toBe(0);
  });

  it("does not fail under set -u when PATH is missing", async () => {
    const hook = await Bun.file(".githooks/post-commit").text();
    const pathFallback = "$" + "{PATH:-}";

    expect(hook).toContain(pathFallback);
    expect(hook).not.toContain(":$PATH");
  });

  it("leaves the completed commit untouched when AI review fails", async () => {
    const hook = await Bun.file(".githooks/post-commit").text();

    expect(hook).toContain('if ! "$BUN_BIN" src/index.ts; then');
    expect(hook).toContain("AI review failed; commit was left untouched.");
    expect(hook.trimEnd()).toEndWith("exit 0");
  });
});
