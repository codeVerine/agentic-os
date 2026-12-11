import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { AGENT_NAMES, AGENT_SPECS, assertValidAgentSpecs, RESERVED_AGENT_NAMES, type AgentSpec } from "../src/agents.ts";
import { pinFor, readAgentPins } from "../src/imageUpdate.ts";

const srcAgentsDir = fileURLToPath(new URL("../src/agents", import.meta.url));

describe("agent registry", () => {
  test("every spec file exports a spec that is in AGENT_SPECS, by identity", async () => {
    const files = readdirSync(srcAgentsDir)
      .filter((file) => file.endsWith(".ts") && file !== "args.ts" && file !== "providerKeys.ts")
      .sort();
    assert.deepEqual(
      files.map((file) => file.replace(/\.ts$/, "")).sort(),
      [...AGENT_NAMES].sort(),
    );
    for (const file of files) {
      const mod = (await import(new URL(`../src/agents/${file}`, import.meta.url).href)) as Record<string, unknown>;
      const exported = Object.values(mod).find((value) => AGENT_SPECS.includes(value as AgentSpec));
      assert.ok(exported, `${file} exports a registered spec`);
    }
  });

  test("names and default image agents are the planned lists", () => {
    assert.deepEqual(AGENT_NAMES, ["claude", "codex", "opencode", "pi", "command-code", "agy"]);
    assert.deepEqual(
      AGENT_SPECS.filter((spec) => spec.image.default).map((spec) => spec.name),
      ["claude", "codex", "opencode", "pi"],
    );
  });

  test("the real lock file has exactly one pin per spec", () => {
    const pins = readAgentPins();
    assert.deepEqual([...pins.keys()].sort(), [...AGENT_NAMES].sort());
    for (const spec of AGENT_SPECS) assert.doesNotThrow(() => pinFor(spec, pins));
  });

  test("every command in cli.ts's switch is a reserved agent name", () => {
    const cli = readFileSync(fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "utf8");
    const main = cli.slice(cli.indexOf("async function main"));
    // The switch cases only: help/--help/-h are handled before it and are not switch cases.
    const cases = [...main.matchAll(/case "([a-z]+)":/g)].map((m) => m[1]!);
    assert.ok(cases.length > 0);
    for (const name of cases) assert.ok(RESERVED_AGENT_NAMES.includes(name), name);
  });

  test("assertValidAgentSpecs accepts the registry", () => {
    assert.doesNotThrow(() => assertValidAgentSpecs(AGENT_SPECS));
  });
});

describe("assertValidAgentSpecs", () => {
  const realAgy = AGENT_SPECS.find((s) => s.name === "agy")!;
  // Shallow-copy the spec and the parts tests mutate, keeping its functions (latest, trustProject).
  const withSpec = (mutate: (spec: AgentSpec) => void): AgentSpec => {
    const spec: AgentSpec = {
      ...realAgy,
      image: { ...realAgy.image, env: { ...realAgy.image.env }, files: [...realAgy.image.files], rootSetup: [...realAgy.image.rootSetup] },
      stateMounts: realAgy.stateMounts.map((m) => ({ ...m })),
      autonomyDefaults: realAgy.autonomyDefaults.map((d) => ({ ...d })),
      loginFiles: [...realAgy.loginFiles],
    };
    mutate(spec);
    return spec;
  };

  test("throws for a bad name, a reserved name, and duplicates", () => {
    assert.throws(() => assertValidAgentSpecs([withSpec((s) => (s as { name: string }).name = "Bad")]), /must match/);
    assert.throws(() => assertValidAgentSpecs([withSpec((s) => (s as { name: string }).name = "image")]), /reserved/);
    const claude = AGENT_SPECS[0]!;
    assert.throws(() => assertValidAgentSpecs([claude, claude]), /duplicate agent name/);
    const dupCommand = withSpec((s) => (s as { command: string }).command = "claude");
    assert.throws(() => assertValidAgentSpecs([claude, dupCommand]), /duplicate command/);
  });

  test("throws for an image env value with a space or a dollar sign", () => {
    assert.throws(
      () => assertValidAgentSpecs([withSpec((s) => ((s.image as { env: Record<string, string> }).env = { BAD: "a b" }))]),
      /image env BAD/,
    );
    assert.throws(
      () => assertValidAgentSpecs([withSpec((s) => ((s.image as { env: Record<string, string> }).env = { BAD: "$HOME" }))]),
      /image env BAD/,
    );
  });

  test("throws for a state path outside the sandbox home or with ..", () => {
    assert.throws(
      () =>
        assertValidAgentSpecs([
          withSpec((s) => ((s as unknown as { stateMounts: { sandboxPath: string }[] }).stateMounts[0]!.sandboxPath = "/etc/agy")),
        ]),
      /state mount/,
    );
    assert.throws(
      () =>
        assertValidAgentSpecs([
          withSpec((s) => ((s as unknown as { stateMounts: { sandboxPath: string }[] }).stateMounts[0]!.sandboxPath = "/home/agent/../agy")),
        ]),
      /state mount/,
    );
  });

  test("throws for an autonomy file outside a mount root (agy without its antigravity-cli mount)", () => {
    const spec = withSpec((s) => {
      (s as unknown as { stateMounts: unknown[] }).stateMounts = (s.stateMounts as unknown[]).slice(0, 1);
    });
    assert.throws(() => assertValidAgentSpecs([spec]), /autonomy file/);
  });

  test("throws for empty loginFiles and a multi-line root setup entry", () => {
    assert.throws(() => assertValidAgentSpecs([withSpec((s) => (s as unknown as { loginFiles: string[] }).loginFiles = [])]), /loginFiles/);
    assert.throws(
      () => assertValidAgentSpecs([withSpec((s) => ((s.image as unknown as { rootSetup: string[] }).rootSetup = ["one\ntwo"]))]),
      /single line/,
    );
  });
});
