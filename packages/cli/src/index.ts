#!/usr/bin/env node

import process from "node:process";
import path from "node:path";
import { pathToFileURL } from "node:url";

const VERSION = "0.1.0";

const HELP_TEXT = `pr-copilot v${VERSION} — local pre-PR AI code reviewer

Usage:
  pr-copilot <command> [options]

Commands:
  review   Review local git changes before opening a PR
  chat     Ask follow-up questions about the current diff and findings
  init     Create a .pr-copilot.yml configuration file

Options:
  -h, --help     Show help
  -v, --version  Show version
`;

export function runCli(args: readonly string[]): number {
  const command = args[0];

  if (command === "-v" || command === "--version") {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }

  if (!command || command === "-h" || command === "--help") {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  process.stderr.write(`Unknown command: ${command}\n\n${HELP_TEXT}`);
  return 2;
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  process.exitCode = runCli(process.argv.slice(2));
}
