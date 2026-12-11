import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, beforeEach, describe, test } from "node:test";
import {
  agentExecArgv,
  attach,
  envFileText,
  execArgs,
  exitCodeOf,
  hardeningArgs,
  LIVENESS_FILE,
  MAX_ENV_LINE_BYTES,
  mountSpec,
  newLaunchId,
  PROXY_ENV_NAMES,
  runArgs,
  SESSION_ENV_FILE,
  SESSION_ENV_MOUNT,
  sessionEnv,
  type SessionContainer,
  watchdogScript,
  writeEnvFile,
} from "../src/container.ts";
import { AGENTS_LABEL as AGENTS_LBL, CONTEXT_HASH_LABEL as HASH_LBL, daemonHostKey, dockerSync, DOCKER_CONTEXT_DIR, imageInspection, leftoverContainers, hostIds, removeContainers, removeLaunchContainers, runningLaunchContainers, survivingWorktreeContainers } from "../src/docker.ts";
import { imageLabels } from "../src/image.ts";
import { LOGIN_LOADER_SCRIPT, loginAgent } from "../src/login.ts";
import { AGENT_NAMES, AGENT_SPECS, agentSpec, type AgentPin } from "../src/agents.ts";
import { runDoctor } from "../src/doctor.ts";
import { assertImageReady, buildAgentImage } from "../src/image.ts";
import { AGENT_PINS_FILE } from "../src/docker.ts";
import { readAgentPins, serializePins, writeAgentPins } from "../src/imageUpdate.ts";
import { aosPaths } from "../src/paths.ts";
import { projectKey, readRegistry } from "../src/registry.ts";
import { initCommittedRepo } from "./helpers.ts";

// A fake docker on PATH records every call, answers `ps` from FAKE_DOCKER_PS and ends `exec` with
// FAKE_DOCKER_EXEC_STATUS or FAKE_DOCKER_EXEC_SIGNAL, so the commands can be checked without a Docker daemon.
const base = realpathSync(mkdtempSync(join(tmpdir(), "aos-containers-")));
after(() => rmSync(base, { recursive: true, force: true }));

const binDir = join(base, "bin");
const callLog = join(base, "docker.log");
mkdirSync(binDir);
writeFileSync(
  join(binDir, "docker"),
  [
    "#!/usr/bin/env node",
    "const fs = require('fs');",
    "const cp = require('child_process');",
    "const path = require('path');",
    "const CALL_LOG = " + JSON.stringify(callLog) + ";",
    "const argv = process.argv.slice(2);",
    "if (argv[0] === 'context') { process.stdout.write((process.env.FAKE_DOCKER_CONTEXT_NAME || '') + '\\t' + (process.env.FAKE_DOCKER_CONTEXT_HOST || '')); process.exit(0); }",
    "fs.appendFileSync(CALL_LOG, argv.join(' ') + '\\n');",
    "if (process.env.FAKE_DOCKER_RECORD_ENV) fs.appendFileSync(CALL_LOG, 'env:' + (process.env.HTTP_PROXY || '') + '|' + (process.env.ANTHROPIC_API_KEY || '') + '\\n');",
    "if (argv[0] === '--context') argv.splice(0, 2);",
    "const cmd = argv[0];",
    "const stateDir = process.env.FAKE_DOCKER_STATE || (function () { const d = process.env.TMPDIR ? path.join(process.env.TMPDIR, 'aos-fake-docker-state') : ''; return d && fs.existsSync(d) ? d : ''; })();",
    "function loadImages() { try { return JSON.parse(fs.readFileSync(path.join(stateDir, 'images.json'), 'utf8')); } catch { return { tags: {}, byId: {} }; } }",
    "function saveImages(images) { fs.mkdirSync(stateDir, { recursive: true }); fs.writeFileSync(path.join(stateDir, 'images.json'), JSON.stringify(images)); }",
    "function entryFor(ref, store) { return store.tags[ref] || store.byId[ref]; }",
    "function strictMissing(ref, store) { return stateDir && fs.existsSync(path.join(stateDir, 'images.json')) && !entryFor(ref, store); }",
    "function legacyEntry() { let config = {}; try { config = JSON.parse(process.env.FAKE_DOCKER_IMAGE_CONFIG || '{}'); } catch {} return { id: process.env.FAKE_DOCKER_IMAGE_ID || 'sha256:fakeimageid', config: config }; }",
    "(async function () {",
    "if (cmd === 'exec') { if (process.env.FAKE_DOCKER_EXEC_SIGNAL) { const s = process.env.FAKE_DOCKER_EXEC_SIGNAL; process.kill(process.pid, s.startsWith('SIG') ? s : 'SIG' + s); } process.exit(Number(process.env.FAKE_DOCKER_EXEC_STATUS || 0)); }",
    "if (cmd === 'ps') { if (process.env.FAKE_DOCKER_HANG) { process.on('SIGTERM', function () {}); await new Promise(function (r) { setTimeout(r, 30000); }); } if (process.env.FAKE_DOCKER_PS_FAIL) { process.stderr.write('Error: daemon down\\n'); process.exit(1); } process.stdout.write(process.env.FAKE_DOCKER_PS || ''); process.exit(0); }",
    "if (cmd === 'rm') { let status = 0; for (const arg of argv.slice(1)) { if (arg.startsWith('-')) continue; if (process.env.FAKE_DOCKER_RM_FAIL && arg === process.env.FAKE_DOCKER_RM_FAIL) { process.stderr.write('Error: No such container: ' + arg + '\\n'); status = 1; } else process.stdout.write(arg + '\\n'); } process.exit(status); }",
    "if (cmd === 'version') { process.stdout.write('27.0.0'); process.exit(0); }",
    "if (cmd === 'image' && argv[1] === 'inspect') {",
    "  if (process.env.FAKE_DOCKER_INSPECT_FAIL) { process.stderr.write('Error: daemon unavailable\\n'); process.exit(1); }",
    "  const ref = argv[2]; const fmt = argv[argv.indexOf('--format') + 1] || '';",
    "  const images = stateDir ? loadImages() : { tags: {}, byId: {} };",
    "  if (fmt.indexOf('{{.Id}}') !== -1) { if (process.env.FAKE_DOCKER_IMAGE_GONE) process.exit(1); const e = entryFor(ref, images); if (e) { process.stdout.write(e.id); process.exit(0); } if (strictMissing(ref, images)) { process.stderr.write('Error: No such image: ' + ref + '\\n'); process.exit(1); } const legacy = legacyEntry(); if (ref === legacy.id || ref === 'aos-dev:local') { process.stdout.write(legacy.id); process.exit(0); } process.exit(1); }",
    "  if (strictMissing(ref, images)) { process.stderr.write('Error: No such image: ' + ref + '\\n'); process.exit(1); }",
    "  const entry = entryFor(ref, images) || legacyEntry();",
    "  if (fmt.indexOf('.Config') !== -1) { process.stdout.write(JSON.stringify(entry.config)); } else { process.stdout.write(JSON.stringify({ Id: entry.id, Config: entry.config })); }",
    "  process.exit(0);",
    "}",
    "if (cmd === 'image' && argv[1] === 'rm') { if (stateDir) { const images = loadImages(); delete images.tags[argv[2]]; saveImages(images); } process.exit(0); }",
    "if (cmd === 'tag') { const images = loadImages(); const e = entryFor(argv[1], images); if (!e) process.exit(1); images.tags[argv[2]] = e; saveImages(images); process.exit(0); }",
    "if (cmd === 'build') {",
    "  const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk); const dockerfile = Buffer.concat(chunks).toString('utf8');",
    "  const labels = {}; let tag = '';",
    "  for (let i = 1; i < argv.length; i++) { if (argv[i] === '--label') { const kv = argv[++i].split('='); labels[kv[0]] = kv.slice(1).join('='); } else if (argv[i] === '-t' || argv[i] === '--tag') { tag = argv[++i]; } else if (argv[i].startsWith('--label=')) { const kv = argv[i].slice(8).split('='); labels[kv[0]] = kv.slice(1).join('='); } else if (argv[i].startsWith('--tag=')) { tag = argv[i].slice(6); } }",
    "  if (stateDir) { fs.mkdirSync(stateDir, { recursive: true }); fs.writeFileSync(path.join(stateDir, 'last-dockerfile'), dockerfile); fs.writeFileSync(path.join(stateDir, 'build-started'), '1'); }",
    "  if (process.env.FAKE_DOCKER_BUILD_EXIT0_ON_SIGNAL || (stateDir && fs.existsSync(path.join(stateDir, 'exit0-on-signal')))) { const exit0 = function () { setTimeout(function () { process.exit(0); }, 50); }; process.on('SIGINT', exit0); process.on('SIGTERM', exit0); }",
    "  if (process.env.FAKE_DOCKER_BUILD_CHILD || (stateDir && fs.existsSync(path.join(stateDir, 'child')))) { const gc = cp.spawn('sleep', ['30']); if (stateDir) fs.writeFileSync(path.join(stateDir, 'grandchild.pid'), String(gc.pid)); }",
    "  let sleepMs = Number(process.env.FAKE_DOCKER_BUILD_SLEEP_MS || 0); if (!sleepMs && stateDir) { try { sleepMs = Number(fs.readFileSync(path.join(stateDir, 'sleep-ms'), 'utf8')); } catch {} } if (sleepMs > 0) await new Promise(function (r) { setTimeout(r, sleepMs); });",
    "  if (process.env.FAKE_DOCKER_BUILD_FAIL) process.exit(1);",
    "  if (stateDir) { let n = 0; try { n = Number(fs.readFileSync(path.join(stateDir, 'counter'), 'utf8')); } catch {} n++; fs.writeFileSync(path.join(stateDir, 'counter'), String(n)); const images = loadImages(); const entry = { id: 'sha256:fake' + n, config: { User: process.env.FAKE_DOCKER_IMAGE_USER || '', Labels: labels } }; images.tags[tag] = entry; images.byId[entry.id] = entry; saveImages(images); }",
    "  process.exit(0);",
    "}",
    "process.exit(0);",
    "})();",
    "",
  ].join("\n"),
);
chmodSync(join(binDir, "docker"), 0o755);
// Captured before the fake docker shadows PATH, for the Docker-backed smoke test below.
const realDocker = ((): string | undefined => {
  const result = spawnSync("which", ["docker"], { encoding: "utf8" });
  const path = result.stdout?.trim();
  return result.status === 0 && path ? path : undefined;
})();
process.env.PATH = `${binDir}:${process.env.PATH}`;

function calls(): string[] {
  return existsSync(callLog) ? readFileSync(callLog, "utf8").trim().split("\n") : [];
}

beforeEach(() => {
  rmSync(callLog, { force: true });
  delete process.env.FAKE_DOCKER_PS;
  delete process.env.FAKE_DOCKER_PS_FAIL;
  delete process.env.FAKE_DOCKER_HANG;
  delete process.env.FAKE_DOCKER_RECORD_ENV;
  delete process.env.FAKE_DOCKER_CONTEXT_NAME;
  delete process.env.FAKE_DOCKER_CONTEXT_HOST;
  delete process.env.DOCKER_CONTEXT;
  delete process.env.FAKE_DOCKER_IMAGE_CONFIG;
  delete process.env.FAKE_DOCKER_IMAGE_GONE;
  delete process.env.FAKE_DOCKER_IMAGE_ID;
  delete process.env.FAKE_DOCKER_RM_FAIL;
  delete process.env.FAKE_DOCKER_EXEC_STATUS;
  delete process.env.FAKE_DOCKER_EXEC_SIGNAL;
  delete process.env.FAKE_DOCKER_STATE;
  delete process.env.FAKE_DOCKER_BUILD_FAIL;
  delete process.env.FAKE_DOCKER_BUILD_SLEEP_MS;
  delete process.env.FAKE_DOCKER_IMAGE_USER;
  delete process.env.FAKE_DOCKER_INSPECT_FAIL;
});

describe("removeLaunchContainers", () => {
  test("force-removes exactly the containers labelled with the launch id", () => {
    process.env.FAKE_DOCKER_PS = "aaa111\nbbb222\n";
    assert.equal(removeLaunchContainers("0123456789ab"), undefined);
    assert.deepEqual(calls(), ["ps -aq --no-trunc --filter label=aos.launch=0123456789ab", "rm -f aaa111 bbb222"]);
  });

  test("removes nothing when the container is already gone", () => {
    process.env.FAKE_DOCKER_PS = "";
    assert.equal(removeLaunchContainers("0123456789ab"), undefined);
    assert.deepEqual(calls(), ["ps -aq --no-trunc --filter label=aos.launch=0123456789ab"]);
  });

  test("reports the launch when docker cannot list its containers", () => {
    process.env.FAKE_DOCKER_PS_FAIL = "1";
    assert.match(removeLaunchContainers("0123456789ab") ?? "", /Could not remove the container for launch 0123456789ab: docker ps failed \(Error: daemon down\)/);
  });

  test("reports the launch when docker cannot remove its container", () => {
    process.env.FAKE_DOCKER_PS = "aaa111\n";
    process.env.FAKE_DOCKER_RM_FAIL = "aaa111";
    assert.match(removeLaunchContainers("0123456789ab") ?? "", /Could not remove the container for launch 0123456789ab: docker rm failed/);
  });
});

describe("survivingWorktreeContainers", () => {
  test("lists running containers labelled with the worktree id", () => {
    const saved = process.env.DOCKER_HOST;
    process.env.DOCKER_HOST = "unix:///current.sock";
    try {
      process.env.FAKE_DOCKER_PS = "aos-claude-old\n";
      assert.deepEqual(survivingWorktreeContainers("wt-1", "DOCKER_HOST=unix:///current.sock"), ["aos-claude-old"]);
      assert.deepEqual(calls(), ["ps -a --filter label=aos.worktree=wt-1 --format {{.Names}}"]);
    } finally {
      if (saved === undefined) delete process.env.DOCKER_HOST;
      else process.env.DOCKER_HOST = saved;
    }
  });

  test("empty when none survive, undefined when Docker state is unknown", () => {
    const saved = process.env.DOCKER_HOST;
    process.env.DOCKER_HOST = "unix:///current.sock";
    try {
      process.env.FAKE_DOCKER_PS = "";
      assert.deepEqual(survivingWorktreeContainers("wt-1", "DOCKER_HOST=unix:///current.sock"), []);
      process.env.FAKE_DOCKER_PS_FAIL = "1";
      assert.equal(survivingWorktreeContainers("wt-1", "DOCKER_HOST=unix:///current.sock"), undefined);
    } finally {
      if (saved === undefined) delete process.env.DOCKER_HOST;
      else process.env.DOCKER_HOST = saved;
    }
  });

  test("a mismatched recorded endpoint is unknown and never queries, a matching one does", () => {
    const saved = process.env.DOCKER_HOST;
    process.env.DOCKER_HOST = "unix:///current.sock";
    try {
      assert.equal(survivingWorktreeContainers("wt-1", "DOCKER_HOST=unix:///other.sock"), undefined);
      assert.deepEqual(calls(), []);
      process.env.FAKE_DOCKER_PS = "aos-claude-old\n";
      assert.deepEqual(survivingWorktreeContainers("wt-1", "DOCKER_HOST=unix:///current.sock"), ["aos-claude-old"]);
      assert.deepEqual(calls(), ["ps -a --filter label=aos.worktree=wt-1 --format {{.Names}}"]);
    } finally {
      if (saved === undefined) delete process.env.DOCKER_HOST;
      else process.env.DOCKER_HOST = saved;
    }
  });

  test("pins the resolved context for every later docker call", async () => {
    process.env.DOCKER_CONTEXT = "pinned-selection";
    process.env.FAKE_DOCKER_CONTEXT_NAME = "desktop-linux";
    process.env.FAKE_DOCKER_CONTEXT_HOST = "unix:///sock";
    try {
      process.env.FAKE_DOCKER_PS = "aos-claude-old\n";
      assert.deepEqual(survivingWorktreeContainers("wt-1", "context desktop-linux (unix:///sock)"), ["aos-claude-old"]);
      assert.deepEqual(calls(), ["--context desktop-linux ps -a --filter label=aos.worktree=wt-1 --format {{.Names}}"]);
      assert.equal(survivingWorktreeContainers("wt-1", "context other (unix:///sock)"), undefined);
      await attach(["exec", "-i", "c", "true"]);
      assert.ok(calls().includes("--context desktop-linux exec -i c true"), calls().join("\n"));
    } finally {
      delete process.env.DOCKER_CONTEXT;
      delete process.env.FAKE_DOCKER_CONTEXT_NAME;
      delete process.env.FAKE_DOCKER_CONTEXT_HOST;
    }
  });

  test("a missing expected endpoint is unknown without querying", () => {
    assert.equal(survivingWorktreeContainers("wt-1", undefined), undefined);
    assert.deepEqual(calls(), []);
  });

  test("dockerSync kills a client that ignores SIGTERM at its timeout", () => {
    process.env.FAKE_DOCKER_HANG = "1";
    const start = Date.now();
    const result = dockerSync(["ps"], 300);
    assert.equal(result.ok, false);
    assert.ok(Date.now() - start < 5_000, `took ${Date.now() - start}ms`);
  });
});

describe("leftoverContainers", () => {
  test("lists stopped launch-labelled containers and old sandcastle ones of the aos image, once each", () => {
    process.env.FAKE_DOCKER_PS = "dead01\nexit02\n";
    assert.deepEqual(leftoverContainers("aos-dev:local"), ["dead01", "exit02"]);
    assert.deepEqual(calls(), [
      "ps -aq --no-trunc --filter label=aos.launch --filter status=exited --filter status=dead",
      "ps -aq --no-trunc --filter ancestor=aos-dev:local --filter name=^sandcastle- --filter status=exited --filter status=dead",
    ]);
  });

  test("removeContainers removes the listed ids without force and reports how many went", () => {
    assert.deepEqual(removeContainers(["dead01", "exit02"]), { removed: 2 });
    assert.deepEqual(calls(), ["rm dead01 exit02"]);
    assert.deepEqual(removeContainers([]), { removed: 0 });
  });

  test("removeContainers counts only the removals docker confirms and surfaces its error", () => {
    process.env.FAKE_DOCKER_RM_FAIL = "exit02";
    assert.deepEqual(removeContainers(["dead01", "exit02"]), { removed: 1, error: "Error: No such container: exit02" });
  });

  test("runningLaunchContainers lists running launch-labelled containers only", () => {
    process.env.FAKE_DOCKER_PS = "run01\nrun02\n";
    assert.deepEqual(runningLaunchContainers(), ["run01", "run02"]);
    assert.deepEqual(calls(), ["ps -aq --no-trunc --filter label=aos.launch --filter status=running"]);
  });
});

const SECRET = "sk-ant-secret-value";

const session: SessionContainer = {
  launchId: "0123456789ab",
  name: "aos-claude-0123456789ab",
  image: "aos-dev:local",
  ids: { uid: 501, gid: 20 },
  workdir: "/home/agent/projects/app-1a2b3c4d",
  mounts: [
    { hostPath: "/Users/me/app", sandboxPath: "/home/agent/projects/app-1a2b3c4d" },
    { hostPath: "/Users/me/app/.git", sandboxPath: "/home/agent/projects/app-1a2b3c4d/.git", readonly: true },
  ],
  tuning: { pidsLimit: 4096 },
};

/** The value following each occurrence of `flag`. */
const valuesOf = (args: readonly string[], flag: string): string[] =>
  args.flatMap((arg, index) => (arg === flag ? [args[index + 1] ?? ""] : []));

describe("runArgs", () => {
  test("starts a detached, self-removing, labelled container with every hardening flag", () => {
    const args = runArgs(session);
    assert.deepEqual(args.slice(0, 3), ["run", "-d", "--rm"]);
    assert.deepEqual(args.slice(args.indexOf("aos-dev:local")), ["aos-dev:local", "-c", watchdogScript()]);
    assert.deepEqual(valuesOf(args, "--entrypoint"), ["/bin/sh"]);
    assert.ok(args.includes("--init"));
    assert.deepEqual(valuesOf(args, "--name"), ["aos-claude-0123456789ab"]);
    assert.deepEqual(valuesOf(args, "--label"), ["aos.launch=0123456789ab"]);
    assert.deepEqual(valuesOf(args, "--cap-drop"), ["ALL"]);
    assert.deepEqual(valuesOf(args, "--cap-add"), []);
    assert.deepEqual(valuesOf(args, "--security-opt"), ["no-new-privileges"]);
    assert.deepEqual(valuesOf(args, "--pids-limit"), ["4096"]);
    assert.deepEqual(valuesOf(args, "--user"), ["501:20"]);
    assert.deepEqual(valuesOf(args, "--workdir"), ["/home/agent/projects/app-1a2b3c4d"]);
    assert.deepEqual(valuesOf(args, "--env"), [...PROXY_ENV_NAMES.map((name) => `${name}=`), "HOME=/home/agent"]);
    for (const flag of ["--privileged", "--cpus", "--memory", "--memory-swap", "--network", "-v", "--volume", "-e", "--env-file"]) {
      assert.equal(args.includes(flag), false, flag);
    }
  });

  test("the main process is a watchdog on the host heartbeat, selected as the entrypoint", () => {
    const script = watchdogScript();
    assert.match(script, new RegExp(`f=${LIVENESS_FILE.replaceAll("/", "\\/")}; last=; idle=0; while :; do`));
    assert.match(script, /stat -c %Y/);
    assert.deepEqual(valuesOf(runArgs(session), "--entrypoint"), ["/bin/sh"]);
  });

  // The watchdog command uses GNU stat, which stock macOS stat rejects; it runs inside Linux
  // containers in production, and the Docker smoke test exercises it there.
  const linuxOnly = { skip: process.platform === "linux" ? false : "needs GNU stat (Linux)" };

  test("watchdog survives heartbeat changes past the stale window and expires once they stop", linuxOnly, async () => {
    const dir = join(base, "watchdog");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "alive");
    writeFileSync(file, "");
    const child = spawn("sh", ["-c", watchdogScript(file, 3, 1)], { stdio: "ignore" });
    const running = (): boolean => child.exitCode === null && child.signalCode === null;
    const touch = (): void => {
      const now = new Date();
      utimesSync(file, now, now);
    };
    const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
    try {
      // Changes every ~0.7s keep resetting the idle count well past the 3s stale window.
      for (let i = 0; i < 5; i++) {
        await wait(700);
        touch();
      }
      await wait(700);
      assert.equal(running(), true);
      // No more changes: it must expire on its own within a few checks.
      for (let i = 0; i < 30 && running(); i++) await wait(200);
      assert.equal(running(), false);
    } finally {
      if (running()) child.kill();
    }
  });

  test("suppresses docker CLI proxy injection with explicit empty values", () => {
    const args = hardeningArgs(4096);
    assert.deepEqual(valuesOf(args, "--env"), PROXY_ENV_NAMES.map((name) => `${name}=`));
    for (const args2 of [args, runArgs(session)]) assert.equal(args2.some((arg) => arg.includes("proxy.invalid")), false);
  });

  test("stamps the worktree label when a worktree id is given", () => {
    assert.deepEqual(valuesOf(runArgs({ ...session, worktreeId: "wt-9" }), "--label"), ["aos.launch=0123456789ab", "aos.worktree=wt-9"]);
    assert.deepEqual(valuesOf(runArgs(session), "--label"), ["aos.launch=0123456789ab"]);
  });

  test("mounts each path once, read-only where asked", () => {
    assert.deepEqual(valuesOf(runArgs(session), "--mount"), [
      "type=bind,source=/Users/me/app,target=/home/agent/projects/app-1a2b3c4d",
      "type=bind,source=/Users/me/app/.git,target=/home/agent/projects/app-1a2b3c4d/.git,readonly",
    ]);
  });

  test("applies CPU, memory and network tuning", () => {
    const args = runArgs({ ...session, tuning: { pidsLimit: 512, cpus: 1.5, memory: "8g", network: ["a", "b"] } });
    assert.deepEqual(valuesOf(args, "--cpus"), ["1.5"]);
    assert.deepEqual(valuesOf(args, "--memory"), ["8g"]);
    assert.deepEqual(valuesOf(args, "--memory-swap"), ["8g"]);
    assert.deepEqual(valuesOf(args, "--network"), ["a", "b"]);
    assert.deepEqual(valuesOf(args, "--pids-limit"), ["512"]);
    assert.deepEqual(valuesOf(runArgs({ ...session, tuning: { pidsLimit: 4096, network: "solo" } }), "--network"), ["solo"]);
  });
});

  test(
    "watchdog does not exit at once when stat keeps failing, but expires by the stale bound",
    { skip: process.platform === "linux" ? false : "needs GNU stat (Linux)" },
    async () => {
    const dir = join(base, "watchdog-statfail");
    const fakeBin = join(dir, "bin");
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, "stat"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(fakeBin, "stat"), 0o755);
    const file = join(dir, "alive");
    writeFileSync(file, "");
    const child = spawn("sh", ["-c", watchdogScript(file, 2, 1)], { stdio: "ignore", env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` } });
    const running = (): boolean => child.exitCode === null && child.signalCode === null;
    const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
    try {
      await wait(1_500);
      assert.equal(running(), true);
      for (let i = 0; i < 30 && running(); i++) await wait(200);
      assert.equal(running(), false);
    } finally {
      if (running()) child.kill();
    }
  });

  test(
    "watchdog recovers when stat fails transiently, then expires by the stale bound",
    { skip: process.platform === "linux" ? false : "needs GNU stat (Linux)" },
    async () => {
      const dir = join(base, "watchdog-recover");
      const fakeBin = join(dir, "bin");
      mkdirSync(fakeBin, { recursive: true });
      const countFile = join(dir, "stat-count");
      writeFileSync(countFile, "0");
      writeFileSync(
        join(fakeBin, "stat"),
        `#!/bin/sh\nc=$(cat "$STAT_COUNT_FILE" 2>/dev/null || echo 0); c=$((c+1)); printf '%s' "$c" > "$STAT_COUNT_FILE"; if [ "$c" -le 2 ]; then exit 1; fi; exec /usr/bin/stat "$@"\n`,
      );
      chmodSync(join(fakeBin, "stat"), 0o755);
      const file = join(dir, "alive");
      writeFileSync(file, "");
      const child = spawn("sh", ["-c", watchdogScript(file, 2, 1)], { stdio: "ignore", env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, STAT_COUNT_FILE: countFile } });
      const running = (): boolean => child.exitCode === null && child.signalCode === null;
      const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
      try {
        await wait(2_500);
        assert.equal(running(), true);
        for (let i = 0; i < 40 && running(); i++) await wait(200);
        assert.equal(running(), false);
      } finally {
        if (running()) child.kill();
      }
    },
  );

describe("mountSpec", () => {
  test("quotes fields holding a comma or quote as one CSV field", () => {
    assert.equal(
      mountSpec({ hostPath: '/Users/me/a,b "c"', sandboxPath: "/home/agent/x" }),
      'type=bind,"source=/Users/me/a,b ""c""",target=/home/agent/x',
    );
  });

  test("refuses a path with a line break", () => {
    assert.throws(() => mountSpec({ hostPath: "/Users/me/a\nb", sandboxPath: "/x" }), /line break/);
  });
});

describe("session environment", () => {
  test("secrets reach the container only through the env file, never the docker arguments", () => {
    const file = join(base, "session.env");
    writeEnvFile(file, { TERM: "xterm-256color", ANTHROPIC_API_KEY: SECRET });
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(readFileSync(file, "utf8"), `TERM=xterm-256color\nANTHROPIC_API_KEY=${SECRET}\n`);
    const exec = execArgs(session.name, file, ["sh", "-c", "exec \"$@\"", "aos", "claude"], true);
    assert.deepEqual(exec.slice(0, 5), ["exec", "-it", "--env-file", file, session.name]);
    for (const args of [runArgs(session), exec]) assert.equal(args.some((arg) => arg.includes(SECRET)), false);
    assert.throws(() => writeEnvFile(file, {}), /EEXIST/);
  });

  test("attaches without a TTY when stdin is not a terminal", () => {
    assert.equal(execArgs("c", "/f", ["true"], false)[1], "-i");
  });

  test("keeps values literal and refuses what docker would misread", () => {
    assert.equal(envFileText({ A: " spaced # 'quoted' = " }), "A= spaced # 'quoted' = \n");
    for (const value of ["two\nlines", "cr\r", "nul\0"]) assert.throws(() => envFileText({ KEY: value }), /KEY contains a line break/);
    for (const name of ["", "1A", "A B", "A=B", "A-B"]) assert.throws(() => envFileText({ [name]: "x" }), /not a valid environment variable name/);
  });

  test("refuses a line over docker env-file scanner limit, by UTF-8 bytes including the newline", () => {
    // Payload plus its newline must fit the 64 KiB scanner buffer: 65535 payload bytes pass,
    // 65536 fail, multibyte characters counted by bytes.
    assert.equal(envFileText({ K: "a".repeat(MAX_ENV_LINE_BYTES - 3) }).length, MAX_ENV_LINE_BYTES);
    assert.throws(() => envFileText({ K: "a".repeat(MAX_ENV_LINE_BYTES - 2) }), /value of K is too large.*64 KiB/);
    assert.equal(envFileText({ K: "\u00e9".repeat((MAX_ENV_LINE_BYTES - 4) / 2) }).length, (MAX_ENV_LINE_BYTES - 4) / 2 + 3);
    assert.throws(() => envFileText({ K: "\u00e9".repeat((MAX_ENV_LINE_BYTES - 2) / 2) }), /value of K is too large/);
  });

  // Inert fixtures only: no real key names or values. These sources model a user who put HOME and
  // aos-owned Git/GitHub names in a secrets file or config; none may change the container's identity.
  const sources = {
    terminal: { TERM: "xterm-256color" },
    config: { CLAUDE_CONFIG_DIR: "/home/agent/.claude", HOME: "/tmp/from-config" },
    launch: { CLAUDE_CODE_SANDBOXED: "1" },
    secrets: {
      ANTHROPIC_API_KEY: "fixture-key",
      HOME: "/tmp/from-secrets",
      GIT_CONFIG_COUNT: "9",
      GIT_CONFIG_KEY_0: "core.fsmonitor",
      GIT_CONFIG_PARAMETERS: "'safe.directory=/evil'",
      AOS_GITHUB_SPOOL: "/tmp/from-secrets-spool",
    },
    locked: {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.directory",
      GIT_CONFIG_PARAMETERS: "",
      AOS_GITHUB_SPOOL: "/mnt/aos-github",
    },
  };

  test("does not let launch, config or secret values replace HOME or aos-owned locked values", () => {
    const env = sessionEnv(sources);
    assert.equal("HOME" in env, false);
    assert.deepEqual(valuesOf(runArgs(session), "--env").filter((v) => v.startsWith("HOME=")), ["HOME=/home/agent"]);
    assert.equal(env.GIT_CONFIG_COUNT, "1");
    assert.equal(env.GIT_CONFIG_KEY_0, "safe.directory");
    assert.equal(env.GIT_CONFIG_PARAMETERS, "");
    assert.equal(env.AOS_GITHUB_SPOOL, "/mnt/aos-github");
  });

  test("keeps normal credentials and unrelated environment", () => {
    const env = sessionEnv(sources);
    assert.equal(env.ANTHROPIC_API_KEY, "fixture-key");
    assert.equal(env.CLAUDE_CONFIG_DIR, "/home/agent/.claude");
    assert.equal(env.CLAUDE_CODE_SANDBOXED, "1");
    assert.equal(env.TERM, "xterm-256color");
  });
});

describe("agentExecArgv", () => {
  test("unlinks the env file before exec'ing the agent, ahead of fetch and setup", () => {
    assert.deepEqual(agentExecArgv("/home/agent/projects/app", "(git fetch -q host >/dev/null 2>&1 || true) && ", "claude", ["--resume"]), [
      "sh",
      "-c",
      `rm -f "$1" && shift && cd "$1" && shift && (git fetch -q host >/dev/null 2>&1 || true) && touch "${SESSION_ENV_MOUNT}/.started" && exec "$@"`,
      "aos",
      SESSION_ENV_FILE,
      "/home/agent/projects/app",
      "claude",
      "--resume",
    ]);
  });

  test("the wrapper really removes the file before the command body runs", () => {
    const dir = join(base, "exec-wrapper");
    mkdirSync(join(dir, "work"), { recursive: true });
    const envPath = join(dir, "session.env");
    writeFileSync(envPath, "KEY=secret\n");
    const marker = join(dir, "ran");
    const argv = agentExecArgv(join(dir, "work"), "", "sh", ["-c", `test ! -e ${envPath} && touch ${marker}`]).map((a) =>
      a === SESSION_ENV_FILE ? envPath : a.replaceAll(SESSION_ENV_MOUNT, dir),
    );
    const result = spawnSync("sh", argv.slice(1), { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(envPath), false);
    assert.equal(existsSync(join(dir, ".started")), true);
    assert.equal(existsSync(marker), true);
  });

  test("a failing setup prefix leaves no started marker, though the env file is removed", () => {
    const dir = join(base, "exec-wrapper-setupfail");
    mkdirSync(join(dir, "work"), { recursive: true });
    const envPath = join(dir, "session.env");
    writeFileSync(envPath, "KEY=secret\n");
    const argv = agentExecArgv(join(dir, "work"), "false && ", "sh", ["-c", "touch should-not-run"]).map((a) =>
      a === SESSION_ENV_FILE ? envPath : a.replaceAll(SESSION_ENV_MOUNT, dir),
    );
    const result = spawnSync("sh", argv.slice(1), { encoding: "utf8", cwd: dir });
    assert.notEqual(result.status, 0);
    assert.equal(existsSync(envPath), false);
    assert.equal(existsSync(join(dir, ".started")), false);
    assert.equal(existsSync(join(dir, "work", "should-not-run")), false);
  });
});

describe("exit codes", () => {
  test("maps a child's code, or the signal that ended it, as a shell does", () => {
    assert.equal(exitCodeOf(0, null), 0);
    assert.equal(exitCodeOf(3, null), 3);
    assert.equal(exitCodeOf(null, "SIGHUP"), 129);
    assert.equal(exitCodeOf(null, "SIGINT"), 130);
    assert.equal(exitCodeOf(null, "SIGTERM"), 143);
    assert.equal(exitCodeOf(null, null), 1);
  });

  test("attach returns the exit status of docker exec", async () => {
    process.env.FAKE_DOCKER_EXEC_STATUS = "7";
    assert.equal(await attach(["exec", "-i", "c", "true"]), 7);
    delete process.env.FAKE_DOCKER_EXEC_STATUS;
    process.env.FAKE_DOCKER_EXEC_SIGNAL = "TERM";
    assert.equal(await attach(["exec", "-i", "c", "true"]), 143);
  });
});

describe("cleanupOnExit", () => {
  const exitModule = new URL("../src/exit.ts", import.meta.url).href;

  // Registers the cleanup in a child process, then lets the child end the way the case names.
  const run = (marker: string, ending: string) =>
    spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { appendFileSync } from "node:fs";
         import { cleanupOnExit } from ${JSON.stringify(exitModule)};
         const release = cleanupOnExit(() => appendFileSync(${JSON.stringify(marker)}, "cleaned\\n"));
         ${ending}`,
      ],
      { encoding: "utf8", timeout: 20_000 },
    );

  const cleanedCount = (marker: string): number =>
    existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n").length : 0;

  for (const [signal, code] of [
    ["SIGHUP", 129],
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const) {
    test(`runs the cleanup once when ${signal} ends the process`, () => {
      const marker = join(base, `cleaned-${signal}`);
      const result = run(marker, `process.kill(process.pid, "${signal}"); setTimeout(() => {}, 10_000);`);
      assert.equal(result.status, code);
      assert.equal(cleanedCount(marker), 1);
    });
  }

  test("runs the cleanup when the process exits on its own with a failure", () => {
    const marker = join(base, "cleaned-exit");
    const result = run(marker, "process.exitCode = 3;");
    assert.equal(result.status, 3);
    assert.equal(cleanedCount(marker), 1);
  });

  for (const [ending, code] of [
    ['process.kill(process.pid, "SIGHUP"); setTimeout(() => {}, 10_000);', 129],
    ['process.kill(process.pid, "SIGINT"); setTimeout(() => {}, 10_000);', 130],
    ['process.kill(process.pid, "SIGTERM"); setTimeout(() => {}, 10_000);', 143],
    ["process.exitCode = 2;", 2],
  ] as const) {
    test(`force-removes the launch's container when the session ends with ${code}`, () => {
      const dockerModule = new URL("../src/docker.ts", import.meta.url).href;
      const result = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { cleanupOnExit } from ${JSON.stringify(exitModule)};
           import { removeLaunchContainers } from ${JSON.stringify(dockerModule)};
           cleanupOnExit(() => removeLaunchContainers("0123456789ab"));
           ${ending}`,
        ],
        { encoding: "utf8", timeout: 20_000, env: { ...process.env, FAKE_DOCKER_PS: "ccc333\n" } },
      );
      assert.equal(result.status, code);
      assert.deepEqual(calls(), ["ps -aq --no-trunc --filter label=aos.launch=0123456789ab", "rm -f ccc333"]);
    });
  }

  test("runs the cleanup once when released early, and not again at exit", () => {
    const marker = join(base, "cleaned-released");
    const result = run(marker, "release();");
    assert.equal(result.status, 0);
    assert.equal(cleanedCount(marker), 1);
  });
});

describe("heartbeat writer", () => {
  test("becomes ready, touches, and stops once its stdin closes (parent gone)", async () => {
    const dir = join(base, "heartbeat-writer");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "alive");
    writeFileSync(file, "");
    const module = fileURLToPath(new URL("../src/heartbeat.ts", import.meta.url));
    const child = spawn(process.execPath, [module, file, "200"], { stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    try {
      for (let i = 0; i < 50 && !output.includes("ready"); i++) await new Promise((r) => setTimeout(r, 100));
      assert.match(output, /ready/);
      const touchedAt = statSync(file).mtimeMs;
      assert.ok(Date.now() - touchedAt < 5_000, "heartbeat file was not touched");
      child.stdin?.end();
      await Promise.race([exited, new Promise((_, reject) => setTimeout(() => reject(new Error("writer did not exit after stdin closed")), 5_000))]);
      const stoppedAt = statSync(file).mtimeMs;
      await new Promise((r) => setTimeout(r, 700));
      assert.equal(statSync(file).mtimeMs, stoppedAt);
    } finally {
      if (child.exitCode === null) child.kill();
    }
  });
});

describe("real Docker exec process", () => {
  // The hermetic tests above assert flag strings; this one (where Docker is available) checks the process
  // that actually runs commands: host UID/GID, NoNewPrivs, empty CapBnd, no proxy credentials from the
  // Docker CLI config in the container's inspectable configuration, and automatic removal once the
  // heartbeat stops. It runs against a small pulled image and, when built here, the production
  // aos-dev:local image with its real entrypoint. Skips when Docker cannot run.
  async function runSmoke(image: string): Promise<void> {
    const dir = join(base, `docker-smoke-${newLaunchId()}`);
    mkdirSync(join(dir, "liveness"), { recursive: true });
    mkdirSync(join(dir, "work"), { recursive: true });
    mkdirSync(join(dir, "session-env"), { recursive: true });
    mkdirSync(join(dir, "config"), { recursive: true });
    writeFileSync(join(dir, "config", "config.json"), JSON.stringify({ proxies: { default: { httpProxy: "http://user:s3cr3t@proxy.invalid:8080", httpsProxy: "http://user:s3cr3t@proxy.invalid:8080" } } }));
    const savedConfig = process.env.DOCKER_CONFIG;
    const savedHost = process.env.DOCKER_HOST;
    process.env.DOCKER_CONFIG = join(dir, "config");
    if (!savedHost) {
      const socket = ["/var/run/docker.sock", join(homedir(), ".docker", "run", "docker.sock")].find((p) => existsSync(p));
      if (socket) process.env.DOCKER_HOST = `unix://${socket}`;
    }
    const ids = hostIds();
    const name = `aos-smoke-${newLaunchId()}`;
    const container: SessionContainer = {
      launchId: newLaunchId(),
      name,
      image,
      ids,
      workdir: "/work",
      mounts: [
        { hostPath: join(dir, "work"), sandboxPath: "/work" },
        { hostPath: join(dir, "liveness"), sandboxPath: "/mnt/aos-liveness", readonly: true },
        { hostPath: join(dir, "session-env"), sandboxPath: SESSION_ENV_MOUNT },
      ],
      tuning: { pidsLimit: 4096 },
    };
    let createdId: string | undefined;
    try {
      const heartbeatFile = join(dir, "liveness", "alive");
      writeFileSync(heartbeatFile, "");
      const run = spawnSync(realDocker as string, runArgs(container), { encoding: "utf8", timeout: 60_000 });
      assert.equal(run.status, 0, `docker run failed: ${run.stderr}`);
      createdId = run.stdout.trim();
      assert.ok(createdId, "docker run returned no container id");
      const envFile = join(dir, "session-env", "session.env");
      writeEnvFile(envFile, { AOS_SMOKE_EXPECTED: "delivered-123" });
      const exec = spawnSync(
        realDocker as string,
        execArgs(name, envFile, agentExecArgv("/work", "", "sh", [
          "-c",
          'echo uid=$(id -u) gid=$(id -g); grep -E "^(NoNewPrivs|CapBnd):" /proc/self/status; echo "smoke=$AOS_SMOKE_EXPECTED"; if [ ! -e /mnt/aos-session-env/session.env ]; then echo env-unlinked; fi; if touch /mnt/aos-liveness/alive 2>/dev/null; then echo heartbeat-writable; else echo heartbeat-readonly; fi',
        ]), false),
        { encoding: "utf8", timeout: 60_000 },
      );
      assert.equal(exec.status, 0, `docker exec failed: ${exec.stderr}`);
      assert.match(exec.stdout, new RegExp(`uid=${ids.uid} gid=${ids.gid}`));
      assert.match(exec.stdout, /NoNewPrivs:\s+1/);
      assert.match(exec.stdout, /CapBnd:\s+0000000000000000/);
      assert.match(exec.stdout, /smoke=delivered-123/);
      assert.match(exec.stdout, /env-unlinked/);
      assert.match(exec.stdout, /heartbeat-readonly/);
      assert.equal(exec.stdout.includes("heartbeat-writable"), false);
      assert.equal(existsSync(envFile), false);
      const inspect = spawnSync(realDocker as string, ["inspect", name, "--format", "{{json .Config.Env}}"], { encoding: "utf8" });
      assert.equal(inspect.status, 0, inspect.stderr);
      const env = JSON.parse(inspect.stdout) as string[];
      assert.equal(env.some((v) => v.includes("s3cr3t") || v.includes("proxy.invalid")), false, env.join(" "));
      assert.ok(env.includes("HTTP_PROXY="), env.join(" "));
      // The heartbeat file is never touched again: the watchdog must stop the container and --rm remove it.
      let removed: boolean = false;
      for (let i = 0; i < 25 && !removed; i++) {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        const ps: { status: number | null; stdout: string; stderr: string } = spawnSync(realDocker as string, ["ps", "-aq", "--filter", `id=${createdId}`], { encoding: "utf8" });
        assert.equal(ps.status, 0, ps.stderr);
        removed = ps.stdout.trim() === "";
      }
      assert.ok(removed, `container ${createdId} was not removed after heartbeat expiry`);
    } finally {
      if (createdId) spawnSync(realDocker as string, ["rm", "-f", createdId], { encoding: "utf8" });
      if (savedConfig === undefined) delete process.env.DOCKER_CONFIG;
      else process.env.DOCKER_CONFIG = savedConfig;
      if (savedHost === undefined) delete process.env.DOCKER_HOST;
      else process.env.DOCKER_HOST = savedHost;
    }
  }

  test(
    "exec runs hardened on a pulled image, with no CLI proxy credentials",
    { timeout: 600_000 },
    async (t) => {
      if (!realDocker) {
        t.skip("docker CLI not found");
        return;
      }
      if (spawnSync(realDocker, ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8" }).status !== 0) {
        t.skip("docker daemon not reachable");
        return;
      }
      if (spawnSync(realDocker, ["pull", "-q", "alpine:latest"], { encoding: "utf8", timeout: 180_000 }).status !== 0) {
        t.skip("could not pull the smoke-test image");
        return;
      }
      await runSmoke("alpine:latest");
    },
  );

  test(
    "exec runs hardened on the production image layout",
    { timeout: 600_000 },
    async (t) => {
      if (!realDocker) {
        t.skip("docker CLI not found");
        return;
      }
      if (spawnSync(realDocker, ["image", "inspect", "aos-dev:local"], { encoding: "utf8" }).status !== 0) {
        t.skip("aos-dev:local is not built on this host");
        return;
      }
      await runSmoke("aos-dev:local");
    },
  );
});

describe("login loader script", () => {
  test("loads values as data, unlinks the file, then execs", () => {
    const dir = join(base, "login-loader");
    mkdirSync(dir, { recursive: true });
    const envPath = join(dir, "session.env");
    writeFileSync(envPath, "HTTPS_PROXY=http://user:s3cr3t@proxy.invalid:8080\nSPACED=a b c\nEMPTY=\nNOEQUALS-LINE\n");
    const marker = join(dir, "marker");
    const result = spawnSync("sh", ["-c", LOGIN_LOADER_SCRIPT, "aos", envPath, "sh", "-c", `printf '%s|%s|%s' "$HTTPS_PROXY" "$SPACED" "$EMPTY" > "${marker}"`], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(marker, "utf8"), "http://user:s3cr3t@proxy.invalid:8080|a b c|");
    assert.equal(existsSync(envPath), false);
  });
});

describe("login proxy forwarding", () => {
  test("login proxy reaches the process only via the private env file, never keys or container config", () => {
    const paths = aosPaths(join(base, "login-root"));
    mkdirSync(paths.secrets, { recursive: true });
    writeFileSync(paths.secretsEnv, "[claude]\nHTTP_PROXY=http://proxy.example:8080\nANTHROPIC_API_KEY=login-secret-should-not-pass\n", { mode: 0o600 });
    process.env.FAKE_DOCKER_RECORD_ENV = "1";
    process.env.FAKE_DOCKER_IMAGE_CONFIG = JSON.stringify({
      User: `${hostIds().uid}:${hostIds().gid}`,
      Labels: imageLabels(["claude"]),
    });
    const spec = AGENT_SPECS.find((s) => s.name === "claude");
    assert.ok(spec);
    loginAgent(spec, [], paths, {});
    const log = readFileSync(callLog, "utf8");
    assert.equal(log.includes("proxy.example:8080"), false);
    assert.equal(log.includes("login-secret-should-not-pass"), false);
    assert.match(log, /--entrypoint \/bin\/sh/);
    assert.ok(log.includes("sha256:fakeimageid"), "login runs the validated image by ID, not the mutable tag");
    assert.match(log, /rm -f/);
    assert.equal(/--env HTTP_PROXY(\s|$)/.test(log), false);
    assert.match(log, /read -r line/);
  });

  test("invalid tuning fails before staging the proxy file", () => {
    const paths = aosPaths(join(base, "login-tuning-root"));
    mkdirSync(paths.secrets, { recursive: true });
    writeFileSync(paths.secretsEnv, "[claude]\nHTTP_PROXY=http://proxy.example:8080\n", { mode: 0o600 });
    process.env.FAKE_DOCKER_IMAGE_CONFIG = JSON.stringify({
      User: `${hostIds().uid}:${hostIds().gid}`,
      Labels: imageLabels(["claude"]),
    });
    const spec = AGENT_SPECS.find((s) => s.name === "claude");
    assert.ok(spec);
    assert.throws(() => loginAgent(spec, [], paths, { AOS_PIDS_LIMIT: "1" }), /at least 8/);
    assert.equal(existsSync(paths.run), false);
  });
});

describe("validated image identity", () => {
  test("assertImageReady returns the inspected image ID, and login refuses when that ID is gone", () => {
    const paths = aosPaths(join(base, "login-gone-root"));
    mkdirSync(paths.secrets, { recursive: true });
    writeFileSync(paths.secretsEnv, "ANTHROPIC_API_KEY=x\n", { mode: 0o600 });
    process.env.FAKE_DOCKER_IMAGE_CONFIG = JSON.stringify({
      User: `${hostIds().uid}:${hostIds().gid}`,
      Labels: imageLabels(["claude"]),
    });
    const spec = agentSpec("claude");
    assert.equal(assertImageReady(hostIds(), spec).id, "sha256:fakeimageid");
    process.env.FAKE_DOCKER_IMAGE_GONE = "1";
    assert.throws(() => loginAgent(spec, [], paths, {}), /no longer available/);
    assert.ok(!calls().some((line) => line.startsWith("run")), "no docker run started for a vanished image");
  });
});

describe("doctor agent rows", () => {
  const doctorRoot = (name: string, envText: string, settings?: string): { paths: ReturnType<typeof aosPaths>; lines: () => string[] } => {
    const paths = aosPaths(join(base, name));
    mkdirSync(paths.secrets, { recursive: true });
    chmodSync(paths.secrets, 0o700);
    writeFileSync(paths.secretsEnv, envText, { mode: 0o600 });
    if (settings !== undefined) {
      mkdirSync(join(paths.secrets, "agy", "antigravity-cli"), { recursive: true });
      writeFileSync(join(paths.secrets, "agy", "antigravity-cli", "settings.json"), settings);
    }
    process.env.FAKE_DOCKER_IMAGE_CONFIG = JSON.stringify({
      User: `${hostIds().uid}:${hostIds().gid}`,
      Labels: imageLabels([...AGENT_NAMES]),
    });
    const captured: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => captured.push(args.join(" "));
    try {
      runDoctor(paths);
    } finally {
      console.log = original;
    }
    return { paths, lines: () => captured };
  };

  const agyLine = (lines: string[]): string => lines.find((line) => /^\S\s+agy\s/.test(line)) ?? "";

  test("agy with only GEMINI_API_KEY (no provider setting) is not ready", () => {
    const { lines } = doctorRoot("doctor-agy-keyonly", "GEMINI_API_KEY=gk\n");
    assert.match(agyLine(lines()), /!\s+agy/);
    assert.match(agyLine(lines()), /modelProvider/);
  });

  test("agy with only a base URL is not ready", () => {
    const { lines } = doctorRoot("doctor-agy-baseonly", "GOOGLE_GEMINI_BASE_URL=https://example.invalid\n");
    assert.match(agyLine(lines()), /!\s+agy/);
  });

  test("agy with the key and modelProvider gemini is ready, and doctor completes every row", () => {
    const { lines } = doctorRoot("doctor-agy-ready", "GEMINI_API_KEY=gk\n", JSON.stringify({ modelProvider: "gemini" }));
    assert.match(agyLine(lines()), /✓\s+agy/);
    assert.ok(lines().some((line) => line.includes("image") && line.includes("agents claude")), "image row lists agents");
    assert.ok(lines().some((line) => line.includes("command-code")), "later agent rows still printed");
  });
});

describe("image transactions", () => {
  const copyDockerDir = (name: string): string => {
    const dir = join(base, name);
    cpSync(DOCKER_CONTEXT_DIR, dir, { recursive: true });
    return dir;
  };
  const fakeState = (name: string): string => {
    const dir = join(base, name);
    mkdirSync(dir, { recursive: true });
    process.env.FAKE_DOCKER_STATE = dir;
    process.env.FAKE_DOCKER_IMAGE_USER = `${hostIds().uid}:${hostIds().gid}`;
    return dir;
  };
  const waitFor = async (path: string): Promise<void> => {
    for (let i = 0; i < 200 && !existsSync(path); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(existsSync(path), `timed out waiting for ${path}`);
  };

  test("update builds the new pins and publishes an image + lock that launch accepts", async () => {
    const state = fakeState("txn-state");
    const dockerDir = copyDockerDir("txn-docker");
    const oldVersion = readAgentPins(dockerDir).get("claude")!.version;
    assert.equal(await buildAgentImage(hostIds(), "default", [], { dockerDir }), 0);
    const seedId = imageInspection()!.id;
    assert.ok(readFileSync(join(state, "last-dockerfile"), "utf8").includes(`@anthropic-ai/claude-code@${oldVersion}`));

    const updates = new Map<string, AgentPin>([["claude", { version: "9.9.9" }]]);
    assert.equal(await buildAgentImage(hostIds(), undefined, [], { dockerDir, pinUpdates: updates }), 0);

    const built = readFileSync(join(state, "last-dockerfile"), "utf8");
    assert.ok(built.includes("@anthropic-ai/claude-code@9.9.9"), "candidate built from the new pins");
    assert.ok(!built.includes(`@anthropic-ai/claude-code@${oldVersion}`));
    assert.equal(readAgentPins(dockerDir).get("claude")!.version, "9.9.9");
    const ready = assertImageReady(hostIds(), agentSpec("claude"), dockerDir);
    assert.equal(ready.id, imageInspection()!.id);
    assert.notEqual(ready.id, seedId);
    assert.equal(existsSync(join(dockerDir, ".agents.lock.aos-journal")), false);
  });

  test("a failed build publishes neither the new pins nor a new image", async () => {
    const state = fakeState("txn-fail-state");
    const dockerDir = copyDockerDir("txn-fail-docker");
    assert.equal(await buildAgentImage(hostIds(), "default", [], { dockerDir }), 0);
    const seedId = imageInspection()!.id;
    const updates = new Map<string, AgentPin>([["claude", { version: "9.9.9" }]]);
    process.env.FAKE_DOCKER_BUILD_FAIL = "1";
    assert.equal(await buildAgentImage(hostIds(), undefined, [], { dockerDir, pinUpdates: updates }), 1);
    delete process.env.FAKE_DOCKER_BUILD_FAIL;
    assert.notEqual(readAgentPins(dockerDir).get("claude")!.version, "9.9.9");
    assert.equal(assertImageReady(hostIds(), agentSpec("claude"), dockerDir).id, seedId);
    assert.equal(existsSync(join(dockerDir, ".agents.lock.aos-journal")), false);
    assert.ok(state);
  });

  test("a lock file edited during the build is kept and nothing is published", async () => {
    const state = fakeState("txn-edit-state");
    const dockerDir = copyDockerDir("txn-edit-docker");
    assert.equal(await buildAgentImage(hostIds(), "default", [], { dockerDir }), 0);
    const seedId = imageInspection()!.id;
    rmSync(join(state, "build-started"), { force: true });
    process.env.FAKE_DOCKER_BUILD_SLEEP_MS = "1500";
    const updates = new Map<string, AgentPin>([["claude", { version: "9.9.9" }]]);
    const pending = buildAgentImage(hostIds(), undefined, [], { dockerDir, pinUpdates: updates });
    await waitFor(join(state, "build-started"));
    const edited = JSON.stringify({ claude: { version: "8.8.8" } }, null, 2) + "\n";
    writeFileSync(join(dockerDir, AGENT_PINS_FILE), edited);
    await assert.rejects(pending, /changed during the build, so the new image was not published/);
    delete process.env.FAKE_DOCKER_BUILD_SLEEP_MS;
    assert.equal(readFileSync(join(dockerDir, AGENT_PINS_FILE), "utf8"), edited);
    assert.equal(imageInspection()!.id, seedId);
  });

  test("a bad pin update is refused before any build starts", async () => {
    const state = fakeState("txn-refuse-state");
    const dockerDir = copyDockerDir("txn-refuse-docker");
    const before = readFileSync(join(dockerDir, AGENT_PINS_FILE), "utf8");
    await assert.rejects(
      buildAgentImage(hostIds(), undefined, [], { dockerDir, pinUpdates: new Map([["claude", { version: "1.0.0 && x" }]]) }),
      /Refusing to pin claude/,
    );
    assert.equal(readFileSync(join(dockerDir, AGENT_PINS_FILE), "utf8"), before);
    assert.equal(existsSync(join(state, "last-dockerfile")), false);
  });

  test("a queued plain rebuild keeps the agents a concurrent build just added", async () => {
    const state = fakeState("txn-queue-state");
    const dockerDir = copyDockerDir("txn-queue-docker");
    process.env.FAKE_DOCKER_BUILD_SLEEP_MS = "1500";
    const imageUrl = new URL("../src/image.ts", import.meta.url).href;
    const dockerUrl = new URL("../src/docker.ts", import.meta.url).href;
    const script = [
      `import { buildAgentImage } from ${JSON.stringify(imageUrl)};`,
      `import { hostIds } from ${JSON.stringify(dockerUrl)};`,
      `await buildAgentImage(hostIds(), "default,agy", [], { dockerDir: process.env.AOS_TEST_DOCKER_DIR });`,
    ].join("\n");
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, AOS_TEST_DOCKER_DIR: dockerDir },
      stdio: "ignore",
    });
    const childExit = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    await waitFor(join(state, "build-started"));
    // Blocks on the image lock until the child publishes its agy image, then resolves its own
    // agent list from that image (taken inside the lock), so agy is retained.
    assert.equal(await buildAgentImage(hostIds(), undefined, [], { dockerDir }), 0);
    delete process.env.FAKE_DOCKER_BUILD_SLEEP_MS;
    assert.equal(await childExit, 0);
    assert.ok(readFileSync(join(state, "last-dockerfile"), "utf8").includes("FROM base AS agent-agy"));
    assert.ok(assertImageReady(hostIds(), agentSpec("agy"), dockerDir).id);
  });

  test("recovery rolls a retagged-but-unpublished update back, preserving the journal on inspect failure", async () => {
    const state = fakeState("recover-state");
    const dockerDir = copyDockerDir("recover-docker");
    assert.equal(await buildAgentImage(hostIds(), "default", [], { dockerDir }), 0);
    const seedId = imageInspection()!.id;
    const oldVersion = readAgentPins(dockerDir).get("claude")!.version;

    // Build the candidate content on a copy whose lock already has the new pin, then simulate
    // the crash window: candidate retagged as current, pins not yet published, journal verified.
    const candidateDocker = copyDockerDir("recover-candidate-docker");
    const candPins = new Map(readAgentPins(candidateDocker));
    candPins.set("claude", { version: "9.9.9" });
    writeAgentPins(candPins, candidateDocker);
    assert.equal(await buildAgentImage(hostIds(), "default", [], { dockerDir: candidateDocker }), 0);
    const candidateId = imageInspection()!.id;
    assert.notEqual(candidateId, seedId);
    assert.ok(dockerSync(["tag", candidateId, "aos-dev:candidate-manual"]).ok);
    const candidateLabels = imageInspection()!.config.Labels!;
    const journal = {
      previous: readFileSync(join(dockerDir, AGENT_PINS_FILE), "utf8"),
      next: serializePins(candPins),
      previousId: seedId,
      candidateTag: "aos-dev:candidate-manual",
      daemonHost: daemonHostKey(),
      hash: candidateLabels[HASH_LBL],
      agents: candidateLabels[AGENTS_LBL],
      phase: "verified",
      candidateId,
    };
    const journalPath = join(dockerDir, ".agents.lock.aos-journal");
    writeFileSync(journalPath, JSON.stringify(journal));

    const captured: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => captured.push(args.join(" "));
    try {
      // Transient inspect failure: journal preserved, tag untouched.
      process.env.FAKE_DOCKER_INSPECT_FAIL = "1";
      process.env.FAKE_DOCKER_BUILD_FAIL = "1";
      assert.equal(await buildAgentImage(hostIds(), undefined, [], { dockerDir }), 1);
      assert.ok(existsSync(journalPath), "journal preserved on ambiguous inspect failure");
      delete process.env.FAKE_DOCKER_INSPECT_FAIL;
      captured.length = 0;
      // Recovery on the original daemon rolls the tag back to the seed image; the build then fails.
      assert.equal(await buildAgentImage(hostIds(), undefined, [], { dockerDir }), 1);
    } finally {
      console.error = originalError;
      delete process.env.FAKE_DOCKER_INSPECT_FAIL;
      delete process.env.FAKE_DOCKER_BUILD_FAIL;
    }
    assert.ok(captured.some((line) => line.includes("rolled back")), captured.join(" | "));
    assert.equal(imageInspection()!.id, seedId);
    assert.equal(readAgentPins(dockerDir).get("claude")!.version, oldVersion);
    assert.equal(existsSync(journalPath), false);
    assert.ok(state);
  });

  test("recovery leaves another daemon's journal untouched", async () => {
    fakeState("recover-other-state");
    const dockerDir = copyDockerDir("recover-other-docker");
    assert.equal(await buildAgentImage(hostIds(), "default", [], { dockerDir }), 0);
    const seedId = imageInspection()!.id;
    const journalPath = join(dockerDir, ".agents.lock.aos-journal");
    const lockText = readFileSync(join(dockerDir, AGENT_PINS_FILE), "utf8");
    const journal = {
      previous: lockText,
      next: lockText.replace("2.1.283", "9.9.9"),
      previousId: seedId,
      candidateTag: "aos-dev:candidate-manual",
      daemonHost: "unix:///somewhere-else.sock",
      hash: "deadbeef",
      agents: "claude",
      phase: "verified",
      candidateId: "sha256:fakemissing",
    };
    writeFileSync(journalPath, JSON.stringify(journal));
    process.env.FAKE_DOCKER_BUILD_FAIL = "1";
    const captured: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => captured.push(args.join(" "));
    try {
      assert.equal(await buildAgentImage(hostIds(), undefined, [], { dockerDir }), 1);
    } finally {
      console.error = originalError;
      delete process.env.FAKE_DOCKER_BUILD_FAIL;
    }
    assert.ok(existsSync(journalPath), "other daemon's journal preserved");
    assert.ok(captured.some((line) => line.includes("another Docker daemon")), captured.join(" | "));
    assert.equal(imageInspection()!.id, seedId);
  });

  test("CLI cancellation kills the build process group and never publishes, even if the child exits 0", async () => {
    const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    // Grandchild: the fake build spawns a `sleep` in its process group; a PID-targeted SIGTERM to
    // the CLI must take the whole group down, not just the fake docker process.
    {
      const caseTmp = join(base, "txn-group-child");
      const state = join(caseTmp, "aos-fake-docker-state");
      mkdirSync(state, { recursive: true });
      writeFileSync(join(state, "sleep-ms"), "30000");
      writeFileSync(join(state, "child"), "1");
      const child = spawn(process.execPath, [cliPath, "image", "build"], {
        env: { ...process.env, TMPDIR: caseTmp, AOS_ROOT: join(base, "txn-group-root-child") },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
        child.on("close", (code, sig) => resolve({ code, signal: sig })),
      );
      await waitFor(join(state, "grandchild.pid"));
      const grandchildPid = Number(readFileSync(join(state, "grandchild.pid"), "utf8"));
      child.kill("SIGTERM");
      let rejectTimer: NodeJS.Timeout | undefined;
      let result: { code: number | null; signal: NodeJS.Signals | null };
      try {
        result = await Promise.race([
          exited,
          new Promise<never>((_, reject) => {
            rejectTimer = setTimeout(() => reject(new Error("CLI did not exit after SIGTERM")), 15_000);
          }),
        ]);
      } finally {
        clearTimeout(rejectTimer);
      }
      assert.equal(result.code, 143);
      for (let i = 0; i < 40; i++) {
        try {
          process.kill(grandchildPid, 0);
        } catch {
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.throws(() => process.kill(grandchildPid, 0), "build grandchild was killed with its group");
    }
    // Exit-0-on-signal: the build child exits 0 after the signal; aos must still report the
    // cancellation and publish nothing.
    {
      const caseTmp = join(base, "txn-group-exit0");
      const state = join(caseTmp, "aos-fake-docker-state");
      mkdirSync(state, { recursive: true });
      writeFileSync(join(state, "sleep-ms"), "30000");
      writeFileSync(join(state, "exit0-on-signal"), "1");
      const child = spawn(process.execPath, [cliPath, "image", "build"], {
        env: { ...process.env, TMPDIR: caseTmp, AOS_ROOT: join(base, "txn-group-root-exit0") },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
        child.on("close", (code, sig) => resolve({ code, signal: sig })),
      );
      await waitFor(join(state, "build-started"));
      child.kill("SIGTERM");
      let rejectTimer: NodeJS.Timeout | undefined;
      let result: { code: number | null; signal: NodeJS.Signals | null };
      try {
        result = await Promise.race([
          exited,
          new Promise<never>((_, reject) => {
            rejectTimer = setTimeout(() => reject(new Error("CLI did not exit after SIGTERM")), 15_000);
          }),
        ]);
      } finally {
        clearTimeout(rejectTimer);
      }
      assert.equal(result.code, 143);
      const imagesPath = join(state, "images.json");
      const tags = existsSync(imagesPath) ? (JSON.parse(readFileSync(imagesPath, "utf8")) as { tags: Record<string, unknown> }).tags : {};
      assert.equal(tags["aos-dev:local"], undefined, "nothing published after cancellation");
    }
  });

  test("SIGINT and SIGTERM to the CLI stop its build child and exit 128+signal", async () => {
    const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    const before = readAgentPins(DOCKER_CONTEXT_DIR).get("claude")!.version;
    for (const [signal, expected] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
      // The CLI scrubs its host env, so the fake docker finds its state (and build sleep) via TMPDIR.
      const caseTmp = join(base, `txn-cli-tmp-${signal}`);
      const state = join(caseTmp, "aos-fake-docker-state");
      mkdirSync(state, { recursive: true });
      writeFileSync(join(state, "sleep-ms"), "30000");
      const child = spawn(process.execPath, [cliPath, "image", "build"], {
        env: { ...process.env, TMPDIR: caseTmp, AOS_ROOT: join(base, `txn-cli-root-${signal}`) },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout?.on("data", (d) => (output += d));
      child.stderr?.on("data", (d) => (output += d));
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
        child.on("close", (code, sig) => resolve({ code, signal: sig })),
      );
      await waitFor(join(state, "build-started"));
      child.kill(signal);
      let rejectTimer: NodeJS.Timeout | undefined;
      let result: { code: number | null; signal: NodeJS.Signals | null };
      try {
        result = await Promise.race([
          exited,
          new Promise<never>((_, reject) => {
            rejectTimer = setTimeout(() => reject(new Error(`CLI did not exit after ${signal}: ${output}`)), 15_000);
          }),
        ]);
      } finally {
        clearTimeout(rejectTimer);
      }
      assert.equal(result.code, expected, `${signal}: ${output}`);
      assert.equal(result.signal, null);
      assert.equal(readAgentPins(DOCKER_CONTEXT_DIR).get("claude")!.version, before);
    }
  });
});

describe("launch tuning validation", () => {
  test("invalid tuning fails before any worktree lease: registry and branches unchanged", async () => {
    const treehouseLog = join(base, "launch-treehouse.log");
    const fakeTreehouse = join(base, "launch-fake-treehouse");
    writeFileSync(fakeTreehouse, `#!/bin/sh\necho "$@" >> "${treehouseLog}"\nprintf '{"path":"%s","lease_id":"x"}\\n' "${join(base, "nowhere")}"\n`);
    chmodSync(fakeTreehouse, 0o755);
    process.env.AOS_TREEHOUSE_CMD = fakeTreehouse;
    const { launchAgent } = await import("../src/launch.ts");
    const repo = initCommittedRepo(join(base, "launch-tuning-repo"));
    const paths = aosPaths(join(base, "launch-tuning-root"));
    mkdirSync(paths.secrets, { recursive: true });
    const spec = AGENT_SPECS.find((s) => s.name === "claude");
    assert.ok(spec);
    await assert.rejects(launchAgent(spec, [], { paths, cwd: repo, hostEnv: { AOS_MEMORY: "bogus" } }), /AOS_MEMORY/);
    assert.equal(existsSync(treehouseLog), false);
    assert.deepEqual(readRegistry(paths, projectKey(repo)), []);
    assert.equal(spawnSync("git", ["-C", repo, "branch", "--list", "aos/*"], { encoding: "utf8" }).stdout.trim(), "");
  });

  test("splitLines carries partial lines across chunks", async () => {
    const { splitLines } = await import("../src/launch.ts");
    assert.deepEqual(splitLines("", "rea"), { lines: [], rest: "rea" });
    assert.deepEqual(splitLines("rea", "dy\nhea"), { lines: ["ready"], rest: "hea" });
    assert.deepEqual(splitLines("hea", "rtbeat touch failed: x\nready\n"), { lines: ["heartbeat touch failed: x", "ready"], rest: "" });
  });
});
