import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { splitLaunchFlags } from "../src/launch.ts";
import { aosPaths, assertProjectOutsideHome, locateProject } from "../src/paths.ts";
import {
  assertBootstrapAllowed,
  ensureCommittedRepo,
  excludeLine,
  githubRepoName,
  inspectRepoState,
  makeFirstCommit,
  planFirstCommit,
  secretName,
  type UserGitSettings,
} from "../src/repoBootstrap.ts";
import { initCommittedRepo, initRepo } from "./helpers.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "aos-bootstrap-")));
const gitConfig = join(base, "gitconfig");
writeFileSync(gitConfig, "[user]\n\tname = aos\n\temail = aos@example.com\n");
process.env.GIT_CONFIG_GLOBAL = gitConfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";

const settings: UserGitSettings = {
  name: "aos",
  email: "aos@example.com",
  branch: "main",
  excludesFile: undefined,
  attributesFile: undefined,
  objectFormat: undefined,
  refStorage: undefined,
  wantsSigning: false,
};

after(() => {
  rmSync(base, { recursive: true, force: true });
});

function folder(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function gitOut(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
}

async function runEnsure(
  cwd: string,
  options: { answers?: boolean[]; gitInit?: boolean; interactive?: boolean; paths?: ReturnType<typeof aosPaths> } = {},
): Promise<{ logs: string[]; questions: string[] }> {
  const logs: string[] = [];
  const questions: string[] = [];
  const answers = [...(options.answers ?? [])];
  const paths = options.paths ?? aosPaths(join(base, "aos-root"));
  mkdirSync(paths.secrets, { recursive: true });
  await ensureCommittedRepo({
    cwd,
    agentName: "pi",
    gitInit: options.gitInit ?? false,
    interactive: options.interactive ?? false,
    paths,
    confirm: async (question: string) => {
      questions.push(question);
      return answers.shift() ?? false;
    },
    log: (line: string) => logs.push(line),
    home: join(base, "home"),
  });
  return { logs, questions };
}

describe("inspectRepoState", () => {
  test("1: plain folder is bootstrap; committed repo and subfolder are committed", () => {
    const dir = folder("plain1");
    assert.deepEqual(inspectRepoState(dir), { kind: "bootstrap", dir });
    const repo = initCommittedRepo(join(base, "committed1"));
    assert.deepEqual(inspectRepoState(repo), { kind: "committed" });
    assert.deepEqual(inspectRepoState(folder(join("committed1", "sub"))), { kind: "committed" });
  });

  test("1: initRepo folder throws U1; subfolder of commitless repo throws U2; .git file throws U1", () => {
    const dir = initRepo(join(base, "unborn1"));
    assert.throws(() => inspectRepoState(dir), /has a \.git with no commits/);
    const sub = folder(join("unborn1", "sub"));
    assert.throws(
      () => inspectRepoState(sub),
      (error: Error) => error.message.includes(dir) && error.message.includes("no commits yet"),
    );
    const other = initRepo(join(base, "other1"));
    const withFile = folder("gitfile1");
    writeFileSync(join(withFile, ".git"), `gitdir: ${join(other, ".git")}\n`);
    assert.throws(() => inspectRepoState(withFile), /has a \.git with no commits/);
  });
});

describe("secretName, excludeLine, githubRepoName", () => {
  test("2: secretName including auth.json", () => {
    for (const name of [".env", ".env.production", "deploy.pem", "id_ed25519", "CREDENTIALS.JSON", "auth.json"]) {
      assert.equal(secretName(name), true, name);
    }
    for (const name of [".env.example", "id_ed25519.pub", "README.md"]) {
      assert.equal(secretName(name), false, name);
    }
  });

  test("2: excludeLine and githubRepoName", () => {
    assert.equal(excludeLine("a*b [1].txt"), "/a\\*b \\[1].txt");
    assert.equal(excludeLine("#x"), "/\\#x");
    assert.equal(excludeLine("trail "), "/trail\\ ");
    assert.equal(githubRepoName("/some/my app"), "my-app");
    assert.equal(githubRepoName("/some/.."), undefined);
    assert.equal(githubRepoName("/some/" + "a".repeat(101)), undefined);
  });
});

describe("planFirstCommit", () => {
  test("3: classification, and no .git afterwards", (t) => {
    const dir = folder("plan3");
    writeFileSync(join(dir, "a.txt"), "hello\n");
    writeFileSync(join(dir, ".env"), "SECRET=1\n");
    writeFileSync(join(dir, ".env.example"), "SECRET=\n");
    writeFileSync(join(dir, "deploy.pem"), "pem\n");
    writeFileSync(join(dir, "notes.txt"), "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n");
    const big = join(dir, "big.bin");
    writeFileSync(big, "x");
    truncateSync(big, 60 * 1024 * 1024);
    initRepo(join(dir, "nested"));
    writeFileSync(join(dir, "nested", "inner.txt"), "inner\n");
    writeFileSync(join(dir, ".DS_Store"), "junk");
    mkdirSync(join(dir, "node_modules"));
    writeFileSync(join(dir, "node_modules", "x.js"), "x");
    const rooted = process.getuid?.() === 0;
    if (!rooted) {
      writeFileSync(join(dir, "locked.txt"), "locked\n");
      chmodSync(join(dir, "locked.txt"), 0o000);
    }
    const plan = planFirstCommit(dir, settings);
    assert.deepEqual(new Set(plan.include), new Set(["a.txt", ".env.example"]));
    const reasons = new Map(plan.leftOut.map((entry) => [entry.path, entry.reason]));
    assert.equal(reasons.get("deploy.pem"), "secret-name");
    assert.equal(reasons.get("notes.txt"), "private-key");
    assert.equal(reasons.get("big.bin"), "large");
    assert.equal(reasons.get("nested/"), "nested-repo");
    if (!rooted) assert.equal(reasons.get("locked.txt"), "unreadable");
    for (const ignored of [".env", ".DS_Store", "node_modules/x.js"]) {
      assert.equal(plan.include.includes(ignored), false, ignored);
      assert.equal(reasons.has(ignored), false, ignored);
    }
    assert.equal(existsSync(join(dir, ".git")), false);
    if (!rooted) chmodSync(join(dir, "locked.txt"), 0o644);
  });

  test("4: a filter attribute refuses the plan", () => {
    const dir = folder("plan4");
    writeFileSync(join(dir, ".gitattributes"), "*.bin filter=lfs\n");
    writeFileSync(join(dir, "a.bin"), "bin\n");
    writeFileSync(join(dir, "a.txt"), "a\n");
    assert.throws(() => planFirstCommit(dir, settings), /use a git filter/);
    assert.equal(existsSync(join(dir, ".git")), false);
  });

  test("5: working-tree-encoding is applied by git add", () => {
    const dir = folder("plan5");
    writeFileSync(join(dir, ".gitattributes"), "*.txt working-tree-encoding=UTF-16LE\n");
    writeFileSync(join(dir, "u.txt"), Buffer.from("hello\n", "utf16le"));
    makeFirstCommit(planFirstCommit(dir, settings));
    assert.equal(gitOut(dir, "cat-file", "-p", "HEAD:u.txt"), "hello\n");
  });
});

describe("makeFirstCommit", () => {
  test("6: end to end, plain repo shape, no .gitignore written", () => {
    const dir = folder("make6");
    writeFileSync(join(dir, "a.txt"), "a\n");
    writeFileSync(join(dir, "deploy.pem"), "pem\n");
    writeFileSync(join(dir, ".env"), "SECRET=1\n");
    mkdirSync(join(dir, "node_modules"));
    writeFileSync(join(dir, "node_modules", "x.js"), "x");
    const plan = planFirstCommit(dir, settings);
    makeFirstCommit(plan);
    const tree = gitOut(dir, "ls-tree", "-r", "--name-only", "HEAD").split("\n").filter(Boolean);
    assert.deepEqual(tree, ["a.txt"]);
    assert.equal(gitOut(dir, "symbolic-ref", "--short", "HEAD").trim(), "main");
    const exclude = readFileSync(join(dir, ".git", "info", "exclude"), "utf8");
    assert.ok(exclude.startsWith("# Written by aos with the first commit.\n"));
    assert.ok(exclude.includes("\n.env\n"));
    assert.ok(exclude.includes("\n/deploy.pem\n"));
    assert.equal(existsSync(join(dir, ".git", "hooks")), false);
    assert.equal(existsSync(join(dir, ".gitignore")), false);
  });

  test("7: isolation - user signing and hook config cannot run or sign", async () => {
    const hooksDir = join(base, "hooks7");
    mkdirSync(hooksDir, { recursive: true });
    const marker = join(base, "hook-marker");
    const hook = join(hooksDir, "pre-commit");
    writeFileSync(hook, `#!/bin/sh\ntouch ${marker}\n`);
    chmodSync(hook, 0o755);
    const cfg = join(base, "gitconfig-iso7");
    writeFileSync(cfg, `[user]\n\tname = aos\n\temail = aos@example.com\n[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = false\n[core]\n\thooksPath = ${hooksDir}\n`);
    const previous = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = cfg;
    try {
      const dir = folder("iso7");
      writeFileSync(join(dir, "a.txt"), "a\n");
      const { logs } = await runEnsure(dir, { interactive: false, gitInit: true });
      assert.equal(gitOut(dir, "log", "-1", "--format=%G?").trim(), "N");
      assert.equal(existsSync(marker), false);
      assert.ok(logs.some((line) => line.includes("aos makes this first commit unsigned")));
      assert.ok(logs.some((line) => line.includes("the first commit is not signed")));
    } finally {
      process.env.GIT_CONFIG_GLOBAL = previous;
    }
  });

  test("8: literal paths", () => {
    const dir = folder("make8");
    writeFileSync(join(dir, "x*"), "star\n");
    writeFileSync(join(dir, "xa.pem"), "pem\n");
    makeFirstCommit(planFirstCommit(dir, settings));
    const tree = gitOut(dir, "ls-tree", "-r", "--name-only", "HEAD").split("\n");
    assert.ok(tree.includes("x*"));
    assert.equal(tree.includes("xa.pem"), false);
  });

  test("9: empty folder makes an empty commit", () => {
    const dir = folder("make9");
    makeFirstCommit(planFirstCommit(dir, settings));
    assert.equal(gitOut(dir, "ls-tree", "-r", "--name-only", "HEAD").trim(), "");
  });

  test("10: init.defaultBranch trunk is used; an invalid one falls back to main", async () => {
    const previous = process.env.GIT_CONFIG_GLOBAL;
    const trunkCfg = join(base, "gitconfig-trunk10");
    writeFileSync(trunkCfg, "[user]\n\tname = aos\n\temail = aos@example.com\n[init]\n\tdefaultBranch = trunk\n");
    process.env.GIT_CONFIG_GLOBAL = trunkCfg;
    try {
      const dir = folder("trunk10");
      writeFileSync(join(dir, "a.txt"), "a\n");
      await runEnsure(dir, { interactive: false, gitInit: true });
      assert.equal(gitOut(dir, "symbolic-ref", "--short", "HEAD").trim(), "trunk");
    } finally {
      process.env.GIT_CONFIG_GLOBAL = previous;
    }
    const badCfg = join(base, "gitconfig-bad10");
    writeFileSync(badCfg, '[user]\n\tname = aos\n\temail = aos@example.com\n[init]\n\tdefaultBranch = "bad..name"\n');
    process.env.GIT_CONFIG_GLOBAL = badCfg;
    try {
      const dir = folder("bad10");
      writeFileSync(join(dir, "a.txt"), "a\n");
      await runEnsure(dir, { interactive: false, gitInit: true });
      assert.equal(gitOut(dir, "symbolic-ref", "--short", "HEAD").trim(), "main");
    } finally {
      process.env.GIT_CONFIG_GLOBAL = previous;
    }
  });

  test("11: .git appearing at the prompt throws U8 and is untouched", async () => {
    const dir = folder("make11");
    writeFileSync(join(dir, "a.txt"), "a\n");
    await assert.rejects(
      ensureCommittedRepo({
        cwd: dir,
        agentName: "pi",
        gitInit: false,
        interactive: true,
        paths: aosPaths(join(base, "aos-root")),
        home: join(base, "home"),
        log: () => {},
        confirm: async () => {
          mkdirSync(join(dir, ".git"));
          writeFileSync(join(dir, ".git", "marker"), "theirs\n");
          return true;
        },
      }),
      /appeared while aos was asking/,
    );
    assert.equal(readFileSync(join(dir, ".git", "marker"), "utf8"), "theirs\n");
  });

  test("12: rollback - an included file deleted at the prompt removes the new .git", async () => {
    const dir = folder("make12");
    writeFileSync(join(dir, "a.txt"), "a\n");
    await assert.rejects(
      ensureCommittedRepo({
        cwd: dir,
        agentName: "pi",
        gitInit: false,
        interactive: true,
        paths: aosPaths(join(base, "aos-root")),
        home: join(base, "home"),
        log: () => {},
        confirm: async () => {
          rmSync(join(dir, "a.txt"));
          return true;
        },
      }),
      /could not make the first commit/,
    );
    assert.equal(existsSync(join(dir, ".git")), false);
  });
});

describe("ensureCommittedRepo", () => {
  test("13: non-TTY without flag throws U4; with flag commits and logs the gh hint", async () => {
    const dir = folder("ensure13");
    writeFileSync(join(dir, "a.txt"), "a\n");
    await assert.rejects(runEnsure(dir, { interactive: false, gitInit: false }), /--git-init/);
    assert.equal(existsSync(join(dir, ".git")), false);
    const flagged = folder("ensure13flag");
    writeFileSync(join(flagged, "a.txt"), "a\n");
    const { logs } = await runEnsure(flagged, { interactive: false, gitInit: true });
    assert.ok(logs.some((line) => line.includes("gh repo create ensure13flag --private --source . --push")));
    assert.equal(gitOut(flagged, "rev-parse", "--verify", "--quiet", "HEAD").trim().length > 0, true);
  });

  test("13: TTY no throws U10; TTY yes commits; --git-init at a TTY asks nothing", async () => {
    const declined = folder("ensure13no");
    writeFileSync(join(declined, "a.txt"), "a\n");
    const pending = runEnsure(declined, { interactive: true, answers: [false] });
    await assert.rejects(pending, /Nothing was changed/);
    assert.equal(existsSync(join(declined, ".git")), false);
    const accepted = folder("ensure13yes");
    writeFileSync(join(accepted, "a.txt"), "a\n");
    const { logs, questions } = await runEnsure(accepted, { interactive: true, answers: [true] });
    assert.deepEqual(questions, ["Create the repository and make the first commit?"]);
    assert.ok(logs.some((line) => line.includes("made the first commit")));
    assert.ok(logs.some((line) => line.includes("gh repo create ensure13yes --private --source . --push")));
    const quiet = folder("ensure13quiet");
    writeFileSync(join(quiet, "a.txt"), "a\n");
    const second = await runEnsure(quiet, { interactive: true, gitInit: true });
    assert.equal(second.questions.length, 0);
  });

  test("15: missing identity throws U5 after the U4 check, before any write", async () => {
    const emptyConfig = join(base, "gitconfig-empty15");
    writeFileSync(emptyConfig, "");
    const previous = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = emptyConfig;
    try {
      const dir = folder("ensure15");
      writeFileSync(join(dir, "a.txt"), "a\n");
      await assert.rejects(runEnsure(dir, { interactive: false, gitInit: false }), /--git-init/);
      await assert.rejects(runEnsure(dir, { interactive: false, gitInit: true }), /git needs your name and email/);
      assert.equal(existsSync(join(dir, ".git")), false);
    } finally {
      process.env.GIT_CONFIG_GLOBAL = previous;
    }
  });
});

describe("assertBootstrapAllowed", () => {
  test("14: home, containing root, state, symlinked secrets children, projects symlink; plain projects allowed", () => {
    const home = folder("home14");
    const paths = aosPaths(join(base, "aos-root14"));
    mkdirSync(paths.secrets, { recursive: true });
    assert.throws(() => assertBootstrapAllowed(home, paths, home), /home folder/);
    const containing = folder("contains14");
    assert.throws(() => assertBootstrapAllowed(containing, aosPaths(join(containing, "aos")), home), /overlaps the private aos state/);
    const inState = join(paths.root, "state", "x");
    mkdirSync(inState, { recursive: true });
    assert.throws(() => assertBootstrapAllowed(inState, paths, home), /overlaps the private aos state/);
    const plain = join(paths.projects, "p");
    mkdirSync(plain, { recursive: true });
    assertBootstrapAllowed(plain, paths, home);
    const outsideCodex = folder("outside-codex14");
    symlinkSync(outsideCodex, join(paths.secrets, "codex"));
    assert.throws(() => assertBootstrapAllowed(outsideCodex, paths, home), /overlaps the private aos state/);
    rmSync(paths.projects, { recursive: true, force: true });
    symlinkSync(paths.secrets, paths.projects);
    const underLinkedProjects = join(paths.secrets, "p2");
    mkdirSync(underLinkedProjects, { recursive: true });
    assert.throws(() => assertBootstrapAllowed(underLinkedProjects, paths, home), /overlaps the private aos state/);
  });
});

describe("normal repository after bootstrap", () => {
  test("bootstrapped repo is fully working: plain config, worktree add, status, second commit, branch switch", async () => {
    const dir = folder("normal-repo");
    writeFileSync(join(dir, "a.txt"), "one\n");
    writeFileSync(join(dir, "deploy.pem"), "pem\n");
    await runEnsure(dir, { interactive: false, gitInit: true });
    const reference = join(base, "plain-init-ref");
    execFileSync("git", ["init", "-q", reference]);
    assert.equal(readFileSync(join(dir, ".git", "config"), "utf8"), readFileSync(join(reference, ".git", "config"), "utf8"));
    assert.equal(gitOut(dir, "status", "--porcelain"), "");
    const wt = join(base, "normal-wt");
    execFileSync("git", ["-C", dir, "worktree", "add", "-b", "feature", wt], { encoding: "utf8" });
    assert.equal(readFileSync(join(wt, "a.txt"), "utf8"), "one\n");
    writeFileSync(join(wt, "b.txt"), "two\n");
    execFileSync("git", ["-C", wt, "add", "b.txt"]);
    execFileSync("git", ["-C", wt, "commit", "-q", "-m", "second"]);
    const log = gitOut(wt, "log", "--oneline").trim().split("\n");
    assert.equal(log.length, 2);
    assert.ok(log[0]?.includes("second"));
    execFileSync("git", ["-C", dir, "switch", "-c", "topic"]);
    assert.equal(gitOut(dir, "symbolic-ref", "--short", "HEAD").trim(), "topic");
    execFileSync("git", ["-C", dir, "switch", "main"]);
    assert.equal(locateProject(dir).root, dir);
  });
});

describe("review-3 regressions", () => {
  test("B1: symlinked state/run with a stale session.env is refused before any prompt or write", async () => {
    const paths = aosPaths(join(base, "aos-root-b1"));
    mkdirSync(join(paths.root, "state"), { recursive: true });
    const outsideRun = folder("outside-run-b1");
    const launchDir = join(outsideRun, "launch");
    mkdirSync(launchDir);
    writeFileSync(join(launchDir, "session.env"), "SECRET=1\n");
    symlinkSync(outsideRun, join(paths.root, "state", "run"));
    let asked = false;
    await assert.rejects(
      ensureCommittedRepo({
        cwd: launchDir,
        agentName: "pi",
        gitInit: false,
        interactive: true,
        paths,
        home: join(base, "home"),
        log: () => {},
        confirm: async () => { asked = true; return true; },
      }),
      /overlaps the private aos state/,
    );
    assert.equal(asked, false);
    assert.equal(existsSync(join(launchDir, ".git")), false);
  });

  test("M2a: a UTF-16LE private key fails closed on its actual staged blob", () => {
    const dir = folder("major2a");
    writeFileSync(join(dir, ".gitattributes"), "*.txt working-tree-encoding=UTF-16LE\n");
    writeFileSync(join(dir, "key.txt"), Buffer.from("-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n", "utf16le"));
    writeFileSync(join(dir, "a.txt"), "a\n");
    assert.throws(() => planFirstCommit(dir, settings), /contains a private key after git applies its encoding conversion/);
    assert.equal(existsSync(join(dir, ".git")), false);
  });

  test("M2b: a file expanding past 50 MiB when converted fails closed on its actual staged blob", () => {
    const dir = folder("major2b");
    writeFileSync(join(dir, ".gitattributes"), "*.dat working-tree-encoding=ISO-8859-1\n");
    writeFileSync(join(dir, "big.dat"), Buffer.alloc(30 * 1024 * 1024, 0xe9));
    writeFileSync(join(dir, "a.txt"), "a\n");
    assert.throws(() => planFirstCommit(dir, settings), /becomes a .* MiB blob after git applies its encoding conversion/);
    assert.equal(existsSync(join(dir, ".git")), false);
  });

  test("M2c: a decoder-mismatched expansion (Shift_JIS) fails closed on the actual blob size", () => {
    const dir = folder("major2c");
    writeFileSync(join(dir, ".gitattributes"), "*.dat working-tree-encoding=Shift_JIS\n");
    writeFileSync(join(dir, "big.dat"), Buffer.alloc(20 * 1024 * 1024, 0x7e));
    writeFileSync(join(dir, "a.txt"), "a\n");
    assert.throws(() => planFirstCommit(dir, settings), /becomes a .* MiB blob after git applies its encoding conversion/);
    assert.equal(existsSync(join(dir, ".git")), false);
  });

  test("M2d: a Git-supported encoding Node cannot decode (UTF-32LE) commits by its actual blob", () => {
    const dir = folder("major2d");
    writeFileSync(join(dir, ".gitattributes"), "*.txt working-tree-encoding=UTF-32LE\n");
    const utf32 = Buffer.alloc("hello\n".length * 4);
    for (let i = 0; i < "hello\n".length; i++) utf32.writeUInt32LE("hello\n".codePointAt(i) ?? 0, i * 4);
    writeFileSync(join(dir, "u.txt"), utf32);
    makeFirstCommit(planFirstCommit(dir, settings));
    assert.equal(gitOut(dir, "cat-file", "-p", "HEAD:u.txt"), "hello\n");
  });

  test("M2e: a file named 0:data.txt is checked by object id, not stage syntax", () => {
    const dir = folder("major2e");
    writeFileSync(join(dir, ".gitattributes"), "*.txt working-tree-encoding=UTF-16LE\n");
    writeFileSync(join(dir, "data.txt"), Buffer.from("benign\n", "utf16le"));
    writeFileSync(join(dir, "0:data.txt"), Buffer.from("-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n", "utf16le"));
    assert.throws(() => planFirstCommit(dir, settings), /contains a private key after git applies its encoding conversion/);
    assert.equal(existsSync(join(dir, ".git")), false);
    const benign = folder("major2e-benign");
    writeFileSync(join(benign, ".gitattributes"), "*.txt working-tree-encoding=UTF-16LE\n");
    writeFileSync(join(benign, "data.txt"), Buffer.from("benign\n", "utf16le"));
    writeFileSync(join(benign, "0:data.txt"), Buffer.from("also benign\n", "utf16le"));
    makeFirstCommit(planFirstCommit(benign, settings));
    const tree = gitOut(benign, "ls-tree", "-r", "--name-only", "HEAD").split("\n");
    assert.ok(tree.includes("data.txt"));
    assert.ok(tree.includes("0:data.txt"));
  });

  test("M3: .credentials.json and .htpasswd are both left out and absent from the first commit", () => {
    assert.equal(secretName(".credentials.json"), true);
    assert.equal(secretName(".htpasswd"), true);
    const dir = folder("major3");
    writeFileSync(join(dir, ".credentials.json"), "{\"tok\":\"x\"}\n");
    writeFileSync(join(dir, ".htpasswd"), "user:$apr1$hash\n");
    writeFileSync(join(dir, "a.txt"), "a\n");
    const plan = planFirstCommit(dir, settings);
    assert.equal(plan.leftOut.find((entry) => entry.path === ".credentials.json")?.reason, "secret-name");
    assert.equal(plan.leftOut.find((entry) => entry.path === ".htpasswd")?.reason, "secret-name");
    makeFirstCommit(plan);
    const tree = gitOut(dir, "ls-tree", "-r", "--name-only", "HEAD").split("\n");
    assert.equal(tree.includes(".credentials.json"), false);
    assert.equal(tree.includes(".htpasswd"), false);
  });

  test("M4: an invalid local .git does not fall back to a committed parent", () => {
    const parent = initCommittedRepo(join(base, "major4parent"));
    assert.deepEqual(inspectRepoState(folder(join("major4parent", "sub"))), { kind: "committed" });
    const bad = join(parent, "bad");
    mkdirSync(join(bad, ".git"), { recursive: true });
    assert.throws(() => inspectRepoState(bad), /has a \.git with no commits/);
  });

  test("M5: init.defaultObjectFormat=sha256 matches plain git init", async (t) => {
    try {
      execFileSync("git", ["init", "-q", "--object-format=sha256", join(base, "fmt-probe")]);
    } catch {
      t.skip("git init --object-format=sha256 unsupported");
      return;
    }
    const cfg = join(base, "gitconfig-sha256");
    writeFileSync(cfg, "[user]\n\tname = aos\n\temail = aos@example.com\n[init]\n\tdefaultObjectFormat = sha256\n");
    const previous = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = cfg;
    try {
      const dir = folder("major5");
      writeFileSync(join(dir, "a.txt"), "a\n");
      await runEnsure(dir, { interactive: false, gitInit: true });
      assert.equal(gitOut(dir, "rev-parse", "--show-object-format").trim(), "sha256");
      assert.equal(gitOut(dir, "rev-parse", "HEAD").trim().length, 64);
      const reference = join(base, "plain-sha256-ref");
      execFileSync("git", ["init", "-q", reference]);
      assert.equal(readFileSync(join(dir, ".git", "config"), "utf8"), readFileSync(join(reference, ".git", "config"), "utf8"));
    } finally {
      process.env.GIT_CONFIG_GLOBAL = previous;
    }
  });

  test("minor6b: long paths are attributed in byte-bounded batches", () => {
    const dir = folder("minor6b");
    for (let i = 0; i < 4000; i++) writeFileSync(join(dir, `f${i}-${"a".repeat(130)}.txt`), "x");
    const plan = planFirstCommit(dir, settings);
    assert.equal(plan.include.length, 4000);
  });

  test("minor6: 30000 paths are attributed in batches under the listing bound", () => {
    const dir = folder("minor6");
    for (let i = 0; i < 30_000; i++) writeFileSync(join(dir, `f${i}-${"a".repeat(18)}.txt`), "x");
    const plan = planFirstCommit(dir, settings);
    assert.equal(plan.include.length, 30_000);
  });
});

describe("splitLaunchFlags and assertProjectOutsideHome", () => {
  test("16: flags stripped before --, kept after", () => {
    assert.deepEqual(splitLaunchFlags(["--git-init", "-p", "--here", "x"]), { here: true, gitInit: true, agentArgs: ["-p", "x"] });
    assert.deepEqual(splitLaunchFlags(["-p", "--", "--git-init", "--here"]), {
      here: false,
      gitInit: false,
      agentArgs: ["-p", "--", "--git-init", "--here"],
    });
  });

  test("16: home and ancestors refused, ordinary project allowed", () => {
    const home = join(base, "home16");
    assert.throws(() => assertProjectOutsideHome(home, home), /home folder/);
    assert.throws(() => assertProjectOutsideHome(base, home), /home folder/);
    assertProjectOutsideHome(join(home, "code", "app"), home);
  });
});
