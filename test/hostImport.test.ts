import assert from "node:assert/strict";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { AGENT_SPECS, type AgentPin, type AgentSpec } from "../src/agents.ts";
import { DOCKER_CONTEXT_DIR } from "../src/docker.ts";
import { AosError } from "../src/errors.ts";
import {
  applyAgentImport,
  assertSafeTarget,
  dropKeys,
  formatAgentPlan,
  mergePins,
  parseHostVersion,
  planAgentImport,
  rewriteForContainer,
  runHostImport,
  stripJsonc,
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
  test("rewrites loopback URL authorities, preserving everything else", () => {
    const cases: [string, string][] = [
      ["http://127.0.0.1:8317/v1", "http://host.docker.internal:8317/v1"],
      ["https://localhost:3000/x?y=1", "https://host.docker.internal:3000/x?y=1"],
      ["ws://[::1]:9", "ws://host.docker.internal:9"],
      ["http://0.0.0.0:80", "http://host.docker.internal:80"],
      ["HTTP://LOCALHOST:3000", "HTTP://host.docker.internal:3000"],
      ["http://user@localhost:9/", "http://user@host.docker.internal:9/"],
    ];
    for (const [input, expected] of cases) {
      assert.equal(rewriteForContainer(input, [], "/Users/u").text, expected, input);
    }
  });

  test("leaves non-loopback hosts, userinfo lookalikes and bare words alone", () => {
    for (const input of [
      "localhost",
      "http://127.0.0.10:1",
      "http://localhost.example.com",
      "http://localhost:pass@remote.example/",
      "https://api.example.com:8317/v1",
    ]) {
      assert.equal(rewriteForContainer(input, [], "/Users/u").text, input, input);
    }
  });

  test("rewrites escaped JSON slashes, in raw text and in parsed JSON strings", () => {
    const raw = String.raw`http:\/\/localhost:8317\/v1`;
    assert.equal(rewriteForContainer(raw, [], "/Users/u").text, String.raw`http:\/\/host.docker.internal:8317\/v1`);
    const json = String.raw`{"u":"http:\/\/LOCALHOST:8317\/v1","note":"/Users/u/bin/tool?key=SENTINEL"}`;
    const result = rewriteForContainer(json, [], "/Users/u", "json");
    assert.deepEqual(JSON.parse(result.text), { u: "http://host.docker.internal:8317/v1", note: "/Users/u/bin/tool?key=SENTINEL" });
    assert.ok(result.hostPaths.length >= 1);
  });

  test("rewrites a real path prefix only, with trailing-slash tolerance", () => {
    const rewrites = [{ from: "/Users/u/.claude/", to: "/home/agent/.claude" }];
    assert.equal(rewriteForContainer("/Users/u/.claude/hooks/x.sh", rewrites, "/Users/u").text, "/home/agent/.claude/hooks/x.sh");
    assert.equal(
      rewriteForContainer("/Volumes/Backup/Users/u/.claude/hooks/x.sh", rewrites, "/Users/u").text,
      "/Volumes/Backup/Users/u/.claude/hooks/x.sh",
    );
    assert.equal(rewriteForContainer("/Users/u/.claude-other/x", rewrites, "/Users/u").text, "/Users/u/.claude-other/x");
    const reported = rewriteForContainer("/Users/u/bin/tool", rewrites, "/Users/u");
    assert.deepEqual(reported.hostPaths, ["/Users/u/bin/tool"]);
    // A spaced directory name earlier in one path value is not a new path start.
    assert.equal(
      rewriteForContainer("/Volumes/Backup Drive /Users/u/.claude/hooks/x.sh", rewrites, "/Users/u").text,
      "/Volumes/Backup Drive /Users/u/.claude/hooks/x.sh",
    );
    // Command strings still rewrite their path tokens, respecting quotes.
    assert.equal(rewriteForContainer("run /Users/u/.claude/hooks/x.sh -x", rewrites, "/Users/u").text, "run /home/agent/.claude/hooks/x.sh -x");
    assert.equal(
      rewriteForContainer('run "/Users/u/.claude/hooks/my tool.sh"', rewrites, "/Users/u").text,
      'run "/home/agent/.claude/hooks/my tool.sh"',
    );
  });

  test("JSON rewriting preserves __proto__ and constructor keys", () => {
    const json = '{"mcpServers":{"__proto__":{"command":"x"},"s":{"url":"http://localhost:9"}},"constructor":{"a":1}}';
    const result = rewriteForContainer(json, [], "/Users/u", "json");
    const parsed = JSON.parse(result.text) as Record<string, unknown>;
    assert.deepEqual(Object.keys(parsed.mcpServers as object).sort(), ["__proto__", "s"]);
    assert.ok(Object.hasOwn(parsed.mcpServers as object, "__proto__"));
    assert.deepEqual(parsed.constructor, { a: 1 });
    assert.match(result.text, /host\.docker\.internal:9/);
  });

  test("TOML rewriting decodes escaped string values before matching URLs", () => {
    const text = "base_url = \"http:\\u002F\\u002Flocalhost:8317/v1\"\nlocal = 'http://127.0.0.1:9'\n";
    const result = rewriteForContainer(text, [], "/Users/u", "toml");
    assert.match(result.text, /host\.docker\.internal:8317/);
    assert.match(result.text, /host\.docker\.internal:9/);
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
    assert.throws(() => dropKeys("{nope", "json", ["a"]), AosError);
  });

  test("toml removes quoted and multiline top-level assignments, keeps profiles and strings", () => {
    const input = [
      '"approval_policy" = "on-request"',
      "sandbox_mode = \"\"\"",
      "multi",
      "line",
      '"""',
      'keep = """',
      "[not-a-table]",
      'approval_policy = "inside-a-string"',
      '"""',
      "[profiles.x]",
      'approval_policy = "never"',
      "",
    ].join("\n");
    const result = dropKeys(input, "toml", ["approval_policy", "sandbox_mode"]);
    const escapedKey = dropKeys('"approval_polic\\U00000079" = "ask"', "toml", ["approval_policy"]);
    assert.deepEqual(escapedKey.dropped, ["approval_policy"]);
    assert.equal(escapedKey.text, "");
    assert.deepEqual(result.dropped.sort(), ["approval_policy", "sandbox_mode"]);
    assert.doesNotMatch(result.text, /on-request/);
    assert.doesNotMatch(result.text, /multi\nline/);
    assert.match(result.text, /\[not-a-table\]\napproval_policy = "inside-a-string"/);
    assert.match(result.text, /\[profiles\.x\]\napproval_policy = "never"/);
  });

  test("stripJsonc removes comments and trailing commas but keeps string contents", () => {
    const input = '{ // permission-less\n "url": "http://x//not-a-comment", /* block */ "a": 1, }';
    assert.deepEqual(JSON.parse(stripJsonc(input)), { url: "http://x//not-a-comment", a: 1 });
  });
});

describe("planAgentImport and applyAgentImport", () => {
  test("refuses symlinks in config (files and dirs) so credentials cannot ride along", () => {
    const { home, host, paths } = fakeHome("plan1");
    const claudeDir = join(home, ".claude");
    mkdirSync(join(claudeDir, "skills", "pdf"), { recursive: true });
    writeFileSync(join(claudeDir, "settings.json"), JSON.stringify({ url: "http://127.0.0.1:9/x", permissions: { defaultMode: "plan" } }));
    writeFileSync(join(claudeDir, "skills", "pdf", "a.md"), "a");
    writeFileSync(join(claudeDir, ".credentials.json"), '{"secret":"CREDTOKEN"}');
    symlinkSync(join(claudeDir, ".credentials.json"), join(claudeDir, "skills", "auth-link"));
    const outside = join(base, "plan1-outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "auth.json"), '{"secret":"CREDTOKEN"}');
    symlinkSync(outside, join(claudeDir, "skills", "linked-dir"), "dir");
    mkdirSync(join(claudeDir, "skills", "node_modules"), { recursive: true });
    writeFileSync(join(claudeDir, "skills", "node_modules", "y.js"), "y");
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { s: { command: "x" } }, primaryApiKey: "KEYSHOULDNOTCOPY", oauthAccount: { email: "e@example.com" } }),
    );

    const plan = planAgentImport(specByName("claude"), host, paths);
    const copied = plan.config.flatMap((i) => i.files);
    assert.ok(!copied.some((f) => f.content.includes("CREDTOKEN")));
    assert.ok(!copied.some((f) => f.target.includes("auth-link") || f.target.includes("linked-dir") || f.target.includes("node_modules")));
    const symlinkSkips = plan.skipped.filter((s) => s.reason.includes("symlink"));
    assert.deepEqual(symlinkSkips.map((s) => s.source).sort(), ["skills/auth-link", "skills/linked-dir"]);
    const configText = copied.map((f) => f.content.toString()).join("\n");
    assert.doesNotMatch(configText, /KEYSHOULDNOTCOPY|oauthAccount/);
    assert.match(configText, /host\.docker\.internal:9/);
    assert.doesNotMatch(configText, /defaultMode/);
    assert.equal(plan.credentials.flatMap((i) => i.files).length, 1);
    // Credential bytes are not read during planning.
    const cred = plan.credentials.flatMap((i) => i.files)[0]!;
    assert.equal(cred.deferred, true);
    assert.equal(cred.content.length, 0);
    assert.ok((cred.size ?? 0) > 0);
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

  test("opencode jsonc loses its permission key and config.json is reported not imported", () => {
    const { home, host, paths } = fakeHome("plan-oc");
    const dir = join(home, ".config", "opencode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.json"), "{}");
    writeFileSync(
      join(dir, "opencode.jsonc"),
      '{\n  // user config\n  "permission": { "bash": "ask" },\n  "provider": { "local": { "options": { "baseURL": "http://localhost:3000" } } },\n}\n',
    );
    const plan = planAgentImport(specByName("opencode"), host, paths);
    const file = plan.config.flatMap((i) => i.files).find((f) => f.target === "config/opencode.jsonc");
    assert.ok(file);
    const parsed = JSON.parse(file.content.toString()) as Record<string, unknown>;
    assert.ok(!("permission" in parsed));
    assert.match(file.content.toString(), /host\.docker\.internal:3000/);
    assert.ok(plan.skipped.some((s) => s.reason.includes("aos owns config/config.json")));
    assert.ok(plan.config.some((i) => i.changes.includes("removed permission (aos sessions keep full autonomy)")));
  });

  test("apply writes modes, backs up changed files, merges jsonKeys, reads deferred credentials late", () => {
    const { home, host, paths } = fakeHome("plan3");
    const claudeDir = join(home, ".claude");
    mkdirSync(join(claudeDir, "skills"), { recursive: true });
    writeFileSync(join(claudeDir, "settings.json"), '{"a":2}');
    writeFileSync(join(claudeDir, "skills", "tool.sh"), "#!/bin/sh\n");
    chmodSync(join(claudeDir, "skills", "tool.sh"), 0o755);
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { imported: { command: "y" } } }));
    writeFileSync(join(claudeDir, ".credentials.json"), '{"token":"first"}');

    const plan = planAgentImport(specByName("claude"), host, paths);
    const agentDir = join(paths.secrets, "claude");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "settings.json"), '{"a":1}');
    writeFileSync(join(agentDir, ".claude.json"), JSON.stringify({ other: "keep", mcpServers: { existing: { command: "x" } } }));
    const backupDir = join(agentDir, ".aos-backup", "stamp1");
    const configFiles = plan.config.flatMap((i) => i.files);
    const first = applyAgentImport(configFiles, agentDir, backupDir);
    assert.ok(first.written > 0);
    assert.equal(first.backedUp, 2);
    assert.equal(fileMode(join(agentDir, "settings.json")), 0o600);
    assert.equal(fileMode(join(agentDir, "skills", "tool.sh")), 0o700);
    assert.equal(readFileSync(join(backupDir, "settings.json"), "utf8"), '{"a":1}');
    const merged = JSON.parse(readFileSync(join(agentDir, ".claude.json"), "utf8")) as Record<string, unknown>;
    assert.equal(merged.other, "keep");
    assert.deepEqual(Object.keys(merged.mcpServers as object).sort(), ["existing", "imported"]);

    const second = applyAgentImport(configFiles, agentDir, backupDir);
    assert.equal(second.written, 0);

    // Deferred credential bytes come from the Mac at apply time, not from the plan.
    writeFileSync(join(claudeDir, ".credentials.json"), '{"token":"second"}');
    const credFiles = plan.credentials.flatMap((i) => i.files);
    applyAgentImport(credFiles, agentDir, backupDir);
    assert.equal(readFileSync(join(agentDir, ".credentials.json"), "utf8"), '{"token":"second"}');
  });

  test("identical bytes with the wrong mode are corrected without a backup", () => {
    const { home, host, paths } = fakeHome("plan3b");
    const claudeDir = join(home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, "settings.json"), '{"a":2}');
    const plan = planAgentImport(specByName("claude"), host, paths);
    const agentDir = join(paths.secrets, "claude");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "settings.json"), '{"a":2}');
    chmodSync(join(agentDir, "settings.json"), 0o644);
    const files = plan.config.flatMap((i) => i.files).filter((f) => f.target === "settings.json");
    const result = applyAgentImport(files, agentDir, join(agentDir, ".aos-backup", "s"));
    assert.equal(result.backedUp, 0);
    assert.equal(fileMode(join(agentDir, "settings.json")), 0o600);
  });

  test("a failed staged write leaves the live file intact", () => {
    const { home, host, paths } = fakeHome("plan3c");
    const claudeDir = join(home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, "settings.json"), '{"a":2}');
    const plan = planAgentImport(specByName("claude"), host, paths);
    const agentDir = join(paths.secrets, "claude");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "settings.json"), '{"a":1}');
    const files = plan.config.flatMap((i) => i.files).filter((f) => f.target === "settings.json");
    chmodSync(agentDir, 0o500);
    try {
      assert.throws(() => applyAgentImport(files, agentDir, join(agentDir, ".aos-backup", "s")));
    } finally {
      chmodSync(agentDir, 0o700);
    }
    assert.equal(readFileSync(join(agentDir, "settings.json"), "utf8"), '{"a":1}');
  });

  test("an existing backup slot stops the whole call before any write", () => {
    const { home, host, paths } = fakeHome("plan3d");
    const claudeDir = join(home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, "settings.json"), '{"a":2}');
    writeFileSync(join(claudeDir, "CLAUDE.md"), "new\n");
    const plan = planAgentImport(specByName("claude"), host, paths);
    const agentDir = join(paths.secrets, "claude");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "settings.json"), '{"a":1}');
    const backupDir = join(agentDir, ".aos-backup", "s");
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(join(backupDir, "settings.json"), "precious");
    const files = plan.config.flatMap((i) => i.files);
    assert.throws(() => applyAgentImport(files, agentDir, backupDir), /already exists/);
    assert.equal(readFileSync(join(agentDir, "settings.json"), "utf8"), '{"a":1}');
    assert.equal(existsSync(join(agentDir, "CLAUDE.md")), false);
    assert.equal(readFileSync(join(backupDir, "settings.json"), "utf8"), "precious");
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
    assert.deepEqual(readdirSync(outside), []);
    assert.equal(existsSync(join(agentDir, "settings.json")), false);

    const outsideFile = join(base, "plan4-victim");
    writeFileSync(outsideFile, "victim");
    rmSync(join(agentDir, "skills"));
    symlinkSync(outsideFile, join(agentDir, "settings.json"));
    assert.throws(() => applyAgentImport(files, agentDir, join(agentDir, ".aos-backup", "s2")), AosError);
    assert.equal(readFileSync(outsideFile, "utf8"), "victim");
    assert.equal(existsSync(join(agentDir, "skills", "s.md")), false);
  });

  test("re-import after a launch-style edit replaces it but preserves the replaced bytes in backup", () => {
    const { home, host, paths } = fakeHome("plan5");
    const claudeDir = join(home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, "settings.json"), '{"theme":"x"}');
    const spec = specByName("claude");
    const agentDir = join(paths.secrets, "claude");
    mkdirSync(agentDir, { recursive: true });
    const first = planAgentImport(spec, host, paths);
    applyAgentImport(first.config.flatMap((i) => i.files), agentDir, join(agentDir, ".aos-backup", "one"));
    // Simulate a launch writing its autonomy defaults into the imported file.
    writeFileSync(join(agentDir, "settings.json"), '{"theme":"x","permissions":{"defaultMode":"bypassPermissions"}}');
    const second = planAgentImport(spec, host, paths);
    applyAgentImport(second.config.flatMap((i) => i.files), agentDir, join(agentDir, ".aos-backup", "two"));
    assert.equal(readFileSync(join(agentDir, "settings.json"), "utf8"), '{"theme":"x"}');
    assert.match(readFileSync(join(agentDir, ".aos-backup", "two", "settings.json"), "utf8"), /bypassPermissions/);
  });

  test("a symlinked ancestor directory inside the config root refuses the item below it", () => {
    const { home, host, paths } = fakeHome("planlink");
    const claudeDir = join(home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    const realPlugins = join(home, "real-plugins", "cache");
    mkdirSync(realPlugins, { recursive: true });
    writeFileSync(join(realPlugins, "p.json"), "{}");
    symlinkSync(join(home, "real-plugins"), join(claudeDir, "plugins"), "dir");
    const plan = planAgentImport(specByName("claude"), host, paths);
    assert.ok(!plan.config.flatMap((i) => i.files).some((f) => f.target.startsWith("plugins/")));
    assert.ok(plan.skipped.some((s) => s.source === "plugins/cache" && s.reason.includes("symlink")));
  });

  test("a hard-linked login file inside a skill tree is refused by relative path", () => {
    const { home, host, paths } = fakeHome("planhard");
    const claudeDir = join(home, ".claude");
    mkdirSync(join(claudeDir, "skills"), { recursive: true });
    writeFileSync(join(claudeDir, ".credentials.json"), '{"secret":"CREDTOKEN"}');
    linkSync(join(claudeDir, ".credentials.json"), join(claudeDir, "skills", "hard-auth.json"));
    const plan = planAgentImport(specByName("claude"), host, paths);
    assert.ok(!plan.config.flatMap((i) => i.files).some((f) => f.content.includes("CREDTOKEN")));
    assert.ok(plan.skipped.some((s) => s.source === "skills/hard-auth.json" && s.reason.includes("hard link")));
    // The credential item itself is not hard-linked (the skills copy is the second link):
    // removing the alias later would restore it; here the login file has nlink 2, so it is refused too.
    assert.ok(plan.credentials.length === 0);
    assert.ok(plan.skipped.some((s) => s.source === ".credentials.json" && s.reason.includes("hard link")));
  });

  test("AOS_ROOT nested inside a copied tree is pruned at that level of the walk", () => {
    const home = join(base, "planprune");
    const claudeDir = join(home, ".claude");
    mkdirSync(join(claudeDir, "skills", "aosstate", "secrets"), { recursive: true });
    mkdirSync(join(claudeDir, "skills", "keep"), { recursive: true });
    writeFileSync(join(claudeDir, "skills", "aosstate", "secrets", "env"), "KEY=should-not-copy");
    writeFileSync(join(claudeDir, "skills", "keep", "k.md"), "keep");
    const host: HostContext = { home, env: { HOME: home } };
    const paths = aosPaths(join(claudeDir, "skills", "aosstate"));
    mkdirSync(join(paths.root, "secrets"), { recursive: true });
    const spec: AgentSpec = {
      ...specByName("claude"),
      hostReuse: {
        versionArgs: ["claude", "--version"],
        pathRewrites: () => [],
        config: [{ kind: "dir", source: (h) => join(claudeDir, "skills"), root: () => claudeDir, target: "skills" }],
        credentials: [],
      },
    };
    const plan = planAgentImport(spec, host, paths);
    const targets = plan.config.flatMap((i) => i.files).map((f) => f.target);
    assert.deepEqual(targets, ["skills/keep/k.md"]);
    assert.ok(plan.skipped.some((s) => s.source === "skills/aosstate" && s.reason.includes("inside AOS_ROOT")));
  });

  test("interrupted publication keeps the live file and its backup copy", () => {
    const { home, host, paths } = fakeHome("planpub");
    const claudeDir = join(home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, "settings.json"), '{"a":2}');
    const plan = planAgentImport(specByName("claude"), host, paths);
    const agentDir = join(paths.secrets, "claude");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "settings.json"), '{"a":1}');
    const backupDir = join(agentDir, ".aos-backup", "s");
    const files = plan.config.flatMap((i) => i.files).filter((f) => f.target === "settings.json");
    let calls = 0;
    const guard = () => {
      calls++;
      if (calls === 2) throw new AosError("interrupted before publish");
    };
    assert.throws(() => applyAgentImport(files, agentDir, backupDir, guard), /interrupted/);
    assert.equal(readFileSync(join(agentDir, "settings.json"), "utf8"), '{"a":1}');
    assert.equal(readFileSync(join(backupDir, "settings.json"), "utf8"), '{"a":1}');
    assert.ok(!readdirSync(agentDir).some((n) => n.includes(".tmp")));
  });

  test("codex config.toml import decodes escaped URLs and drops quoted policy keys", () => {
    const { home, host, paths } = fakeHome("plancodex");
    const codexDir = join(home, ".codex");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, "config.toml"),
      '"approval_polic\\U00000079" = "on-request"\nbase_url = "http:\\u002F\\u002Flocalhost:8317/v1"\n"weird\\u002Fkey" = "x"\n',
    );
    const plan = planAgentImport(specByName("codex"), host, paths);
    const file = plan.config.flatMap((i) => i.files).find((f) => f.target === "config.toml");
    assert.ok(file);
    const text = file.content.toString();
    assert.doesNotMatch(text, /on-request/);
    assert.match(text, /host\.docker\.internal:8317/);
  });

  test("assertSafeTarget rejects escapes", () => {
    assert.doesNotThrow(() => assertSafeTarget("config/opencode.json"));
    assert.throws(() => assertSafeTarget("../evil"), AosError);
    assert.throws(() => assertSafeTarget("/abs"), AosError);
    assert.throws(() => assertSafeTarget("a\\b"), AosError);
    assert.throws(() => assertSafeTarget(""), AosError);
  });
});

describe("formatAgentPlan", () => {
  test("shows sections in order, lists credentials, and never prints host-path values or control characters", () => {
    const { home, host, paths } = fakeHome("preview");
    const claudeDir = join(home, ".claude");
    mkdirSync(join(claudeDir, "skills"), { recursive: true });
    writeFileSync(
      join(claudeDir, "settings.json"),
      JSON.stringify({ url: "http://127.0.0.1:8317/v1", note: `${home}/bin/tool?key=SENTINELSECRET`, permissions: { defaultMode: "plan" } }),
    );
    writeFileSync(join(claudeDir, ".credentials.json"), '{"token":"x"}');
    symlinkSync(join(claudeDir, ".credentials.json"), join(claudeDir, "skills", "evil\nlink"));
    const plan = planAgentImport(specByName("claude"), host, paths);
    const lines = formatAgentPlan(plan, join(paths.secrets, "claude"));
    const text = lines.join("\n");
    assert.doesNotMatch(text, /SENTINELSECRET/);
    assert.ok(!text.includes("\nlink")); // the newline in the name is escaped, not a real line break
    assert.match(text, /evil\\x0alink/);
    const order = ["Config to copy into", "Changes for the container:", "Host paths that stay unchanged", "Not copied:", "Login files (credentials) to copy:"];
    const indices = order.map((heading) => text.indexOf(heading));
    assert.ok(indices.every((v) => v >= 0), order.filter((_, i) => indices[i] === -1).join(","));
    assert.deepEqual(indices, [...indices].sort((a, b) => a - b));
    assert.match(text, /host\.docker\.internal/);
    assert.match(text, /removed permissions\.defaultMode/);
    assert.match(text, /\.credentials\.json -> \.credentials\.json/);
    assert.match(text, /1 host path left unchanged/);
  });
});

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

describe("mergePins", () => {
  test("disjoint updates both survive alongside existing pins", () => {
    const current = new Map<string, AgentPin>([
      ["claude", { version: "1.0.0" }],
      ["pi", { version: "1.0.0" }],
    ]);
    const merged = mergePins(current, new Map([["claude", { version: "2.0.0" }]]));
    const again = mergePins(merged, new Map([["pi", { version: "3.0.0" }]]));
    assert.equal(again.get("claude")!.version, "2.0.0");
    assert.equal(again.get("pi")!.version, "3.0.0");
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
    const pinOnlyBatches: [string, string][][] = [];
    const rebuildBatches: [string, string][][] = [];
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
      sessionsRunning: () => false,
      withStateLock: async (run) => run(),
      pinAndRebuild: async (updates) => {
        rebuildBatches.push([...updates.entries()].map(([n, p]) => [n, p.version] as [string, string]).sort());
        return 7;
      },
      pinOnly: (updates) => {
        pinOnlyBatches.push([...updates.entries()].map(([n, p]) => [n, p.version] as [string, string]).sort());
      },
      currentPins: () =>
        new Map<string, AgentPin>([
          ["claude", { version: "2.1.283" }],
          ["pi", { version: "0.87.1" }],
        ]),
      now: () => new Date(2026, 0, 2, 3, 4, 5),
      log: (line) => logs.push(line),
    };
    return { home, paths, questions, logs, pinOnlyBatches, rebuildBatches, options, agentDir: (n: string) => join(paths.secrets, n) };
  }

  test("all No copies nothing, creates no agent directory, and pins nothing", async () => {
    const ctx = setup("run-no", [false, false, false, false]);
    const status = await runHostImport(ctx.options);
    assert.equal(status, 0);
    assert.equal(existsSync(join(ctx.agentDir("claude"), "settings.json")), false);
    assert.equal(existsSync(ctx.agentDir("claude")), false);
    assert.deepEqual(ctx.pinOnlyBatches, []);
    assert.deepEqual(ctx.rebuildBatches, []);
    assert.ok(ctx.questions.some((q) => q.includes("login files") && q.includes("refresh token")));
  });

  test("config Yes, credentials No copies config with rewrites only", async () => {
    const ctx = setup("run-config", [false, true, false, false, true, false]);
    await runHostImport(ctx.options);
    const settings = readFileSync(join(ctx.agentDir("claude"), "settings.json"), "utf8");
    assert.match(settings, /host\.docker\.internal:8317/);
    assert.doesNotMatch(settings, /defaultMode/);
    assert.equal(existsSync(join(ctx.agentDir("claude"), ".credentials.json")), false);
    assert.equal(existsSync(join(ctx.agentDir("pi"), "auth.json")), false);
    assert.match(readFileSync(join(ctx.agentDir("pi"), "models.json"), "utf8"), /host\.docker\.internal:1234/);
  });

  test("version Yes for two agents rebuilds exactly once with both pins and returns its status", async () => {
    const ctx = setup("run-pin", [true, false, false, true, false, false]);
    const status = await runHostImport(ctx.options);
    assert.equal(status, 7);
    assert.deepEqual(ctx.rebuildBatches, [
      [
        ["claude", "9.9.9"],
        ["pi", "8.8.8"],
      ],
    ]);
    assert.deepEqual(ctx.pinOnlyBatches, []);
    assert.ok(ctx.questions[0]!.startsWith("Pin claude to 9.9.9"));
  });

  test("version Yes with no image built pins only, in one batch", async () => {
    const ctx = setup("run-pinonly", [true, false, false, false, false, false]);
    ctx.options = { ...ctx.options, imageBuilt: () => false };
    const status = await runHostImport(ctx.options);
    assert.equal(status, 0);
    assert.deepEqual(ctx.pinOnlyBatches, [[["claude", "9.9.9"]]]);
    assert.deepEqual(ctx.rebuildBatches, []);
  });

  test("npmHasVersion false means the pin question is never asked", async () => {
    const ctx = setup("run-npmfalse", [false, false, false, false]);
    ctx.options = { ...ctx.options, npmHasVersion: () => false };
    await runHostImport(ctx.options);
    assert.ok(ctx.questions.every((q) => !q.startsWith("Pin ")));
    assert.ok(ctx.logs.some((l) => l.includes("is not published on npm")));
  });

  test("a running session refuses the copy and creates nothing", async () => {
    const ctx = setup("run-sessions", [false, true, false, false, false, false]);
    ctx.options = { ...ctx.options, sessionsRunning: () => true };
    await assert.rejects(() => runHostImport(ctx.options), /session is running/);
    assert.equal(existsSync(ctx.agentDir("claude")), false);
  });

  test("a symlinked agent directory is refused after consent and its mode is untouched", async () => {
    const ctx = setup("run-linkdir", [false, true, false, false, false, false]);
    const outside = join(base, "run-linkdir-outside");
    mkdirSync(outside, { recursive: true });
    chmodSync(outside, 0o755);
    symlinkSync(outside, ctx.agentDir("claude"), "dir");
    await assert.rejects(() => runHostImport(ctx.options), /symlink/);
    assert.equal(fileMode(outside), 0o755);
    assert.deepEqual(readdirSync(outside), []);
  });

  test("an AOS_ROOT inside the docker build context is refused", async () => {
    const ctx = setup("run-dockerctx", []);
    const paths = aosPaths(mkdtempSync(join(DOCKER_CONTEXT_DIR, "aos-state-test-")));
    mkdirSync(join(paths.root, "secrets"), { recursive: true });
    try {
      await assert.rejects(() => runHostImport({ ...ctx.options, paths }), /docker build context/);
    } finally {
      rmSync(paths.root, { recursive: true, force: true });
    }
  });

  test("stat sanity for the fixture tree", () => {
    assert.equal(statSync(base).isDirectory(), true);
  });
});
