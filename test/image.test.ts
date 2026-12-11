import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { agentSpec } from "../src/agents.ts";
import { acquireImageBuildLock, imageBuildLockPath, releaseImageBuildLock } from "../src/docker.ts";
import { AosError } from "../src/errors.ts";
import { addAgentCommand, expectedImageHash, imageLabels, missingAgentProblem, parseImageBuildArgs, resolveImageAgents } from "../src/image.ts";

describe("parseImageBuildArgs", () => {
  test("splits --agents from docker args, in order", () => {
    assert.deepEqual(parseImageBuildArgs(["--no-cache", "--agents=a,b", "--pull"]), {
      agents: "a,b",
      dockerArgs: ["--no-cache", "--pull"],
    });
    assert.deepEqual(parseImageBuildArgs([]), { agents: undefined, dockerArgs: [] });
  });

  test("rejects --agents without = and two --agents", () => {
    assert.throws(() => parseImageBuildArgs(["--agents"]), /Usage: aos image build/);
    assert.throws(() => parseImageBuildArgs(["--agents="]), /Usage: aos image build/);
    assert.throws(() => parseImageBuildArgs(["--agents=a", "--agents=b"]), /Give --agents once/);
  });

  test("allows only docker options that cannot replace aos's inputs or output", () => {
    assert.deepEqual(parseImageBuildArgs(["--no-cache", "--pull", "-q", "--quiet", "--progress=plain", "--progress", "tty"]).dockerArgs, [
      "--no-cache",
      "--pull",
      "-q",
      "--quiet",
      "--progress=plain",
      "--progress",
      "tty",
    ]);
  });

  test("rejects every docker option form that replaces the Dockerfile, a stage, labels or the tag", () => {
    // Regression: attached short forms like -fDockerfile, named contexts, --target/--output/-t,
    // --label and --build-arg must never reach docker build (the parse runs before any build).
    for (const args of [
      ["-f", "Dockerfile"],
      ["-fDockerfile"],
      ["-f=Dockerfile"],
      ["--file", "Dockerfile"],
      ["--file=Dockerfile"],
      ["-t", "other:latest"],
      ["--tag=other:latest"],
      ["--label", "aos.agents=claude"],
      ["--build-arg", "AGENT_UID=0"],
      ["--build-arg=NODE_VERSION=1"],
      ["--build-context", "base=docker.io/library/node"],
      ["--build-context=agent-claude=docker.io/library/node"],
      ["--target", "final"],
      ["--output", "type=docker"],
      ["-o", "x.tar"],
      ["--push"],
      ["--iidfile", "x"],
      ["--cache-to", "type=local,dest=x"],
      ["--cache-from", "type=local,src=x"],
      ["--platform", "linux/arm64"],
      ["--secret", "id=x"],
      ["--network", "host"],
      ["--allow", "network.host"],
      ["extra-context"],
      ["--bogus"],
    ]) {
      assert.throws(() => parseImageBuildArgs(args), /does not allow docker build option/, args.join(" "));
    }
    assert.throws(() => parseImageBuildArgs(["--progress=bogus"]), /--progress needs a value/);
    assert.throws(() => parseImageBuildArgs(["--progress"]), /--progress needs a value/);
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

describe("image build lock", () => {
  test("is reentrant in one process, and a second process cannot take it while held", async () => {
    const cacheHome = mkdtempSync(join(tmpdir(), "aos-lock-home-"));
    after(() => rmSync(cacheHome, { recursive: true, force: true }));
    const previousXdg = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = cacheHome;
    try {
      assert.equal(imageBuildLockPath(), join(cacheHome, "aos", "image-build.lock"), "one per-user lock path");
      // Reentrant: an update holding the lock can still build inside it.
      acquireImageBuildLock();
      acquireImageBuildLock();
      releaseImageBuildLock();
      releaseImageBuildLock();

      // Overlapping processes (regression: two builds must not interleave pin writes and tag writes).
      const dir = mkdtempSync(join(tmpdir(), "aos-build-lock-"));
      after(() => rmSync(dir, { recursive: true, force: true }));
      const marker = join(dir, "held");
      const dockerUrl = new URL("../src/docker.ts", import.meta.url).href;
      const script = [
        `import { acquireImageBuildLock, releaseImageBuildLock } from ${JSON.stringify(dockerUrl)};`,
        `import { writeFileSync } from "node:fs";`,
        `acquireImageBuildLock();`,
        `writeFileSync(process.env.AOS_TEST_MARKER, "held");`,
        `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900);`,
        `releaseImageBuildLock();`,
      ].join("\n");
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        env: { ...process.env, AOS_TEST_MARKER: marker },
        stdio: "ignore",
      });
      const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
      for (let i = 0; i < 100 && !existsSync(marker); i++) await new Promise((r) => setTimeout(r, 50));
      assert.ok(existsSync(marker), "child took the lock");
      assert.ok(existsSync(imageBuildLockPath()));
      assert.throws(() => acquireImageBuildLock(200), /Timed out waiting/);
      assert.equal(await exited, 0);
      acquireImageBuildLock(1000);
      releaseImageBuildLock();
    } finally {
      if (previousXdg === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = previousXdg;
    }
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

  test("a missing template is an AosError naming its path, not a raw file error", () => {
    const dir = mkdtempSync(join(tmpdir(), "aos-no-template-"));
    after(() => rmSync(dir, { recursive: true, force: true }));
    assert.throws(
      () => expectedImageHash(["claude"], dir),
      (error) => error instanceof AosError && error.message.includes("Dockerfile.template") && error.message.includes(dir),
    );
  });

  test("expectedImageHash is undefined for an unknown agent", () => {
    assert.equal(expectedImageHash(["nope"]), undefined);
    assert.equal(expectedImageHash(["claude", "nope"]), undefined);
    assert.ok(expectedImageHash(["claude"]));
  });
});
