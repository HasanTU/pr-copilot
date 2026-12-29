import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseDocument } from "yaml";
import {
  prCopilotConfigSchema,
  DEFAULT_CONFIG,
  type PrCopilotConfig,
  type LlmLocalProfile,
  type LlmCiProfile,
} from "./schema.js";

export const CONFIG_FILENAME = ".pr-copilot.yml";

export class ConfigError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ConfigError";
  }
}

export interface LlmOverrides {
  provider?: string | undefined;
  model?: string | undefined;
}

export function parseConfig(yamlText: string, sourceLabel = CONFIG_FILENAME): PrCopilotConfig {
  const doc = parseDocument(yamlText, { prettyErrors: true });

  if (doc.errors.length > 0) {
    const details = doc.errors
      .map((err) => {
        const pos = err.linePos?.[0];
        const loc = pos ? `line ${pos.line}, col ${pos.col}` : "unknown position";
        return `- ${loc}: ${err.message}`;
      })
      .join("\n");
    throw new ConfigError(`Malformed YAML in ${sourceLabel}:\n${details}`);
  }

  const raw: unknown = doc.toJS() ?? {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConfigError(`Invalid ${sourceLabel}: top-level value must be a YAML mapping.`);
  }

  const result = prCopilotConfigSchema.safeParse(raw);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => {
        const field = issue.path.length > 0 ? issue.path.join(".") : "(root)";
        return `- ${field}: ${issue.message}`;
      })
      .join("\n");
    throw new ConfigError(`Invalid configuration in ${sourceLabel}:\n${details}`);
  }

  return result.data;
}

export async function loadConfig(repoRoot: string): Promise<PrCopilotConfig> {
  const configPath = path.join(repoRoot, CONFIG_FILENAME);
  let text: string;
  try {
    text = await readFile(configPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return structuredClone(DEFAULT_CONFIG);
    }
    throw new ConfigError(`Failed to read ${CONFIG_FILENAME}: ${(err as Error).message}`, {
      cause: err,
    });
  }

  if (text.trim().length === 0) {
    return structuredClone(DEFAULT_CONFIG);
  }

  return parseConfig(text, CONFIG_FILENAME);
}

export function resolveLlmProfile(
  config: PrCopilotConfig,
  target: "local",
  overrides?: LlmOverrides,
): LlmLocalProfile;
export function resolveLlmProfile(
  config: PrCopilotConfig,
  target: "ci",
  overrides?: LlmOverrides,
): LlmCiProfile;
export function resolveLlmProfile(
  config: PrCopilotConfig,
  target: "local" | "ci",
  overrides?: LlmOverrides,
): LlmLocalProfile | LlmCiProfile {
  const base = target === "local" ? config.llm.local : config.llm.ci;
  return {
    ...base,
    provider: overrides?.provider ?? base.provider,
    model: overrides?.model ?? base.model,
  };
}
