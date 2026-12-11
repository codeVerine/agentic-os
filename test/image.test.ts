import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { agentSpec } from "../src/agents.ts";
import { addAgentCommand, expectedImageHash, imageLabels, missingAgentProblem, parseImageBuildArgs, resolveImageAgents } from "../src/image.ts";

describe("parseImageBuildArgs", () => {
  test("splits --agents from docker args, in order", () => {
    assert.deepEqual(parseImageBuildArgs(["--no-cache", "--agents=a,b", "--pull"]), {
      agents: "a,b",
      dockerArgs: ["--no-cache", "--pull"],
    });
    assert.deepEqual(parseImageBuildArgs([]), { agents: undefined, dockerArgs: [] });
  });

  test("rejects --agents without =, two --agents, and -f/--file", () => {
    assert.throws(() => parseImageBuildArgs(["--agents"]), /Usage: aos image build/);
    assert.throws(() => parseImageBuildArgs(["--agents="]), /Usage: aos image build/);
    assert.throws(() => parseImageBuildArgs(["--agents=a", "--agents=b"]), /Give --agents once/);
    assert.throws(() => parseImageBuildArgs(["-f", "Dockerfile"]), /-f\/--file is not supported/);
    assert.throws(() => parseImageBuildArgs(["--file=x"]), /-f\/--file is not supported/);
    assert.throws(() => parseImageBuildArgs(["-f=x"]), /-f\/--file is not supported/);
  });
});

describe("resolveImageAgents", () => {
  const names = (specs: readonly { name: string }[]): string[] => specs.map((s) => s.name);

  test("default,agy gives the four plus agy in registry order; all gives six", () => {
    assert.deepEqual(names(resolveImageAgents("default,agy", undefined).specs), ["claude", "codex", "opencode", "pi", "agy"]);
    assert.deepEqual(names(resolveImageAgents("all", undefined).specs), ["claude", "codex", "opencode", "pi", "command-code", "agy"]);
    assert.deepEqual(names(resolveImageAgents(" agy , pi ", undefined).specs), ["pi", "agy"]);
  });

  test("an unknown name gives the --agents message", () => {
    assert.throws(() => resolveImageAgents("foo", undefined), /Unknown agent "foo" in --agents\. Expected agent names \(claude, codex, opencode, pi, command-code, agy\), "default" or "all"\./);
  });

  test("no request keeps the current image's known agents and reports dropped ones", () => {
    const kept = resolveImageAgents(undefined, ["pi", "gone"]);
    assert.deepEqual(names(kept.specs), ["pi"]);
    assert.deepEqual(kept.dropped, ["gone"]);
    assert.deepEqual(names(resolveImageAgents(undefined, undefined).specs), ["claude", "codex", "opencode", "pi"]);
    const fallback = resolveImageAgents(undefined, ["gone"]);
    assert.deepEqual(names(fallback.specs), ["claude", "codex", "opencode", "pi"]);
    assert.deepEqual(fallback.dropped, ["gone"]);
  });
});

describe("missingAgentProblem and labels", () => {
  test("names the agent, the image's list and the add command", () => {
    assert.equal(
      missingAgentProblem(["claude"], agentSpec("agy")),
      'Agent agy is not in image aos-dev:local (it has: claude). Run "aos image build --agents=claude,agy" to add it.',
    );
    assert.equal(missingAgentProblem(["claude", "agy"], agentSpec("agy")), undefined);
    assert.equal(addAgentCommand(["pi", "claude"], "agy"), "aos image build --agents=claude,pi,agy");
  });

  test("imageLabels stamps the agents list and the expected hash", () => {
    const labels = imageLabels(["pi", "claude"]);
    assert.equal(labels["aos.agents"], "claude,pi");
    assert.equal(labels["aos.context-hash"], expectedImageHash(["claude", "pi"]));
  });

  test("expectedImageHash is undefined for an unknown agent", () => {
    assert.equal(expectedImageHash(["nope"]), undefined);
    assert.equal(expectedImageHash(["claude", "nope"]), undefined);
    assert.ok(expectedImageHash(["claude"]));
  });
});
