import { z } from "zod/v4";
import type { AgentKind } from "../agents/types.ts";
import type { AppError } from "../types/errors.ts";
import { configError } from "../types/errors.ts";
import type { Result } from "../types/result.ts";
import { err, ok } from "../types/result.ts";

const ConfigSchema = z.object({
  defaultAgent: z.enum(["claude", "codex", "gemini"]).default("codex"),
  logLevel: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
  agentTimeoutMs: z.coerce.number().int().positive().default(600_000),
  claudePath: z.string().default("claude"),
  codexPath: z.string().default("codex"),
  geminiPath: z.string().default("gemini"),
});

export type Config = z.infer<typeof ConfigSchema>;

export function isAgentKind(value: string): value is AgentKind {
  return value === "claude" || value === "codex" || value === "gemini";
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Result<Config, AppError> {
  const raw = {
    defaultAgent: env["DEFAULT_AGENT"],
    logLevel: env["LOG_LEVEL"],
    agentTimeoutMs: env["AGENT_TIMEOUT_MS"],
    claudePath: env["CLAUDE_PATH"],
    codexPath: env["CODEX_PATH"],
    geminiPath: env["GEMINI_PATH"],
  };

  const result = ConfigSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    return err(configError(`Invalid configuration: ${issues}`));
  }

  return ok(result.data);
}
