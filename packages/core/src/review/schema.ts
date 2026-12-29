import { z } from "zod";
import {
  SEVERITY_LEVELS,
  type BlockOnSeverity,
  type RiskScore,
  type Severity,
} from "../config/schema.js";
import { InvalidResponseError, type LlmGenerateResponse } from "../llm/types.js";

export const SEVERITY_RANK: Record<Severity, number> = {
  critical: 0,
  warning: 1,
  info: 2,
};

export const findingSideSchema = z.enum(["left", "right"]);
export type FindingSide = z.infer<typeof findingSideSchema>;

export const reviewFindingSchema = z.object({
  path: z.string().min(1),
  line: z.number().int().positive(),
  endLine: z.number().int().positive().optional(),
  side: findingSideSchema.default("right"),
  severity: z.enum(SEVERITY_LEVELS),
  category: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  evidence: z.string().min(1),
  suggestion: z.string().optional(),
});

export type ReviewFinding = z.infer<typeof reviewFindingSchema>;

export interface PlacedReviewFinding extends ReviewFinding {
  placement: "inline" | "general";
}

export const walkthroughEntrySchema = z.object({
  path: z.string().min(1),
  status: z.enum(["added", "modified", "deleted", "renamed"]),
  summary: z.string().min(1),
});

export type WalkthroughEntry = z.infer<typeof walkthroughEntrySchema>;

export const llmReviewPayloadSchema = z.object({
  summary: z.string().min(1),
  riskRationale: z.string().default(""),
  walkthrough: z.array(walkthroughEntrySchema).default([]),
  mermaidDiagram: z.string().optional(),
  findings: z.array(reviewFindingSchema).default([]),
});

export type LlmReviewPayload = z.infer<typeof llmReviewPayloadSchema>;

export interface SeverityCounts {
  critical: number;
  warning: number;
  info: number;
}

export const REVIEW_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "riskRationale", "walkthrough", "findings"],
  properties: {
    summary: {
      type: "string",
      description: "High-level explanation of what changed and why.",
    },
    riskRationale: {
      type: "string",
      description: "Concise rationale supporting the severity of reported findings.",
    },
    walkthrough: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "status", "summary"],
        properties: {
          path: { type: "string" },
          status: { type: "string", enum: ["added", "modified", "deleted", "renamed"] },
          summary: { type: "string" },
        },
      },
    },
    mermaidDiagram: {
      type: "string",
      description: "Optional Mermaid flowchart/sequence diagram for non-trivial changes.",
    },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "line", "side", "severity", "category", "title", "description", "evidence"],
        properties: {
          path: { type: "string" },
          line: { type: "integer", minimum: 1 },
          endLine: { type: "integer", minimum: 1 },
          side: { type: "string", enum: ["left", "right"] },
          severity: { type: "string", enum: ["critical", "warning", "info"] },
          category: { type: "string" },
          title: { type: "string" },
          description: { type: "string" },
          evidence: { type: "string" },
          suggestion: { type: "string" },
        },
      },
    },
  },
};

export function countBySeverity(findings: readonly Pick<ReviewFinding, "severity">[]): SeverityCounts {
  const counts: SeverityCounts = { critical: 0, warning: 0, info: 0 };
  for (const finding of findings) {
    counts[finding.severity] += 1;
  }
  return counts;
}

export function deriveRiskScore(findings: readonly Pick<ReviewFinding, "severity">[]): RiskScore {
  const counts = countBySeverity(findings);
  if (counts.critical > 0) {
    return "critical";
  }
  if (counts.warning > 0) {
    return "warning";
  }
  if (counts.info > 0) {
    return "info";
  }
  return "none";
}

export function evaluateThreshold(
  findings: readonly Pick<ReviewFinding, "severity">[],
  blockOnSeverity: BlockOnSeverity,
  blockCountThreshold: number,
): { passed: boolean; blockingCount: number } {
  if (blockOnSeverity === "none") {
    return { passed: true, blockingCount: 0 };
  }
  const thresholdRank = SEVERITY_RANK[blockOnSeverity];
  const blockingCount = findings.filter((f) => SEVERITY_RANK[f.severity] <= thresholdRank).length;
  return {
    passed: blockingCount < blockCountThreshold,
    blockingCount,
  };
}

function extractJsonCandidate(text: string): string {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/i.exec(trimmed);
  if (fenced?.[1]) {
    return fenced[1].trim();
  }
  return trimmed;
}

export function parseReviewPayload(response: Pick<LlmGenerateResponse, "text" | "structuredOutput">): LlmReviewPayload {
  let raw: unknown;
  if (response.structuredOutput !== undefined) {
    raw = response.structuredOutput;
  } else {
    const candidate = extractJsonCandidate(response.text);
    if (!candidate) {
      throw new InvalidResponseError("Review response did not contain JSON output.");
    }
    try {
      raw = JSON.parse(candidate) as unknown;
    } catch (err) {
      throw new InvalidResponseError(
        `Review response was not valid JSON: ${(err as Error).message}`,
        { cause: err },
      );
    }
  }

  const parsed = llmReviewPayloadSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new InvalidResponseError(`Review response failed schema validation: ${details}`);
  }
  return parsed.data;
}
