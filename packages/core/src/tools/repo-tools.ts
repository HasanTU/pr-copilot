import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import {
  isGitInternalPath,
  matchesIgnorePath,
  normalizePosixPath,
  resolveSafeRepoPath,
} from "./path-guard.js";
import { formatFileDiff, formatPrDiff, runGit, type DiffFile } from "./diff.js";

export const DEFAULT_MAX_FILE_BYTES = 128 * 1024;
export const DEFAULT_MAX_FILE_LINES = 400;
export const DEFAULT_MAX_GREP_RESULTS = 50;
export const DEFAULT_MAX_LIST_ENTRIES = 200;
export const DEFAULT_MAX_GIT_LOG = 10;
export const HARD_MAX_GIT_LOG = 50;

export interface RepoToolContext {
  repoRoot: string;
  ignorePatterns: readonly string[];
  diffFiles?: readonly DiffFile[];
}

export interface RepoToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export const REPO_TOOL_DEFINITIONS: readonly RepoToolDefinition[] = [
  {
    name: "get_pr_diff",
    description: "Get the unified diff with line numbers for all changed non-ignored files.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "get_file_diff",
    description: "Get the unified diff with line numbers for a single changed file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Repository-relative file path" },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "read_file",
    description: "Read numbered lines from a file inside the repository (read-only).",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Repository-relative file path" },
        startLine: { type: "integer", minimum: 1 },
        endLine: { type: "integer", minimum: 1 },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "grep_search",
    description: "Search text across non-ignored repository files.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Search text or regex pattern" },
        path: { type: "string", description: "Optional repository-relative subdirectory" },
        regex: { type: "boolean", description: "Treat pattern as a regular expression" },
        maxResults: { type: "integer", minimum: 1, maximum: 100 },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  {
    name: "list_files",
    description: "List tracked repository files respecting .gitignore and ignore_paths.",
    parameters: {
      type: "object",
      properties: {
        dir: { type: "string", description: "Optional repository-relative subdirectory" },
        maxEntries: { type: "integer", minimum: 1, maximum: 500 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "git_log",
    description: "Read recent commit history for context on a file or the repository.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Optional repository-relative file path" },
        limit: { type: "integer", minimum: 1, maximum: HARD_MAX_GIT_LOG },
      },
      additionalProperties: false,
    },
  },
];

function isBinaryBuffer(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  return sample.includes(0);
}

export async function readFileTool(
  ctx: RepoToolContext,
  args: { path: string; startLine?: number; endLine?: number },
): Promise<string> {
  const relPath = normalizePosixPath(args.path);
  if (isGitInternalPath(relPath)) {
    throw new Error(`Access denied for internal git path: ${relPath}`);
  }
  if (matchesIgnorePath(relPath, ctx.ignorePatterns)) {
    throw new Error(`File is excluded by ignore_paths: ${relPath}`);
  }

  const safePath = await resolveSafeRepoPath(ctx.repoRoot, args.path, { mustExist: true });
  const buf = await readFile(safePath);
  if (isBinaryBuffer(buf)) {
    return `[binary file omitted: ${relPath}]`;
  }

  const byteTruncated = buf.length > DEFAULT_MAX_FILE_BYTES;
  const text = (byteTruncated ? buf.subarray(0, DEFAULT_MAX_FILE_BYTES) : buf).toString("utf8");
  const allLines = text.replaceAll("\r\n", "\n").split("\n");

  const start = Math.max(1, args.startLine ?? 1);
  const requestedEnd = args.endLine ?? Math.min(allLines.length, start + DEFAULT_MAX_FILE_LINES - 1);
  const end = Math.min(allLines.length, requestedEnd, start + DEFAULT_MAX_FILE_LINES - 1);

  if (start > allLines.length) {
    return `[startLine ${start} exceeds file length (${allLines.length} lines)]`;
  }

  const out: string[] = [];
  for (let lineNo = start; lineNo <= end; lineNo++) {
    out.push(`${String(lineNo).padStart(5)}: ${allLines[lineNo - 1] ?? ""}`);
  }

  const lineTruncated = end < (args.endLine ?? allLines.length);
  if (byteTruncated || lineTruncated) {
    out.push(
      `...[truncated: showing lines ${start}-${end} of ${allLines.length}${byteTruncated ? " (byte cap reached)" : ""}]`,
    );
  }

  return out.join("\n");
}

async function listTrackedFiles(repoRoot: string): Promise<string[]> {
  try {
    const stdout = await runGit(repoRoot, ["ls-files", "-z"]);
    return stdout
      .split("\0")
      .filter((entry) => entry.length > 0)
      .map(normalizePosixPath);
  } catch {
    const collected: string[] = [];
    const walk = async (dir: string, relDir: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name === ".git" || entry.name === "node_modules") {
          continue;
        }
        const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          await walk(path.join(dir, entry.name), rel);
        } else if (entry.isFile()) {
          collected.push(rel);
        }
      }
    };
    await walk(repoRoot, "");
    return collected;
  }
}

export async function listFilesTool(
  ctx: RepoToolContext,
  args: { dir?: string; maxEntries?: number } = {},
): Promise<string> {
  const maxEntries = Math.min(args.maxEntries ?? DEFAULT_MAX_LIST_ENTRIES, 500);
  const dirPrefix = args.dir ? normalizePosixPath(args.dir).replace(/\/+$/, "") : "";

  if (dirPrefix) {
    if (isGitInternalPath(dirPrefix)) {
      throw new Error(`Access denied for internal git path: ${dirPrefix}`);
    }
    await resolveSafeRepoPath(ctx.repoRoot, dirPrefix, { mustExist: true });
  }

  const all = await listTrackedFiles(ctx.repoRoot);
  const filtered = all.filter((rel) => {
    if (isGitInternalPath(rel) || matchesIgnorePath(rel, ctx.ignorePatterns)) {
      return false;
    }
    if (!dirPrefix) {
      return true;
    }
    return rel === dirPrefix || rel.startsWith(`${dirPrefix}/`);
  });

  const shown = filtered.slice(0, maxEntries);
  if (filtered.length > maxEntries) {
    shown.push(`...[truncated: showing ${maxEntries} of ${filtered.length} files]`);
  }
  return shown.join("\n");
}

export async function grepSearchTool(
  ctx: RepoToolContext,
  args: { pattern: string; path?: string; regex?: boolean; maxResults?: number },
): Promise<string> {
  const maxResults = Math.min(args.maxResults ?? DEFAULT_MAX_GREP_RESULTS, 100);
  const dirPrefix = args.path ? normalizePosixPath(args.path).replace(/\/+$/, "") : "";

  if (dirPrefix) {
    if (isGitInternalPath(dirPrefix)) {
      throw new Error(`Access denied for internal git path: ${dirPrefix}`);
    }
    await resolveSafeRepoPath(ctx.repoRoot, dirPrefix, { mustExist: true });
  }

  let matcher: (line: string) => boolean;
  if (args.regex) {
    const compiled = new RegExp(args.pattern);
    matcher = (line) => compiled.test(line);
  } else {
    matcher = (line) => line.includes(args.pattern);
  }

  const files = (await listTrackedFiles(ctx.repoRoot)).filter((rel) => {
    if (isGitInternalPath(rel) || matchesIgnorePath(rel, ctx.ignorePatterns)) {
      return false;
    }
    if (!dirPrefix) {
      return true;
    }
    return rel === dirPrefix || rel.startsWith(`${dirPrefix}/`);
  });

  const matches: string[] = [];
  let truncated = false;

  for (const rel of files) {
    if (matches.length >= maxResults) {
      truncated = true;
      break;
    }
    let safePath: string;
    try {
      safePath = await resolveSafeRepoPath(ctx.repoRoot, rel, { mustExist: true });
    } catch {
      continue;
    }
    let buf: Buffer;
    try {
      buf = await readFile(safePath);
    } catch {
      continue;
    }
    if (buf.length > DEFAULT_MAX_FILE_BYTES || isBinaryBuffer(buf)) {
      continue;
    }

    const lines = buf.toString("utf8").replaceAll("\r\n", "\n").split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (matcher(line)) {
        const snippet = line.length > 240 ? `${line.slice(0, 240)}...` : line;
        matches.push(`${rel}:${i + 1}: ${snippet}`);
        if (matches.length >= maxResults) {
          truncated = true;
          break;
        }
      }
    }
  }

  if (matches.length === 0) {
    return "No matches found.";
  }
  if (truncated) {
    matches.push(`...[truncated at ${maxResults} matches]`);
  }
  return matches.join("\n");
}

export async function gitLogTool(
  ctx: RepoToolContext,
  args: { path?: string; limit?: number } = {},
): Promise<string> {
  const limit = Math.min(Math.max(1, args.limit ?? DEFAULT_MAX_GIT_LOG), HARD_MAX_GIT_LOG);
  const gitArgs = ["log", `-n`, String(limit), "--format=%h %ad %an: %s", "--date=short"];

  if (args.path) {
    const relPath = normalizePosixPath(args.path);
    if (isGitInternalPath(relPath)) {
      throw new Error(`Access denied for internal git path: ${relPath}`);
    }
    await resolveSafeRepoPath(ctx.repoRoot, args.path);
    gitArgs.push("--", relPath);
  }

  return (await runGit(ctx.repoRoot, gitArgs)).trim();
}

export async function executeRepoTool(
  ctx: RepoToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  switch (name) {
    case "get_pr_diff":
      return formatPrDiff(ctx.diffFiles ?? []);
    case "get_file_diff": {
      const target = normalizePosixPath(String(args["path"] ?? ""));
      const file = (ctx.diffFiles ?? []).find(
        (f) => f.newPath === target || f.oldPath === target,
      );
      return file ? formatFileDiff(file) : `No diff found for ${target}.`;
    }
    case "read_file":
      return readFileTool(ctx, {
        path: String(args["path"] ?? ""),
        ...(typeof args["startLine"] === "number" ? { startLine: args["startLine"] } : {}),
        ...(typeof args["endLine"] === "number" ? { endLine: args["endLine"] } : {}),
      });
    case "grep_search":
      return grepSearchTool(ctx, {
        pattern: String(args["pattern"] ?? ""),
        ...(typeof args["path"] === "string" ? { path: args["path"] } : {}),
        ...(typeof args["regex"] === "boolean" ? { regex: args["regex"] } : {}),
        ...(typeof args["maxResults"] === "number" ? { maxResults: args["maxResults"] } : {}),
      });
    case "list_files":
      return listFilesTool(ctx, {
        ...(typeof args["dir"] === "string" ? { dir: args["dir"] } : {}),
        ...(typeof args["maxEntries"] === "number" ? { maxEntries: args["maxEntries"] } : {}),
      });
    case "git_log":
      return gitLogTool(ctx, {
        ...(typeof args["path"] === "string" ? { path: args["path"] } : {}),
        ...(typeof args["limit"] === "number" ? { limit: args["limit"] } : {}),
      });
    default:
      throw new Error(`Unknown read-only tool: ${name}`);
  }
}
