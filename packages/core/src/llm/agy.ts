import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AuthError,
  InvalidResponseError,
  LlmError,
  ProviderNotAvailableError,
  RateLimitError,
  TimeoutError,
  emptyUsage,
  type ChatMessage,
  type LLMProvider,
  type LlmGenerateRequest,
  type LlmGenerateResponse,
  type LlmProgressEvent,
  type TokenUsage,
} from "./types.js";

export interface AgyCommandInput {
  command: string;
  args: readonly string[];
  stdin: string;
  cwd?: string | undefined;
  timeoutMs?: number | undefined;
  onStdoutLine?: ((line: string) => void) | undefined;
}

export interface AgyCommandOutput {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export type AgyCommandRunner = (input: AgyCommandInput) => Promise<AgyCommandOutput>;

export interface AntigravityCliOptions {
  binary?: string | undefined;
  defaultTimeoutMs?: number | undefined;
  runner?: AgyCommandRunner | undefined;
}

export const READ_ONLY_AGY_SETTINGS = {
  permissions: {
    deny: ["command(*)", "write_file(*)"],
  },
} as const;

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;

interface AgyUsagePayload {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

interface AgyResultPayload {
  conversation_id?: string;
  status?: string;
  response?: string;
  structured_output?: unknown;
  error?: string | { message?: string };
  finished_reason?: string;
  duration_seconds?: number;
  usage?: AgyUsagePayload;
}

export function formatMessagesAsPrompt(messages: readonly ChatMessage[]): string {
  if (messages.length === 1) {
    return messages[0]!.content;
  }
  return messages
    .map((msg) => {
      const label = msg.name ? `${msg.role.toUpperCase()} (${msg.name})` : msg.role.toUpperCase();
      return `[${label}]\n${msg.content}`;
    })
    .join("\n\n");
}

function mapUsage(raw?: AgyUsagePayload): TokenUsage {
  if (!raw) {
    return emptyUsage();
  }
  const inputTokens = Number.isFinite(raw.input_tokens) ? raw.input_tokens! : 0;
  const outputTokens = Number.isFinite(raw.output_tokens) ? raw.output_tokens! : 0;
  const totalTokens = Number.isFinite(raw.total_tokens)
    ? raw.total_tokens!
    : inputTokens + outputTokens;

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(Number.isFinite(raw.thinking_tokens) ? { thinkingTokens: raw.thinking_tokens } : {}),
    ...(Number.isFinite(raw.cache_read_tokens) ? { cacheReadTokens: raw.cache_read_tokens } : {}),
  };
}

function extractErrorText(error: AgyResultPayload["error"]): string {
  if (typeof error === "string") {
    return error;
  }
  if (error && typeof error.message === "string") {
    return error.message;
  }
  return "";
}

export function classifyAgyError(message: string, exitCode: number | null): LlmError {
  const lower = message.toLowerCase();
  if (
    lower.includes("not logged in") ||
    lower.includes("unauthenticated") ||
    lower.includes("authentication") ||
    lower.includes("sign in") ||
    lower.includes("login required") ||
    lower.includes("expired") ||
    lower.includes("unauthorized") ||
    exitCode === 401
  ) {
    return new AuthError(
      `Antigravity CLI authentication required or expired. Run "agy login" and retry. Details: ${message}`,
    );
  }
  if (
    lower.includes("quota") ||
    lower.includes("rate limit") ||
    lower.includes("too many requests") ||
    lower.includes("429")
  ) {
    return new RateLimitError(`Antigravity CLI rate/quota limit reached. Details: ${message}`);
  }
  if (lower.includes("timeout") || lower.includes("timed out")) {
    return new TimeoutError(`Antigravity CLI request timed out. Details: ${message}`);
  }
  return new InvalidResponseError(
    `Antigravity CLI failed (exit ${exitCode ?? "unknown"}): ${message || "no error details"}`,
  );
}

export function parseAgyStreamOutput(stdout: string): {
  result: AgyResultPayload;
  conversationId?: string | undefined;
} {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new InvalidResponseError("Antigravity CLI returned empty output.");
  }

  let conversationId: string | undefined;
  let resultPayload: AgyResultPayload | undefined;
  const textDeltas: string[] = [];

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (typeof parsed["conversation_id"] === "string") {
      conversationId = parsed["conversation_id"];
    }

    const eventType = parsed["event"];
    if (eventType === "init" && parsed["init"] && typeof parsed["init"] === "object") {
      const init = parsed["init"] as Record<string, unknown>;
      if (typeof init["conversation_id"] === "string") {
        conversationId = init["conversation_id"];
      }
      continue;
    }

    if (
      eventType === "step_update" &&
      parsed["step_update"] &&
      typeof parsed["step_update"] === "object"
    ) {
      const step = parsed["step_update"] as Record<string, unknown>;
      if (typeof step["text_delta"] === "string") {
        textDeltas.push(step["text_delta"]);
      }
      continue;
    }

    if (eventType === "result" && parsed["result"] && typeof parsed["result"] === "object") {
      resultPayload = parsed["result"] as AgyResultPayload;
      if (typeof resultPayload.conversation_id === "string") {
        conversationId = resultPayload.conversation_id;
      }
      continue;
    }

    // Fallback for single-object `--output-format json` envelopes.
    if (
      eventType === undefined &&
      ("status" in parsed || "response" in parsed || "structured_output" in parsed)
    ) {
      resultPayload = parsed as AgyResultPayload;
    }
  }

  if (!resultPayload) {
    throw new InvalidResponseError(
      "Could not find a valid result event in Antigravity CLI JSON output.",
    );
  }

  if (
    (resultPayload.response === undefined || resultPayload.response === "") &&
    textDeltas.length > 0
  ) {
    resultPayload = {
      ...resultPayload,
      response: textDeltas.join(""),
    };
  }

  return { result: resultPayload, conversationId };
}

function defaultRunner(input: AgyCommandInput): Promise<AgyCommandOutput> {
  return new Promise((resolve, reject) => {
    const child = spawn(input.command, [...input.args], {
      cwd: input.cwd,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutLineBuf = "";
    let settled = false;

    const timer =
      input.timeoutMs !== undefined && input.timeoutMs > 0
        ? setTimeout(() => {
            if (!settled) {
              settled = true;
              child.kill();
              reject(
                new TimeoutError(
                  `Antigravity CLI exceeded timeout of ${input.timeoutMs}ms.`,
                ),
              );
            }
          }, input.timeoutMs)
        : undefined;

    const finish = (fn: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      fn();
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes <= MAX_BUFFER_BYTES) {
        stdoutChunks.push(chunk);
      }
      if (input.onStdoutLine) {
        stdoutLineBuf += chunk.toString("utf8");
        let newlineIdx = stdoutLineBuf.indexOf("\n");
        while (newlineIdx !== -1) {
          const line = stdoutLineBuf.slice(0, newlineIdx).trim();
          stdoutLineBuf = stdoutLineBuf.slice(newlineIdx + 1);
          if (line) {
            input.onStdoutLine(line);
          }
          newlineIdx = stdoutLineBuf.indexOf("\n");
        }
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= MAX_BUFFER_BYTES) {
        stderrChunks.push(chunk);
      }
    });

    child.on("error", (err) => {
      finish(() => {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          reject(
            new ProviderNotAvailableError(
              `Antigravity CLI ("${input.command}") was not found on PATH. Install agy and run "agy login".`,
              { cause: err },
            ),
          );
          return;
        }
        reject(
          new LlmError(`Failed to spawn Antigravity CLI: ${err.message}`, {
            cause: err,
          }),
        );
      });
    });

    child.on("close", (exitCode) => {
      finish(() => {
        if (input.onStdoutLine && stdoutLineBuf.trim()) {
          input.onStdoutLine(stdoutLineBuf.trim());
          stdoutLineBuf = "";
        }
        resolve({
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          exitCode,
        });
      });
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE when the child exits before stdin finishes draining.
    });
    child.stdin.write(input.stdin);
    child.stdin.end();
  });
}

export class AntigravityCliProvider implements LLMProvider {
  readonly name = "antigravity-cli";
  readonly backend = "agent-cli" as const;

  private readonly binary: string;
  private readonly defaultTimeoutMs: number;
  private readonly runner: AgyCommandRunner;

  constructor(options: AntigravityCliOptions = {}) {
    this.binary = options.binary ?? "agy";
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.runner = options.runner ?? defaultRunner;
  }

  async generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse> {
    const prompt = formatMessagesAsPrompt(request.messages);
    const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs;
    const args: string[] = [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      "--sandbox",
      "--model",
      request.model,
      "--print-timeout",
      `${Math.max(1, Math.ceil(timeoutMs / 1000))}s`,
      "--settings",
      JSON.stringify(READ_ONLY_AGY_SETTINGS),
    ];

    if (request.conversationId) {
      args.push("--conversation", request.conversationId);
    }

    let tempDir: string | undefined;
    try {
      if (request.jsonSchema) {
        tempDir = await mkdtemp(path.join(os.tmpdir(), "pr-copilot-schema-"));
        const schemaPath = path.join(tempDir, "schema.json");
        await writeFile(schemaPath, JSON.stringify(request.jsonSchema), "utf8");
        args.push("--json-schema", schemaPath);
      }

      const stdin = `${JSON.stringify({
        event: "user",
        message: { content: prompt },
      })}\n`;

      let sawResponding = false;
      const handleStdoutLine = request.onProgress
        ? (line: string): void => {
            let parsed: Record<string, unknown>;
            try {
              parsed = JSON.parse(line) as Record<string, unknown>;
            } catch {
              return;
            }
            const eventType = parsed["event"];
            if (eventType === "init" && parsed["init"] && typeof parsed["init"] === "object") {
              const init = parsed["init"] as Record<string, unknown>;
              const ev: LlmProgressEvent = {
                type: "init",
                conversationId:
                  typeof parsed["conversation_id"] === "string"
                    ? parsed["conversation_id"]
                    : undefined,
                model: typeof init["model"] === "string" ? init["model"] : undefined,
              };
              request.onProgress?.(ev);
              return;
            }
            if (
              eventType === "step_update" &&
              parsed["step_update"] &&
              typeof parsed["step_update"] === "object"
            ) {
              const step = parsed["step_update"] as Record<string, unknown>;
              const toolInfo = step["tool_info"] as Record<string, unknown> | undefined;
              const toolName =
                toolInfo && typeof toolInfo["name"] === "string" ? toolInfo["name"] : undefined;
              if (toolName) {
                request.onProgress?.({
                  type: "tool",
                  name: toolName,
                  state: typeof step["state"] === "string" ? step["state"] : undefined,
                });
                return;
              }
              if (step["step_type"] === "agent_response" && !sawResponding) {
                sawResponding = true;
                request.onProgress?.({ type: "responding" });
              }
              return;
            }
            if (eventType === "result" && parsed["result"] && typeof parsed["result"] === "object") {
              const res = parsed["result"] as AgyResultPayload;
              request.onProgress?.({
                type: "done",
                durationMs: Number.isFinite(res.duration_seconds)
                  ? Math.round(res.duration_seconds! * 1000)
                  : undefined,
                totalTokens: Number.isFinite(res.usage?.total_tokens)
                  ? res.usage!.total_tokens
                  : undefined,
              });
            }
          }
        : undefined;

      const output = await this.runner({
        command: this.binary,
        args,
        stdin,
        cwd: request.cwd,
        timeoutMs,
        onStdoutLine: handleStdoutLine,
      });

      let parsed: { result: AgyResultPayload; conversationId?: string | undefined };
      try {
        parsed = parseAgyStreamOutput(output.stdout);
      } catch (parseErr) {
        if (output.exitCode !== 0) {
          throw classifyAgyError(output.stderr.trim() || output.stdout.trim(), output.exitCode);
        }
        throw parseErr;
      }

      const { result, conversationId } = parsed;
      if (result.finished_reason === "print_timeout") {
        const detail =
          extractErrorText(result.error) ||
          output.stderr.trim() ||
          `print timeout after ${Math.ceil(timeoutMs / 1000)}s`;
        throw new TimeoutError(
          `Antigravity CLI timed out for model "${request.model}". Verify the model ID with "agy models". Details: ${detail}`,
        );
      }

      const status = (result.status ?? "SUCCESS").toUpperCase();
      if (status !== "SUCCESS" || (output.exitCode !== null && output.exitCode !== 0)) {
        const detail = extractErrorText(result.error) || output.stderr.trim() || status;
        throw classifyAgyError(detail, output.exitCode);
      }

      return {
        text: typeof result.response === "string" ? result.response : "",
        ...(result.structured_output !== undefined
          ? { structuredOutput: result.structured_output }
          : {}),
        usage: mapUsage(result.usage),
        provider: this.name,
        model: request.model,
        ...(conversationId ? { conversationId } : {}),
        ...(Number.isFinite(result.duration_seconds)
          ? { durationMs: Math.round(result.duration_seconds! * 1000) }
          : {}),
      };
    } finally {
      if (tempDir) {
        await rm(tempDir, { recursive: true, force: true });
      }
    }
  }
}
