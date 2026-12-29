# pr-copilot

Local-first AI engineering code reviewer built for daily pre-PR workflows — focusing strictly on **bugs, security vulnerabilities, race conditions, and logic errors** with zero style nitpicks.

## V1 Prerequisites

- **Node.js** `>=24.18.0`
- **pnpm**
- **Antigravity CLI (`agy`)** installed and signed in on a personal **Google AI Plus (Antigravity Plus)** plan (`agy login`). No BYOK API key is required in V1.

> **Scope note:** V1 covers the local review engine (`packages/core`) and local CLI (`packages/cli`). GitHub Actions CI workflows, `packages/server`, Discord ChatOps, BYOK direct API SDK adapters, and SpannerCG are out of scope for V1.

## Install & Build

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

## CLI Usage

```bash
# Create a local .pr-copilot.yml (V1 local config only)
pr-copilot init

# Review staged changes or a branch diff against main/master
pr-copilot review --staged
pr-copilot review --base main
pr-copilot review --staged --json
pr-copilot review --base main --provider antigravity-cli --model gemini-helium-medium

# Start an interactive Q&A session over the current diff
pr-copilot chat --staged
pr-copilot chat --base main
```

### Exit Codes (`pr-copilot review`)

| Code | Meaning |
| --- | --- |
| `0` | Passed configured `review.block_on_severity` / `review.block_count_threshold` |
| `1` | Failed severity threshold |
| `2` | Invalid flags, outside a git repository, config error, auth failure, or runtime error |

## Configuration (`.pr-copilot.yml`)

All fields are optional with sensible defaults. See [`.pr-copilot.yml.example`](./.pr-copilot.yml.example).

- Only nested `llm.local` and `llm.ci` profiles are valid (flat `llm.*` keys and `llm.qa` are rejected).
- `riskScore` and per-finding severities share one unified scale: `critical` | `warning` | `info` (plus `none` for zero findings).
- Repository rule files (`CLAUDE.md`, `AGENTS.md`, `.cursorrules`) are auto-discovered when `rules.auto_discover: true`.
- `llm.ci` and `discord` sections are reserved for V2.
