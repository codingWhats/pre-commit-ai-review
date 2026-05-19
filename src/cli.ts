import { createReadStream, createWriteStream } from "node:fs";
import { createInterface } from "node:readline/promises";
import { z } from "zod/v4";
import { formatCodexProgressEventLine } from "./agents/codex.ts";
import type { AgentKind, AgentOutputChunk, AgentOutputHandler } from "./agents/types.ts";
import type { Config } from "./config/config.ts";
import { isAgentKind, loadConfig } from "./config/config.ts";
import type {
  PreCommitReviewOptions,
  PreCommitReviewResult,
  ReviewStatus,
} from "./review/pre-commit.ts";
import { runPreCommitReview } from "./review/pre-commit.ts";
import type { AppError } from "./types/errors.ts";
import { configError } from "./types/errors.ts";
import type { Result } from "./types/result.ts";
import { err, fromPromise, fromThrowable, ok } from "./types/result.ts";

interface TextOutput {
  write(text: string): void;
}

interface ParsedArgs {
  readonly help: boolean;
  readonly version: boolean;
  readonly workDir?: string | undefined;
  readonly agent?: AgentKind | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
}

interface ParseState {
  readonly workDir?: string | undefined;
  readonly agent?: AgentKind | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
}

type ParseStep =
  | {
      readonly kind: "continue";
      readonly state: ParseState;
      readonly nextIndex: number;
    }
  | {
      readonly kind: "done";
      readonly parsed: ParsedArgs;
    };

export interface CliDependencies {
  readonly cwd: () => string;
  readonly stdout: TextOutput;
  readonly stderr: TextOutput;
  readonly prompt?: ((message: string) => Promise<Result<string, AppError>>) | undefined;
  readonly terminalPrompt?: TerminalPromptDependencies | undefined;
  readonly progress?: CliProgressDependencies | undefined;
  readonly loadVersion?: (() => Promise<Result<string, AppError>>) | undefined;
  readonly loadConfig: () => Result<Config, AppError>;
  readonly runPreCommitReview: (
    options: PreCommitReviewOptions,
  ) => Promise<Result<PreCommitReviewResult, AppError>>;
}

export interface CliProgressDependencies {
  readonly enabled: boolean;
  readonly setInterval: (handler: () => void, timeoutMs: number) => ReturnType<typeof setInterval>;
  readonly clearInterval: (timerId: ReturnType<typeof setInterval>) => void;
}

export interface TerminalPromptDependencies {
  readonly stdinIsTty: () => boolean;
  readonly readStdinLine: (message: string) => Promise<Result<string, AppError>>;
  readonly readTtyLine: (message: string) => Promise<Result<string, AppError>>;
}

const USAGE = [
  "Usage: pre-commit-ai-review [options] [repo]",
  "",
  "Options:",
  "  --agent <claude|codex|gemini>  Override DEFAULT_AGENT for this review.",
  "  --model <model>                Pass a model override to the agent CLI.",
  "  --effort <effort>              Pass an effort override to the agent CLI.",
  "  --version, -v                  Print the CLI version.",
  "  --help                         Show this help.",
].join("\n");

const PackageJsonSchema = z.object({
  version: z.string().min(1),
});

function createDefaultDependencies(): CliDependencies {
  return {
    cwd: () => process.cwd(),
    stdout: {
      write(text) {
        process.stdout.write(text);
      },
    },
    stderr: {
      write(text) {
        process.stderr.write(text);
      },
    },
    prompt: promptTerminal,
    terminalPrompt: defaultTerminalPromptDependencies,
    progress: defaultProgressDependencies,
    loadVersion: loadPackageVersion,
    loadConfig,
    runPreCommitReview,
  };
}

const defaultProgressDependencies: CliProgressDependencies = {
  enabled: process.stderr.isTTY === true,
  setInterval: (handler, timeoutMs) => globalThis.setInterval(handler, timeoutMs),
  clearInterval: (timerId) => globalThis.clearInterval(timerId),
};

function parseJson(text: string): unknown {
  return JSON.parse(text);
}

async function loadPackageVersion(): Promise<Result<string, AppError>> {
  const packageText = await fromPromise(
    Bun.file(new URL("../package.json", import.meta.url)).text(),
    (cause) => configError(`Failed to read package.json: ${String(cause)}`),
  );
  if (packageText.isErr()) {
    return err(packageText.error);
  }

  const parsedJson = fromThrowable(parseJson, (cause) =>
    configError(`Failed to parse package.json: ${String(cause)}`),
  )(packageText.value);
  if (parsedJson.isErr()) {
    return err(parsedJson.error);
  }

  const packageJson = PackageJsonSchema.safeParse(parsedJson.value);
  if (!packageJson.success) {
    return err(configError("Invalid package.json version"));
  }

  return ok(packageJson.data.version);
}

async function readLineFromStreams(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  message: string,
): Promise<string> {
  const readline = createInterface({
    input,
    output,
  });

  try {
    return await readline.question(message);
  } finally {
    readline.close();
  }
}

async function readStdinLine(message: string): Promise<Result<string, AppError>> {
  return await fromPromise(readTerminalLine(message), (cause) =>
    configError(`Failed to read terminal input: ${String(cause)}`),
  );
}

async function readTerminalLine(message: string): Promise<string> {
  return await readLineFromStreams(process.stdin, process.stderr, message);
}

async function readControllingTerminalLine(message: string): Promise<string> {
  const input = createReadStream("/dev/tty", { encoding: "utf8" });
  const output = createWriteStream("/dev/tty");

  try {
    return await readLineFromStreams(input, output, message);
  } finally {
    input.destroy();
    output.end();
  }
}

async function readTtyLine(message: string): Promise<Result<string, AppError>> {
  return await fromPromise(readControllingTerminalLine(message), (cause) =>
    configError(`Failed to read controlling terminal input: ${String(cause)}`),
  );
}

const defaultTerminalPromptDependencies: TerminalPromptDependencies = {
  stdinIsTty: () => process.stdin.isTTY === true,
  readStdinLine,
  readTtyLine,
};

async function promptTerminal(
  message: string,
  dependencies: TerminalPromptDependencies = defaultTerminalPromptDependencies,
): Promise<Result<string, AppError>> {
  if (dependencies.stdinIsTty()) {
    return await dependencies.readStdinLine(message);
  }

  return await dependencies.readTtyLine(message);
}

function readOptionValue(
  args: readonly string[],
  index: number,
  option: string,
): Result<string, AppError> {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    return err(configError(`Missing value for ${option}`));
  }

  return ok(value);
}

function parseAgentOption(
  args: readonly string[],
  index: number,
  state: ParseState,
): Result<ParseStep, AppError> {
  const valueResult = readOptionValue(args, index, "--agent");
  if (valueResult.isErr()) {
    return err(valueResult.error);
  }
  if (!isAgentKind(valueResult.value)) {
    return err(configError(`Unsupported agent: ${valueResult.value}`));
  }

  return ok({
    kind: "continue",
    state: { ...state, agent: valueResult.value },
    nextIndex: index + 2,
  });
}

function parseModelOption(
  args: readonly string[],
  index: number,
  state: ParseState,
): Result<ParseStep, AppError> {
  const valueResult = readOptionValue(args, index, "--model");
  if (valueResult.isErr()) {
    return err(valueResult.error);
  }

  return ok({
    kind: "continue",
    state: { ...state, model: valueResult.value },
    nextIndex: index + 2,
  });
}

function parseEffortOption(
  args: readonly string[],
  index: number,
  state: ParseState,
): Result<ParseStep, AppError> {
  const valueResult = readOptionValue(args, index, "--effort");
  if (valueResult.isErr()) {
    return err(valueResult.error);
  }

  return ok({
    kind: "continue",
    state: { ...state, effort: valueResult.value },
    nextIndex: index + 2,
  });
}

function parseWorkDirArgument(
  arg: string,
  index: number,
  state: ParseState,
): Result<ParseStep, AppError> {
  if (state.workDir !== undefined) {
    return err(configError("Only one repository path can be provided"));
  }

  return ok({
    kind: "continue",
    state: { ...state, workDir: arg },
    nextIndex: index + 1,
  });
}

function parseArgument(
  args: readonly string[],
  index: number,
  state: ParseState,
): Result<ParseStep, AppError> {
  const arg = args[index];
  if (arg === undefined) {
    return err(configError("Invalid empty argument"));
  }

  switch (arg) {
    case "--help":
    case "-h":
      return ok({ kind: "done", parsed: { help: true, version: false } });
    case "--version":
    case "-v":
      return ok({ kind: "done", parsed: { help: false, version: true } });
    case "--agent":
      return parseAgentOption(args, index, state);
    case "--model":
      return parseModelOption(args, index, state);
    case "--effort":
      return parseEffortOption(args, index, state);
  }

  if (arg.startsWith("--")) {
    return err(configError(`Unknown option: ${arg}`));
  }

  return parseWorkDirArgument(arg, index, state);
}

function parseArgs(args: readonly string[]): Result<ParsedArgs, AppError> {
  let state: ParseState = {};
  let index = 0;

  while (index < args.length) {
    const stepResult = parseArgument(args, index, state);
    if (stepResult.isErr()) {
      return err(stepResult.error);
    }

    switch (stepResult.value.kind) {
      case "done":
        return ok(stepResult.value.parsed);
      case "continue":
        state = stepResult.value.state;
        index = stepResult.value.nextIndex;
        break;
    }
  }

  return ok({ help: false, version: false, ...state });
}

function formatError(error: AppError): string {
  return `${error.kind}: ${error.message}`;
}

interface ReviewProgressPrinter {
  readonly writeLine: (text: string) => void;
  readonly startSpinner: (message: string) => void;
  readonly stopSpinner: () => void;
}

const SPINNER_FRAMES = ["|", "/", "-", "\\"];
const SPINNER_INTERVAL_MS = 120;

function createReviewProgressPrinter(
  output: TextOutput,
  dependencies: CliProgressDependencies | undefined,
): ReviewProgressPrinter {
  let timerId: ReturnType<typeof setInterval> | null = null;
  let frameIndex = 0;
  let spinnerMessage = "";

  const enabled = dependencies?.enabled === true;

  function renderSpinner(): void {
    const frame = SPINNER_FRAMES[frameIndex] ?? "|";
    frameIndex = (frameIndex + 1) % SPINNER_FRAMES.length;
    output.write(`\r${frame} ${spinnerMessage}`);
  }

  function clearSpinnerLine(): void {
    output.write("\r\u001b[2K");
  }

  function stopSpinner(): void {
    if (timerId === null) {
      return;
    }

    dependencies?.clearInterval(timerId);
    timerId = null;
    if (enabled) {
      clearSpinnerLine();
    }
  }

  function writeLine(text: string): void {
    const hadSpinner = timerId !== null;
    if (hadSpinner && enabled) {
      clearSpinnerLine();
    }

    output.write(`${text}\n`);

    if (hadSpinner && enabled) {
      renderSpinner();
    }
  }

  function startSpinner(message: string): void {
    if (!enabled || dependencies === undefined) {
      return;
    }

    stopSpinner();
    spinnerMessage = message;
    frameIndex = 0;
    renderSpinner();
    timerId = dependencies.setInterval(renderSpinner, SPINNER_INTERVAL_MS);
  }

  return {
    writeLine,
    startSpinner,
    stopSpinner,
  };
}

function shortCommitId(commitId: string): string {
  return commitId.length > 12 ? commitId.slice(0, 12) : commitId;
}

function pluralizeFiles(fileCount: number): string {
  return fileCount === 1 ? "1 file" : `${fileCount} files`;
}

function formatReviewStatusLine(status: ReviewStatus): string {
  switch (status.kind) {
    case "reviewing_commit":
      return `AI review: reviewing commit ${shortCommitId(status.commitId)} (${pluralizeFiles(status.fileCount)}) with ${status.agent}...`;
    case "no_changes":
      return "AI review: no changes needed.";
    case "review_commit_created":
      return `AI review: created review commit ${shortCommitId(status.commitId)}.`;
    case "report_written":
      return "AI review: report saved.";
    case "applied":
      return "AI review: changes moved to working tree.";
    case "rejected":
      return "AI review: review commit discarded.";
    case "discarded":
      return "AI review: review commit discarded.";
  }
}

function handleReviewStatus(status: ReviewStatus, progress: ReviewProgressPrinter): void {
  switch (status.kind) {
    case "reviewing_commit":
      progress.writeLine(formatReviewStatusLine(status));
      progress.startSpinner(`AI review: waiting for ${status.agent}...`);
      return;
    case "no_changes":
    case "review_commit_created":
    case "report_written":
    case "applied":
    case "rejected":
    case "discarded":
      progress.stopSpinner();
      progress.writeLine(formatReviewStatusLine(status));
      return;
  }
}

interface BufferedAgentOutput {
  readonly lines: readonly string[];
  readonly rest: string;
}

interface AgentOutputReporter {
  readonly handle: AgentOutputHandler;
  readonly flush: () => void;
}

function removeTrailingCarriageReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function bufferedLines(buffer: string, text: string): BufferedAgentOutput {
  const parts = `${buffer}${text}`.split("\n");
  const rest = parts.at(-1) ?? "";
  return {
    lines: parts.slice(0, -1).map(removeTrailingCarriageReturn),
    rest,
  };
}

function formatPlainAgentErrorLine(agent: AgentKind, line: string): string | null {
  const trimmedLine = line.trim();
  if (trimmedLine.length === 0) {
    return null;
  }

  return `AI review: ${agent} notice ${trimmedLine}`;
}

function createAgentOutputReporter(
  agent: AgentKind,
  progress: ReviewProgressPrinter,
): AgentOutputReporter {
  let stdoutBuffer = "";
  let stderrBuffer = "";
  let lastReportedLine: string | null = null;

  function writeProgressLine(line: string): void {
    if (line === lastReportedLine) {
      return;
    }

    lastReportedLine = line;
    progress.writeLine(line);
  }

  function reportLine(chunk: AgentOutputChunk, line: string): void {
    if (agent === "codex") {
      const codexLine = formatCodexProgressEventLine(line);
      if (codexLine !== null) {
        writeProgressLine(codexLine);
      }
      return;
    }

    if (chunk.stream === "stderr") {
      const plainLine = formatPlainAgentErrorLine(agent, line);
      if (plainLine !== null) {
        writeProgressLine(plainLine);
      }
    }
  }

  function handle(chunk: AgentOutputChunk): void {
    const split =
      chunk.stream === "stdout"
        ? bufferedLines(stdoutBuffer, chunk.text)
        : bufferedLines(stderrBuffer, chunk.text);

    if (chunk.stream === "stdout") {
      stdoutBuffer = split.rest;
    } else {
      stderrBuffer = split.rest;
    }

    for (const line of split.lines) {
      reportLine(chunk, line);
    }
  }

  function flush(): void {
    if (stdoutBuffer.length > 0) {
      reportLine({ stream: "stdout", text: stdoutBuffer }, stdoutBuffer);
      stdoutBuffer = "";
    }

    if (stderrBuffer.length > 0) {
      reportLine({ stream: "stderr", text: stderrBuffer }, stderrBuffer);
      stderrBuffer = "";
    }
  }

  return {
    handle,
    flush,
  };
}

function parseApplyAnswer(answer: string): boolean | null {
  switch (answer.trim().toLowerCase()) {
    case "":
    case "y":
    case "yes":
      return true;
    case "n":
    case "no":
      return false;
  }

  return null;
}

async function askApplyReviewChanges(
  prompt: (message: string) => Promise<Result<string, AppError>>,
  reportPath: string | null,
  reviewCommitId: string,
): Promise<Result<boolean, AppError>> {
  const reportLine = reportPath === null ? "" : `AI review report: ${reportPath}\n`;
  const answerResult = await prompt(
    `${reportLine}AI review created local commit ${reviewCommitId}. Apply it to the unstaged working tree? [Y/n] `,
  );
  if (answerResult.isErr()) {
    return err(answerResult.error);
  }

  const answer = parseApplyAnswer(answerResult.value);
  if (answer === null) {
    return err(configError("Invalid answer. Use Y or N."));
  }

  return ok(answer);
}

export async function runCli(
  args: readonly string[],
  dependencies: CliDependencies = createDefaultDependencies(),
): Promise<number> {
  const parsedArgs = parseArgs(args);
  if (parsedArgs.isErr()) {
    dependencies.stderr.write(`${formatError(parsedArgs.error)}\n\n${USAGE}\n`);
    return 2;
  }

  if (parsedArgs.value.help) {
    dependencies.stdout.write(`${USAGE}\n`);
    return 0;
  }

  if (parsedArgs.value.version) {
    const loadVersion = dependencies.loadVersion ?? loadPackageVersion;
    const versionResult = await loadVersion();
    if (versionResult.isErr()) {
      dependencies.stderr.write(`${formatError(versionResult.error)}\n`);
      return 2;
    }

    dependencies.stdout.write(`${versionResult.value}\n`);
    return 0;
  }

  const configResult = dependencies.loadConfig();
  if (configResult.isErr()) {
    dependencies.stderr.write(`${formatError(configResult.error)}\n`);
    return 2;
  }

  const selectedAgent = parsedArgs.value.agent ?? configResult.value.defaultAgent;
  const progress = createReviewProgressPrinter(dependencies.stderr, dependencies.progress);
  const agentOutputReporter = createAgentOutputReporter(selectedAgent, progress);

  const reviewResult = await dependencies.runPreCommitReview({
    workDir: parsedArgs.value.workDir ?? dependencies.cwd(),
    config: configResult.value,
    agent: parsedArgs.value.agent,
    model: parsedArgs.value.model,
    effort: parsedArgs.value.effort,
    onAgentOutput: agentOutputReporter.handle,
    onReviewStatus(status) {
      handleReviewStatus(status, progress);
    },
    confirmApplyReviewChanges(change) {
      const prompt =
        dependencies.prompt ??
        ((message) =>
          promptTerminal(
            message,
            dependencies.terminalPrompt ?? defaultTerminalPromptDependencies,
          ));
      return askApplyReviewChanges(prompt, change.reportPath, change.reviewCommitId);
    },
  });
  agentOutputReporter.flush();
  progress.stopSpinner();
  if (reviewResult.isErr()) {
    dependencies.stderr.write(`${formatError(reviewResult.error)}\n`);
    return 1;
  }

  dependencies.stdout.write(`${reviewResult.value.comments}\n`);
  return 0;
}
