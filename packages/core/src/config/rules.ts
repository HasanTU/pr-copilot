import { readFile } from "node:fs/promises";
import { resolveSafeRepoPath } from "../tools/path-guard.js";
import type { RulesConfig } from "./schema.js";

export const RULE_FILENAMES = ["CLAUDE.md", "AGENTS.md", ".cursorrules"] as const;

export const DEFAULT_MAX_RULE_FILE_CHARS = 8000;
export const DEFAULT_MAX_TOTAL_RULE_CHARS = 16000;

export interface RepoRuleFile {
  path: string;
  content: string;
  truncated: boolean;
}

export interface RepoRules {
  files: RepoRuleFile[];
  customInstructions: string;
  warnings: string[];
}

export interface LoadRepoRulesOptions {
  maxFileChars?: number;
  maxTotalChars?: number;
}

export async function loadRepoRules(
  repoRoot: string,
  rulesConfig: RulesConfig,
  options: LoadRepoRulesOptions = {},
): Promise<RepoRules> {
  const maxFileChars = options.maxFileChars ?? DEFAULT_MAX_RULE_FILE_CHARS;
  const maxTotalChars = options.maxTotalChars ?? DEFAULT_MAX_TOTAL_RULE_CHARS;

  const files: RepoRuleFile[] = [];
  const warnings: string[] = [];
  const seenContent = new Set<string>();
  let totalChars = 0;

  if (rulesConfig.auto_discover) {
    for (const filename of RULE_FILENAMES) {
      if (totalChars >= maxTotalChars) {
        warnings.push(
          `Skipped ${filename}: total repository rules limit (${maxTotalChars} chars) reached.`,
        );
        continue;
      }

      let safePath: string;
      try {
        safePath = await resolveSafeRepoPath(repoRoot, filename, { mustExist: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          continue;
        }
        warnings.push(`Skipped ${filename}: ${(err as Error).message}`);
        continue;
      }

      let raw: string;
      try {
        raw = await readFile(safePath, "utf8");
      } catch (err) {
        warnings.push(`Skipped unreadable rule file ${filename}: ${(err as Error).message}`);
        continue;
      }

      const normalized = raw.trim();
      if (normalized.length === 0) {
        continue;
      }

      if (seenContent.has(normalized)) {
        warnings.push(`Deduplicated ${filename}: identical content already loaded.`);
        continue;
      }
      seenContent.add(normalized);

      const remainingBudget = maxTotalChars - totalChars;
      const limit = Math.min(maxFileChars, remainingBudget);
      const truncated = normalized.length > limit;
      const content = truncated
        ? `${normalized.slice(0, limit)}\n...[truncated at ${limit} chars]`
        : normalized;

      if (truncated) {
        warnings.push(`Truncated ${filename} from ${normalized.length} to ${limit} chars.`);
      }

      totalChars += Math.min(normalized.length, limit);
      files.push({
        path: filename,
        content,
        truncated,
      });
    }
  }

  return {
    files,
    customInstructions: rulesConfig.custom_instructions.trim(),
    warnings,
  };
}
