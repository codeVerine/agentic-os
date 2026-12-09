import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { attach, envFileText, execArgs, exitCodeOf, mountSpec, runArgs, sessionEnv, type SessionContainer, writeEnvFile } from "../src/container.ts";
import { leftoverContainers, removeContainers, removeLaunchContainers } from "../src/docker.ts";

// A fake docker on PATH records every call, answers `ps` from FAKE_DOCKER_PS and ends `exec` with
// FAKE_DOCKER_EXEC_STATUS or FAKE_DOCKER_EXEC_SIGNAL, so the commands can be checked without a Docker daemon.
const base = realpathSync(mkdtempSync(join(tmpdir(), "aos-containers-")));
after(() => rmSync(base, { recursive: true, force: true }));

const binDir = join(base, "bin");
const callLog = join(base, "docker.log");
mkdirSync(binDir);
writeFileSync(
  join(binDir, "docker"),
  `#!/bin/sh
echo "$@" >> "${callLog}"
case "$1" in
  exec) if [ -n "$FAKE_DOCKER_EXEC_SIGNAL" ]; then kill -s "$FAKE_DOCKER_EXEC_SIGNAL" $$; fi
    exit "\${FAKE_DOCKER_EXEC_STATUS:-0}" ;;
  ps) printf '%s' "$FAKE_DOCKER_PS" ;;
  rm) shift; status=0
    for arg in "$@"; do
      case "$arg" in
        -*) ;;
        "$FAKE_DOCKER_RM_FAIL") echo "Error: No such container: $arg" >&2; status=1 ;;
        *) echo "$arg" ;;
      esac
    done
    exit $status ;;
esac
`,
);
chmodSync(join(binDir, "docker"), 0o755);
process.env.PATH = `${binDir}:${process.env.PATH}`;

function calls(): string[] {
  return existsSync(callLog) ? readFileSync(callLog, "utf8").trim().split("\n") : [];
}

beforeEach(() => {
  rmSync(callLog, { force: true });
  delete process.env.FAKE_DOCKER_PS;
  delete process.env.FAKE_DOCKER_RM_FAIL;
  delete process.env.FAKE_DOCKER_EXEC_STATUS;
  delete process.env.FAKE_DOCKER_EXEC_SIGNAL;
});

describe("removeLaunchContainers", () => {
  test("force-removes exactly the containers labelled with the launch id", () => {
    process.env.FAKE_DOCKER_PS = "aaa111\nbbb222\n";
    removeLaunchContainers("0123456789ab");
    assert.deepEqual(calls(), ["ps -aq --no-trunc --filter label=aos.launch=0123456789ab", "rm -f aaa111 bbb222"]);
  });

  test("removes nothing when the container is already gone", () => {
    process.env.FAKE_DOCKER_PS = "";
    removeLaunchContainers("0123456789ab");
    assert.deepEqual(calls(), ["ps -aq --no-trunc --filter label=aos.launch=0123456789ab"]);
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
    assert.equal(args.at(-1), "aos-dev:local");
    assert.ok(args.includes("--init"));
    assert.deepEqual(valuesOf(args, "--name"), ["aos-claude-0123456789ab"]);
    assert.deepEqual(valuesOf(args, "--label"), ["aos.launch=0123456789ab"]);
    assert.deepEqual(valuesOf(args, "--cap-drop"), ["ALL"]);
    assert.deepEqual(valuesOf(args, "--cap-add"), []);
    assert.deepEqual(valuesOf(args, "--security-opt"), ["no-new-privileges"]);
    assert.deepEqual(valuesOf(args, "--pids-limit"), ["4096"]);
    assert.deepEqual(valuesOf(args, "--user"), ["501:20"]);
    assert.deepEqual(valuesOf(args, "--workdir"), ["/home/agent/projects/app-1a2b3c4d"]);
    assert.deepEqual(valuesOf(args, "--env"), ["HOME=/home/agent"]);
    for (const flag of ["--privileged", "--cpus", "--memory", "--memory-swap", "--network", "-v", "--volume", "-e", "--env-file"]) {
      assert.equal(args.includes(flag), false, flag);
    }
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
      AOS_GITHUB_SPOOL: "/tmp/from-secrets-spool",
    },
    locked: {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.directory",
      AOS_GITHUB_SPOOL: "/mnt/aos-github",
    },
  };

  test("does not let launch, config or secret values replace HOME or aos-owned locked values", () => {
    const env = sessionEnv(sources);
    assert.equal("HOME" in env, false);
    assert.deepEqual(valuesOf(runArgs(session), "--env"), ["HOME=/home/agent"]);
    assert.equal(env.GIT_CONFIG_COUNT, "1");
    assert.equal(env.GIT_CONFIG_KEY_0, "safe.directory");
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
