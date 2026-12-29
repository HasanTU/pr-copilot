# `pr-copilot` — Project Context & Design Specification

> **Status:** Pre-scaffolding decisions finalized; CI self-hosted runner gate open before workflow implementation (see §12; design only)  
> **Early Version Goal:** Keep inference cost low, but do not promise zero-cost or no API key until a supported provider and its quotas are verified.  
> **Target Location:** `D:\codex-test\pr-copilot` (`pnpm` monorepo)  
> **Runtime:** TypeScript / Node.js (`v24.18.0+`)

---

## 1. Goals & Design Principles

`pr-copilot` is an AI engineering code reviewer built for daily team workflows—both **before** code is pushed (via local CLI) and **during** Pull Request review (via GitHub App + GitHub Actions + Discord ChatOps).

1. **High-Signal, Zero-Noise Reviews:** Focus strictly on bugs, security vulnerabilities, race conditions, and logic errors. Never emit formatting or style nitpicks.
2. **Repo-Aware, Not Diff-Blind:** Reviews run against a shallow git checkout with on-demand file, symbol, and grep tools, plus automatic discovery of repository conventions (`CLAUDE.md`, `AGENTS.md`, `.cursorrules`, `.pr-copilot.yml`).
3. **Stateless by Design:** Zero external databases. Conversation history, commit SHA deduplication, and review state live in GitHub PR threads, hidden HTML markers, and Check Runs.
4. **Local-First with Self-Hosted CI:** Local CLI and trusted same-repository PR reviews use the official Antigravity CLI (`agy`) on the Google AI Plus (Antigravity Plus) personal plan. CI runs on a dedicated authenticated self-hosted runner; fork PRs are skipped in v1. Defer the serverless backend.
5. **Cost-Conscious Model Access:** Local and CI reviews use the developer's supported Google AI Plus (Antigravity Plus) personal plan quota through `agy` (no BYOK API key required in v1). `GITHUB_TOKEN` is only for GitHub API operations and is never an LLM credential.

---

## 2. System Architecture

The diagram below describes the eventual system. The proposed v1 scope and the architecture decisions that supersede this diagram are recorded in §12.

```mermaid
flowchart LR
    Dev["Engineer"] -->|"1. Pre-PR check"| CLI["packages/cli (Local)"]
    Dev -->|"2. Open or Update PR"| GH["GitHub PR"]
    Dev -->|"3. /review or /ask"| Disc["Discord (HTTP Interactions)"]

    GH -->|"Webhook"| Server["packages/server (Hono Serverless)"]
    Disc -->|"Ed25519 Webhook"| Server

    Server -->|"repository_dispatch or PR trigger"| GHA["GitHub Actions Runner"]
    Server -->|"mention Q&A reply"| GH
    Server -->|"Check Run status"| GH

    GHA -->|"Shallow clone and review"| Core["packages/core (Review Engine)"]
    CLI -->|"Local git diff and review"| Core
    Server -->|"Fast Q&A"| Core

    Core -->|"Local and self-hosted CI agent backend"| LLM["Antigravity CLI (agy)"]
    GHA -->|"Summary, Suggestions, Check Run"| GH
    GHA -->|"Outbound Webhook"| Disc
```

---

## 3. Monorepo Structure

```text
pr-copilot/
├── package.json
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── .pr-copilot.yml.example
└── packages/
    ├── core/                  # Shared review engine, LLM adapters, repo tools, config parser
    │   ├── src/
    │   │   ├── config/        # .pr-copilot.yml + CLAUDE.md/AGENTS.md/.cursorrules loader
    │   │   ├── llm/           # Agent CLI backend (V1: antigravity-cli) & future direct API adapter contracts
    │   │   ├── tools/         # Agentic repo tools (readFile, grep, listDir, gitDiff, gitLog)
    │   │   ├── review/        # Review orchestrator, prompt builder, structured output parser
    │   │   ├── chat/          # Conversational Q&A engine (PR threads & CLI chat)
    │   │   └── github/        # Octokit helpers, Check Runs, comment markers, suggestion blocks
    │   └── package.json
    ├── server/                # Hono serverless app (Vercel / AWS Lambda / Cloudflare Workers / Node)
    │   ├── src/
    │   │   ├── app.ts         # Hono router & middleware
    │   │   ├── github/        # Webhook verification & event handlers (PR, issue_comment, review_comment)
    │   │   ├── discord/       # Ed25519 verification, /review, /ask, buttons, outbound webhooks
    │   │   └── adapters/      # Entrypoints for Vercel, AWS Lambda, CF Workers, local Node
    │   └── package.json
    └── cli/                   # Local developer CLI & GitHub Actions CI entrypoint
        ├── src/
        │   ├── index.ts       # CLI entrypoint
        │   └── commands/      # `review`, `chat`, `init`, `ci` (used by GitHub Actions)
        └── package.json
```

---

## 4. Core Review Engine (`packages/core`)

### 4.1 Provider Adapter and Authentication Boundary (Rework Required)

Separate direct model API adapters from local agent CLI backends. API adapters share the core tool-calling, structured-output, and error contract. An agent CLI backend runs as a separate process and owns its sign-in; it must not expose or reuse the CLI's cached account tokens.

- **Remove GitHub Models from the provider list.** GitHub Models' inference API was retired on July 30, 2026. `GITHUB_TOKEN` is not an LLM credential and must not be sent to model endpoints.
- **Primary V1 local backend (`agent-cli`):** use Google's Antigravity CLI (`agy`) authenticated with a personal **Google AI Plus (Antigravity Plus)** plan as the primary V1 execution backend—no BYOK API key is required for V1. Antigravity owns account sign-in and weekly baseline quota; `pr-copilot` never reads, copies, or stores cached `agy` credentials. Keep the reviewer read-only through explicit tool permissions and a constrained workspace. Do not build this around the older `@google/gemini-cli` OAuth path. Direct BYOK API providers remain a deferred future fallback and are never switched to silently.
- **CI model access:** use an authenticated, repo-scoped self-hosted runner for `agy` under the same Google AI Plus (Antigravity Plus) plan model. A standard hosted runner does not have the developer's signed-in `agy` session. Keep a direct API provider as a future alternative only if runner availability or quota becomes a problem.
- **Unified profiles (`llm.local` / `llm.ci`):** define only the nested `llm.local` and `llm.ci` profiles (no flat `llm.*` keys and no separate `llm.qa` profile; CI PR Q&A selects `llm.ci.qa_model`). Distinguish `backend: agent-cli` from future `backend: api` adapters, and define `provider`, `model`, `auth_source`, `max_tool_calls`, and `max_tokens` per profile. Do not assume subscription sign-in, API keys, and GitHub repository tokens are interchangeable.

### 4.2 Agentic Repo Context Gatherer
Instead of stuffing an entire repo into context or reviewing a blind diff, the engine exposes bounded, read-only tools to the LLM:
- `get_pr_diff()` / `get_file_diff(path)` — unified diff with line numbers.
- `read_file(path, startLine, endLine)` — inspect surrounding functions, types, and callers.
- `grep_search(pattern, path?)` — find all call sites, usages, or related tests across the shallow checkout.
- `list_files(dir)` — understand module layout.
- `git_log(path, limit)` — recent commit history for intent/context.

**SpannerCG:** Deferred to a future version as an optional MCP/context plugin (not in V1 and no V1 config keys; see §11.2). It conflicts with V1's zero-external-database, lightweight, and stateless goals because it adds persistent index infrastructure and synchronization. V1 uses the five bounded, read-only Git/file tools above; SpannerCG can be reconsidered after those are proven.

**Context Limits:** Enforces per-profile `max_tool_calls` and `max_tokens` ceilings configured under `llm.local` and `llm.ci` (defaults: `20` / `32000` locally and `15` / `24000` in CI) so quota usage and latency stay predictable—especially in headless `agy` runs, which start with a cold prompt cache.


### 4.3 Review Output, Rubric & Noise Control
The engine uses one unified severity scale—`critical` | `warning` | `info`—for both per-finding severity and the PR-level Risk Score (replacing the separate `LOW | MEDIUM | HIGH | CRITICAL` scale):

- **Per-finding severity rubric:**
  - `critical` — high-confidence bug, security vulnerability, data loss, crash, or broken invariant; blocks merge when count reaches the configured threshold.
  - `warning` — likely defect, race condition, edge-case failure, or meaningful reliability/performance risk; should be fixed or explicitly acknowledged before merge.
  - `info` — low-risk contextual observation or minor maintainability hazard (never formatting or style nitpicks), used sparingly.
- **PR-level Risk Score rubric** (derived deterministically from finding severities):
  - `critical` — at least one `critical` finding present.
  - `warning` — no `critical` findings, and at least one `warning` finding present.
  - `info` — no `critical` or `warning` findings, and at least one `info` finding present.
  - `none` — zero findings reported (clean review).

Structured review payload:
1. **PR Summary Comment:**
   - High-level summary of what changed and why.
   - **Risk Score** (`critical` | `warning` | `info` | `none`) derived from the rubric above, with rationale and per-severity finding counts.
   - **Walkthrough Table** (file-by-file change summary) + optional **Mermaid Diagram** for non-trivial architectural/flow changes.
2. **Inline Review Comments:**
   - Tagged with finding severity: `critical` | `warning` | `info`.
   - Validated against actual diff hunk line ranges before posting (prevents GitHub API `422` errors). Out-of-hunk findings fall back to the PR summary comment instead of being dropped.
   - Includes GitHub **one-click `suggestion` blocks** whenever a concrete code fix is known.
3. **GitHub Check Run (`pr-copilot / review`):**
   - `conclusion: "failure"` when `review.block_on_severity` is not `none` and the count of findings at or above `review.block_on_severity` is `>= review.block_count_threshold` (defaults: `critical` and `1`).
   - `conclusion: "success"` otherwise, with a concise summary annotation.

### 4.4 Stateless State & Deduplication
- Summary and inline comments embed hidden HTML markers:
  ```html
  <!-- pr-copilot:meta {"sha":"abc1234","version":1} -->
  ```
- On `synchronize` (new commits pushed), the runner checks the last reviewed SHA marker, skips duplicate findings already posted on unchanged lines, and updates the existing summary comment in-place instead of spamming the PR.
- For `@pr-copilot` Q&A in PR threads, conversation history is reconstructed directly from the GitHub comment thread via Octokit.

---

## 5. Configuration & Repo Rules

Teams configure `pr-copilot` via `.pr-copilot.yml` at the repo root (all fields optional with sensible defaults). The schema uses **only** nested `llm.local` and `llm.ci` profile blocks—flat `llm.provider` / `llm.model` / `llm.api_key_env` keys and any separate `llm.qa` block are rejected by config validation. SpannerCG settings are omitted in V1 (deferred to a future version).

```yaml
llm:
  # Nested profiles only (`llm.local` for local CLI, `llm.ci` for GitHub Actions).
  # Flat keys under `llm:` and a separate `llm.qa` block are not supported.
  local:
    backend: agent-cli # agent-cli | api (V1 implements agent-cli only)
    provider: antigravity-cli # invokes `agy`; Google AI Plus (Antigravity Plus) plan
    model: gemini-helium # verify model ID with the installed `agy` CLI
    auth_source: antigravity-account # owned by `agy`; future `api` backends use api_key_env instead
    max_tool_calls: 20 # bounded repo-tool steps per local review
    max_tokens: 32000 # token ceiling per local review
  ci:
    backend: agent-cli # agent-cli | api (V1 implements agent-cli only)
    provider: antigravity-cli # run `agy` on the authenticated self-hosted runner
    model: gemini-helium # verify model ID with the installed `agy` CLI
    auth_source: antigravity-account # runner service account session; never a GitHub secret
    runner: self-hosted
    qa_model: gemini-helium # fast model for CI PR @mention Q&A
    max_tool_calls: 15 # tighter budget to protect weekly quota in CI
    max_tokens: 24000 # token ceiling per CI review

review:
  auto_review: true
  block_on_severity: critical # critical | warning | info | none
  block_count_threshold: 1 # fail Check Run when findings >= block_on_severity reach this count
  max_inline_comments: 10
  ignore_paths:
    - "dist/**"
    - "*.lock"
    - "**/*.generated.*"
  focus:
    - security
    - bugs
    - race-conditions
    - logic-errors

rules:
  auto_discover: true # reads CLAUDE.md, AGENTS.md, .cursorrules if present (base SHA in CI)
  custom_instructions: |
    Always check that API routes validate authentication middleware.

discord:
  notify_on: [critical] # subset of [critical, warning, info], or [always], or [never]
```

**Schema Contract & Precedence:**

| Key | Type / Allowed Values | Default | Notes |
| --- | --- | --- | --- |
| `llm.local` / `llm.ci` | object (required shape) | see above | Flat `llm.*` keys and `llm.qa` are invalid |
| `llm.<profile>.backend` | `agent-cli` \| `api` | `agent-cli` | V1 implements `agent-cli` only; `api` is reserved for future direct API adapters |
| `llm.<profile>.provider` | string (`antigravity-cli` in V1) | `antigravity-cli` | Overridden by CLI `--provider <name>`; unimplemented providers fail fast |
| `llm.<profile>.model` | string | `gemini-helium` | Overridden by CLI `--model <name>`; default model on Google AI Plus |
| `llm.<profile>.auth_source` | `antigravity-account` (V1) | `antigravity-account` | For future `api` backends, specify `api_key_env` per profile (never `GITHUB_TOKEN`) |
| `llm.<profile>.max_tool_calls` | positive integer | `20` (local) / `15` (ci) | Max bounded repo-tool calls per review |
| `llm.<profile>.max_tokens` | positive integer | `32000` (local) / `24000` (ci) | Token ceiling per review |
| `llm.ci.runner` | `self-hosted` | `self-hosted` | V1 CI requires a repo-scoped authenticated self-hosted runner |
| `llm.ci.qa_model` | string | `gemini-helium` | Model used for CI PR comment Q&A (no separate `llm.qa` block) |
| `review.block_on_severity` | `critical` \| `warning` \| `info` \| `none` | `critical` | Minimum finding severity that counts toward failing the Check Run |
| `review.block_count_threshold` | positive integer | `1` | Check Run fails when findings at or above `block_on_severity` `>=` this count (ignored for `none`) |
| `review.max_inline_comments` | positive integer | `10` | Excess valid findings fall back to the PR summary comment |
| `discord.notify_on` | list (`critical` \| `warning` \| `info` \| `always` \| `never`) | `[critical]` | Uses the same severity rubric as §4.3 (`high_risk` removed); `always`/`never` must be sole entries |

**Override precedence:** CLI flags (`--provider`, `--model`) > `.pr-copilot.yml` (`llm.local` for local CLI, `llm.ci` for `pr-copilot ci`) > built-in defaults. Never silently switch providers or fall back to a billable API.

---

## 6. Serverless Backend & ChatOps (`packages/server`) — Deferred Beyond V1

Review1 recommends deferring `packages/server` until the CLI and native GitHub Actions review path are proven. The endpoint design below is a later phase, not a v1 implementation requirement. V1 can use GitHub Actions for PR comment Q&A and an outbound Discord webhook for notifications; Discord slash commands and interactive buttons require a later inbound service or a separately specified async design.

Built with **Hono** for zero-lock-in deployment (Vercel, AWS Lambda, Cloudflare Workers, or Node.js).

### 6.1 Endpoints
- `POST /webhooks/github`
  - Verifies `X-Hub-Signature-256` using `GITHUB_WEBHOOK_SECRET`.
  - **`pull_request` (`opened`, `reopened`, `synchronize`):** Triggers the GitHub Actions workflow via `repository_dispatch` (or lets native `pull_request` workflow run) and sets an initial `in_progress` Check Run.
  - **`issue_comment` / `pull_request_review_comment` (`created`):** When the comment mentions `@pr-copilot`, fetches the PR diff + thread history via GitHub App installation token and posts a contextual reply directly in the thread.
- `POST /interactions/discord`
  - Verifies Discord **Ed25519** signature headers (`X-Signature-Ed25519`, `X-Signature-Timestamp`).
  - Handles `PING` (`type: 1`) and slash commands:
    - `/review <pr-url-or-number>`: Triggers a PR review or returns the latest review summary.
    - `/ask <pr-number> <question>`: Answers questions about a PR's diff/findings.
  - Interactive buttons (e.g., **Re-run Review**, **View Check Run**) on Discord notification cards.
- `GET /health` — liveness check.

### 6.2 Outbound Discord Notifications
When a review finishes in GitHub Actions (matching `discord.notify_on`, e.g., `critical` findings), posts a formatted Discord embed via `DISCORD_WEBHOOK_URL` containing PR title, author, Risk Score badge (`critical` | `warning` | `info` | `none`), finding counts, and direct links to the PR & Check Run.

---

## 7. GitHub Actions Runner (V1 Execution Path)

Generated by `pr-copilot init` at `.github/workflows/pr-copilot.yml`:
- Use one trigger path per workflow. V1 should use native GitHub Actions PR events; do not also dispatch the same commit from a serverless webhook.
- Checks out trusted reviewer code from the repository's default branch. Fetches the PR diff and required source files at the exact `head_sha` as data into an isolated review workspace; never checks out or executes the PR tree.
- Runs on a repo-scoped self-hosted runner where `agy` is signed in under the runner service account. Invoke a trusted, pinned `pr-copilot ci` package in headless mode with structured output. Do not save the `agy` credential in GitHub secrets or the repository.
- The GitHub workflow token is scoped only to the GitHub API actions needed to publish comments and Check Runs. `GITHUB_TOKEN` is not passed to `agy` as model authentication. Limit runner concurrency and enforce `llm.ci.max_tool_calls` / `llm.ci.max_tokens` so headless reviews (which start with a cold prompt cache) cannot exhaust the Google AI Plus (Antigravity Plus) weekly quota unexpectedly.

---

## 8. Pre-PR Local CLI (`packages/cli`)

Engineers run the exact same review engine locally before pushing:
- `pr-copilot review`
  - Flags: `--staged`, `--base <branch>` (defaults to `main`/`master`), `--json`, `--provider <name>`, `--model <name>`.
  - Precedence: `--provider` / `--model` override `llm.local` in `.pr-copilot.yml` (and in `pr-copilot ci`, override `llm.ci`). In V1, only `antigravity-cli` is implemented; passing an unimplemented provider fails fast rather than falling back silently.
  - Primary V1 local backend uses the official Antigravity CLI (`agy`) on the developer's Google AI Plus (Antigravity Plus) personal plan (no BYOK API key required); `pr-copilot` does not read or copy its account credentials. Configure `agy` with read-only file/tool permissions for review runs.
  - Prints colored terminal diagnostics with file/line references, severity badges (`critical` | `warning` | `info`), and suggested fixes.
- `pr-copilot chat`
  - Interactive terminal REPL pre-loaded with the current branch diff and any findings from `review`, allowing engineers to ask follow-up questions or explore fixes (uses `llm.local`, with optional `--provider <name>` and `--model <name>` overrides).
- `pr-copilot init`
  - Interactive setup wizard that creates `.pr-copilot.yml` (V1 local config only; `.github/workflows/pr-copilot.yml` generation is deferred to V2 until the §12.3 CI Implementation Gate is resolved).

---

## 9. Security & Trust Boundaries

- **Webhook Verification:** Strict HMAC-SHA256 verification for GitHub webhooks and Ed25519 verification for Discord interactions.
- **Fork PR Protection:** Skip fork PRs in v1. Never run PR-controlled code or configuration on the signed-in self-hosted runner. If fork support is added later, it needs a separate isolated execution and credential design; do not use `pull_request_target` with an untrusted checkout.
- **Prompt Injection Defense:** File contents, PR descriptions, and commit messages are clearly delimited as untrusted data in system prompts; read-only tools cannot mutate files or execute arbitrary shell commands.

---

## 10. Verification Plan (When Implementation Begins)

1. **Unit & Integration Tests (`packages/core`):** Mock LLM responses + fixture git repos to verify diff parsing, hunk line validation, `.pr-copilot.yml` + `CLAUDE.md` loading, and Check Run payload generation.
2. **Serverless Route Tests (`packages/server`):** Hono `app.request()` tests for GitHub HMAC signature validation, Discord Ed25519 verification, and `@mention` routing.
3. **CLI Smoke Tests (`packages/cli`):** Local `pr-copilot review` against a test branch diff.

---

## 11. Future-Version Suggestions (Not in Early-Version Scope)

### 11.1 Missed-Commit Review Alert

Add an operational check that notices when a PR commit has not received a matching review or updated Check Run within a configured interval. Notify the engineer in Discord with the PR and commit links, and distinguish a missing or stalled review from a completed review that found critical issues. This supplements the existing SHA-based deduplication and review triggers; it does not change the Check Run rule for critical findings.

### 11.2 SpannerCG Code-Graph Context Plugin

Confirmed **deferred to a future version** (not part of V1 and no `.pr-copilot.yml` keys in V1). SpannerCG requires persistent Spanner Omni (Docker, ~4 vCPU / ~16 GB RAM) or Cloud Spanner infrastructure plus index/sync lifecycle management, which conflicts with V1's stateless, zero-external-database design. Revisit SpannerCG as an optional MCP/context plugin after V1's five read-only Git/file tools (§4.2) are proven and the index has an explicit owner.

---

## 12. Architecture Rework Plan (Review1)

This section records the code-architecture changes to make before implementation. It supersedes conflicting provider, v1-scope, trigger, and Check Run statements above. The local and CI `agy` backend is selected; fork PR review is out of v1 scope.

### 12.1 Rework LLM Providers and Credentials

1. Remove `github-models` from the provider interface, config examples, docs, and permissions. GitHub confirms the inference API was retired on July 30, 2026 ([retirement notice](https://github.blog/changelog/2026-08-09-github-models-is-now-retired/)).
2. Define `GITHUB_TOKEN` as a GitHub API credential only. Grant the minimum workflow permissions needed for checkout, PR comments, and Check Runs. Never pass it to an LLM endpoint or label it as a model credential.
3. **Primary V1 local backend:** use the official Antigravity CLI (`agy`) as an `agent-cli` backend on the personal **Google AI Plus (Antigravity Plus)** plan (no BYOK API key required for V1). Google documents Google AI Plus as a supported personal plan for Antigravity CLI and documents headless JSON/structured-output operation ([plans](https://antigravity.google/docs/plans/?app=antigravity), [headless mode](https://antigravity.google/docs/cli/headless/)). The `agy` process owns authentication and weekly baseline quota; `pr-copilot` must not copy its login credentials. Deny file writes and command execution for automated review runs, and pass a schema for the structured review result. Direct BYOK API adapters are deferred as a future fallback.
4. **Selected CI path: authenticated self-hosted runner with `agy`.** Run the GitHub Actions runner under a dedicated, least-privileged OS account on a machine you control, sign in to Antigravity CLI as that account, and use its cached session for headless review. Restrict the runner group to this repository and trusted workflows. Do not export or upload the account session to GitHub secrets. This uses the account's plan quota rather than a separate API key; the runner must be online and quota-limited.
5. Keep direct Gemini API as a future fallback if the self-hosted runner is unavailable or the personal plan quota is insufficient. It requires a separate API key and usage budget; do not silently switch a review to a billable API. Keep `GITHUB_TOKEN` separate for GitHub API operations.

### 12.2 Reduce the V1 Runtime Surface

1. V1 consists of `packages/core`, `packages/cli`, and a native GitHub Actions workflow. Defer `packages/server`, inbound Discord slash commands/buttons, and SpannerCG to future versions (see §11.2) until the local and CI review contracts work.
2. V1 Discord integration sends outbound review notifications through a webhook. PR Q&A can use GitHub comment events and Actions. If a server is added later, GitHub and Discord handlers must acknowledge within their deadlines, enqueue or dispatch slow work, and keep serverless Q&A limited to diff/thread context unless it has an explicit checkout/context service.
3. Keep the repo context tools read-only and bounded. V1 uses the five Git/file tools in §4.2. SpannerCG is deferred to a future version as an optional MCP/context plugin after its infrastructure, index freshness, and sync lifecycle have an explicit owner.

### 12.3 Settle GitHub Workflow Trust and Ownership

1. Choose one review trigger path. V1 uses native Actions PR events and must not also dispatch the same commit from a webhook.
2. Make GitHub Actions the sole owner of `pr-copilot / review` Check Runs: the same workflow creates and completes the run. Remove server-created initial Check Runs so branch protection sees one run.
3. **Self-hosted runner trust boundary:** use a `pull_request_target` workflow loaded from the repository's default branch and skip PRs whose head repository differs from the base repository. Load reviewer code from the default branch and repository rules/config from the PR's base SHA. Fetch only the PR diff and source files at the event's exact `head_sha` as untrusted data into an isolated review workspace; do not install, source, or execute anything from the PR. Keep the runner group restricted to this repository and trusted workflows. Configure `agy` permissions to allow only reads under the temporary review workspace and deny file writes, shell/terminal commands, and reads of the runner account's home/config/credential paths. Treat PR text as prompt-injection-prone input and cap review requests. Do not run fork PRs on this signed-in runner in v1.
4. Filter `issue_comment` Q&A to actual same-repository PRs, require the commenter to have at least write access to the repository, and ignore bot-authored comments and the app's own marked replies. Run the trusted workflow from the default branch; never run fork PR Q&A on this signed-in runner. This prevents issue-only invocations and reply loops and limits quota abuse.
5. Serialize work per PR with an Actions concurrency group and cancel stale runs. Include `base_sha`, `head_sha`, version, and normalized finding fingerprints in hidden markers. Send valid findings that cannot anchor to a diff hunk to the summary comment instead of dropping them; define force-push recovery and finding-resolution behavior.

### CI Implementation Gate — Resolve Before Writing the Workflow

The following decisions are intentionally left open for the CI implementation issue. Do not start the self-hosted workflow until each item has an owner and an acceptance check.

**PR data boundary**

- Choose how the trusted workflow obtains changed files at the event's exact `base_sha` and `head_sha`: GitHub API-backed repo tools or a temporary materialized worktree. Do not execute or install anything from the PR.
- Define path and content validation for the temporary review workspace: normalize paths, reject traversal and symlink escapes, cap file count and total bytes, and isolate the workspace from the runner home and credential directories.
- Load `.pr-copilot.yml` and repository guidance from the trusted base revision. Treat PR descriptions, comments, commit messages, and head-branch files as untrusted prompt input.
- Ensure the `agy` agent can read only the review workspace and cannot write files, run shell/terminal commands, use browser/web tools, or read the runner's Antigravity credential paths. Keep only `agy`'s own model connection available; never pass PR text through shell interpolation.
- Remove the temporary workspace on success, failure, timeout, or cancellation. Do not upload source or credential-bearing files as artifacts or print them in logs.
- Before publishing comments or a Check Run, confirm the PR still has the `head_sha` that was reviewed. If it changed, discard the stale result and let the newer run publish.

**Runner lifecycle**

- Provision a dedicated, least-privileged OS account and repo-scoped runner group. Run the Actions service under the same account that has the supported `agy` session; do not use a personal desktop login with unrelated files or credentials.
- Document first-time `agy` sign-in, where the session is stored, how authorized maintainers reauthenticate it, and how to rotate/revoke it. Keep the session on the runner host; never put it in repository files, artifacts, or GitHub secrets.
- Add a startup/readiness check for `agy` authentication and model availability. On expired auth, unavailable quota, or CLI failure, fail the review with an actionable status and never silently switch to a billable API provider.
- Define runner online/offline behavior, concurrency, job timeout, workspace cleanup, and upgrade/restart procedure. Set per-review and per-period usage caps so repeated PR updates or comment requests cannot consume the account's weekly quota without bound.
- Verify the deployed runner uses the intended service account and Antigravity plan, then exercise one successful headless structured review and one expired-session failure before enabling automatic PR triggers.

### 12.4 Resolved Design Decisions & Remaining Verification Items

**Finalized before scaffolding:**

1. **V1 primary LLM provider & auth path:** Antigravity CLI (`agy`) on the **Google AI Plus (Antigravity Plus)** personal plan for both local CLI and authenticated self-hosted CI. BYOK direct API keys are deferred as a future fallback (never silently switched to).
2. **Unified `.pr-copilot.yml` schema (§5):** Strictly nested `llm.local` and `llm.ci` profiles (flat `llm.*` keys and `llm.qa` rejected), per-profile `max_tool_calls` and `max_tokens`, `review.block_on_severity` + `review.block_count_threshold`, and CLI `--provider <name>` / `--model <name>` override flags.
3. **Risk Score & severity rubric (§4.3):** Unified on `critical` | `warning` | `info` for per-finding severity, Check Run blocking, and `discord.notify_on` (PR-level Risk Score uses the highest finding severity present, or `none` when zero findings are reported; the separate `LOW | MEDIUM | HIGH | CRITICAL` scale and `high_risk` token are removed).
4. **SpannerCG scope (§4.2, §11.2):** Deferred to a future version (excluded from V1 code and config).

**Still to finalize during scaffolding/implementation:** choose shallow versus full checkout deliberately, resolve every item in the CI Implementation Gate above before enabling the self-hosted workflow, and add verification coverage for provider adapters, config schema validation (rejecting flat `llm.*` keys and `llm.qa`), `--provider` / `--model` precedence, Risk Score / Check Run threshold calculation, fork/base-branch rules, bot-loop guards, Check Run ownership, per-PR concurrency, force-push recovery, hunk mapping/fallback, and any later Discord deferred-response path.

The future missed-commit alert needs a scheduled Actions workflow or another scheduler; an event-only webhook cannot detect a review that remains missing after time passes.
