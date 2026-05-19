import { z } from "zod/v4";
import { fromThrowable } from "../types/result.ts";
import type { AgentAdapter, AgentCommand, AgentConfig } from "./types.ts";

const CodexAgentMessageEventSchema = z.union([
  z
    .object({
      type: z.literal("item.completed"),
      item: z.object({
        type: z.literal("agent_message"),
        text: z.string(),
      }),
    })
    .transform((event) => event.item.text),
  z
    .object({
      type: z.literal("agent_message"),
      text: z.string(),
    })
    .transform((event) => event.text),
]);

const CodexEventSchema = z.object({
  type: z.string(),
});

const CodexConversationEventSchema = z.union([
  z
    .object({
      type: z.literal("thread.started"),
      thread_id: z.string(),
    })
    .transform((event) => event.thread_id),
  z
    .object({
      type: z.literal("session.started"),
      session_id: z.string(),
    })
    .transform((event) => event.session_id),
  z
    .object({
      type: z.literal("conversation.started"),
      conversation_id: z.string(),
    })
    .transform((event) => event.conversation_id),
]);

const CodexNoticeEventSchema = z.union([
  z
    .object({
      type: z.literal("error"),
      message: z.string(),
    })
    .transform((event) => event.message),
  z
    .object({
      type: z.literal("item.completed"),
      item: z.object({
        type: z.literal("error"),
        message: z.string(),
      }),
    })
    .transform((event) => event.item.message),
]);

const CodexReasoningSummaryEntrySchema = z.union([
  z.string(),
  z.object({ text: z.string() }).transform((entry) => entry.text),
  z.object({ summary_text: z.string() }).transform((entry) => entry.summary_text),
]);

const CodexReasoningEventSchema = z
  .object({
    type: z.literal("response_item"),
    payload: z.object({
      type: z.literal("reasoning"),
      summary: z.array(CodexReasoningSummaryEntrySchema),
    }),
  })
  .transform((event) => event.payload.summary);

function codexPath(config: AgentConfig): string {
  return config.env["CODEX_PATH"] ?? process.env["CODEX_PATH"] ?? "codex";
}

function parseJson(text: string): unknown {
  return JSON.parse(text);
}

function parseJsonLine(line: string): unknown | null {
  const result = fromThrowable(parseJson, () => null)(line);

  return result.match(
    (value) => value,
    () => null,
  );
}

export function buildCodexCommand(config: AgentConfig): AgentCommand {
  const modelArgs: readonly string[] =
    config.agent.model !== undefined ? ["--model", config.agent.model] : [];
  const resumeSessionId = config.sessionId?.trim();

  if (resumeSessionId !== undefined && resumeSessionId.length > 0) {
    return {
      command: codexPath(config),
      args: [
        "exec",
        "resume",
        resumeSessionId,
        "--dangerously-bypass-approvals-and-sandbox",
        "--json",
        ...modelArgs,
        "--",
        "-",
      ],
      env: {},
      stdin: config.prompt,
    };
  }

  return {
    command: codexPath(config),
    args: [
      "exec",
      "--dangerously-bypass-approvals-and-sandbox",
      "--json",
      ...modelArgs,
      "--config",
      `developer_instructions=${config.systemPrompt}`,
      "--",
      "-",
    ],
    env: {},
    stdin: config.prompt,
  };
}

export function parseCodexSessionId(output: string): string | null {
  const sessionMatch =
    /"thread[_-]?id"\s*:\s*"([^"]+)"/.exec(output) ??
    /"session[_-]?id"\s*:\s*"([^"]+)"/.exec(output) ??
    /"conversation[_-]?id"\s*:\s*"([^"]+)"/.exec(output);

  return sessionMatch?.[1] ?? null;
}

export function parseCodexReviewComments(output: string): string | null {
  let latestMessage: string | null = null;
  let hasStructuredEvent = false;

  for (const line of output.split("\n")) {
    const trimmedLine = line.trim();
    if (trimmedLine.length === 0) {
      continue;
    }

    const parsedLine = parseJsonLine(trimmedLine);
    if (parsedLine === null) {
      continue;
    }

    if (CodexEventSchema.safeParse(parsedLine).success) {
      hasStructuredEvent = true;
    }

    const messageResult = CodexAgentMessageEventSchema.safeParse(parsedLine);
    if (messageResult.success && messageResult.data.trim().length > 0) {
      latestMessage = messageResult.data.trim();
    }
  }

  if (latestMessage !== null) {
    return latestMessage;
  }

  return hasStructuredEvent ? "AI review completed without final comments." : null;
}

function normalizeCodexText(text: string): string {
  return text.trim();
}

function isCodexConclusionMessage(text: string): boolean {
  const normalized = normalizeCodexText(text);
  if (normalized.length === 0) {
    return true;
  }

  return (
    /^no issues found\.?$/i.test(normalized) ||
    /^reviewed current commit\.?$/i.test(normalized) ||
    /^reviewed staged changes\.?$/i.test(normalized) ||
    /^未发现需要修改的问题。?$/.test(normalized)
  );
}

function formatCodexThinkingLine(text: string): string | null {
  const normalized = normalizeCodexText(text);
  if (normalized.length === 0 || isCodexConclusionMessage(normalized)) {
    return null;
  }

  return `AI review: codex thinking ${normalized}`;
}

export function formatCodexProgressEventLine(line: string): string | null {
  const parsedLine = parseJsonLine(line.trim());
  if (parsedLine === null) {
    return null;
  }

  const conversationResult = CodexConversationEventSchema.safeParse(parsedLine);
  if (conversationResult.success) {
    return `AI review: codex conversation ${conversationResult.data}`;
  }

  const reasoningResult = CodexReasoningEventSchema.safeParse(parsedLine);
  if (reasoningResult.success) {
    for (const entry of reasoningResult.data) {
      const thinkingLine = formatCodexThinkingLine(entry);
      if (thinkingLine !== null) {
        return thinkingLine;
      }
    }

    return null;
  }

  const messageResult = CodexAgentMessageEventSchema.safeParse(parsedLine);
  if (messageResult.success) {
    return formatCodexThinkingLine(messageResult.data);
  }

  const noticeResult = CodexNoticeEventSchema.safeParse(parsedLine);
  if (noticeResult.success) {
    return null;
  }

  return null;
}

export const codexAdapter: AgentAdapter = {
  buildCommand: buildCodexCommand,
  parseSessionId: parseCodexSessionId,
};
