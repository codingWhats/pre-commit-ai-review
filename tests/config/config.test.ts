import { describe, expect, it } from "bun:test";
import { loadConfig } from "../../src/config/config.ts";

describe("loadConfig", () => {
  it("uses local pre-commit review defaults", () => {
    const result = loadConfig({});

    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return;
    }

    expect(result.value).toEqual({
      defaultAgent: "codex",
      logLevel: "info",
      agentTimeoutMs: 600_000,
      claudePath: "claude",
      codexPath: "codex",
      geminiPath: "gemini",
    });
  });

  it("loads agent path and timeout overrides from env", () => {
    const result = loadConfig({
      DEFAULT_AGENT: "claude",
      LOG_LEVEL: "debug",
      AGENT_TIMEOUT_MS: "120000",
      CLAUDE_PATH: "/opt/bin/claude",
      CODEX_PATH: "/opt/bin/codex",
      GEMINI_PATH: "/opt/bin/gemini",
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return;
    }

    expect(result.value.defaultAgent).toBe("claude");
    expect(result.value.logLevel).toBe("debug");
    expect(result.value.agentTimeoutMs).toBe(120_000);
    expect(result.value.claudePath).toBe("/opt/bin/claude");
    expect(result.value.codexPath).toBe("/opt/bin/codex");
    expect(result.value.geminiPath).toBe("/opt/bin/gemini");
  });

  it("rejects unsupported default agents", () => {
    const result = loadConfig({ DEFAULT_AGENT: "openai" });

    expect(result.isErr()).toBe(true);
    if (result.isOk()) {
      return;
    }

    expect(result.error.kind).toBe("config_error");
    expect(result.error.message).toContain("defaultAgent");
  });
});
