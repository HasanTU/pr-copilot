import { realpath } from "node:fs/promises";
import path from "node:path";

export class PathSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathSecurityError";
  }
}

export function normalizePosixPath(filePath: string): string {
  return filePath.replaceAll("\\", "/").replace(/^\.\//, "");
}

function isSubpath(parentDir: string, candidate: string): boolean {
  const rel = path.relative(parentDir, candidate);
  if (rel === "") {
    return true;
  }
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

export interface ResolveSafePathOptions {
  mustExist?: boolean;
}

/**
 * Resolves a repository-relative path and rejects traversal (`../`),
 * absolute paths outside the repo root, and symlink escapes.
 */
export async function resolveSafeRepoPath(
  repoRoot: string,
  targetPath: string,
  options: ResolveSafePathOptions = {},
): Promise<string> {
  const realRoot = await realpath(repoRoot);
  const candidate = path.resolve(realRoot, targetPath);

  if (!isSubpath(realRoot, candidate)) {
    throw new PathSecurityError(`Path escapes repository root: ${targetPath}`);
  }

  let realCandidate: string;
  try {
    realCandidate = await realpath(candidate);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT" && !options.mustExist) {
      return candidate;
    }
    throw err;
  }

  if (!isSubpath(realRoot, realCandidate)) {
    throw new PathSecurityError(`Symlink escapes repository root: ${targetPath}`);
  }

  return realCandidate;
}

function globToRegExp(pattern: string): RegExp {
  const normalized = normalizePosixPath(pattern);
  let regex = "^";
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    const next = normalized[i + 1];
    if (ch === "*" && next === "*") {
      if (normalized[i + 2] === "/") {
        regex += "(?:.*/)?";
        i += 2;
      } else {
        regex += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      regex += "[^/]*";
    } else if (ch === "?") {
      regex += "[^/]";
    } else {
      regex += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  regex += "$";
  return new RegExp(regex);
}

export function matchesIgnorePath(relPath: string, patterns: readonly string[]): boolean {
  const normalized = normalizePosixPath(relPath);
  const baseName = path.posix.basename(normalized);
  return patterns.some((pattern) => {
    const trimmed = normalizePosixPath(pattern);
    if (!trimmed.includes("/")) {
      return globToRegExp(trimmed).test(baseName) || globToRegExp(trimmed).test(normalized);
    }
    return globToRegExp(trimmed).test(normalized);
  });
}

export function isGitInternalPath(relPath: string): boolean {
  const normalized = normalizePosixPath(relPath);
  return normalized === ".git" || normalized.startsWith(".git/");
}
