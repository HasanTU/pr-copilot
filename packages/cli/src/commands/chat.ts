import readline from "node:readline/promises";
import {
  ChatSession,
  createProvider,
  getDiff,
  getRepoRoot,
  loadConfig,
  loadRepoRules,
  redactSecrets,
  resolveLlmProfile,
  type DiffMode,
  type ReviewFinding,
} from "@pr-copilot/core";
import type { CliIo } from "./review.js";

const CHAT_HELP = `Usage: pr-copilot chat [options]

Options:
  --staged             Load staged index diff
  --base <branch>      Load diff against base branch (defaults to main/master)
  --provider <name>    Override llm.local.provider (V1: antigravity-cli)
  --model <name>       Override llm.local.model
  -h, --help           Show help

REPL commands:
  /findings            Show loaded review findings
  /read <path>         Read a file safely inside the repo
  /reset               Clear conversation history and usage counters
  /exit, /quit         Exit chat session
`;

interface ParsedChatArgs {
  help: boolean;
  staged: boolean;
  base?: string | undefined;
  provider?: string | undefined;
  model?: string | undefined;
}

function parseChatArgs(args: readonly string[]): ParsedChatArgs {
  const parsed: ParsedChatArgs = {
    help: false,
    staged: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      parsed.help = true;
    } else if (arg === "--staged") {
      parsed.staged = true;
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
      throw new Error(`Unknown flag for chat: ${arg}`);
    }
  }

  if (parsed.staged && parsed.base !== undefined) {
    throw new Error("Cannot combine --staged with --base.");
  }

  return parsed;
}

export async function runChatCommand(
  args: readonly string[],
  io: CliIo,
  initialFindings: readonly ReviewFinding[] = [],
): Promise<number> {
  let opts: ParsedChatArgs;
  try {
    opts = parseChatArgs(args);
  } catch (err) {
    io.stderr.write(`${(err as Error).message}\n\n${CHAT_HELP}`);
    return 2;
  }

  if (opts.help) {
    io.stdout.write(CHAT_HELP);
    return 0;
  }

  let repoRoot: string;
  try {
    repoRoot = await getRepoRoot(io.cwd);
  } catch {
    io.stderr.write("Error: Not inside a git repository. Run pr-copilot inside a git repo.\n");
    return 2;
  }

  let session: ChatSession;
  let profileModel: string;
  let diffFileCount: number;
  try {
    const config = await loadConfig(repoRoot);
    const profile = resolveLlmProfile(config, "local", {
      provider: opts.provider,
      model: opts.model,
    });
    const provider = io.provider ?? createProvider(profile);
    const diffMode: DiffMode = opts.staged
      ? { mode: "staged" }
      : { mode: "base", baseBranch: opts.base };
    const diff = await getDiff(repoRoot, diffMode, config.review.ignore_paths);
    const rules = await loadRepoRules(repoRoot, config.rules);

    profileModel = profile.model;
    diffFileCount = diff.files.length;
    session = new ChatSession({
      repoRoot,
      profile,
      provider,
      diffFiles: diff.files,
      ignorePatterns: config.review.ignore_paths,
      rules,
      findings: initialFindings,
    });
  } catch (err) {
    io.stderr.write(`Error: ${redactSecrets((err as Error).message)}\n`);
    return 2;
  }

  io.stdout.write(
    `pr-copilot chat started (${diffFileCount} changed file(s), model: ${profileModel}). Type /exit to quit.\n`,
  );

  const rl = readline.createInterface({
    input: io.stdin,
    output: io.stdout,
    prompt: "> ",
    terminal: Boolean((io.stdin as { isTTY?: boolean }).isTTY && io.stdout.isTTY),
  });
  let closed = false;
  rl.once("close", () => {
    closed = true;
  });
  const showPrompt = (): void => {
    if (!closed) {
      rl.prompt();
    }
  };

  try {
    showPrompt();
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) {
        showPrompt();
        continue;
      }
      if (trimmed === "/exit" || trimmed === "/quit") {
        break;
      }
      if (trimmed === "/reset") {
        session.reset();
        io.stdout.write("Chat session reset.\n");
        showPrompt();
        continue;
      }
      if (trimmed === "/findings") {
        const current = session.getFindings();
        if (current.length === 0) {
          io.stdout.write("No prior review findings loaded.\n");
        } else {
          for (const f of current) {
            io.stdout.write(`- [${f.severity}] ${f.path}:${f.line} ${f.title}\n`);
          }
        }
        showPrompt();
        continue;
      }
      if (trimmed.startsWith("/read ")) {
        const targetPath = trimmed.slice("/read ".length).trim();
        try {
          const content = await session.readContextFile(targetPath);
          io.stdout.write(`${content}\n`);
        } catch (err) {
          io.stderr.write(`Error reading ${targetPath}: ${redactSecrets((err as Error).message)}\n`);
        }
        showPrompt();
        continue;
      }

      try {
        const turn = await session.ask(trimmed);
        io.stdout.write(`${turn.reply}\n`);
      } catch (err) {
        io.stderr.write(`Error: ${redactSecrets((err as Error).message)}\n`);
      }
      showPrompt();
    }
  } finally {
    rl.close();
  }

  return 0;
}
