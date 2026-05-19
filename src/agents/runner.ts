import type { AppError } from "../types/errors.ts";
import { agentError } from "../types/errors.ts";
import type { Result } from "../types/result.ts";
import { err, fromPromise, fromThrowable, ok } from "../types/result.ts";
import { claudeAdapter } from "./claude.ts";
import { codexAdapter } from "./codex.ts";
import { geminiAdapter } from "./gemini.ts";
import type {
  AgentAdapter,
  AgentCommand,
  AgentConfig,
  AgentKind,
  AgentOutputHandler,
  AgentOutputStream,
  AgentProcess,
  AgentResult,
  SpawnedAgentHandle,
} from "./types.ts";

interface RunnerDependencies {
  readonly now: () => number;
  readonly spawn: (
    command: AgentCommand,
    config: AgentConfig,
  ) => Result<SpawnedAgentHandle, AppError>;
  readonly setTimeout: (handler: () => void, timeoutMs: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeout: (timeoutId: ReturnType<typeof setTimeout>) => void;
}

const BLOCKED_PARENT_ENV_KEYS: ReadonlySet<string> = new Set([
  "DEFAULT_AGENT",
  "LOG_LEVEL",
  "AGENT_TIMEOUT_MS",
  "CLAUDE_PATH",
  "CODEX_PATH",
  "GEMINI_PATH",
]);

function formatUnknownError(cause: unknown): string {
  if (cause instanceof Error) {
    return cause.message;
  }

  return String(cause);
}

function agentDisplayName(kind: AgentKind): string {
  switch (kind) {
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "gemini":
      return "Gemini";
  }
}

function agentPathEnvKey(kind: AgentKind): string {
  switch (kind) {
    case "claude":
      return "CLAUDE_PATH";
    case "codex":
      return "CODEX_PATH";
    case "gemini":
      return "GEMINI_PATH";
  }
}

function isExecutableNotFound(message: string): boolean {
  return (
    message.includes("Executable not found") ||
    message.includes("ENOENT") ||
    message.includes("No such file or directory")
  );
}

export function formatAgentSpawnError(
  cause: unknown,
  agentKind: AgentKind,
  command: string,
): string {
  const message = formatUnknownError(cause);
  if (!isExecutableNotFound(message)) {
    return message;
  }

  return `${agentDisplayName(agentKind)} executable not found: ${command}. Install the CLI or set ${agentPathEnvKey(agentKind)} to an absolute path; Git hooks often run with a limited PATH.`;
}

function getAgentAdapter(config: AgentConfig): AgentAdapter {
  switch (config.agent.kind) {
    case "claude":
      return claudeAdapter;
    case "codex":
      return codexAdapter;
    case "gemini":
      return geminiAdapter;
  }
}

export function buildSpawnEnv(
  parentEnv: NodeJS.ProcessEnv,
  configEnv: Readonly<Record<string, string>>,
  commandEnv: Readonly<Record<string, string>>,
): Record<string, string> {
  const filteredParentEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(parentEnv)) {
    if (value !== undefined && !BLOCKED_PARENT_ENV_KEYS.has(key)) {
      filteredParentEnv[key] = value;
    }
  }

  return {
    ...filteredParentEnv,
    ...configEnv,
    ...commandEnv,
  };
}

export function buildSpawnStdin(command: AgentCommand): "ignore" | Blob {
  if (command.stdin === undefined) {
    return "ignore";
  }

  return new Blob([command.stdin]);
}

function appendOutputChunk(
  output: string,
  stream: AgentOutputStream,
  text: string,
  onOutput: AgentOutputHandler | undefined,
): string {
  if (text.length === 0) {
    return output;
  }

  onOutput?.({ stream, text });
  return `${output}${text}`;
}

async function readStreamText(
  stream: ReadableStream<Uint8Array>,
  outputStream: AgentOutputStream,
  onOutput: AgentOutputHandler | undefined,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let output = "";

  try {
    let reading = true;
    while (reading) {
      const chunk = await reader.read();
      if (chunk.done) {
        reading = false;
      } else {
        output = appendOutputChunk(
          output,
          outputStream,
          decoder.decode(chunk.value, { stream: true }),
          onOutput,
        );
      }
    }

    output = appendOutputChunk(output, outputStream, decoder.decode(), onOutput);
  } finally {
    reader.releaseLock();
  }

  return output;
}

async function readStream(
  stream: ReadableStream<Uint8Array>,
  outputStream: AgentOutputStream,
  onOutput: AgentOutputHandler | undefined,
): Promise<Result<string, AppError>> {
  return fromPromise(readStreamText(stream, outputStream, onOutput), (cause) =>
    agentError(`Failed to read agent output: ${formatUnknownError(cause)}`, "unknown", -1),
  );
}

async function collectResult(
  config: AgentConfig,
  adapter: AgentAdapter,
  handle: SpawnedAgentHandle,
  startTime: number,
  deps: RunnerDependencies,
): Promise<Result<AgentResult, AppError>> {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const timeoutResult = new Promise<Result<AgentResult, AppError>>((resolve) => {
    timeoutId = deps.setTimeout(() => {
      handle.kill();
      resolve(
        err(agentError(`Agent timed out after ${config.timeoutMs}ms`, config.agent.kind, -1)),
      );
    }, config.timeoutMs);
  });

  const processResult = (async () => {
    // Drain output concurrently so child processes do not block on full pipe buffers.
    const stdoutPromise = readStream(handle.stdout, "stdout", config.onOutput);
    const stderrPromise = readStream(handle.stderr, "stderr", config.onOutput);

    const exitCode = await handle.exited;
    const stdoutResult = await stdoutPromise;
    if (stdoutResult.isErr()) {
      return err(agentError(stdoutResult.error.message, config.agent.kind, -1));
    }

    const stderrResult = await stderrPromise;
    if (stderrResult.isErr()) {
      return err(agentError(stderrResult.error.message, config.agent.kind, -1));
    }

    const combinedOutput = `${stdoutResult.value}\n${stderrResult.value}`;

    return ok({
      exitCode,
      sessionId: adapter.parseSessionId(combinedOutput),
      stdout: stdoutResult.value,
      stderr: stderrResult.value,
      durationMs: deps.now() - startTime,
    });
  })();

  return Promise.race([processResult, timeoutResult]).finally(() => {
    if (timeoutId !== null) {
      deps.clearTimeout(timeoutId);
    }
  });
}

const defaultDependencies: RunnerDependencies = {
  now: () => Date.now(),
  spawn(command, config) {
    return fromThrowable(
      () =>
        Bun.spawn([command.command, ...command.args], {
          cwd: config.workDir,
          env: buildSpawnEnv(process.env, config.env, command.env),
          stdin: buildSpawnStdin(command),
          stdout: "pipe",
          stderr: "pipe",
        }),
      (cause) =>
        agentError(
          formatAgentSpawnError(cause, config.agent.kind, command.command),
          config.agent.kind,
          -1,
        ),
    )().map((handle) => ({
      pid: handle.pid,
      exited: handle.exited,
      stdout: handle.stdout,
      stderr: handle.stderr,
      kill() {
        handle.kill();
      },
    }));
  },
  setTimeout: (handler, timeoutMs) => globalThis.setTimeout(handler, timeoutMs),
  clearTimeout: (timeoutId) => globalThis.clearTimeout(timeoutId),
};

export function spawnAgent(
  config: AgentConfig,
  dependencies: RunnerDependencies = defaultDependencies,
): Result<AgentProcess, AppError> {
  const adapter = getAgentAdapter(config);
  const command = adapter.buildCommand(config);
  const startTime = dependencies.now();
  const spawnResult = dependencies.spawn(command, config);

  if (spawnResult.isErr()) {
    return err(spawnResult.error);
  }

  return ok({
    pid: spawnResult.value.pid,
    result: collectResult(config, adapter, spawnResult.value, startTime, dependencies),
    kill() {
      spawnResult.value.kill();
    },
  });
}
