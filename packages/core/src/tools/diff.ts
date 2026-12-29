import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { matchesIgnorePath, normalizePosixPath } from "./path-guard.js";

const execFile = promisify(execFileCb);

export type DiffMode =
  | { mode: "staged" }
  | { mode: "working" }
  | { mode: "base"; baseBranch?: string | undefined };

export type FileChangeStatus = "added" | "modified" | "deleted" | "renamed";

export type DiffLineType = "context" | "add" | "delete";

export interface DiffLine {
  type: DiffLineType;
  content: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

export interface DiffFile {
  oldPath: string;
  newPath: string;
  status: FileChangeStatus;
  binary: boolean;
  hunks: DiffHunk[];
}

export interface DiffResult {
  mode: DiffMode["mode"];
  baseRef: string | null;
  files: DiffFile[];
  ignoredFiles: string[];
  raw: string;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/;

function stripDiffPrefix(p: string): string {
  const normalized = normalizePosixPath(p.trim());
  if (normalized === "/dev/null") {
    return normalized;
  }
  return normalized.replace(/^[ab]\//, "");
}

function unquoteGitPath(p: string): string {
  const trimmed = p.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(.)/g, "$1");
  }
  return trimmed;
}

export function parseUnifiedDiff(
  rawDiff: string,
  ignorePatterns: readonly string[] = [],
): { files: DiffFile[]; ignoredFiles: string[] } {
  const files: DiffFile[] = [];
  const ignoredFiles: string[] = [];

  if (!rawDiff.trim()) {
    return { files, ignoredFiles };
  }

  const lines = rawDiff.replaceAll("\r\n", "\n").split("\n");
  let current: DiffFile | null = null;
  let currentHunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  const flushFile = (): void => {
    if (!current) {
      return;
    }
    const checkPath = current.status === "deleted" ? current.oldPath : current.newPath;
    if (matchesIgnorePath(checkPath, ignorePatterns)) {
      ignoredFiles.push(checkPath);
    } else {
      files.push(current);
    }
    current = null;
    currentHunk = null;
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      flushFile();
      const match = /^diff --git ("?a\/.+?"?|a\/\S+) ("?b\/.+?"?|b\/\S+)$/.exec(line);
      const oldPath = match?.[1] ? stripDiffPrefix(unquoteGitPath(match[1])) : "";
      const newPath = match?.[2] ? stripDiffPrefix(unquoteGitPath(match[2])) : "";
      current = {
        oldPath,
        newPath,
        status: "modified",
        binary: false,
        hunks: [],
      };
      continue;
    }

    if (!current) {
      continue;
    }

    if (line.startsWith("new file mode ")) {
      current.status = "added";
      continue;
    }
    if (line.startsWith("deleted file mode ")) {
      current.status = "deleted";
      continue;
    }
    if (line.startsWith("rename from ")) {
      current.status = "renamed";
      current.oldPath = normalizePosixPath(unquoteGitPath(line.slice("rename from ".length)));
      continue;
    }
    if (line.startsWith("rename to ")) {
      current.status = "renamed";
      current.newPath = normalizePosixPath(unquoteGitPath(line.slice("rename to ".length)));
      continue;
    }
    if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      current.binary = true;
      continue;
    }
    if (line.startsWith("--- ")) {
      const p = stripDiffPrefix(unquoteGitPath(line.slice(4)));
      if (p !== "/dev/null") {
        current.oldPath = p;
      }
      continue;
    }
    if (line.startsWith("+++ ")) {
      const p = stripDiffPrefix(unquoteGitPath(line.slice(4)));
      if (p !== "/dev/null") {
        current.newPath = p;
      }
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      const oldStart = Number.parseInt(hunkMatch[1]!, 10);
      const oldCount = hunkMatch[2] === undefined ? 1 : Number.parseInt(hunkMatch[2], 10);
      const newStart = Number.parseInt(hunkMatch[3]!, 10);
      const newCount = hunkMatch[4] === undefined ? 1 : Number.parseInt(hunkMatch[4], 10);
      currentHunk = {
        header: line,
        oldStart,
        oldCount,
        newStart,
        newCount,
        lines: [],
      };
      current.hunks.push(currentHunk);
      oldLine = oldStart;
      newLine = newStart;
      continue;
    }

    if (!currentHunk) {
      continue;
    }

    if (line.startsWith("+")) {
      currentHunk.lines.push({
        type: "add",
        content: line.slice(1),
        oldLine: null,
        newLine,
      });
      newLine += 1;
    } else if (line.startsWith("-")) {
      currentHunk.lines.push({
        type: "delete",
        content: line.slice(1),
        oldLine,
        newLine: null,
      });
      oldLine += 1;
    } else if (line.startsWith(" ")) {
      currentHunk.lines.push({
        type: "context",
        content: line.slice(1),
        oldLine,
        newLine,
      });
      oldLine += 1;
      newLine += 1;
    }
  }

  flushFile();
  return { files, ignoredFiles };
}

export function isLineInDiffHunk(
  files: readonly DiffFile[],
  filePath: string,
  line: number,
  side: "left" | "right" = "right",
): boolean {
  const normalized = normalizePosixPath(filePath);
  const file = files.find((f) =>
    side === "left" ? f.oldPath === normalized : f.newPath === normalized,
  );
  if (!file || file.binary) {
    return false;
  }

  return file.hunks.some((hunk) =>
    hunk.lines.some((entry) =>
      side === "left" ? entry.oldLine === line : entry.newLine === line,
    ),
  );
}

export function formatFileDiff(file: DiffFile): string {
  const header =
    file.status === "renamed"
      ? `File: ${file.oldPath} -> ${file.newPath} (${file.status})`
      : `File: ${file.status === "deleted" ? file.oldPath : file.newPath} (${file.status})`;

  if (file.binary) {
    return `${header}\n[binary file changed]`;
  }

  const out: string[] = [header];
  for (const hunk of file.hunks) {
    out.push(hunk.header);
    for (const line of hunk.lines) {
      const prefix = line.type === "add" ? "+" : line.type === "delete" ? "-" : " ";
      const lineNo = line.type === "delete" ? `L${line.oldLine}` : `R${line.newLine}`;
      out.push(`${lineNo.padStart(5)} ${prefix}${line.content}`);
    }
  }
  return out.join("\n");
}

export function formatPrDiff(files: readonly DiffFile[]): string {
  if (files.length === 0) {
    return "";
  }
  return files.map(formatFileDiff).join("\n\n");
}

export async function runGit(repoRoot: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFile("git", [...args], {
    cwd: repoRoot,
    maxBuffer: 20 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

export async function getRepoRoot(cwd: string): Promise<string> {
  const output = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  return output.trim();
}

export async function detectBaseBranch(repoRoot: string): Promise<string> {
  for (const candidate of ["main", "master"]) {
    try {
      await runGit(repoRoot, ["rev-parse", "--verify", "--quiet", candidate]);
      return candidate;
    } catch {
      // try next candidate
    }
  }
  throw new Error("Could not detect default base branch ('main' or 'master'). Pass --base <branch>.");
}

export async function getDiff(
  repoRoot: string,
  options: DiffMode,
  ignorePatterns: readonly string[] = [],
): Promise<DiffResult> {
  let raw: string;
  let baseRef: string | null = null;

  if (options.mode === "staged") {
    raw = await runGit(repoRoot, ["diff", "--cached", "--find-renames", "--unified=3"]);
  } else if (options.mode === "working") {
    raw = await runGit(repoRoot, ["diff", "--find-renames", "--unified=3"]);
  } else {
    const branch = options.baseBranch ?? (await detectBaseBranch(repoRoot));
    baseRef = branch;
    let mergeBase: string;
    try {
      mergeBase = (await runGit(repoRoot, ["merge-base", branch, "HEAD"])).trim();
    } catch {
      mergeBase = branch;
    }
    raw = await runGit(repoRoot, [
      "diff",
      "--find-renames",
      "--unified=3",
      mergeBase,
      "HEAD",
    ]);
  }

  const { files, ignoredFiles } = parseUnifiedDiff(raw, ignorePatterns);
  return {
    mode: options.mode,
    baseRef,
    files,
    ignoredFiles,
    raw,
  };
}
