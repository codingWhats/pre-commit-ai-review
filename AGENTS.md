# CLAUDE.md

> **文件约束：** 本文件必须保持在 200 行以内（目标约 150 行）。规则要明确、简洁。

> **同步规则：** CLAUDE.md 和 AGENTS.md 必须始终完全一致：`cp CLAUDE.md AGENTS.md`。技能是共享的：`rsync -a --delete .claude/skills/ .agents/skills/`。Agent 不共享：Claude 使用 `.claude/agents/*.md`（Markdown），Codex 使用 `.codex/agents/*.toml`（TOML）。新增或修改 agent 时，必须手动翻译成另一种格式。格式参考使用 `agent-sync` 技能，或调用 `agent-sync` agent 自动检测并修复漂移。pre-commit hook 会校验指导文件和技能同步。

## 项目

**pre-commit-ai-review**：本地 Git post-commit AI 代码审查工具。它读取当前 `HEAD` commit 的 diff，调用本地 agent CLI（Claude、Codex、Gemini），允许 agent 直接修复不合适的代码；若产生修改，再由工具创建临时 review commit，并由用户选择是否把该 commit 拆回 working tree。

本项目不再包含 webhook、GitLab 服务、HTTP server、队列、SQLite 或部署 daemon 逻辑。

## 开发流程

每个功能、修复或变更都必须严格遵循以下流程。不要跳过步骤。

```
1. BRANCH        git checkout -b feat/<name> main
                       |
2. TEST (red)     在 tests/<module>/<name>.test.ts 中编写失败测试
                  运行：bun test -> 确认它失败
                       |
3. IMPLEMENT      编写最少代码让测试通过
                  运行：bun test -> 确认它通过
                       |
4. VERIFY         运行：bun run check（typecheck + lint + test）
                  必须全部通过。若未通过，修复后重新运行。
                       |
5. FORMAT         运行：bun run format
                       |
6. COMMIT         git add <files> && git commit
                  （pre-commit hook 运行 check；post-commit hook 运行 AI review）
                       |
7. REPEAT         下一个工作项回到步骤 2
                       |
8. PUSH           git push -u origin feat/<name>
                  （pre-push hook 会运行完整 check）
```

- 步骤 2-3 是 TDD：red -> green -> refactor。没有先写失败测试，绝不写代码。
- 步骤 4 是门禁。未通过 `bun run check` 的代码不能提交。
- 步骤 6 后会触发 post-commit AI review。用户 commit 不会被阻止；如果 AI review 有修复，工具会创建本地 review commit，再按用户选择拆回 working tree 或删除。

## 命令

| 操作 | 命令 |
|------|------|
| AI 审查当前提交 | `bun run review` |
| AI 审查另一个仓库 | `bun run review -- /path/to/repo` |
| 安装 Git hook | `bun run install-hooks` |
| 校验全部代码 | `bun run check`：运行 typecheck、lint、test。**每次提交前都必须使用。** |
| 类型检查 | `bun run typecheck` |
| Lint | `bun run lint` |
| 格式化 | `bun run format` |
| 测试 | `bun test` |
| 构建 | `bun run build` |

校验代码只有一种方式：`bun run check`。不存在替代方案。

## 架构

```
src/
  index.ts              CLI 入口
  cli.ts                参数解析和进程退出映射
  review/
    git.ts              当前 commit diff/文件收集，以及 review commit 管理
    pre-commit.ts       AI review 编排和 prompt 构造
  agents/               CLI 进程启动：runner.ts、adapters、types.ts
  config/               经过 Zod 校验的 env config
  types/                result.ts 和 errors.ts
tests/                  镜像 src/ 结构
```

## 类型系统规则

1. **禁止 `any`。** 使用 `unknown` + Zod 校验或 type guard 来收窄。
2. **禁止 `as` 类型断言。** 优先使用带类型的 helper 和显式收窄。
3. **禁止非空断言（`!`）。** 使用正确的收窄或 Result 类型。
4. **禁止 `throw`。** 每个可能失败的操作都返回 neverthrow 的 `Result<T, AppError>`。
5. **switch 必须穷尽。** `AgentType` 和 `AppError` 等可辨识联合必须不带 `default` 分支，这样 TypeScript 才能捕获遗漏的变体。
6. **访问 `process.env`。** 始终使用 bracket notation：`process.env["KEY"]`（`noPropertyAccessFromIndexSignature` 要求）。

## 错误处理

- 从 `src/types/result.ts` 导入 `ok`、`err`、`Result`（neverthrow 唯一再导出点）。
- 错误类型位于 `src/types/errors.ts`。使用 `agentError()`、`gitError()` 和 `configError()` 等工厂函数。
- 绝不捕获并吞掉错误。始终通过 `Result` 传播，或通过 CLI stderr 呈现。
- **每个 `Result` 都必须被消费。** 使用 `.match()`、`.andThen()`、`.unwrapOr()`，或直接返回它。绝不要在 void 表达式中丢弃 Result。

## 代码风格

- **Formatter：** Biome。2 空格缩进，100 字符行宽。运行 `bun run format` 自动修复。
- **Imports：** Biome 自动整理 imports。仅类型导入使用 `import type`。
- **禁止 `console.log`。** CLI 输出使用 `process.stdout.write` / `process.stderr.write`。
- **禁止 `forEach`。** 使用 `for...of` 或 `.map()/.filter()/.reduce()`。
- **默认 readonly。** 所有 interface 属性和 type 成员使用 `readonly`。

## Post-Commit AI Review

- `src/review/pre-commit.ts` 是 review 编排边界。
- 工具只审查当前 `HEAD` commit 的 diff；CLI 等待时显示旋转光标动画，只打印关键状态、agent 对话信息和 Codex 思考摘要，不透传原始事件流。
- Agent prompt 必须说明：直接编辑不合适的代码，保持修改范围很小，不要 commit，不要 branch，不要等待输入。
- Agent 成功运行且产生修改后，工具只基于被审查文件创建本地 review commit，报告中记录 user commit id 和 review commit id。
- Agent 未产生修改时，不生成报告。
- 用户选择应用时，使用 `git reset --mixed <userCommitId>` 删除 review commit，并把修改移动到未暂存 working tree 供用户核对后主动提交。
- 用户选择不应用时，使用 `git reset --hard <userCommitId>` 删除 review commit 和对应修改。
- 如果 committed files 已有新的 working tree 改动，跳过 review，避免覆盖用户后续编辑。
- 如果只有无关的 tracked working tree 改动，先临时 stash 这些文件，review 结束后再按原状态恢复。
- 如果 agent 以非零状态退出，返回 `agentError()`；已完成的用户 commit 不应被阻止。
- post-commit hook 必须捕获 review 失败并 `exit 0`；失败只提示，不改变已完成 commit。
- 不要把 webhook、GitLab API、队列、数据库或 server 逻辑重新加回本项目。

## Agent 启动

- 所有 agent 进程启动都必须经过 `src/agents/runner.ts`。
- Agent 通过 `Bun.spawn()` 作为子进程启动。
- 每种 agent 类型都有自己的 adapter 文件，位于 `src/agents/`。
- 命令构造必须保持确定性，并在 `tests/agents/` 中有测试覆盖。
- Agent 以 headless 方式运行。它们不得等待交互式输入。

## 测试（TDD）

1. 先在 `tests/<module>/<name>.test.ts` 中编写失败测试。
2. 运行 `bun test` 确认它失败。
3. 编写最少代码让测试通过。
4. 运行 `bun run check` 确认全部通过。
5. 测试使用 `bun:test`（`describe`、`it`、`expect`）。不使用其他测试框架。

## Git 约定

- 分支命名：`feat/<name>`、`fix/<name>`、`chore/<name>`
- Commit message：conventional commits（`feat:`、`fix:`、`chore:`、`test:`、`docs:`）
- 绝不使用 `--no-verify`。所有 commit 都必须通过 pre-commit hook。
- 绝不提交未通过 `bun run check` 的代码。

## 环境变量

可选：`DEFAULT_AGENT`（claude|codex|gemini，默认：codex）、`AGENT_TIMEOUT_MS`、`CLAUDE_PATH`、`CODEX_PATH`、`GEMINI_PATH`、`LOG_LEVEL`。见 `README.md`。

## 添加新的 Agent Backend

1. 创建 `src/agents/<name>.ts`，实现与现有 adapter 相同的接口。
2. 在 `src/agents/types.ts` 中为 `AgentKind` 和 `AgentType` 添加变体。
3. 更新 `src/agents/runner.ts`，分派到新的 adapter。
4. 在 `src/config/config.ts` 的 config schema 中添加 `<NAME>_PATH`。
5. 在 `tests/agents/` 中编写测试。
