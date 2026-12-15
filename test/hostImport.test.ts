import assert from "node:assert/strict";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { after, describe, test } from "node:test";
import { AGENT_SPECS, type AgentPin, type AgentSpec } from "../src/agents.ts";
import { DOCKER_CONTEXT_DIR } from "../src/docker.ts";
import { AosError } from "../src/errors.ts";
import {
  assertSafeTarget,
  assertStateRootOutsideGitTree,
  dropKeys,
  formatAgentPlan,
  CONTAINER_WRITER_SCRIPT,
  buildWriterManifest,
  hostImportDeps,
  isConfirmedGone,
  mountsOverlapAgent,
  parseHostVersion,
  planAgentImport,
  rewriteForContainer,
  runHostImport,
  stripJsonc,
  MAX_FILE_BYTES,
  type HostImportOptions,
} from "../src/hostImport.ts";
import type { HostContext } from "../src/hostReuseSpec.ts";
import { imageLabels } from "../src/image.ts";
import type { PlannedFile } from "../src/hostImport.ts";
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

/**
 * Runs the real container writer script on the host against a fake state tree.
 * Like the real host, stdin stays open until the writer exits: closing it
 * early is the writer's abort signal, not the end of the manifest.
 */
async function runWriterRaw(manifest: string, stateDir: string, extraArgs: readonly string[] = []): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, ["--input-type=module", "-e", CONTAINER_WRITER_SCRIPT, stateDir, ...extraArgs], { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk; });
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk; });
  child.stdin.on("error", () => {});
  const closed = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  child.stdin.write(manifest.endsWith("\n") ? manifest : manifest + "\n");
  const status = await closed;
  try { child.stdin.end(); } catch { /* already gone */ }
  return { status, stdout, stderr };
}

async function runWriter(files: readonly PlannedFile[], stateDir: string, backupRel = ".aos-backup/test"): Promise<{ written: number; backedUp: number }> {
  const manifest = buildWriterManifest(files, backupRel);
  const result = await runWriterRaw(manifest, stateDir);
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || "").trim());
  return JSON.parse(result.stdout.trim().split("\n").pop()!) as { written: number; backedUp: number };
}

/** Spawns the writer directly so a test can close its stdin mid-batch. */
function spawnWriter(stateDir: string, extraArgs: readonly string[] = []) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", CONTAINER_WRITER_SCRIPT, stateDir, ...extraArgs], { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk; });
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk; });
  child.stdin.on("error", () => {});
  const closed = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  return { child, closed, output: () => ({ stdout, stderr }) };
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
  test("an absolute hook executable does not hide its script path argument", () => {
    const rewrites = [{ from: "/Users/u/.claude", to: "/home/agent/.claude" }];
    assert.equal(
      rewriteForContainer("/bin/bash /Users/u/.claude/hooks/check.sh", rewrites, "/Users/u").text,
      "/bin/bash /home/agent/.claude/hooks/check.sh",
    );
    const json = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: "/bin/bash /Users/u/.claude/hooks/check.sh | tee -a /tmp/x" }] }] } });
    const result = rewriteForContainer(json, rewrites, "/Users/u", "json");
    assert.match(result.text, /check\.sh \| tee/);
    assert.ok(result.changes.some((c) => c.includes("shell syntax") && c.includes("PreToolUse")));
  });

  test("a loopback URL in a multiline TOML string is left unchanged with a key-named warning", () => {
    const text = [
      'note = """',
      "  see http://local\\",
      "  host:8317/v1 for details",
      '"""',
      'single = "http://localhost:9"',
      "",
    ].join("\n");
    const result = rewriteForContainer(text, [], "/Users/u", "toml");
    assert.match(result.text, /local\\\n  host:8317/);
    assert.match(result.text, /single = "http:\/\/host\.docker\.internal:9"/);
    assert.ok(result.changes.some((c) => c.includes("multiline") && c.includes("note")));
    const crlf = 'note = """http://local\\ \r\n  host:8317"""\n';
    const crlfResult = rewriteForContainer(crlf, [], "/Users/u", "toml");
    assert.ok(crlfResult.changes.some((c) => c.includes("multiline string for note")));
  });

  test("an absolute non-interpreter executable still rewrites later path arguments", () => {
    const rewrites = [{ from: "/Users/u/.claude", to: "/home/agent/.claude" }];
    assert.equal(
      rewriteForContainer("/usr/bin/test -f /Users/u/.claude/hooks/flag", rewrites, "/Users/u").text,
      "/usr/bin/test -f /home/agent/.claude/hooks/flag",
    );
    const json = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: "/bin/bash http://localhost:9/x | tee /Users/u/.claude/hooks/y" }] }] } });
    const result = rewriteForContainer(json, rewrites, "/Users/u", "json");
    const parsed = JSON.parse(result.text) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
    assert.equal(parsed.hooks.PreToolUse![0]!.hooks[0]!.command, "/bin/bash http://localhost:9/x | tee /Users/u/.claude/hooks/y");
    assert.ok(result.changes.some((c) => c.includes("shell syntax")));
  });

  test("a command field tokenizes regardless of its first argument shape", () => {
    const rewrites = [{ from: "/Users/u/.claude", to: "/home/agent/.claude" }];
    const json = JSON.stringify({ hooks: { PostToolUse: [{ hooks: [{ command: "/usr/bin/printf %s /Users/u/.claude/hooks/flag" }] }] } });
    const result = rewriteForContainer(json, rewrites, "/Users/u", "json");
    assert.match(result.text, /\/home\/agent\/.claude\/hooks\/flag/);
    const plain = JSON.stringify({ note: "/usr/bin/printf %s /Users/u/.claude/hooks/flag" });
    const plainResult = rewriteForContainer(plain, rewrites, "/Users/u", "json");
    assert.match(plainResult.text, /\/Users\/u\/.claude\/hooks\/flag/);
  });

  test("mountsOverlapAgent matches equal, descendant and ancestor mounts, with component boundaries", () => {
    assert.equal(mountsOverlapAgent(["/tmp/x/secrets/claude"], "/tmp/x/secrets/claude"), true);
    assert.equal(mountsOverlapAgent(["/tmp/x/secrets/claude/config"], "/tmp/x/secrets/claude"), true);
    assert.equal(mountsOverlapAgent(["/tmp/x"], "/tmp/x/secrets/claude"), true);
    assert.equal(mountsOverlapAgent(["/tmp/x/secrets"], "/tmp/x/secrets/claude"), true);
    assert.equal(mountsOverlapAgent(["/tmp/x/secrets/codex", "/tmp/x/secrets/claude-other"], "/tmp/x/secrets/claude"), false);
    assert.equal(mountsOverlapAgent(["/tmp/x/secrets/claude-other"], "/tmp/x/secrets/claude"), false);
    assert.equal(mountsOverlapAgent([], "/tmp/x/secrets/claude"), false);
  });

  test("a truncated manifest writes nothing and echoes no sentinel bytes", async () => {
    const stateDir = join(base, "manifest-trunc");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "a.txt"), "original");
    const truncated =
      '{"backupDir":".aos-backup/x","entries":[{"target":"a.txt","mode":384,"contentBase64":"aGk="},{"target":"b.txt","mode":384,"contentBase64":"U0VOVElORUwyMTIzNDU2Nzg5';
    const result = await runWriterRaw(truncated, stateDir);
    assert.notEqual(result.status, 0);
    assert.ok(!result.stderr.includes("U0VOVElORU"), result.stderr);
    assert.equal(readFileSync(join(stateDir, "a.txt"), "utf8"), "original");
    assert.equal(existsSync(join(stateDir, "b.txt")), false);
  });

  test("a malformed merge payload fails with a content-free message", async () => {
    const stateDir = join(base, "manifest-merge");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, ".claude.json"), "{}");
    const manifest = JSON.stringify({
      backupDir: ".aos-backup/x",
      entries: [{ target: ".claude.json", mode: 384, mergeKeys: ["mcpServers"], contentBase64: Buffer.from("{SENTINELMERGE").toString("base64") }],
    });
    const result = await runWriterRaw(manifest, stateDir);
    assert.notEqual(result.status, 0);
    assert.ok(!result.stderr.includes("SENTINELMERGE"), result.stderr);
    assert.equal(readFileSync(join(stateDir, ".claude.json"), "utf8"), "{}");
  });

  test("the aggregate manifest budget refuses before encoding, with no writes", () => {
    const file: PlannedFile = { source: "/x", realSource: "/x", target: "a.txt", content: Buffer.alloc(6), executable: false };
    assert.throws(() => buildWriterManifest([file, { ...file, target: "b.txt" }], ".aos-backup/x", 8), /nothing was written/);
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

describe("planAgentImport and the container writer", () => {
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

  test("writer applies modes, backs up changed files, merges jsonKeys, reads deferred credentials late", async () => {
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
    const configFiles = plan.config.flatMap((i) => i.files);
    const first = await runWriter(configFiles, agentDir);
    assert.ok(first.written > 0);
    assert.equal(first.backedUp, 2);
    assert.equal(fileMode(join(agentDir, "settings.json")), 0o600);
    assert.equal(fileMode(join(agentDir, "skills", "tool.sh")), 0o700);
    assert.equal(readFileSync(join(agentDir, ".aos-backup", "test", "settings.json"), "utf8"), '{"a":1}');
    const merged = JSON.parse(readFileSync(join(agentDir, ".claude.json"), "utf8")) as Record<string, unknown>;
    assert.equal(merged.other, "keep");
    assert.deepEqual(Object.keys(merged.mcpServers as object).sort(), ["existing", "imported"]);

    const second = await runWriter(configFiles, agentDir);
    assert.equal(second.written, 0);

    writeFileSync(join(claudeDir, ".credentials.json"), '{"token":"second"}');
    await runWriter(plan.credentials.flatMap((i) => i.files), agentDir);
    assert.equal(readFileSync(join(agentDir, ".credentials.json"), "utf8"), '{"token":"second"}');
  });

  test("writer corrects identical bytes with the wrong mode without a backup", async () => {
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
    const result = await runWriter(files, agentDir);
    assert.equal(result.backedUp, 0);
    assert.equal(fileMode(join(agentDir, "settings.json")), 0o600);
  });

  test("a failed write leaves the live file intact", async () => {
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
      await assert.rejects(() => runWriter(files, agentDir));
    } finally {
      chmodSync(agentDir, 0o700);
    }
    assert.equal(readFileSync(join(agentDir, "settings.json"), "utf8"), '{"a":1}');
    assert.ok(!readdirSync(agentDir).some((n) => n.includes(".tmp")), "no partial temp file is left behind");
  });

  test("an existing backup slot stops the writer before any write", async () => {
    const { home, host, paths } = fakeHome("plan3d");
    const claudeDir = join(home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, "settings.json"), '{"a":2}');
    writeFileSync(join(claudeDir, "CLAUDE.md"), "new\n");
    const plan = planAgentImport(specByName("claude"), host, paths);
    const agentDir = join(paths.secrets, "claude");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "settings.json"), '{"a":1}');
    const backupDir = join(agentDir, ".aos-backup", "test");
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(join(backupDir, "settings.json"), "precious");
    const files = plan.config.flatMap((i) => i.files);
    await assert.rejects(() => runWriter(files, agentDir), /already exists/);
    assert.equal(readFileSync(join(agentDir, "settings.json"), "utf8"), '{"a":1}');
    assert.equal(existsSync(join(agentDir, "CLAUDE.md")), false);
    assert.equal(readFileSync(join(backupDir, "settings.json"), "utf8"), "precious");
  });

  test("a symlinked parent in the state tree cannot let the write leave the tree", async () => {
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
    await assert.rejects(() => runWriter(files, agentDir), /symlink/);
    assert.deepEqual(readdirSync(outside), []);
    assert.equal(existsSync(join(agentDir, "settings.json")), false);

    const outsideFile = join(base, "plan4-victim");
    writeFileSync(outsideFile, "victim");
    rmSync(join(agentDir, "skills"));
    symlinkSync(outsideFile, join(agentDir, "settings.json"));
    await assert.rejects(() => runWriter(files, agentDir), /symlink/);
    assert.equal(readFileSync(outsideFile, "utf8"), "victim");
    assert.equal(existsSync(join(agentDir, "skills", "s.md")), false);
  });

  test("re-import after a launch-style edit replaces it but preserves the replaced bytes in backup", async () => {
    const { home, host, paths } = fakeHome("plan5");
    const claudeDir = join(home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, "settings.json"), '{"theme":"x"}');
    const spec = specByName("claude");
    const agentDir = join(paths.secrets, "claude");
    mkdirSync(agentDir, { recursive: true });
    await runWriter(planAgentImport(spec, host, paths).config.flatMap((i) => i.files), agentDir, ".aos-backup/one");
    // Simulate a launch writing its autonomy defaults into the imported file.
    writeFileSync(join(agentDir, "settings.json"), '{"theme":"x","permissions":{"defaultMode":"bypassPermissions"}}');
    await runWriter(planAgentImport(spec, host, paths).config.flatMap((i) => i.files), agentDir, ".aos-backup/two");
    assert.equal(readFileSync(join(agentDir, "settings.json"), "utf8"), '{"theme":"x"}');
    assert.match(readFileSync(join(agentDir, ".aos-backup", "two", "settings.json"), "utf8"), /bypassPermissions/);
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

describe("writer manifest and docker cleanup", () => {
  test("the writer refuses unsafe manifest targets and modes before writing", async () => {
    const stateDir = join(base, "manifest-state");
    mkdirSync(stateDir, { recursive: true });
    const bad: unknown[] = [
      { backupDir: ".aos-backup/x", entries: [{ target: "../evil.txt", mode: 384, contentBase64: "aGk=" }] },
      { backupDir: ".aos-backup/x", entries: [{ target: "/abs.txt", mode: 384, contentBase64: "aGk=" }] },
      { backupDir: ".aos-backup/x", entries: [{ target: "ok.txt", mode: 420, contentBase64: "aGk=" }] },
      { backupDir: ".aos-backup/x", entries: [{ target: "ok.txt", mode: 384, contentBase64: "not base64!!" }] },
      { backupDir: "../outside", entries: [{ target: "ok.txt", mode: 384, contentBase64: "aGk=" }] },
    ];
    for (const manifest of bad) {
      const result = await runWriterRaw(JSON.stringify(manifest), stateDir);
      assert.notEqual(result.status, 0, JSON.stringify(manifest));
    }
    assert.deepEqual(readdirSync(stateDir), []);
    assert.equal(existsSync(join(base, "evil.txt")), false);
  });

  test("a large file round-trips through the manifest unchanged", async () => {
    const stateDir = join(base, "manifest-large");
    mkdirSync(stateDir, { recursive: true });
    const content = Buffer.alloc(5 * 1024 * 1024, 0x61);
    const manifest = JSON.stringify({ backupDir: ".aos-backup/x", entries: [{ target: "big.bin", mode: 384, contentBase64: content.toString("base64") }] });
    const result = await runWriterRaw(manifest, stateDir);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(readFileSync(join(stateDir, "big.bin")).equals(content));
    assert.equal(fileMode(join(stateDir, "big.bin")), 0o600);
  });

  test("stdin closing before the copy finishes aborts the writer with nothing written", async () => {
    const stateDir = join(base, "manifest-early-close");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "a.txt"), "original");
    const file: PlannedFile = { source: "/x", realSource: "/x", target: "a.txt", content: Buffer.from("changed"), executable: false };
    const manifest = buildWriterManifest([file], ".aos-backup/x");
    const { child, closed, output } = spawnWriter(stateDir);
    child.stdin.write(manifest);
    child.stdin.end();
    const status = await closed;
    assert.notEqual(status, 0, output().stderr);
    assert.match(output().stderr, /stdin closed before the copy finished/);
    assert.equal(readFileSync(join(stateDir, "a.txt"), "utf8"), "original");
    assert.deepEqual(readdirSync(stateDir), ["a.txt"], "no partial file, temp file, or backup is left behind");
  });

  test("stdin closing after the first file publishes leaves it complete and the next file untouched", async () => {
    const stateDir = join(base, "manifest-mid-batch-close");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "a.txt"), "original-a");
    writeFileSync(join(stateDir, "b.txt"), "original-b");
    const big = Buffer.alloc(8 * 1024 * 1024, 0x61);
    const files: PlannedFile[] = [
      { source: "/x", realSource: "/x", target: "a.txt", content: big, executable: false },
      { source: "/y", realSource: "/y", target: "b.txt", content: Buffer.from("changed-b"), executable: false },
    ];
    const manifest = buildWriterManifest(files, ".aos-backup/x");
    const { child, closed, output } = spawnWriter(stateDir);
    child.stdin.write(manifest);
    try {
      // Freeze the writer while its first 8MB file is in flight, close stdin, then resume:
      // EOF is pending when it reaches the between-files check, so b.txt is never touched.
      const backupDir = join(stateDir, ".aos-backup", "x");
      const tmpSeen = () => [stateDir, backupDir].some((dir) => existsSync(dir) && readdirSync(dir).some((n) => n.includes(".tmp")));
      const deadline = Date.now() + 10_000;
      while (!tmpSeen()) {
        if (Date.now() > deadline) throw new Error(`writer temp file never appeared: ${output().stderr}`);
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      child.kill("SIGSTOP");
      child.stdin.end();
      await new Promise((resolve) => setTimeout(resolve, 50));
      child.kill("SIGCONT");
    } catch (error) {
      child.kill("SIGKILL");
      throw error;
    }
    let hangTimer: NodeJS.Timeout | undefined;
    const hung = new Promise<never>((_, reject) => { hangTimer = setTimeout(() => reject(new Error("writer did not abort after stdin closed mid-batch")), 10_000); });
    const status = await Promise.race([closed, hung]).finally(() => clearTimeout(hangTimer));
    assert.notEqual(status, 0, output().stderr);
    assert.match(output().stderr, /stdin closed before the copy finished/);
    assert.ok(readFileSync(join(stateDir, "a.txt")).equals(big), "first file is published complete");
    assert.equal(readFileSync(join(stateDir, ".aos-backup", "x", "a.txt"), "utf8"), "original-a");
    assert.equal(readFileSync(join(stateDir, "b.txt"), "utf8"), "original-b", "second file is untouched");
    const leftovers = [join(stateDir, "a.txt"), join(stateDir, "b.txt")].flatMap((f) => readdirSync(dirname(f))).filter((n) => n.includes(".tmp"));
    assert.deepEqual(leftovers, [], "no temp files remain");
    assert.deepEqual(readdirSync(join(stateDir, ".aos-backup", "x")), ["a.txt"]);
  });

  test("the writer deadline stops a manifest that never completes", async () => {
    const stateDir = join(base, "manifest-deadline");
    mkdirSync(stateDir, { recursive: true });
    const { child, closed, output } = spawnWriter(stateDir, ["150"]);
    child.stdin.write('{"backupDir":".aos-backup/x","entries":[{"target":"a.txt"');
    const status = await Promise.race([
      closed,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("writer did not stop at its deadline")), 5_000)),
    ]);
    assert.notEqual(status, 0, output().stderr);
    assert.match(output().stderr, /timed out/);
    assert.deepEqual(readdirSync(stateDir), []);
    child.stdin.end();
  });

  test("isConfirmedGone requires a positive no-such-object answer", () => {
    assert.equal(isConfirmedGone(false, "Error response from daemon: No such object: abc"), true);
    assert.equal(isConfirmedGone(false, "failed to connect to the docker API"), false);
    assert.equal(isConfirmedGone(true, ""), false);
  });

  test("a failed writer is removed by name, and unconfirmed removal is reported", async () => {
    const { paths } = fakeHome("fakedocker");
    const agentDir = join(paths.secrets, "claude");
    mkdirSync(agentDir, { recursive: true });
    const fakeDir = mkdtempSync(join(base, "fakebin-"));
    const labels = imageLabels(["claude", "codex", "opencode", "pi"]);
    const uidGid = `${process.getuid!()}:${process.getgid!()}`;
    const fakeScript = [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      "let args = process.argv.slice(2);",
      'if (args[0] === "--context") args = args.slice(2);',
      "const mode = process.env.FAKE_DOCKER_MODE;",
      'if (args.includes("context")) process.exit(1);',
      'if (args[0] === "image") { console.log(JSON.stringify({ Id: "sha256:fake000", Config: { User: ' + JSON.stringify(uidGid) + ", Labels: " + JSON.stringify(labels) + " } })); process.exit(0); }",
      'if (args.includes("run")) { const chunks = []; process.stdin.on("data", (c) => { chunks.push(c); if (Buffer.concat(chunks).includes(10)) { fs.writeFileSync(process.env.FAKE_DOCKER_LOG, JSON.stringify(args)); process.stderr.write("aos-host-import-writer: boom\\n"); process.exit(1); } }); return; }',
      'if (args.includes("rm")) process.exit(0);',
      'if (args[0] === "inspect") { if (mode === "unknown") process.stderr.write("failed to connect to the docker API\\n"); else process.stderr.write("Error response from daemon: No such object\\n"); process.exit(1); }',
      "process.exit(0);",
    ].join("\n");
    const fakePath = join(fakeDir, "docker");
    writeFileSync(fakePath, fakeScript);
    chmodSync(fakePath, 0o755);
    const logPath = join(fakeDir, "run-args.json");
    const file: PlannedFile = { source: "/x", realSource: "/x", target: "a.txt", content: Buffer.from("SENTINELBYTES"), executable: false };
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = `${fakeDir}:${originalPath ?? ""}`;
      process.env.FAKE_DOCKER_LOG = logPath;
      const deps = hostImportDeps(paths, {});
      process.env.FAKE_DOCKER_MODE = "gone";
      await assert.rejects(() => deps.writeFiles([file], agentDir, ".aos-backup/x"), /boom/);
      const runArgs = JSON.parse(readFileSync(logPath, "utf8")) as string[];
      assert.ok(runArgs.some((a) => a.startsWith("aos-host-import-")), "writer container is named");
      assert.ok(!JSON.stringify(runArgs).includes("SENTINEL"), "payload bytes stay out of argv");
      assert.ok(!runArgs.some((a) => a === "-v"), "writer uses --mount binds, not -v");
      assert.ok(runArgs.includes("600000"), "the host timeout is passed to the writer as its deadline");
      process.env.FAKE_DOCKER_MODE = "unknown";
      await assert.rejects(() => deps.writeFiles([file], agentDir, ".aos-backup/x"), /could not be confirmed stopped/);
    } finally {
      process.env.PATH = originalPath;
      delete process.env.FAKE_DOCKER_MODE;
      delete process.env.FAKE_DOCKER_LOG;
    }
    assert.equal(existsSync(join(paths.root, "import-staging")), false);
  });

  // Starts a driver process whose fake-Docker writer blocks until signalled.
  async function startBlockedWriter(name: string, extraEnv: Record<string, string>) {
    const { paths } = fakeHome(name);
    mkdirSync(join(paths.root, "secrets"), { recursive: true });
    const fakeDir = mkdtempSync(join(base, `fakebin-${name}-`));
    const labels = imageLabels(["claude", "codex", "opencode", "pi"]);
    const uidGid = `${process.getuid!()}:${process.getgid!()}`;
    const fakeScript = [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      "let args = process.argv.slice(2);",
      'if (args[0] === "--context") args = args.slice(2);',
      'if (args.includes("context")) process.exit(1);',
      'if (args[0] === "image") { console.log(JSON.stringify({ Id: "sha256:fake000", Config: { User: ' + JSON.stringify(uidGid) + ", Labels: " + JSON.stringify(labels) + " } })); process.exit(0); }",
      'if (args.includes("run")) { fs.writeFileSync(process.env.FAKE_READY, "ready"); fs.writeFileSync(process.env.FAKE_LOG, JSON.stringify(args)); process.stdin.resume(); setInterval(() => {}, 1000); return; }',
      'if (args.includes("rm")) { if (process.env.FAKE_RM_SLEEP) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_RM_SLEEP)); fs.appendFileSync(process.env.FAKE_RM_LOG, JSON.stringify(args) + "\\n"); process.exit(process.env.FAKE_RM_FAIL ? 1 : 0); }',
      'if (args[0] === "inspect") { if (process.env.FAKE_INSPECT_UNKNOWN) { process.stderr.write("failed to connect to the docker API\\n"); } else { process.stderr.write("Error response from daemon: No such object\\n"); } process.exit(1); }',
      "process.exit(0);",
    ].join("\n");
    const fakePath = join(fakeDir, "docker");
    writeFileSync(fakePath, fakeScript);
    chmodSync(fakePath, 0o755);
    const readyPath = join(fakeDir, "ready");
    const logPath = join(fakeDir, "run-args.json");
    const rmLogPath = join(fakeDir, "rm.log");
    const driverPath = join(fakeDir, "driver.ts");
    writeFileSync(driverPath, [
      `import { hostImportDeps } from ${JSON.stringify(new URL("../src/hostImport.ts", import.meta.url).href)};`,
      `import { aosPaths } from ${JSON.stringify(new URL("../src/paths.ts", import.meta.url).href)};`,
      'import { mkdirSync } from "node:fs";',
      'import { join } from "node:path";',
      "const root = process.argv[2]!;",
      'mkdirSync(join(root, "secrets", "claude"), { recursive: true });',
      "const deps = hostImportDeps(aosPaths(root), {});",
      'const file = { source: "/x", realSource: "/x", target: "a.txt", content: Buffer.from("SENTINELBYTES"), executable: false };',
      'await deps.writeFiles([file], join(root, "secrets", "claude"), ".aos-backup/x");',
      'console.log("write-ok");',
    ].join("\n"));
    const child = spawn(process.execPath, [driverPath, paths.root], {
      env: { ...process.env, PATH: `${fakeDir}:${process.env.PATH ?? ""}`, FAKE_READY: readyPath, FAKE_LOG: logPath, FAKE_RM_LOG: rmLogPath, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let driverOutput = "";
    child.stdout.on("data", (chunk: Buffer) => { driverOutput += chunk; });
    child.stderr.on("data", (chunk: Buffer) => { driverOutput += chunk; });
    const closed = new Promise<{ code: number | null; signal: string | null }>((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));
    const deadline = Date.now() + 15_000;
    while (!existsSync(readyPath)) {
      if (child.exitCode !== null) throw new Error(`driver exited before its writer blocked: ${driverOutput}`);
      if (Date.now() > deadline) throw new Error(`fake docker writer never blocked: ${driverOutput}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return { child, closed, output: () => driverOutput, rmLogPath };
  }

  async function awaitDriverExit(h: Awaited<ReturnType<typeof startBlockedWriter>>): Promise<{ code: number | null }> {
    let hangTimer: NodeJS.Timeout | undefined;
    const hung = new Promise<never>((_, reject) => { hangTimer = setTimeout(() => reject(new Error(`driver hung: ${h.output()}`)), 15_000); });
    return await Promise.race([h.closed, hung]).finally(() => clearTimeout(hangTimer));
  }

  function assertWriterRemoved(h: Awaited<ReturnType<typeof startBlockedWriter>>): void {
    const removed = readFileSync(h.rmLogPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
    assert.ok(removed.some((args) => args.includes("rm") && args.some((arg) => arg.startsWith(`aos-host-import-${h.child.pid}-`))), JSON.stringify(removed));
  }

  function killIfRunning(h: Awaited<ReturnType<typeof startBlockedWriter>>): void {
    if (h.child.exitCode === null && h.child.signalCode === null) h.child.kill("SIGKILL");
  }

  test("SIGINT during a blocked writer removes it and exits 130 instead of hanging", async () => {
    const h = await startBlockedWriter("signalwriter", {});
    try {
      h.child.kill("SIGINT");
      const result = await awaitDriverExit(h);
      assert.equal(result.code, 130, h.output());
      assertWriterRemoved(h);
      assert.doesNotMatch(h.output(), /could not confirm/);
    } finally {
      killIfRunning(h);
    }
  });

  test("a second SIGINT during cancellation cleanup does not skip removal, and unconfirmed removal warns", async () => {
    const h = await startBlockedWriter("signalwriter2", { FAKE_RM_SLEEP: "1500", FAKE_RM_FAIL: "1", FAKE_INSPECT_UNKNOWN: "1" });
    try {
      h.child.kill("SIGINT");
      await new Promise((resolve) => setTimeout(resolve, 400));
      h.child.kill("SIGINT");
      const result = await awaitDriverExit(h);
      assert.equal(result.code, 130, h.output());
      assertWriterRemoved(h);
      assert.match(h.output(), /could not confirm the writer container aos-host-import-/);
      assert.ok(h.output().includes(`docker rm -f aos-host-import-${h.child.pid}-`), h.output());
    } finally {
      killIfRunning(h);
    }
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
      assertNoRunningSession: () => {},
      writeFiles: async (files, agentDir, backupDirRel) => {
        let written = 0;
        let backedUp = 0;
        for (const file of files) {
          const dest = join(agentDir, file.target);
          mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
          const content = file.deferred === true ? readFileSync(file.source) : file.content;
          if (existsSync(dest)) {
            const current = readFileSync(dest);
            if (current.equals(content)) continue;
            const backup = join(agentDir, backupDirRel, file.target);
            mkdirSync(dirname(backup), { recursive: true, mode: 0o700 });
            writeFileSync(backup, current);
            backedUp++;
          }
          writeFileSync(dest, content, { mode: file.executable ? 0o700 : 0o600 });
          written++;
        }
        return { written, backedUp };
      },
      pinAndRebuild: async (updates) => {
        rebuildBatches.push([...updates.entries()].map(([n, p]) => [n, p.version] as [string, string]).sort());
        return 7;
      },
      currentPins: () =>
        new Map<string, AgentPin>([
          ["claude", { version: "2.1.283" }],
          ["pi", { version: "0.87.1" }],
        ]),
      now: () => new Date(2026, 0, 2, 3, 4, 5),
      log: (line) => logs.push(line),
    };
    return { home, paths, questions, logs, rebuildBatches, options, agentDir: (n: string) => join(paths.secrets, n) };
  }

  test("all No copies nothing, creates no agent directory, and pins nothing", async () => {
    const ctx = setup("run-no", [false, false, false, false]);
    const status = await runHostImport(ctx.options);
    assert.equal(status, 0);
    assert.equal(existsSync(join(ctx.agentDir("claude"), "settings.json")), false);
    assert.equal(existsSync(ctx.agentDir("claude")), false);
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
    assert.equal(existsSync(join(ctx.paths.root, "import-staging")), false);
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
    assert.ok(ctx.questions[0]!.startsWith("Pin claude to 9.9.9"));
  });

  test("with no built image, copies are skipped with a hint and pins still rebuild", async () => {
    const ctx = setup("run-noimage", [true, true]);
    ctx.options = { ...ctx.options, imageBuilt: () => false };
    const status = await runHostImport(ctx.options);
    assert.equal(status, 7);
    assert.deepEqual(ctx.rebuildBatches, [
      [
        ["claude", "9.9.9"],
        ["pi", "8.8.8"],
      ],
    ]);
    assert.equal(existsSync(join(ctx.agentDir("claude"), "settings.json")), false);
    assert.equal(ctx.questions.length, 2);
    assert.ok(ctx.logs.some((l) => l.includes("image is not built yet")));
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
    ctx.options = { ...ctx.options, assertNoRunningSession: () => { throw new AosError("An aos session for this agent is still running"); } };
    await assert.rejects(() => runHostImport(ctx.options), /still running/);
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

  test("a root inside .git itself is refused (injected probe and real git)", async () => {
    const ctx = setup("run-gitdir", []);
    const probeTrue = (flag: string) => ({ status: 0, stdout: flag === "--is-inside-git-dir" ? "true\n" : "false\n", stderr: "", failedToStart: false });
    assert.throws(() => assertStateRootOutsideGitTree(ctx.paths, probeTrue), /inside a git project folder or its .git directory/);
    const { execFileSync } = await import("node:child_process");
    const project = join(base, "gitmeta");
    mkdirSync(project, { recursive: true });
    execFileSync("git", ["init", "--quiet", project]);
    const paths = aosPaths(join(project, ".git", "aosroot"));
    mkdirSync(join(paths.root, "secrets"), { recursive: true });
    await assert.rejects(() => runHostImport({ ...ctx.options, paths }), /inside a git project folder or its .git directory/);
  });

  test("an indeterminate git probe refuses fail-closed; a confirmed non-repository passes", async () => {
    const ctx = setup("run-gitprobe", []);
    assert.throws(
      () => assertStateRootOutsideGitTree(ctx.paths, () => ({ status: null, stdout: "", stderr: "", failedToStart: true })),
      /could not tell/,
    );
    assert.throws(
      () => assertStateRootOutsideGitTree(ctx.paths, () => ({ status: 128, stdout: "", stderr: "fatal: bad .git file", failedToStart: false })),
      /could not tell.*bad .git file/,
    );
    assert.doesNotThrow(() =>
      assertStateRootOutsideGitTree(ctx.paths, () => ({ status: 128, stdout: "", stderr: "fatal: not a git repository (or any of the parent directories): .git", failedToStart: false })),
    );
  });

  test("an AOS_ROOT inside a git work tree is refused", async () => {
    const ctx = setup("run-gittree", []);
    const { execFileSync } = await import("node:child_process");
    const project = join(base, "gitproj");
    mkdirSync(project, { recursive: true });
    execFileSync("git", ["init", "--quiet", project]);
    const paths = aosPaths(join(project, "aosroot"));
    mkdirSync(join(paths.root, "secrets"), { recursive: true });
    await assert.rejects(() => runHostImport({ ...ctx.options, paths }), /inside a git project folder/);
  });

  test("stat sanity for the fixture tree", () => {
    assert.equal(statSync(base).isDirectory(), true);
  });
});
