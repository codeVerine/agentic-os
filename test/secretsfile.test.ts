import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { AosError } from "../src/errors.ts";
import { LOAD_SECRETS_FILE, renderSecretsFile, writeSecretsFile } from "../src/secretsfile.ts";

const dir = mkdtempSync(join(tmpdir(), "aos-secretsfile-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const HOSTILE: Record<string, string> = {
  SINGLE: "it's a 'quoted' value",
  DOUBLE: 'say "hi"',
  SUBSHELL: "$(touch pwned-subshell)",
  BACKTICK: "`touch pwned-backtick`",
  DOLLAR: "$HOME ${PATH} $$ $1",
  SEMICOLON: "x'; touch pwned-semicolon; echo '",
  BACKSLASH: "a\\'b\\",
  GLOB: "* ? [a-z]",
  SPACES: "  leading and trailing  ",
  UNICODE: "kéy ✓",
  EMPTY: "",
};

/** Runs the launcher prefix in a real sh, the way the container does, and returns the env `exec` hands on. */
function launchWith(path: string): Record<string, string> {
  const printEnv = "process.stdout.write(JSON.stringify(process.env))";
  const result = spawnSync("sh", ["-c", `${LOAD_SECRETS_FILE}exec "$@"`, "aos", path, process.execPath, "-e", printEnv], {
    cwd: dir,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as Record<string, string>;
}

describe("renderSecretsFile", () => {
  test("hostile values reach the agent verbatim and run nothing", () => {
    const path = join(dir, "hostile.sh");
    writeSecretsFile(path, HOSTILE);
    const env = launchWith(path);
    for (const [name, value] of Object.entries(HOSTILE)) assert.equal(env[name], value, name);
    for (const marker of ["pwned-subshell", "pwned-backtick", "pwned-semicolon"]) {
      assert.equal(existsSync(join(dir, marker)), false, marker);
    }
  });

  test("the launcher deletes the file before exec", () => {
    const path = join(dir, "deleted.sh");
    writeSecretsFile(path, { KEY: "v" });
    assert.equal(launchWith(path).KEY, "v");
    assert.equal(existsSync(path), false);
  });

  test("an empty set still makes a file the launcher can source", () => {
    const path = join(dir, "empty.sh");
    writeSecretsFile(path, {});
    assert.equal(readFileSync(path, "utf8"), "");
    launchWith(path);
    assert.equal(existsSync(path), false);
  });

  test("the file is private", () => {
    const path = join(dir, "private.sh");
    writeSecretsFile(path, { KEY: "v" });
    assert.equal(statSync(path).mode & 0o777, 0o600);
  });

  test("a single quote closes and reopens the quoting", () => {
    assert.equal(renderSecretsFile({ K: "a'b" }), "export K='a'\\''b'\n");
  });

  test("invalid names are refused", () => {
    for (const name of ["", "1KEY", "KEY-NAME", "KEY NAME", "K;touch x", "K=V", "$(x)", "KÉY", "K\n"]) {
      assert.throws(() => renderSecretsFile({ [name]: "v" }), AosError, JSON.stringify(name));
    }
  });

  test("line breaks and NUL are refused without echoing the value", () => {
    for (const value of ["a\nexport X=1", "a\rb", "a\0b", "\n"]) {
      assert.throws(
        () => renderSecretsFile({ KEY: value }),
        (error: unknown) => error instanceof AosError && error.message.includes("KEY") && !error.message.includes(value),
      );
    }
  });
});
