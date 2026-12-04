import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { redactSandboxEnv, type SandboxProviderWithCreate } from "../src/sandboxenv.ts";

/** Captures the env a provider would hand to `docker run -e`, with HOME added as the Docker provider does. */
function fakeProvider(): { provider: SandboxProviderWithCreate; received: Array<Record<string, string>> } {
  const received: Array<Record<string, string>> = [];
  const provider = {
    name: "fake",
    env: {},
    sandboxHomedir: "/home/agent",
    create: async (options: { readonly env: Record<string, string> }) => {
      received.push({ ...options.env, HOME: "/home/agent" });
      return {};
    },
  } as SandboxProviderWithCreate;
  return { provider, received };
}

describe("redactSandboxEnv", () => {
  test("removes selected keys whether they came from project env or options env", async () => {
    const { provider, received } = fakeProvider();
    const sandbox = redactSandboxEnv(provider, ["OPENAI_API_KEY", "CUSTOM_TOKEN"]);
    const merged = {
      PROJECT_ONLY: "from-project",
      OPENAI_API_KEY: "from-project",
      CUSTOM_TOKEN: "from-options",
      UNRELATED: "keep-me",
      HOME: "/home/agent",
    };
    await sandbox.create({ env: merged });
    assert.deepEqual(received, [{ PROJECT_ONLY: "from-project", UNRELATED: "keep-me", HOME: "/home/agent" }]);
  });

  test("leaves the original provider and caller env untouched", async () => {
    const { provider, received } = fakeProvider();
    const env = { OPENAI_API_KEY: "from-project", OTHER: "keep-me" };
    const sandbox = redactSandboxEnv(provider, ["OPENAI_API_KEY"]);
    await sandbox.create({ env });
    assert.notEqual(sandbox.create, provider.create);
    assert.deepEqual(env, { OPENAI_API_KEY: "from-project", OTHER: "keep-me" });
    assert.deepEqual(received[0], { OTHER: "keep-me", HOME: "/home/agent" });
  });
});
