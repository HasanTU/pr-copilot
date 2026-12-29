import { z } from "zod";

export const SEVERITY_LEVELS = ["critical", "warning", "info"] as const;
export type Severity = (typeof SEVERITY_LEVELS)[number];

export const RISK_SCORES = ["critical", "warning", "info", "none"] as const;
export type RiskScore = (typeof RISK_SCORES)[number];

export const BLOCK_SEVERITIES = ["critical", "warning", "info", "none"] as const;
export type BlockOnSeverity = (typeof BLOCK_SEVERITIES)[number];

export const DISCORD_NOTIFY_LEVELS = [
  "critical",
  "warning",
  "info",
  "always",
  "never",
] as const;
export type DiscordNotifyLevel = (typeof DISCORD_NOTIFY_LEVELS)[number];

export const LLM_BACKENDS = ["agent-cli", "api"] as const;
export type LlmBackend = (typeof LLM_BACKENDS)[number];

const llmProfileBaseSchema = z
  .object({
    backend: z.enum(LLM_BACKENDS).default("agent-cli"),
    provider: z.string().min(1).default("antigravity-cli"),
    model: z.string().min(1).default("gemini-helium-medium"),
    auth_source: z.string().min(1).default("antigravity-account"),
    api_key_env: z.string().min(1).optional(),
    max_tool_calls: z.number().int().positive().default(20),
    max_tokens: z.number().int().positive().default(32000),
  })
  .strict();

export const llmLocalProfileSchema = llmProfileBaseSchema.default({
  backend: "agent-cli",
  provider: "antigravity-cli",
  model: "gemini-helium-medium",
  auth_source: "antigravity-account",
  max_tool_calls: 20,
  max_tokens: 32000,
});

export const llmCiProfileSchema = z
  .object({
    backend: z.enum(LLM_BACKENDS).default("agent-cli"),
    provider: z.string().min(1).default("antigravity-cli"),
    model: z.string().min(1).default("gemini-helium-medium"),
    auth_source: z.string().min(1).default("antigravity-account"),
    api_key_env: z.string().min(1).optional(),
    runner: z.literal("self-hosted").default("self-hosted"),
    qa_model: z.string().min(1).default("gemini-helium-medium"),
    max_tool_calls: z.number().int().positive().default(15),
    max_tokens: z.number().int().positive().default(24000),
  })
  .strict()
  .default({
    backend: "agent-cli",
    provider: "antigravity-cli",
    model: "gemini-helium-medium",
    auth_source: "antigravity-account",
    runner: "self-hosted",
    qa_model: "gemini-helium-medium",
    max_tool_calls: 15,
    max_tokens: 24000,
  });

const llmSectionSchema = z
  .object({
    local: llmLocalProfileSchema,
    ci: llmCiProfileSchema,
  })
  .strict()
  .default({
    local: {
      backend: "agent-cli",
      provider: "antigravity-cli",
      model: "gemini-helium-medium",
      auth_source: "antigravity-account",
      max_tool_calls: 20,
      max_tokens: 32000,
    },
    ci: {
      backend: "agent-cli",
      provider: "antigravity-cli",
      model: "gemini-helium-medium",
      auth_source: "antigravity-account",
      runner: "self-hosted",
      qa_model: "gemini-helium-medium",
      max_tool_calls: 15,
      max_tokens: 24000,
    },
  });

export const reviewConfigSchema = z
  .object({
    auto_review: z.boolean().default(true),
    block_on_severity: z.enum(BLOCK_SEVERITIES).default("critical"),
    block_count_threshold: z.number().int().positive().default(1),
    max_inline_comments: z.number().int().positive().default(10),
    ignore_paths: z
      .array(z.string().min(1))
      .default(["dist/**", "*.lock", "**/*.generated.*"]),
    focus: z
      .array(z.string().min(1))
      .default(["security", "bugs", "race-conditions", "logic-errors"]),
  })
  .strict()
  .default({
    auto_review: true,
    block_on_severity: "critical",
    block_count_threshold: 1,
    max_inline_comments: 10,
    ignore_paths: ["dist/**", "*.lock", "**/*.generated.*"],
    focus: ["security", "bugs", "race-conditions", "logic-errors"],
  });

export const rulesConfigSchema = z
  .object({
    auto_discover: z.boolean().default(true),
    custom_instructions: z.string().default(""),
  })
  .strict()
  .default({
    auto_discover: true,
    custom_instructions: "",
  });

export const discordConfigSchema = z
  .object({
    notify_on: z
      .array(z.enum(DISCORD_NOTIFY_LEVELS))
      .min(1)
      .default(["critical"])
      .refine(
        (levels) =>
          !(levels.includes("always") || levels.includes("never")) ||
          levels.length === 1,
        {
          message: '"always" and "never" must be sole entries in discord.notify_on',
        },
      ),
  })
  .strict()
  .default({
    notify_on: ["critical"],
  });

export const prCopilotConfigSchema = z
  .object({
    llm: llmSectionSchema,
    review: reviewConfigSchema,
    rules: rulesConfigSchema,
    discord: discordConfigSchema,
  })
  .strict();

export type LlmLocalProfile = z.infer<typeof llmLocalProfileSchema>;
export type LlmCiProfile = z.infer<typeof llmCiProfileSchema>;
export type ReviewConfig = z.infer<typeof reviewConfigSchema>;
export type RulesConfig = z.infer<typeof rulesConfigSchema>;
export type DiscordConfig = z.infer<typeof discordConfigSchema>;
export type PrCopilotConfig = z.infer<typeof prCopilotConfigSchema>;

export const DEFAULT_CONFIG: PrCopilotConfig = prCopilotConfigSchema.parse({});
