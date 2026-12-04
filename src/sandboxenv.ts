import type { SandboxProvider } from "@ai-hero/sandcastle";

export type SandboxProviderWithCreate = SandboxProvider & {
  readonly create: (options: { readonly env: Record<string, string> }) => Promise<unknown>;
};

/**
 * Sandcastle reads a project's .sandcastle/.env itself and merges it after our options.env, so deleting a key
 * from options.env alone leaves the project value for `docker run -e` and docker inspect. Drop selected keys at
 * the provider's create boundary, the last env Sandcastle hands to Docker. Everything else, including HOME,
 * is left as Sandcastle produced it.
 */
export function redactSandboxEnv(provider: SandboxProviderWithCreate, keys: Iterable<string>): SandboxProviderWithCreate {
  const hidden = new Set(keys);
  return {
    ...provider,
    create: (options) => {
      const env = { ...options.env };
      for (const key of hidden) delete env[key];
      return provider.create({ ...options, env });
    },
  };
}
