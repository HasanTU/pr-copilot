export const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 16_000;

export interface TokenUsageLike {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export type BudgetExhaustionReason = "max_tool_calls" | "max_tokens";

export interface BudgetGuardOptions {
  maxToolCalls: number;
  maxTokens: number;
  maxToolOutputChars?: number | undefined;
}

export interface BudgetSnapshot {
  maxToolCalls: number;
  maxTokens: number;
  toolCallsUsed: number;
  inputTokensUsed: number;
  outputTokensUsed: number;
  totalTokensUsed: number;
  exhausted: boolean;
  exhaustionReason: BudgetExhaustionReason | null;
}

export class BudgetGuard {
  readonly maxToolCalls: number;
  readonly maxTokens: number;
  readonly maxToolOutputChars: number;

  private toolCallsUsed = 0;
  private inputTokensUsed = 0;
  private outputTokensUsed = 0;
  private totalTokensUsed = 0;
  private exhaustionReason: BudgetExhaustionReason | null = null;

  constructor(options: BudgetGuardOptions) {
    if (!Number.isInteger(options.maxToolCalls) || options.maxToolCalls <= 0) {
      throw new RangeError("maxToolCalls must be a positive integer.");
    }
    if (!Number.isInteger(options.maxTokens) || options.maxTokens <= 0) {
      throw new RangeError("maxTokens must be a positive integer.");
    }
    const maxOutput = options.maxToolOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS;
    if (!Number.isInteger(maxOutput) || maxOutput <= 0) {
      throw new RangeError("maxToolOutputChars must be a positive integer.");
    }

    this.maxToolCalls = options.maxToolCalls;
    this.maxTokens = options.maxTokens;
    this.maxToolOutputChars = maxOutput;
  }

  canCallTool(): boolean {
    return this.toolCallsUsed < this.maxToolCalls && this.totalTokensUsed < this.maxTokens;
  }

  recordToolCall(): void {
    this.toolCallsUsed += 1;
    if (this.toolCallsUsed >= this.maxToolCalls && this.exhaustionReason === null) {
      this.exhaustionReason = "max_tool_calls";
    }
  }

  recordUsage(usage: TokenUsageLike): void {
    this.inputTokensUsed += Math.max(0, usage.inputTokens);
    this.outputTokensUsed += Math.max(0, usage.outputTokens);
    this.totalTokensUsed += Math.max(0, usage.totalTokens);
    if (this.totalTokensUsed >= this.maxTokens && this.exhaustionReason === null) {
      this.exhaustionReason = "max_tokens";
    }
  }

  truncateOutput(output: string): string {
    if (output.length <= this.maxToolOutputChars) {
      return output;
    }
    return `${output.slice(0, this.maxToolOutputChars)}\n...[truncated tool output at ${this.maxToolOutputChars} chars]`;
  }

  snapshot(): BudgetSnapshot {
    return {
      maxToolCalls: this.maxToolCalls,
      maxTokens: this.maxTokens,
      toolCallsUsed: this.toolCallsUsed,
      inputTokensUsed: this.inputTokensUsed,
      outputTokensUsed: this.outputTokensUsed,
      totalTokensUsed: this.totalTokensUsed,
      exhausted: this.exhaustionReason !== null,
      exhaustionReason: this.exhaustionReason,
    };
  }
}
