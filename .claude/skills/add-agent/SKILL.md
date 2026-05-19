---
name: add-agent
description: 添加新的 AI agent backend（claude/codex/gemini 之外）时使用的指南。用户要求支持新的 AI CLI tool 或 agent backend 时使用。
allowed-tools: Read, Grep, Glob, Edit, Write, Bash
---

# 添加新的 AI Agent Backend

严格按以下步骤执行。每一步之后都运行 `bun run check`。

## Step 1: 编写失败测试

创建 `tests/agents/<name>.test.ts`，覆盖：
- 测试 agent adapter 是否构造正确的 CLI arguments
- 测试能否从 stdout 解析 session ID
- 测试 timeout behavior

## Step 2: 创建 Agent Adapter

创建 `src/agents/<name>.ts`：
```typescript
import type { AgentConfig } from "./types.ts";

export function buildArgs(config: AgentConfig): readonly string[] {
  // Return CLI arguments specific to this agent
}

export function parseSessionId(stdout: string): string | null {
  // Extract session ID from agent's output (for --resume support)
}
```

## Step 3: 更新类型定义

在 `src/types/events.ts` 中，将新值加入 `AgentKind`：
```typescript
export type AgentKind = "claude" | "codex" | "gemini" | "newagent";
```

在 `src/agents/types.ts` 中，将新值加入 `AgentType`：
```typescript
export type AgentType = ... | { readonly kind: "newagent" };
```

## Step 4: 更新 Runner

在 `src/agents/runner.ts` 中，为新的 agent kind 添加 dispatch logic。

## Step 5: 更新 Config

在 `src/config/config.ts` 中，将 `<name>Path` 添加到 `ConfigSchema`。
在 `.env.example` 中添加 `<NAME>_PATH=<name>`。

## Step 6: 验证

运行 `bun run check`。typecheck、lint 和 tests 必须全部通过。
