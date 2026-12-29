import type { LlmLocalProfile, LlmCiProfile } from "../config/schema.js";
import { AntigravityCliProvider, type AntigravityCliOptions } from "./agy.js";
import { UnsupportedProviderError, type LLMProvider } from "./types.js";

export type ProviderFactory = (options?: {
  agy?: AntigravityCliOptions | undefined;
}) => LLMProvider;

export class ProviderRegistry {
  private readonly factories = new Map<string, ProviderFactory>();

  register(name: string, factory: ProviderFactory): void {
    this.factories.set(name, factory);
  }

  has(name: string): boolean {
    return this.factories.has(name);
  }

  list(): string[] {
    return [...this.factories.keys()].sort();
  }

  create(
    profile: Pick<LlmLocalProfile | LlmCiProfile, "provider" | "backend">,
    options?: { agy?: AntigravityCliOptions | undefined },
  ): LLMProvider {
    const factory = this.factories.get(profile.provider);
    if (!factory) {
      throw new UnsupportedProviderError(profile.provider);
    }
    const provider = factory(options);
    if (provider.backend !== profile.backend) {
      throw new UnsupportedProviderError(
        `${profile.provider} (configured backend "${profile.backend}", implemented backend "${provider.backend}")`,
      );
    }
    return provider;
  }
}

export function createDefaultRegistry(): ProviderRegistry {
  const registry = new ProviderRegistry();
  registry.register("antigravity-cli", (opts) => new AntigravityCliProvider(opts?.agy));
  return registry;
}

export function createProvider(
  profile: Pick<LlmLocalProfile | LlmCiProfile, "provider" | "backend">,
  options?: { agy?: AntigravityCliOptions | undefined },
): LLMProvider {
  return createDefaultRegistry().create(profile, options);
}
