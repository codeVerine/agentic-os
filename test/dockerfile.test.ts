import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { agentSpec, type AgentSpec } from "../src/agents.ts";
import { DOCKER_CONTEXT_DIR } from "../src/docker.ts";
import { generateDockerfile } from "../src/dockerfile.ts";
import { readAgentPins } from "../src/imageUpdate.ts";
import { specsFor } from "../src/image.ts";

const template = readFileSync(join(DOCKER_CONTEXT_DIR, "Dockerfile.template"), "utf8");
const pins = readAgentPins();
const defaults = specsFor(["claude", "codex", "opencode", "pi"]);

describe("generateDockerfile", () => {
  test("default agents: one stage, one copy and one link per agent, with the pinned versions", () => {
    const out = generateDockerfile(template, defaults, pins, DOCKER_CONTEXT_DIR);
    for (const name of ["claude", "codex", "opencode", "pi"]) {
      assert.ok(out.includes(`FROM base AS agent-${name}`), name);
      assert.ok(out.includes(`COPY --from=agent-${name} /opt/aos/agents/${name} /opt/aos/agents/${name}`), name);
    }
    assert.ok(!out.includes("agent-agy"));
    assert.ok(!out.includes("agent-command-code"));
    assert.equal((out.match(/ln -s \/opt\/aos\/agents\//g) ?? []).length, 4);
    // Derived from the real lock file: a pin-only update must not break this test.
    for (const spec of defaults) {
      const pin = pins.get(spec.name)!;
      const pkg = spec.image.install.kind === "npm" ? spec.image.install.package : "";
      assert.ok(out.includes(`${pkg}@${pin.version}`), `${pkg}@${pin.version}`);
    }
  });

  test("default agents: the ENV block holds exactly the three update switches", () => {
    const out = generateDockerfile(template, defaults, pins, DOCKER_CONTEXT_DIR);
    assert.ok(out.includes("ENV DISABLE_AUTOUPDATER=1 \\\n    OPENCODE_DISABLE_AUTOUPDATE=1 \\\n    PI_SKIP_VERSION_CHECK=1\n"));
  });

  test("default agents: the codex config lines are today's text", () => {
    const out = generateDockerfile(template, defaults, pins, DOCKER_CONTEXT_DIR);
    assert.ok(out.includes(String.raw`RUN mkdir -p /etc/codex && printf 'approval_policy = "never"\nsandbox_mode = "danger-full-access"\n' > /etc/codex/config.toml`));
    assert.ok(out.includes(String.raw`RUN printf 'check_for_update_on_startup = false\n' > /etc/codex/requirements.toml`));
    assert.ok(out.includes("COPY codex-refresh.mjs /usr/local/lib/aos/"));
  });

  test("default agents: the install -d list is today's 12 paths plus opencode state", () => {
    const out = generateDockerfile(template, defaults, pins, DOCKER_CONTEXT_DIR);
    const block = out.slice(out.indexOf("RUN install -d"), out.indexOf("ln -s /home/agent/.local/share/aos-tools/bin"));
    const dirs = [...block.matchAll(/\/home\/agent\/[^\s\\]+/g)].map((m) => m[0]);
    assert.deepEqual(dirs, [
      "/home/agent/.cache",
      "/home/agent/.claude",
      "/home/agent/.codex",
      "/home/agent/.config",
      "/home/agent/.config/opencode",
      "/home/agent/.local",
      "/home/agent/.local/share",
      "/home/agent/.local/share/aos-tools",
      "/home/agent/.local/share/opencode",
      "/home/agent/.local/state",
      "/home/agent/.local/state/opencode",
      "/home/agent/.pi",
      "/home/agent/.pi/agent",
    ]);
  });

  test("with agy: the archive stage carries both arches, the checksum check and the install", () => {
    const out = generateDockerfile(template, specsFor(["agy"]), pins, DOCKER_CONTEXT_DIR);
    const agyPin = pins.get("agy")!;
    assert.ok(agyPin && "artifacts" in agyPin);
    const artifacts = agyPin && "artifacts" in agyPin ? agyPin.artifacts : { amd64: { url: "", sha512: "" }, arm64: { url: "", sha512: "" } };
    assert.ok(out.includes("FROM base AS agent-agy"));
    assert.ok(out.includes(`amd64) url='${artifacts.amd64.url}'`));
    assert.ok(out.includes(`arm64) url='${artifacts.arm64.url}'`));
    assert.ok(out.includes(artifacts.amd64.sha512));
    assert.ok(out.includes(artifacts.arm64.sha512));
    assert.ok(out.includes('echo "$sha512  /tmp/agent/archive.tar.gz" | sha512sum -c -'));
    assert.ok(out.includes("install -m 0755 '/tmp/agent/antigravity' /opt/aos/agents/agy/bin/agy"));
    assert.ok(out.includes("/home/agent/.gemini"));
    assert.ok(out.includes("/home/agent/.gemini/antigravity-cli"));
    assert.ok(out.includes("AGY_CLI_DISABLE_AUTO_UPDATE=true"));
  });

  test("with command-code: pinned package, cmd test and update switch", () => {
    const out = generateDockerfile(template, specsFor(["command-code"]), pins, DOCKER_CONTEXT_DIR);
    assert.ok(out.includes(`npm install -g --prefix /opt/aos/agents/command-code --no-fund --no-audit --no-update-notifier command-code@${pins.get("command-code")!.version}`));
    assert.ok(out.includes("test -x /opt/aos/agents/command-code/bin/cmd"));
    assert.ok(out.includes("COMMANDCODE_SKIP_UPDATES=1"));
  });

  test("no marker is left, and the setuid strip stays after every agent install step", () => {
    const out = generateDockerfile(template, specsFor(["claude", "codex", "opencode", "pi", "command-code", "agy"]), pins, DOCKER_CONTEXT_DIR);
    assert.ok(!out.includes("# @aos"));
    const strip = out.indexOf("find / -xdev -perm /6000");
    assert.ok(strip > out.lastIndexOf("COPY --from=agent-"));
    assert.ok(strip > out.lastIndexOf("ln -s /opt/aos/agents/"));
    assert.ok(strip > out.indexOf("/etc/codex/config.toml"));
    assert.ok(out.indexOf("USER ${AGENT_UID}:${AGENT_GID}") > strip);
  });

  test("spec order does not matter when the caller sorts (specsFor is registry order)", () => {
    const a = generateDockerfile(template, defaults, pins, DOCKER_CONTEXT_DIR);
    const b = generateDockerfile(template, specsFor(["pi", "claude", "codex", "opencode"]), pins, DOCKER_CONTEXT_DIR);
    assert.equal(a, b);
  });

  test("throws for a missing or repeated marker, a quoted URL, a bad version, a missing file and an env conflict", () => {
    assert.throws(() => generateDockerfile(template.replace("# @aos agent-env\n", ""), defaults, pins, DOCKER_CONTEXT_DIR), /exactly one/);
    assert.throws(
      () => generateDockerfile(template.replace("# @aos agent-env", "# @aos agent-env\n# @aos agent-env"), defaults, pins, DOCKER_CONTEXT_DIR),
      /exactly one/,
    );
    const badUrl = new Map(pins);
    badUrl.set("agy", {
      version: "1.5.29",
      artifacts: {
        amd64: { url: 'https://x/"y', sha512: "a".repeat(128) },
        arm64: { url: "https://x/y", sha512: "a".repeat(128) },
      },
    });
    assert.throws(() => generateDockerfile(template, specsFor(["agy"]), badUrl, DOCKER_CONTEXT_DIR), /not an https URL/);
    const badVersion = new Map(pins);
    badVersion.set("claude", { version: "1.0.0 && x" });
    assert.throws(() => generateDockerfile(template, defaults, badVersion, DOCKER_CONTEXT_DIR), /is not a version/);

    const dir = mkdtempSync(join(tmpdir(), "aos-dockerfile-"));
    after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "Dockerfile.template"), template);
    const missingFile: AgentSpec = {
      ...agentSpec("codex"),
      image: { ...agentSpec("codex").image, files: ["nope.mjs"] },
    };
    assert.throws(() => generateDockerfile(template, [missingFile], pins, dir), /image file nope\.mjs is not in/);

    const clash: AgentSpec = {
      ...agentSpec("pi"),
      name: "clash",
      command: "clash",
      image: { ...agentSpec("pi").image, env: { DISABLE_AUTOUPDATER: "0" } },
    };
    assert.throws(() => generateDockerfile(template, [agentSpec("claude"), clash], new Map(pins).set("clash", { version: "1.0.0" }), DOCKER_CONTEXT_DIR), /set image env DISABLE_AUTOUPDATER to different values/);
  });
});
