import type { PlacedReviewFinding, ReviewResult, RiskScore, Severity } from "@pr-copilot/core";

export interface FormatOptions {
  color: boolean;
}

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
} as const;

export function shouldUseColor(isTTY: boolean | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if ("NO_COLOR" in env && env["NO_COLOR"] !== "") {
    return false;
  }
  return Boolean(isTTY);
}

function paint(text: string, code: string, enabled: boolean): string {
  return enabled ? `${code}${text}${ANSI.reset}` : text;
}

function formatBadge(level: Severity | RiskScore, color: boolean): string {
  const upper = level.toUpperCase();
  switch (level) {
    case "critical":
      return paint(`[${upper}]`, `${ANSI.bold}${ANSI.red}`, color);
    case "warning":
      return paint(`[${upper}]`, `${ANSI.bold}${ANSI.yellow}`, color);
    case "info":
      return paint(`[${upper}]`, ANSI.cyan, color);
    case "none":
      return paint(`[${upper}]`, `${ANSI.bold}${ANSI.green}`, color);
  }
}

function formatFinding(finding: PlacedReviewFinding, color: boolean): string {
  const loc = finding.endLine && finding.endLine !== finding.line
    ? `${finding.path}:${finding.line}-${finding.endLine}`
    : `${finding.path}:${finding.line}`;
  const sideLabel = finding.side === "left" ? " (old)" : "";
  const lines = [
    `${formatBadge(finding.severity, color)} ${paint(finding.title, ANSI.bold, color)} (${finding.category})`,
    `  ${paint(`${loc}${sideLabel}`, ANSI.dim, color)}`,
    `  ${finding.description}`,
    `  Evidence: ${finding.evidence}`,
  ];
  if (finding.suggestion) {
    lines.push(`  Suggested fix:\n${indentBlock(finding.suggestion, "    ")}`);
  }
  return lines.join("\n");
}

function indentBlock(text: string, prefix: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => `${prefix}${line}`)
    .join("\n");
}

export function formatReviewResult(result: ReviewResult, options: FormatOptions): string {
  const { color } = options;
  const out: string[] = [];

  out.push(
    `${paint("pr-copilot review", ANSI.bold, color)}  Risk: ${formatBadge(result.riskScore, color)}  ` +
      `(critical: ${result.counts.critical}, warning: ${result.counts.warning}, info: ${result.counts.info})`,
  );
  out.push("");
  out.push(paint("Summary", ANSI.bold, color));
  out.push(result.summary);
  if (result.riskRationale) {
    out.push("");
    out.push(`Rationale: ${result.riskRationale}`);
  }

  if (result.walkthrough.length > 0) {
    out.push("");
    out.push(paint("Walkthrough", ANSI.bold, color));
    for (const entry of result.walkthrough) {
      out.push(`- ${entry.path} (${entry.status}): ${entry.summary}`);
    }
  }

  if (result.mermaidDiagram) {
    out.push("");
    out.push(paint("Diagram", ANSI.bold, color));
    out.push("```mermaid");
    out.push(result.mermaidDiagram.trim());
    out.push("```");
  }

  if (result.inlineFindings.length > 0) {
    out.push("");
    out.push(paint(`Inline Findings (${result.inlineFindings.length})`, ANSI.bold, color));
    for (const finding of result.inlineFindings) {
      out.push("");
      out.push(formatFinding(finding, color));
    }
  }

  if (result.generalFindings.length > 0) {
    out.push("");
    out.push(paint(`General / Cross-File Findings (${result.generalFindings.length})`, ANSI.bold, color));
    for (const finding of result.generalFindings) {
      out.push("");
      out.push(formatFinding(finding, color));
    }
  }

  if (result.inlineFindings.length === 0 && result.generalFindings.length === 0) {
    out.push("");
    out.push(paint("No findings reported.", ANSI.green, color));
  }

  out.push("");
  const statusText = result.passed
    ? paint("PASS", `${ANSI.bold}${ANSI.green}`, color)
    : paint(`FAIL (${result.blockingCount} blocking finding(s))`, `${ANSI.bold}${ANSI.red}`, color);
  out.push(`Status: ${statusText} | Provider: ${result.metadata.provider} (${result.metadata.model})`);
  return `${out.join("\n")}\n`;
}
