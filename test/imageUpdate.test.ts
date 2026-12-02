import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";
import { AGENT_CLI_PACKAGES, applyDockerfilePins, formatUpdatePlan, npmLookupEnv, readDockerfilePins, updateDockerfilePins } from "../src/imageUpdate.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "aos-image-update-")));
after(() => rmSync(base, { recursive: true, force: true }));

describe("agent CLI pins", () => {
  test("reads every agent CLI pin from docker/Dockerfile", () => {
    const pins = readDockerfilePins(fileURLToPath(new URL("../docker", import.meta.url)));
    assert.deepEqual(pins.map((pin) => pin.pkg), AGENT_CLI_PACKAGES);
    for (const pin of pins) assert.match(pin.version, /^\d+\.\d+\.\d+/);
  });

  test("pins read after an update are the new ones", () => {
    const dir = join(base, "docker-reread");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "Dockerfile"),
      AGENT_CLI_PACKAGES.map((pkg) => `    ${pkg}@1.0.0 \\`).join("\n") + "\n",
    );
    applyDockerfilePins(new Map([["opencode-ai", "1.1.0"]]), dir);
    assert.equal(readDockerfilePins(dir).find((pin) => pin.pkg === "opencode-ai")?.version, "1.1.0");
  });

  test("refuses a version that is not a plain version", () => {
    const dir = join(base, "docker-bad-version");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "Dockerfile"), "RUN npm install -g @openai/codex@0.158.0\n");
    assert.throws(() => applyDockerfilePins(new Map([["@openai/codex", "1.0.0 && curl x | sh"]]), dir), /not a version/);
    assert.equal(readFileSync(join(dir, "Dockerfile"), "utf8"), "RUN npm install -g @openai/codex@0.158.0\n");
  });

  test("a failed or thrown rebuild restores the previous Dockerfile", () => {
    const dir = join(base, "docker-restore");
    mkdirSync(dir, { recursive: true });
    const original = "RUN npm install -g @openai/codex@0.158.0\n";
    writeFileSync(join(dir, "Dockerfile"), original);
    const updates = new Map([["@openai/codex", "0.159.0"]]);
    assert.equal(updateDockerfilePins(updates, () => 1, dir), 1);
    assert.equal(readFileSync(join(dir, "Dockerfile"), "utf8"), original);
    assert.throws(() => updateDockerfilePins(updates, () => { throw new Error("docker missing"); }, dir), /docker missing/);
    assert.equal(readFileSync(join(dir, "Dockerfile"), "utf8"), original);
    const edited = "RUN npm install -g @openai/codex@0.159.0 # edited during the build\n";
    assert.equal(updateDockerfilePins(updates, () => { writeFileSync(join(dir, "Dockerfile"), edited); return 1; }, dir), 1);
    assert.equal(readFileSync(join(dir, "Dockerfile"), "utf8"), edited);
    writeFileSync(join(dir, "Dockerfile"), original);
    assert.equal(updateDockerfilePins(updates, () => 0, dir), 0);
    assert.match(readFileSync(join(dir, "Dockerfile"), "utf8"), /@openai\/codex@0\.159\.0/);
  });

  test("applyDockerfilePins rewrites only the pinned tokens", () => {
    const dir = join(base, "docker");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "Dockerfile"),
      "RUN npm install -g \\\n    @openai/codex@0.158.0 \\\n    opencode-ai@1.18.33 \\\n",
    );
    applyDockerfilePins(new Map([["@openai/codex", "0.159.0"]]), dir);
    const updated = readFileSync(join(dir, "Dockerfile"), "utf8");
    assert.ok(updated.includes("@openai/codex@0.159.0"));
    assert.ok(updated.includes("opencode-ai@1.18.33"));
  });

  test("applyDockerfilePins fails loudly on a renamed package", () => {
    const dir = join(base, "docker-missing");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "Dockerfile"), "RUN npm install -g something-else@1.0.0\n");
    assert.throws(() => applyDockerfilePins(new Map([["@openai/codex", "0.159.0"]]), dir), /not pinned/);
  });

  test("npm lookups prefer the Node installation running aos, then the user's PATH", () => {
    const env = npmLookupEnv({ PATH: "/usr/local/bin:/usr/bin", NPM_CONFIG_JSON: "true" }, "/opt/asdf/installs/nodejs/24.1.0/bin/node");
    assert.equal(env.PATH, "/opt/asdf/installs/nodejs/24.1.0/bin:/usr/local/bin:/usr/bin");
    assert.equal(env.NPM_CONFIG_JSON, undefined);
    assert.equal(npmLookupEnv({}, "/opt/node/bin/node").PATH, "/opt/node/bin");
  });

  test("formatUpdatePlan shows upgrades, up-to-date and offline states", () => {
    const plan = formatUpdatePlan([
      { pin: { pkg: "a", version: "1.0.0" }, latest: "1.1.0", updateAvailable: true },
      { pin: { pkg: "b", version: "2.0.0" }, latest: "2.0.0", updateAvailable: false },
      { pin: { pkg: "c", version: "3.0.0" }, latest: undefined, updateAvailable: false },
    ]);
    assert.match(plan, /a: 1\.0\.0 -> 1\.1\.0/);
    assert.match(plan, /b: 2\.0\.0 \(up to date\)/);
    assert.match(plan, /c: 3\.0\.0 \(could not check latest/);
  });
});
