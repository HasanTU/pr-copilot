import { resolveLlmProfile, type LlmOverrides } from "../config/loader.js";
import { loadRepoRules, type RepoRules } from "../config/rules.js";
import type { PrCopilotConfig, RiskScore } from "../config/schema.js";
import { createProvider } from "../llm/registry.js";
import { withRetry } from "../llm/retry.js";
import {
  InvalidResponseError,
  emptyUsage,
  type LLMProvider,
  type LlmProgressEvent,
  type TokenUsage,
} from "../llm/types.js";
import { BudgetGuard, type BudgetSnapshot } from "../tools/budget.js";
import {
  getDiff,
  isLineInDiffHunk,
  type DiffFile,
  type DiffMode,
  type DiffResult,
} from "../tools/diff.js";
import { normalizePosixPath } from "../tools/path-guard.js";
import { buildRepairMessages, buildReviewMessages } from "./prompt.js";
import {
  REVIEW_JSON_SCHEMA,
  SEVERITY_RANK,
  countBySeverity,
  deriveRiskScore,
  evaluateThreshold,
  parseReviewPayload,
  type PlacedReviewFinding,
  type ReviewFinding,
  type SeverityCounts,
  type WalkthroughEntry,
} from "./schema.js";

export interface ReviewMetadata {
  provider: string;
  model: string;
  mode: DiffMode["mode"];
  baseRef: string | null;
  ignoredFiles: string[];
  ruleFiles: string[];
  ruleWarnings: string[];
  usage: TokenUsage;
  budget: BudgetSnapshot;
  durationMs: number;
  shortCircuited: boolean;
}

export interface ReviewResult {
  summary: string;
  riskScore: RiskScore;
  riskRationale: string;
  counts: SeverityCounts;
  passed: boolean;
  blockingCount: number;
  walkthrough: WalkthroughEntry[];
  mermaidDiagram?: string | undefined;
  inlineFindings: PlacedReviewFinding[];
  generalFindings: PlacedReviewFinding[];
  metadata: ReviewMetadata;
}

export interface RunReviewOptions {
  repoRoot: string;
  config: PrCopilotConfig;
  diffMode: DiffMode;
  diff?: DiffResult | undefined;
  rules?: RepoRules | undefined;
  provider?: LLMProvider | undefined;
  overrides?: LlmOverrides | undefined;
  maxRepairRetries?: number | undefined;
  timeoutMs?: number | undefined;
  onProgress?: ((message: string) => void) | undefined;
}

function dedupeAndSortFindings(findings: readonly ReviewFinding[]): ReviewFinding[] {
  const seen = new Set<string>();
  const unique: ReviewFinding[] = [];

  for (const finding of findings) {
    const normalizedPath = normalizePosixPath(finding.path);
    const key = [
      normalizedPath,
      finding.line,
      finding.side,
      finding.category.trim().toLowerCase(),
      finding.title.trim().toLowerCase(),
    ].join("|");

    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push({
      ...finding,
      path: normalizedPath,
    });
  }

  return unique.sort((a, b) => {
    const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sevDiff !== 0) {
      return sevDiff;
    }
    const pathDiff = a.path.localeCompare(b.path);
    if (pathDiff !== 0) {
      return pathDiff;
    }
    return a.line - b.line;
  });
}

function placeFindings(
  findings: readonly ReviewFinding[],
  diffFiles: readonly DiffFile[],
  maxInlineComments: number,
): { inlineFindings: PlacedReviewFinding[]; generalFindings: PlacedReviewFinding[] } {
  const inlineFindings: PlacedReviewFinding[] = [];
  const generalFindings: PlacedReviewFinding[] = [];

  for (const finding of findings) {
    const inHunk = isLineInDiffHunk(diffFiles, finding.path, finding.line, finding.side);
    if (inHunk && inlineFindings.length < maxInlineComments) {
      inlineFindings.push({ ...finding, placement: "inline" });
    } else {
      generalFindings.push({ ...finding, placement: "general" });
    }
  }

  return { inlineFindings, generalFindings };
}

export async function runReview(options: RunReviewOptions): Promise<ReviewResult> {
  const startedAt = Date.now();
  const profile = resolveLlmProfile(options.config, "local", options.overrides);
  const progress = options.onProgress;
  const diffLabel =
    options.diffMode.mode === "base"
      ? `base ${options.diffMode.baseBranch ?? "auto"}`
      : options.diffMode.mode;
  progress?.(`Loading diff (${diffLabel})...`);
  const diff =
    options.diff ??
    (await getDiff(options.repoRoot, options.diffMode, options.config.review.ignore_paths));
  const rules = options.rules ?? (await loadRepoRules(options.repoRoot, options.config.rules));
  const budget = new BudgetGuard({
    maxToolCalls: profile.max_tool_calls,
    maxTokens: profile.max_tokens,
  });

  if (diff.files.length === 0) {
    progress?.("No non-ignored changes found — skipping model call.");
    return {
      summary: "No non-ignored changes found to review.",
      riskScore: "none",
      riskRationale: "Empty diff — review short-circuited without invoking the model.",
      counts: { critical: 0, warning: 0, info: 0 },
      passed: true,
      blockingCount: 0,
      walkthrough: [],
      inlineFindings: [],
      generalFindings: [],
      metadata: {
        provider: profile.provider,
        model: profile.model,
        mode: diff.mode,
        baseRef: diff.baseRef,
        ignoredFiles: [...diff.ignoredFiles],
        ruleFiles: rules.files.map((f) => f.path),
        ruleWarnings: [...rules.warnings],
        usage: emptyUsage(),
        budget: budget.snapshot(),
        durationMs: Date.now() - startedAt,
        shortCircuited: true,
      },
    };
  }

  const provider = options.provider ?? createProvider(profile);
  const initialMessages = buildReviewMessages({
    reviewConfig: options.config.review,
    rules,
    diffFiles: diff.files,
    ignoredFiles: diff.ignoredFiles,
    maxTokens: profile.max_tokens,
  });

  const maxRepairRetries = options.maxRepairRetries ?? 1;
  let messages = initialMessages;
  let payload = undefined;
  let lastError: unknown;
  let cumulativeInput = 0;
  let cumulativeOutput = 0;
  let cumulativeTotal = 0;

  progress?.(
    `Reviewing ${diff.files.length} changed file(s) with ${provider.name} (${profile.model})...`,
  );

  const forwardLlmProgress = (event: LlmProgressEvent): void => {
    if (!progress) {
      return;
    }
    if (event.type === "init") {
      const modelNote = event.model ? ` using ${event.model}` : "";
      progress(`Agent session started${modelNote}...`);
    } else if (event.type === "tool") {
      progress(`Agent inspecting repo: ${event.name}`);
    } else if (event.type === "responding") {
      progress("Generating structured review...");
    } else if (event.type === "done") {
      const secs = event.durationMs !== undefined ? `${(event.durationMs / 1000).toFixed(1)}s` : "";
      const tok = event.totalTokens !== undefined ? `${event.totalTokens} tokens` : "";
      const detail = [secs, tok].filter(Boolean).join(", ");
      progress(detail ? `Agent completed (${detail}).` : "Agent completed.");
    }
  };

  for (let attempt = 0; attempt <= maxRepairRetries; attempt++) {
    const response = await withRetry(
      () =>
        provider.generate({
          messages,
          model: profile.model,
          cwd: options.repoRoot,
          jsonSchema: REVIEW_JSON_SCHEMA,
          maxTokens: profile.max_tokens,
          timeoutMs: options.timeoutMs,
          onProgress: forwardLlmProgress,
        }),
      {
        onRetry: (err, retryAttempt, delayMs) => {
          progress?.(`Retrying after transient error (${retryAttempt}): ${err.name} in ${delayMs}ms...`);
        },
      },
    );

    budget.recordUsage(response.usage);
    cumulativeInput += response.usage.inputTokens;
    cumulativeOutput += response.usage.outputTokens;
    cumulativeTotal += response.usage.totalTokens;

    try {
      payload = parseReviewPayload(response);
      break;
    } catch (err) {
      lastError = err;
      if (!(err instanceof InvalidResponseError) || attempt >= maxRepairRetries) {
        throw err;
      }
      if (budget.snapshot().exhausted) {
        throw err;
      }
      progress?.("Model output failed JSON validation — requesting repair pass...");
      messages = buildRepairMessages(initialMessages, response.text, err.message);
    }
  }

  if (!payload) {
    throw lastError instanceof Error
      ? lastError
      : new InvalidResponseError("Failed to obtain a valid review payload.");
  }

  const normalized = dedupeAndSortFindings(payload.findings);
  const { inlineFindings, generalFindings } = placeFindings(
    normalized,
    diff.files,
    options.config.review.max_inline_comments,
  );
  const counts = countBySeverity(normalized);
  const riskScore = deriveRiskScore(normalized);
  const { passed, blockingCount } = evaluateThreshold(
    normalized,
    options.config.review.block_on_severity,
    options.config.review.block_count_threshold,
  );

  return {
    summary: payload.summary,
    riskScore,
    riskRationale: payload.riskRationale,
    counts,
    passed,
    blockingCount,
    walkthrough: payload.walkthrough,
    ...(payload.mermaidDiagram ? { mermaidDiagram: payload.mermaidDiagram } : {}),
    inlineFindings,
    generalFindings,
    metadata: {
      provider: provider.name,
      model: profile.model,
      mode: diff.mode,
      baseRef: diff.baseRef,
      ignoredFiles: [...diff.ignoredFiles],
      ruleFiles: rules.files.map((f) => f.path),
      ruleWarnings: [...rules.warnings],
      usage: {
        inputTokens: cumulativeInput,
        outputTokens: cumulativeOutput,
        totalTokens: cumulativeTotal,
      },
      budget: budget.snapshot(),
      durationMs: Date.now() - startedAt,
      shortCircuited: false,
    },
  };
}
