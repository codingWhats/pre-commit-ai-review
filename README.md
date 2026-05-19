# pre-commit-ai-review

`pre-commit-ai-review` 是一个本地 Git AI code review 工具。它在用户 commit 完成后读取当前
`HEAD` commit 的 diff，调用本机 agent CLI（Claude、Codex 或 Gemini）审查提交内容，并允许
agent 直接修改不合适的代码。若 AI 产生修改，工具会把修改提交为本地临时 review commit，并询问是否应用：
选择应用时，review commit 会被删除，修改会移动到未暂存 working tree；选择不应用时，review
commit 和对应修改会被删除。

## 它能做什么

- 在 `git commit` 后审查当前 `HEAD` commit，不阻止用户原始 commit。
- 支持 `claude`、`codex`、`gemini` 三种本地 CLI backend。
- Agent 只拿到当前 commit 的 file list 和 diff；prompt 明确要求不要提交、建分支或改非本次 commit 文件。
- CLI 等待 agent 时输出关键状态：正在审查的 commit、文件数、agent、对话信息、Codex 思考摘要、review commit、报告路径和应用结果。
- 只有 AI 产生修改时才生成报告，报告会记录 user commit id 和临时 review commit id；无需修改时不生成报告。
- 修正后的代码是否进入后续 commit 由开发者决定。
- 如果当前 commit 涉及的文件已经有新的本地改动，工具会安全跳过 review，避免覆盖用户后续编辑。
- 如果只是其他 tracked 文件有本地改动，工具会先临时 stash 这些文件，review 结束后再按原状态恢复。

# pre-commit-ai-review 使用方法


## 安装方法

### 1.安装agent CLI 并授权登录，以codex为例

```
npm install -g @openai/codex
codex --version
```



### 2.安装bun：

PS:这个包依赖 Bun 运行，所以需要安装bun

```bash
curl -fsSL https://bun.sh/install | bash
bun --version
```

###  

### 3.**全局安装pre-commit-ai-review**

```bash
npm install -g pre-commit-ai-review
```

确认命令可用：

```bash
pre-commit-ai-review --help
```

如果是在源码仓库中安装本项目自带 hooks：

```bash
bun run install-hooks
```

这会把 Git 的 `core.hooksPath` 指向 `.githooks/`，其中 `.githooks/post-commit` 会在 commit
完成后自动执行 AI review（源码 hook 直接通过 Bun 运行 `src/index.ts`）。

### 

## 使用方法

### **1. 手动 review 当前项目**

进入任意 Git 项目：

```bash
cd /path/to/your/repo
```

先完成一次 commit：

```bash
git add <files>
git commit -m "feat: xxx"
```

执行 review：

```bash
pre-commit-ai-review
```

也可以 review 指定项目：

```bash
pre-commit-ai-review /path/to/your/repo
```

### **2. commit 后自动 review**

在目标项目中的.git目录下新建

 `.git/hooks/post-commit`

写入：

```sh
#!/usr/bin/env sh
set -u

if [ -n "${HOME:-}" ]; then
  PATH="$HOME/.bun/bin:$HOME/.local/bin:$HOME/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:${PATH:-}"
else
  PATH="/opt/homebrew/bin:/usr/local/bin:${PATH:-}"
fi
export PATH

# 如果 Git hook 环境找不到 agent CLI，建议使用绝对路径：
# export CODEX_PATH="/opt/homebrew/bin/codex"

if ! pre-commit-ai-review; then
  echo "AI review failed; commit was left untouched. Run pre-commit-ai-review after fixing the issue." >&2
fi

exit 0
```

赋权

`chmod +x .git/hooks/post-commit`

之后正常提交：

```bash
git add <files>
git commit -m "feat: xxx"
```

用户 commit 会先正常完成。之后 AI review 如果生成修复，会创建本地临时 review commit，并提示是否应用：

- 选择 `Y`：删除临时 review commit，把 AI 修改移动到未暂存 working tree，供你核对后主动提交。
- 选择 `N`：删除临时 review commit 和对应修改。

如果选择应用，检查修改后重新暂存再提交：

```bash
git add <files>
git commit -m "feat: xxx"
```

可选指定 agent：
```
pre-commit-ai-review --agent codex
```

如果终端能运行 `codex`，但 hook 中提示找不到，可执行 `which codex`，再把绝对路径写入
`CODEX_PATH`（Claude/Gemini 分别使用 `CLAUDE_PATH`、`GEMINI_PATH`）。
