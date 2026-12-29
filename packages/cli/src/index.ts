#!/usr/bin/env node

import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { runChatCommand } from "./commands/chat.js";
import { runInitCommand } from "./commands/init.js";
import { runReviewCommand, type CliIo } from "./commands/review.js";

export type { CliIo };

const VERSION = "0.1.0";

const HELP_TEXT = `pr-copilot v${VERSION} — local pre-PR AI code reviewer

Usage:
  pr-copilot <command> [options]

Commands:
  review   Review local git changes before opening a PR
  chat     Ask follow-up questions about the current diff and findings
  init     Create a local .pr-copilot.yml configuration file

Options:
  -h, --help     Show help
  -v, --version  Show version
`;

export async function runCli(
  args: readonly string[],
  ioOverrides: Partial<CliIo> = {},
): Promise<number> {
  const io: CliIo = {
    stdout: ioOverrides.stdout ?? process.stdout,
    stderr: ioOverrides.stderr ?? process.stderr,
    stdin: ioOverrides.stdin ?? process.stdin,
    cwd: ioOverrides.cwd ?? process.cwd(),
    env: ioOverrides.env ?? process.env,
    provider: ioOverrides.provider,
  };

  const command = args[0];
  const rest = args.slice(1);

  if (command === "-v" || command === "--version") {
    io.stdout.write(`${VERSION}\n`);
    return 0;
  }

  if (!command || command === "-h" || command === "--help") {
    io.stdout.write(HELP_TEXT);
    return 0;
  }

  switch (command) {
    case "review":
      return runReviewCommand(rest, io);
    case "chat":
      return runChatCommand(rest, io);
    case "init":
      return runInitCommand(rest, io);
    default:
      io.stderr.write(`Unknown command: ${command}\n\n${HELP_TEXT}`);
      return 2;
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  process.exitCode = await runCli(process.argv.slice(2));
}
