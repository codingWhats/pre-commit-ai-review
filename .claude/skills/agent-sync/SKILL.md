---
name: agent-sync
description: 在 .claude/、.agents/ 和 .codex/ 目录之间同步 skills、agents 和 guidance files。添加或修改任何 skill、agent 或 guidance file 后使用。
allowed-tools: Read, Grep, Glob, Edit, Write, Bash
---

# Agent & Skill Sync

在 `.claude/`、`.agents/` 和 `.codex/` 目录之间同步 skills、agents 和 guidance files。

## Directory Layout

```
CLAUDE.md              ← Guidance file (Claude)
AGENTS.md              ← Guidance file (Codex) — 必须与 CLAUDE.md 完全一致
.claude/skills/*/      ← Claude skills（SKILL.md format）
.claude/agents/*.md    ← Claude sub-agents（markdown frontmatter format）
.agents/skills/*/      ← Codex skills（SKILL.md format）— 镜像 .claude/skills/
.codex/config.toml     ← Codex agent registry
.codex/agents/*.toml   ← Codex sub-agents（TOML format）
```

## 共享内容与工具专属内容

| Content | Shared? | Format |
|---------|---------|--------|
| Skills | 是，完全相同的副本 | `.claude/skills/` 和 `.agents/skills/` 中的 `SKILL.md` |
| Agents | 否，格式不同 | `.claude/agents/*.md` (markdown) vs `.codex/agents/*.toml` (TOML) |
| Guidance | 是，完全相同的副本 | `CLAUDE.md` ↔ `AGENTS.md` |

## Sync Commands

### 编辑 CLAUDE.md 或 AGENTS.md 后
```bash
cp CLAUDE.md AGENTS.md   # or reverse direction
```

### 添加或修改 skill 后
```bash
rsync -a --delete .claude/skills/ .agents/skills/
# or reverse: rsync -a --delete .agents/skills/ .claude/skills/
```

### 添加或修改 Claude agent 后
手动翻译为 Codex TOML format。参考下方 format reference。

### 添加或修改 Codex agent 后
手动翻译为 Claude markdown format。参考下方 format reference。

## Claude Agent Format (`.claude/agents/*.md`)

```markdown
---
name: agent-name
description: One-line description for agent selection.
tools: Read, Glob, Grep, Bash
model: sonnet
---

System prompt goes here as markdown body.
```

Fields：`name`（kebab-case）、`description`、`tools`（comma-separated）、`model`（haiku|sonnet|opus）。

## Codex Agent Format (`.codex/agents/*.toml`)

```toml
model_reasoning_effort = "high"    # low | medium | high
sandbox_mode = "read-only"         # read-only | workspace-write | danger-full-access
developer_instructions = """
System prompt goes here as a TOML multiline string.
"""
```

还要在 `.codex/config.toml` 中注册：
```toml
[agents.agent-name]
description = "One-line description."
config_file = "agents/agent-name.toml"
```

## Translation Rules: Claude → Codex

| Claude field | Codex equivalent |
|-------------|-----------------|
| `model: haiku` | `model_reasoning_effort = "medium"` |
| `model: sonnet` | `model_reasoning_effort = "high"` |
| `model: opus` | `model_reasoning_effort = "high"` |
| `tools: Read, Glob, Grep, Bash` | `sandbox_mode = "read-only"` |
| `tools: Read, Glob, Grep, Bash, Edit, Write` | `sandbox_mode = "workspace-write"` |
| Markdown body | `developer_instructions = """..."""` |

## Checklist

添加或修改任何 skill 或 agent 时：

1. [ ] 在 source directory 中编辑（以你当前工作的目录为准）
2. [ ] 同步 skills：`rsync -a --delete .claude/skills/ .agents/skills/`
3. [ ] 如果 agent 有变化：翻译为另一种格式（见上方表格）
4. [ ] 如果添加了 Codex agent：在 `.codex/config.toml` 的 `[agents.*]` 下注册
5. [ ] 同步 guidance：`cp CLAUDE.md AGENTS.md`
6. [ ] 验证：`diff -rq .claude/skills/ .agents/skills/`（应当没有差异）
