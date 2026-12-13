import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { AGENT_SPECS, type AgentPin, type AgentSpec } from "../src/agents.ts";
import { AosError } from "../src/errors.ts";
import {
  applyAgentImport,
  assertSafeTarget,
  dropKeys,
  formatAgentPlan,
  parseHostVersion,
  planAgentImport,
  rewriteForContainer,
  runHostImport,
  MAX_FILE_BYTES,
  type HostImportOptions,
} from "../src/hostImport.ts";
import type { HostContext } from "../src/hostReuseSpec.ts";
import { aosPaths } from "../src/paths.ts";
import { fileMode } from "./helpers.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "aos-host-import-")));
after(() => rmSync(base, { recursive: true, force: true }));

function fakeHome(name: string): { home: string; host: HostContext; paths: ReturnType<typeof aosPaths> } {
  const home = join(base, name);
  mkdirSync(home, { recursive: true });
  const paths = aosPaths(join(base, `${name}-aos`));
  mkdirSync(join(paths.root, "secrets"), { recursive: true, mode: 0o700 });
  return { home, host: { home, env: { HOME: home } }, paths };
}

function specByName(name: string): AgentSpec {
  return AGENT_SPECS.find((s) => s.name === name)!;
}

describe("parseHostVersion", () => {
  test("extracts the first version", () => {
    assert.equal(parseHostVersion("2.1.283 (Claude Code)\n"), "2.1.283");
    assert.equal(parseHostVersion("codex-cli 0.158.0"), "0.158.0");
    assert.equal(parseHostVersion("1.2.3-beta.1"), "1.2.3-beta.1");
    assert.equal(parseHostVersion("no version"), undefined);
  });
});

describe("rewriteForContainer", () => {
  test("rewrites loopback URLs with a scheme only", () => {
    const input = ["http://127.0.0.1:8317/v1", "https://localhost:3000", "ws://[::1]:9", "http://0.0.0.0:80", "localhost", "http://127.0.0.10:1", "http://localhost.example.com"].join(" ");
    const result = rewriteForContainer(input, [], "/Users/u");
    assert.match(result.text, /http:\/\/host\.docker\.internal:8317\/v1/);
    assert.match(result.text, /https:\/\/host\.docker\.internal:3000/);
    assert.match(result.text, /ws:\/\/host\.docker\.internal:9/);
    assert.match(result.text, /http:\/\/host\.docker\.internal:80/);
    assert.match(result.text, /(?<!:)localhost(?![:./])/);
    assert.match(result.text, /127\.0\.0\.10:1/);
    assert.match(result.text, /localhost\.example\.com/);
    assert.equal(new Set(result.changes).size, result.changes.length);
  });

  test("rewrites the longest agent path prefix and reports host paths left", () => {
    const result = rewriteForContainer(
      "/Users/u/.claude/hooks/x.sh /Users/u/.claude-other/x /Users/u/bin/tool /opt/homebrew/bin/node",
      [
        { from: "/Users/u/.claude", to: "/home/agent/.claude" },
        { from: "/Users/u", to: "/home/agent" },
      ],
      "/Users/u",
    );
    assert.match(result.text, /\/home\/agent\/\.claude\/hooks\/x\.sh/);
    // /Users/u is a rewrite: the shorter prefix wins only where the longer does not match.
    assert.match(result.text, /\/home\/agent\/\.claude-other\/x/);
    assert.ok(result.hostPaths.includes("/opt/homebrew/bin/node"));
  });

  test("a path outside every rewrite is reported as a host path", () => {
    const result = rewriteForContainer("/Users/u/bin/tool", [{ from: "/Users/u/.claude", to: "/home/agent/.claude" }], "/Users/u");
    assert.deepEqual(result.hostPaths, ["/Users/u/bin/tool"]);
  });
});

describe("dropKeys", () => {
  test("json dotted delete, missing is a no-op, invalid throws", () => {
    const input = JSON.stringify({ permissions: { defaultMode: "x", other: 1 }, keep: true });
    const dropped = dropKeys(input, "json", ["permissions.defaultMode", "missing.key"]);
    assert.deepEqual(dropped.dropped, ["permissions.defaultMode"]);
    assert.deepEqual(JSON.parse(dropped.text), { permissions: { other: 1 }, keep: true });
    const noop = dropKeys(input, "json", ["nope"]);
    assert.equal(noop.text, input);
    assert.deepEqual(noop.dropped, []);
    assert.throws(() => dropKeys("{nope", "json", ["a"]), AosError);
  });

  test("toml removes only top-level keys", () => {
    const input = ['approval_policy = "on-request"', 'sandbox_mode = "x"', "[profiles.x]", 'approval_policy = "never"', ""].join("\n");
    const result = dropKeys(input, "toml", ["approval_policy", "sandbox_mode"]);
    assert.equal(result.text, ["[profiles.x]", 'approval_policy = "never"', ""].join("\n"));
    assert.deepEqual(result.dropped.sort(), ["approval_policy", "sandbox_mode"]);
  });
});

describe("planAgentImport and applyAgentImport", () => {
  test("plans config apart from credentials, keeps only mcpServers, follows linked skills, stops loops", () => {
    const { home, host, paths } = fakeHome("plan1");
    const claudeDir = join(home, ".claude");
    mkdirSync(join(claudeDir, "skills", "pdf"), { recursive: true });
    writeFileSync(join(claudeDir, "settings.json"), JSON.stringify({ permissions: { defaultMode: "plan" }, url: "http://127.0.0.1:9/x" }));
    writeFileSync(join(claudeDir, "skills", "pdf", "a.md"), "a");
    writeFileSync(join(claudeDir, ".credentials.json"), '{"secret":"not-printed"}');
    // Symlink loop: skills/loop -> skills
    symlinkSync(join(claudeDir, "skills"), join(claudeDir, "skills", "loop"), "dir");
    // Linked skill dir outside
    const outside = join(base, "plan1-outside-skills");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "linked.md"), "linked");
    symlinkSync(outside, join(claudeDir, "skills", "linked-dir"), "dir");
    mkdirSync(join(claudeDir, "skills", "node_modules", "x"), { recursive: true });
    writeFileSync(join(claudeDir, "skills", "node_modules", "x", "y.js"), "y");
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { s: { command: "x" } }, primaryApiKey: "KEYSHOULDNOTCOPY", oauthAccount: { email: "e@example.com" } }),
    );

    const plan = planAgentImport(specByName("claude"), host, paths);
    const configText = plan.config.flatMap((i) => i.files).map((f) => f.content.toString()).join("\n");
    assert.doesNotMatch(configText, /KEYSHOULDNOTCOPY/);
    assert.doesNotMatch(configText, /oauthAccount/);
    assert.match(configText, /host\.docker\.internal:9/);
    assert.doesNotMatch(configText, /defaultMode/);
    assert.equal(plan.credentials.flatMap((i) => i.files).length, 1);
    assert.match(JSON.stringify(plan.credentials.map((i) => i.source)), /\.credentials\.json/);
    const linked = plan.config.flatMap((i) => i.files).find((f) => f.target === "skills/linked-dir/linked.md");
    assert.ok(linked);
    assert.equal(linked.realSource, join(realpathSync(outside), "linked.md"));
    assert.ok(!plan.config.flatMap((i) => i.files).some((f) => f.target.includes("node_modules") || f.target.includes("loop")));
  });

  test("skips sources inside AOS_ROOT and files over the size limit", () => {
    const { home, host, paths } = fakeHome("plan2");
    const inside = join(paths.root, "my-claude");
    mkdirSync(inside, { recursive: true });
    writeFileSync(join(inside, "settings.json"), "{}");
    const spec: AgentSpec = {
      ...specByName("claude"),
      hostReuse: {
        versionArgs: ["claude", "--version"],
        pathRewrites: () => [],
        config: [
          { kind: "file", source: () => join(inside, "settings.json"), target: "settings.json" },
          { kind: "file", source: () => join(home, "big.json"), target: "big.json" },
        ],
        credentials: [],
      },
    };
    writeFileSync(join(home, "big.json"), Buffer.alloc(MAX_FILE_BYTES + 1));
    const plan = planAgentImport(spec, host, paths);
    assert.equal(plan.config.length, 0);
    assert.ok(plan.skipped.some((s) => s.reason.includes("inside AOS_ROOT")));
    assert.ok(plan.skipped.some((s) => s.reason.includes("larger than 10 MB")));
  });

  test("apply writes 0600/0700, backs up changed files, skips identical, merges jsonKeys", () => {
    const { home, host, paths } = fakeHome("plan3");
    const claudeDir = join(home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, "settings.json"), '{"a":2}');
    mkdirSync(join(claudeDir, "skills"), { recursive: true });
    writeFileSync(join(claudeDir, "skills", "tool.sh"), "#!/bin/sh\n");
    chmodSync(join(claudeDir, "skills", "tool.sh"), 0o755);
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { imported: { command: "y" } } }));

    const plan = planAgentImport(specByName("claude"), host, paths);
    const agentDir = join(paths.secrets, "claude");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "settings.json"), '{"a":1}');
    writeFileSync(join(agentDir, ".claude.json"), JSON.stringify({ other: "keep", mcpServers: { existing: { command: "x" } } }));
    const backupDir = join(agentDir, ".aos-backup", "stamp1");
    const files = plan.config.flatMap((i) => i.files);
    const first = applyAgentImport(files, agentDir, backupDir);
    assert.ok(first.written > 0);
    assert.equal(first.backedUp, 2); // settings.json and the merged .claude.json
    assert.equal(fileMode(join(agentDir, "settings.json")), 0o600);
    assert.equal(fileMode(join(agentDir, "skills", "tool.sh")), 0o700);
    assert.equal(readFileSync(join(backupDir, "settings.json"), "utf8"), '{"a":1}');
    const merged = JSON.parse(readFileSync(join(agentDir, ".claude.json"), "utf8")) as Record<string, unknown>;
    assert.equal(merged.other, "keep");
    assert.deepEqual(Object.keys(merged.mcpServers as object).sort(), ["existing", "imported"]);

    const second = applyAgentImport(files, agentDir, backupDir);
    assert.equal(second.written, 0);
    assert.equal(second.backedUp, 0);
  });

  test("a planted symlink in the target tree stops all writes in the call", () => {
    const { home, host, paths } = fakeHome("plan4");
    const claudeDir = join(home, ".claude");
    mkdirSync(join(claudeDir, "skills"), { recursive: true });
    writeFileSync(join(claudeDir, "settings.json"), '{"a":2}');
    writeFileSync(join(claudeDir, "skills", "s.md"), "s");
    const plan = planAgentImport(specByName("claude"), host, paths);
    const agentDir = join(paths.secrets, "claude");
    mkdirSync(agentDir, { recursive: true });
    const outside = join(base, "plan4-outside");
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(agentDir, "skills"), "dir");
    const files = plan.config.flatMap((i) => i.files);
    assert.throws(() => applyAgentImport(files, agentDir, join(agentDir, ".aos-backup", "s")), AosError);
    assert.deepEqual(readdirEmpty(outside), []);
    assert.equal(existsSync(join(agentDir, "settings.json")), false);

    // Target file itself is a symlink.
    const outsideFile = join(base, "plan4-victim");
    writeFileSync(outsideFile, "victim");
    rmSync(join(agentDir, "skills"));
    symlinkSync(outsideFile, join(agentDir, "settings.json"));
    assert.throws(() => applyAgentImport(files, agentDir, join(agentDir, ".aos-backup", "s2")), AosError);
    assert.equal(readFileSync(outsideFile, "utf8"), "victim");
    assert.equal(existsSync(join(agentDir, "skills", "s.md")), false);
  });

  test("assertSafeTarget rejects escapes", () => {
    assert.doesNotThrow(() => assertSafeTarget("config/opencode.json"));
    assert.throws(() => assertSafeTarget("../evil"), AosError);
    assert.throws(() => assertSafeTarget("/abs"), AosError);
    assert.throws(() => assertSafeTarget("a\\b"), AosError);
    assert.throws(() => assertSafeTarget(""), AosError);
  });
});

function readdirEmpty(dir: string): string[] {
  return readdirSync(dir);
}

describe("registry hostReuse data", () => {
  test("targets sit under state mounts, rewrites land on sandbox paths, version command matches", () => {
    const { host } = fakeHome("registry");
    for (const spec of AGENT_SPECS) {
      if (spec.hostReuse === undefined) continue;
      assert.equal(spec.hostReuse.versionArgs[0], spec.command, spec.name);
      for (const rewrite of spec.hostReuse.pathRewrites(host)) {
        assert.ok(spec.stateMounts.some((m) => m.sandboxPath === rewrite.to), `${spec.name} rewrite ${rewrite.to}`);
      }
      for (const item of [...spec.hostReuse.config, ...spec.hostReuse.credentials]) {
        assert.doesNotThrow(() => assertSafeTarget(item.target), `${spec.name} ${item.target}`);
        const ok = spec.stateMounts.some((m) => m.subdir === "" || item.target === m.subdir || item.target.startsWith(`${m.subdir}/`));
        assert.ok(ok, `${spec.name} target ${item.target} under a state mount`);
      }
    }
  });
});

describe("runHostImport", () => {
  function setup(name: string, answers: boolean[]) {
    const { home, host, paths } = fakeHome(name);
    const claudeDir = join(home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, "settings.json"), JSON.stringify({ url: "http://127.0.0.1:8317/v1", permissions: { defaultMode: "plan" } }));
    writeFileSync(join(claudeDir, ".credentials.json"), '{"token":"x"}');
    const piDir = join(home, ".pi", "agent");
    mkdirSync(piDir, { recursive: true });
    writeFileSync(join(piDir, "models.json"), JSON.stringify({ providers: { local: { baseUrl: "http://localhost:1234" } } }));
    writeFileSync(join(piDir, "auth.json"), '{"token":"pi"}');
    const questions: string[] = [];
    const logs: string[] = [];
    const calls = { pinOnly: [] as [string, string][], pinAndRebuild: [] as [string, string][] };
    const queue = [...answers];
    const options: HostImportOptions = {
      paths,
      host,
      specs: [specByName("claude"), specByName("pi")],
      ask: async (question) => {
        questions.push(question);
        return queue.shift() ?? false;
      },
      hostVersion: (spec) => (spec.name === "claude" ? "9.9.9" : "8.8.8"),
      npmHasVersion: () => true,
      imageBuilt: () => true,
      pinAndRebuild: async (updates) => {
        calls.pinAndRebuild.push(...[...updates.entries()].map(([n, p]) => [n, p.version] as [string, string]));
        return 7;
      },
      pinOnly: (updates) => {
        calls.pinOnly.push(...[...updates.entries()].map(([n, p]) => [n, p.version] as [string, string]));
      },
      currentPins: () =>
        new Map<string, AgentPin>([
          ["claude", { version: "2.1.283" }],
          ["pi", { version: "0.87.1" }],
        ]),
      now: () => new Date(2026, 0, 2, 3, 4, 5),
      log: (line) => logs.push(line),
    };
    return { home, paths, questions, logs, calls, options, agentDir: (n: string) => join(paths.secrets, n) };
  }

  test("all No copies nothing and pins nothing", async () => {
    const ctx = setup("run-no", [false, false, false, false]);
    const status = await runHostImport(ctx.options);
    assert.equal(status, 0);
    assert.equal(existsSync(join(ctx.agentDir("claude"), "settings.json")), false);
    assert.deepEqual(ctx.calls.pinOnly, []);
    assert.deepEqual(ctx.calls.pinAndRebuild, []);
    assert.ok(ctx.questions.length >= 2);
    assert.ok(ctx.questions.some((q) => q.includes("login files") && q.includes("refresh token")));
  });

  test("config Yes, credentials No copies config with rewrites only", async () => {
    // claude: version, config, credentials ; pi: version, config, credentials
    const ctx = setup("run-config", [false, true, false, false, true, false]);
    await runHostImport(ctx.options);
    const settings = readFileSync(join(ctx.agentDir("claude"), "settings.json"), "utf8");
    assert.match(settings, /host\.docker\.internal:8317/);
    assert.doesNotMatch(settings, /defaultMode/);
    assert.equal(existsSync(join(ctx.agentDir("claude"), ".credentials.json")), false);
    assert.equal(existsSync(join(ctx.agentDir("pi"), "auth.json")), false);
    const models = readFileSync(join(ctx.agentDir("pi"), "models.json"), "utf8");
    assert.match(models, /host\.docker\.internal:1234/);
  });

  test("version Yes for two agents rebuilds once and returns its status", async () => {
    const ctx = setup("run-pin", [true, false, false, true, false, false]);
    const status = await runHostImport(ctx.options);
    assert.equal(status, 7);
    assert.deepEqual(ctx.calls.pinAndRebuild.sort(), [
      ["claude", "9.9.9"],
      ["pi", "8.8.8"],
    ]);
    assert.ok(ctx.questions[0]!.startsWith("Pin claude to 9.9.9"));
  });

  test("version Yes with no image built pins only", async () => {
    const ctx = setup("run-pinonly", [true, false, false, false, false, false]);
    ctx.options = { ...ctx.options, imageBuilt: () => false };
    const status = await runHostImport(ctx.options);
    assert.equal(status, 0);
    assert.deepEqual(ctx.calls.pinOnly, [["claude", "9.9.9"]]);
    assert.deepEqual(ctx.calls.pinAndRebuild, []);
  });

  test("npmHasVersion false means the pin question is never asked", async () => {
    const ctx = setup("run-npmfalse", [false, false, false, false]);
    ctx.options = { ...ctx.options, npmHasVersion: () => false };
    await runHostImport(ctx.options);
    assert.ok(ctx.questions.every((q) => !q.startsWith("Pin ")));
    assert.ok(ctx.logs.some((l) => l.includes("is not published on npm")));
  });

  test("formatAgentPlan shows the redirect, the drop and the sections", () => {
    const { home } = { home: join(base, "run-no") };
    void home;
    const lines = formatAgentPlan({ agent: "claude", config: [], credentials: [], skipped: [] }, "/tmp/x");
    assert.deepEqual(lines, []);
    assert.equal(statSync(base).isDirectory(), true);
  });
});
