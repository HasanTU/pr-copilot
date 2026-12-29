import {
  getRepoRoot,
  loadConfig,
  redactSecrets,
  runReview,
  type DiffMode,
  type LLMProvider,
} from "@pr-copilot/core";
import { formatReviewResult, shouldUseColor } from "../format.js";

export interface CliIo {
  stdout: NodeJS.WritableStream & { isTTY?: boolean };
  stderr: NodeJS.WritableStream & { isTTY?: boolean };
  stdin: NodeJS.ReadableStream;
  cwd: string;
  env: NodeJS.ProcessEnv;
  provider?: LLMProvider | undefined;
}

const REVIEW_HELP = `Usage: pr-copilot review [options]

Options:
  --staged             Review staged index changes
  --base <branch>      Diff against base branch (defaults to main/master)
  --json               Emit machine-readable ReviewResult JSON on stdout
  --provider <name>    Override llm.local.provider (V1: antigravity-cli)
  --model <name>       Override llm.local.model
  -h, --help           Show help

Exit codes:
  0  Passed configured severity threshold
  1  Failed configured severity threshold
  2  Configuration, auth, git, or runtime error
`;

interface ParsedReviewArgs {
  help: boolean;
  staged: boolean;
  base?: string | undefined;
  json: boolean;
  provider?: string | undefined;
  model?: string | undefined;
}

function parseReviewArgs(args: readonly string[]): ParsedReviewArgs {
  const parsed: ParsedReviewArgs = {
    help: false,
    staged: false,
    json: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      parsed.help = true;
    } else if (arg === "--staged") {
      parsed.staged = true;
    } else if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--base") {
      const value = args[++i];
      if (!value) {
        throw new Error("Missing branch name after --base.");
      }
      parsed.base = value;
    } else if (arg === "--provider") {
      const value = args[++i];
      if (!value) {
        throw new Error("Missing provider name after --provider.");
      }
      parsed.provider = value;
    } else if (arg === "--model") {
      const value = args[++i];
      if (!value) {
        throw new Error("Missing model name after --model.");
      }
      parsed.model = value;
    } else {
      throw new Error(`Unknown flag for review: ${arg}`);
    }
  }

  if (parsed.staged && parsed.base !== undefined) {
    throw new Error("Cannot combine --staged with --base.");
  }

  return parsed;
}

export async function runReviewCommand(args: readonly string[], io: CliIo): Promise<number> {
  let opts: ParsedReviewArgs;
  try {
    opts = parseReviewArgs(args);
  } catch (err) {
    io.stderr.write(`${(err as Error).message}\n\n${REVIEW_HELP}`);
    return 2;
  }

  if (opts.help) {
    io.stdout.write(REVIEW_HELP);
    return 0;
  }

  let repoRoot: string;
  try {
    repoRoot = await getRepoRoot(io.cwd);
  } catch {
    io.stderr.write("Error: Not inside a git repository. Run pr-copilot inside a git repo.\n");
    return 2;
  }

  try {
    const config = await loadConfig(repoRoot);
    const diffMode: DiffMode = opts.staged
      ? { mode: "staged" }
      : { mode: "base", baseBranch: opts.base };

    const result = await runReview({
      repoRoot,
      config,
      diffMode,
      overrides: {
        provider: opts.provider,
        model: opts.model,
      },
      provider: io.provider,
      onProgress: (message) => {
        io.stderr.write(`${message}\n`);
      },
    });

    if (opts.json) {
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      const color = shouldUseColor(io.stdout.isTTY, io.env);
      io.stdout.write(formatReviewResult(result, { color }));
    }

    return result.passed ? 0 : 1;
  } catch (err) {
    io.stderr.write(`Error: ${redactSecrets((err as Error).message)}\n`);
    return 2;
  }
}
