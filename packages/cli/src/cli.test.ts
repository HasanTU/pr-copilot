import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import type { LLMProvider, LlmGenerateResponse } from "@pr-copilot/core";
import { runCli } from "./index.js";

const execFile = promisify(execFileCb);

async function createTempDir(prefix = "pr-copilot-cli-"): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFile("git", [...args], { cwd, windowsHide: true });
  return stdout;
}

async function createFixtureRepoWithChange(): Promise<string> {
  const dir = await createTempDir("pr-copilot-cli-repo-");
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "test@example.com"]);
  await git(dir, ["config", "user.name", "Test User"]);
  await writeFile(path.join(dir, "index.ts"), "export const value = 1;\n", "utf8");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "initial commit"]);
  await writeFile(path.join(dir, "index.ts"), "export const value = 2;\n", "utf8");
  await git(dir, ["add", "index.ts"]);
  return dir;
}

function createBufferStream(): {
  stream: PassThrough & { isTTY?: boolean };
  read: () => string;
} {
  const stream = new PassThrough() as PassThrough & { isTTY?: boolean };
  stream.isTTY = false;
  const chunks: Buffer[] = [];
  stream.on("data", (chunk: Buffer) => chunks.push(chunk));
  return {
    stream,
    read: () => Buffer.concat(chunks).toString("utf8"),
  };
}

function makeMockProvider(response: LlmGenerateResponse): LLMProvider {
  return {
    name: "antigravity-cli",
    backend: "agent-cli",
    async generate(): Promise<LlmGenerateResponse> {
      return response;
    },
  };
}

describe("pr-copilot CLI smoke tests", () => {
  it("runs review --staged (text) and --json with valid stdout and exit codes", async () => {
    const repo = await createFixtureRepoWithChange();
    try {
      const failingProvider = makeMockProvider({
        text: "",
        structuredOutput: {
          summary: "Changed exported constant.",
          riskRationale: "Critical regression.",
          walkthrough: [{ path: "index.ts", status: "modified", summary: "Changed value to 2." }],
          findings: [
            {
              path: "index.ts",
              line: 1,
              side: "right",
              severity: "critical",
              category: "bug",
              title: "Breaking constant change",
              description: "Consumers expect 1.",
              evidence: "export const value = 2;",
              suggestion: "export const value = 1;",
            },
          ],
        },
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        provider: "antigravity-cli",
        model: "gemini-helium",
      });

      const out1 = createBufferStream();
      const err1 = createBufferStream();
      const code1 = await runCli(["review", "--staged"], {
        cwd: repo,
        stdout: out1.stream,
        stderr: err1.stream,
        env: { NO_COLOR: "1" },
        provider: failingProvider,
      });
      assert.equal(code1, 1);
      assert.ok(err1.read().includes("Loading diff (staged)..."));
      assert.ok(err1.read().includes("Reviewing 1 changed file(s)"));
      assert.ok(out1.read().includes("[CRITICAL]"));
      assert.ok(out1.read().includes("Breaking constant change"));
      assert.ok(!out1.read().includes("\x1b["));

      const passingProvider = makeMockProvider({
        text: "",
        structuredOutput: {
          summary: "Clean update.",
          riskRationale: "No defects found.",
          walkthrough: [],
          findings: [],
        },
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        provider: "antigravity-cli",
        model: "gemini-helium",
      });

      const out2 = createBufferStream();
      const err2 = createBufferStream();
      const code2 = await runCli(["review", "--staged", "--json", "--model", "custom-m"], {
        cwd: repo,
        stdout: out2.stream,
        stderr: err2.stream,
        env: {},
        provider: passingProvider,
      });
      assert.equal(code2, 0);
      assert.ok(err2.read().includes("Reviewing 1 changed file(s)"));
      const parsed = JSON.parse(out2.read()) as {
        riskScore: string;
        passed: boolean;
        metadata: { model: string };
      };
      assert.equal(parsed.riskScore, "none");
      assert.equal(parsed.passed, true);
      assert.equal(parsed.metadata.model, "custom-m");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("exits with code 2 outside a git repo and on unsupported --provider", async () => {
    const plainDir = await createTempDir("pr-copilot-nogit-");
    const repo = await createFixtureRepoWithChange();
    try {
      const out1 = createBufferStream();
      const err1 = createBufferStream();
      const code1 = await runCli(["review", "--staged"], {
        cwd: plainDir,
        stdout: out1.stream,
        stderr: err1.stream,
        env: {},
      });
      assert.equal(code1, 2);
      assert.ok(err1.read().includes("Not inside a git repository"));

      const out2 = createBufferStream();
      const err2 = createBufferStream();
      const code2 = await runCli(["review", "--staged", "--provider", "openai"], {
        cwd: repo,
        stdout: out2.stream,
        stderr: err2.stream,
        env: {},
      });
      assert.equal(code2, 2);
      assert.ok(err2.read().includes('Provider "openai" is not implemented'));
    } finally {
      await rm(plainDir, { recursive: true, force: true });
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("creates .pr-copilot.yml with init --yes, blocks overwrite, and creates no workflow YAML", async () => {
    const dir = await createTempDir("pr-copilot-init-");
    try {
      const out1 = createBufferStream();
      const err1 = createBufferStream();
      const code1 = await runCli(["init", "--yes"], {
        cwd: dir,
        stdout: out1.stream,
        stderr: err1.stream,
        env: {},
      });
      assert.equal(code1, 0);
      const cfgText = await readFile(path.join(dir, ".pr-copilot.yml"), "utf8");
      assert.ok(cfgText.includes("provider: antigravity-cli"));
      await assert.rejects(() => access(path.join(dir, ".github", "workflows", "pr-copilot.yml")));

      const out2 = createBufferStream();
      const err2 = createBufferStream();
      const code2 = await runCli(["init", "--yes"], {
        cwd: dir,
        stdout: out2.stream,
        stderr: err2.stream,
        env: {},
      });
      assert.equal(code2, 1);
      assert.ok(err2.read().includes("already exists"));

      const out3 = createBufferStream();
      const err3 = createBufferStream();
      const code3 = await runCli(["init", "--yes", "--force"], {
        cwd: dir,
        stdout: out3.stream,
        stderr: err3.stream,
        env: {},
      });
      assert.equal(code3, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("starts chat, answers one turn, handles /findings and /exit cleanly", async () => {
    const repo = await createFixtureRepoWithChange();
    try {
      const out = createBufferStream();
      const err = createBufferStream();
      const input = Readable.from(["/findings\n", "Why did value change?\n", "/exit\n"]);
      const code = await runCli(["chat", "--staged"], {
        cwd: repo,
        stdin: input,
        stdout: out.stream,
        stderr: err.stream,
        env: {},
        provider: makeMockProvider({
          text: "It changed from 1 to 2.",
          usage: { inputTokens: 10, outputTokens: 8, totalTokens: 18 },
          provider: "antigravity-cli",
          model: "gemini-helium",
        }),
      });
      assert.equal(code, 0);
      assert.equal(err.read(), "");
      assert.ok(out.read().includes("No prior review findings loaded."));
      assert.ok(out.read().includes("It changed from 1 to 2."));
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});
