import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";
import { splitLaunchFlags } from "../src/launch.ts";
import { aosPaths, assertProjectOutsideHome, assertStateOutsideProjectMounts } from "../src/paths.ts";
import {
  excludeLine,
  ensureCommittedRepo,
  githubRepoName,
  hostGh,
  inspectRepoState,
  makeFirstCommit,
  planFirstCommit,
  secretName,
  type GhClient,
  type GhStatus,
  type StepResult,
} from "../src/repoBootstrap.ts";
import { commitEmpty, initCommittedRepo, initRepo } from "./helpers.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "aos-bootstrap-")));
const gitConfig = join(base, "gitconfig");
writeFileSync(gitConfig, "[user]\n\tname = aos\n\temail = aos@example.com\n");
process.env.GIT_CONFIG_GLOBAL = gitConfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";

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

function fakeGh(
  status: GhStatus,
  options: { createOk?: boolean; pushOk?: boolean } = {},
): GhClient & { statusCalls: number; created: string[]; pushes: [string, string, string, string][] } {
  const gh = {
    statusCalls: 0,
    created: [] as string[],
    pushes: [] as [string, string, string, string][],
    status(): GhStatus {
      gh.statusCalls++;
      return status;
    },
    createPrivateRepo(slug: string) {
      gh.created.push(slug);
      return options.createOk === false ? { ok: false, detail: "create failed\nname taken" } : { ok: true, detail: "" };
    },
    push(dir: string, url: string, branch: string, tip: string) {
      gh.pushes.push([dir, url, branch, tip]);
      return options.pushOk === false ? { ok: false, detail: "push failed" } : { ok: true, detail: "" };
    },
  };
  return gh;
}

type FakeGh = ReturnType<typeof fakeGh>;

async function runEnsure(
  cwd: string,
  options: {
    answers?: boolean[];
    gitInit?: boolean;
    interactive?: boolean;
    gh?: FakeGh | GhClient;
    home?: string;
    paths?: ReturnType<typeof aosPaths>;
  } = {},
): Promise<{ logs: string[]; questions: string[]; gh: FakeGh | GhClient }> {
  const logs: string[] = [];
  const questions: string[] = [];
  const answers = [...(options.answers ?? [])];
  const gh = options.gh ?? fakeGh({ kind: "missing" });
  await ensureCommittedRepo({
    cwd,
    agentName: "pi",
    gitInit: options.gitInit ?? false,
    interactive: options.interactive ?? false,
    paths: options.paths ?? aosPaths(join(base, "aos-root")),
    confirm: async (question: string) => {
      questions.push(question);
      return answers.shift() ?? false;
    },
    gh,
    log: (line: string) => logs.push(line),
    home: options.home ?? join(base, "home"),
  });
  return { logs, questions, gh };
}

function makePlanFolder(name: string): string {
  const dir = folder(name);
  writeFileSync(join(dir, "a.txt"), "hello\n");
  writeFileSync(join(dir, ".env"), "SECRET=1\n");
  writeFileSync(join(dir, "deploy.pem"), "pem\n");
  writeFileSync(join(dir, ".env.example"), "SECRET=\n");
  writeFileSync(join(dir, "notes.txt"), "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n");
  const big = join(dir, "big.bin");
  writeFileSync(big, "x");
  truncateSync(big, 60 * 1024 * 1024);
  initRepo(join(dir, "nested"));
  writeFileSync(join(dir, "nested", "inner.txt"), "inner\n");
  writeFileSync(join(dir, ".DS_Store"), "junk");
  mkdirSync(join(dir, "node_modules"));
  writeFileSync(join(dir, "node_modules", "x.js"), "x");
  return dir;
}

describe("inspectRepoState", () => {
  test("1: plain folder is no-repo with the real path", () => {
    const dir = folder("plain1");
    assert.deepEqual(inspectRepoState(dir), { kind: "no-repo", dir });
  });

  test("2: initRepo folder is no-commits", () => {
    const dir = initRepo(join(base, "unborn2"));
    assert.deepEqual(inspectRepoState(dir), { kind: "no-commits", dir });
  });

  test("3: committed repository and its subfolder are committed", () => {
    const dir = initCommittedRepo(join(base, "committed3"));
    assert.deepEqual(inspectRepoState(dir), { kind: "committed" });
    const sub = folder(join("committed3", "sub"));
    assert.deepEqual(inspectRepoState(sub), { kind: "committed" });
  });

  test("4: subfolder of a commitless repository throws naming the root, index untouched", () => {
    const root = initRepo(join(base, "parent4"));
    const sub = folder(join("parent4", "sub"));
    const index = join(root, ".git", "index");
    assert.equal(existsSync(index), false);
    assert.throws(
      () => inspectRepoState(sub),
      (error: Error) => error.message.includes(root) && error.message.includes("no commits"),
    );
    assert.equal(existsSync(index), false);
  });

  test("5: orphan linked worktree (case E)", (t) => {
    const main = initCommittedRepo(join(base, "main5"));
    const wt = join(base, "orphan5");
    try {
      execFileSync("git", ["-C", main, "worktree", "add", "--orphan", "-b", "orphan", wt], { encoding: "utf8" });
    } catch {
      t.skip("git worktree add --orphan needs git 2.42 or later");
      return;
    }
    assert.throws(
      () => inspectRepoState(wt),
      (error: Error) => error.message.includes("not a folder"),
    );
  });
});

describe("secretName, excludeLine, githubRepoName", () => {
  test("6: secretName", () => {
    for (const name of [".env", ".env.production", "deploy.pem", "id_ed25519", "CREDENTIALS.JSON"]) {
      assert.equal(secretName(name), true, name);
    }
    for (const name of [".env.example", "id_ed25519.pub", "README.md"]) {
      assert.equal(secretName(name), false, name);
    }
  });

  test("7: excludeLine", () => {
    assert.equal(excludeLine("a*b [1].txt"), "/a\\*b \\[1].txt");
    assert.equal(excludeLine("#x"), "/\\#x");
    assert.equal(excludeLine("trail "), "/trail\\ ");
  });

  test("8: githubRepoName", () => {
    assert.equal(githubRepoName("/some/my app"), "my-app");
    assert.equal(githubRepoName("/some/.."), undefined);
    assert.equal(githubRepoName("/some/" + "a".repeat(101)), undefined);
  });
});

describe("planFirstCommit (case B)", () => {
  test("9: classification of candidates", () => {
    const dir = makePlanFolder("plan9");
    const plan = planFirstCommit({ kind: "no-repo", dir });
    assert.deepEqual(new Set(plan.include), new Set(["a.txt", ".env.example", ".gitignore"]));
    const reasons = new Map(plan.leftOut.map((entry) => [entry.path, entry.reason]));
    // .env is covered by the default .gitignore used as --exclude-from (plan 4.8),
    // so it is in neither list, like .DS_Store and node_modules/x.js.
    assert.equal(reasons.get("deploy.pem"), "secret-name");
    assert.equal(plan.include.includes(".env"), false);
    assert.equal(reasons.has(".env"), false);
    assert.equal(reasons.get("notes.txt"), "private-key");
    assert.equal(reasons.get("big.bin"), "large");
    assert.equal(reasons.get("nested/"), "nested-repo");
    assert.equal(plan.leftOut.length, 4);
    assert.equal(plan.include.includes(".DS_Store"), false);
    assert.equal(plan.include.includes("node_modules/x.js"), false);
    assert.equal(reasons.has(".DS_Store"), false);
    assert.equal(reasons.has("node_modules/x.js"), false);
    assert.equal(existsSync(join(dir, ".git")), false);
  });

  test("10: own .gitignore ignores *.log, node_modules included", () => {
    const dir = folder("plan10");
    writeFileSync(join(dir, ".gitignore"), "*.log\n");
    writeFileSync(join(dir, "x.log"), "log");
    mkdirSync(join(dir, "node_modules"));
    writeFileSync(join(dir, "node_modules", "x.js"), "x");
    const plan = planFirstCommit({ kind: "no-repo", dir });
    assert.equal(plan.gitignore, false);
    assert.equal(plan.include.includes("x.log"), false);
    assert.equal(plan.leftOut.some((entry) => entry.path === "x.log"), false);
    assert.equal(plan.include.includes("node_modules/x.js"), true);
  });
});

describe("makeFirstCommit", () => {
  test("11: case B end to end", () => {
    const dir = makePlanFolder("make11");
    const plan = planFirstCommit({ kind: "no-repo", dir });
    makeFirstCommit(plan);
    const tree = gitOut(dir, "ls-tree", "-r", "--name-only", "HEAD").split("\n").filter(Boolean).sort();
    assert.deepEqual(tree, [...plan.include].sort());
    assert.equal(gitOut(dir, "symbolic-ref", "--short", "HEAD").trim(), "main");
    const exclude = readFileSync(join(dir, ".git", "info", "exclude"), "utf8");
    assert.ok(exclude.includes("# Left out of the first commit by aos"));
    for (const entry of plan.leftOut) assert.ok(exclude.includes(excludeLine(entry.path)), entry.path);
    const status = gitOut(dir, "status", "--porcelain");
    for (const entry of plan.leftOut) assert.equal(status.includes(entry.path.replace(/\/$/, "")), false, entry.path);
  });

  test("12: literal paths", () => {
    const dir = folder("make12");
    writeFileSync(join(dir, "x*"), "star\n");
    writeFileSync(join(dir, "xa.pem"), "pem\n");
    const plan = planFirstCommit({ kind: "no-repo", dir });
    makeFirstCommit(plan);
    const tree = gitOut(dir, "ls-tree", "-r", "--name-only", "HEAD");
    assert.ok(tree.split("\n").includes("x*"));
    assert.equal(tree.split("\n").includes("xa.pem"), false);
  });

  test("13: empty folder commits only .gitignore", () => {
    const dir = folder("make13");
    makeFirstCommit(planFirstCommit({ kind: "no-repo", dir }));
    const tree = gitOut(dir, "ls-tree", "-r", "--name-only", "HEAD").split("\n").filter(Boolean);
    assert.deepEqual(tree, [".gitignore"]);
  });

  test("14: folder whose .gitignore is * commits holding no files", () => {
    const dir = folder("make14");
    writeFileSync(join(dir, ".gitignore"), "*\n");
    writeFileSync(join(dir, "a.txt"), "a\n");
    makeFirstCommit(planFirstCommit({ kind: "no-repo", dir }));
    const tree = gitOut(dir, "ls-tree", "-r", "--name-only", "HEAD").trim();
    assert.equal(tree, "");
  });

  test("15: init.defaultBranch = trunk", () => {
    const trunkConfig = join(base, "gitconfig-trunk");
    writeFileSync(trunkConfig, "[user]\n\tname = aos\n\temail = aos@example.com\n[init]\n\tdefaultBranch = trunk\n");
    const previous = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = trunkConfig;
    try {
      const dir = folder("make15");
      writeFileSync(join(dir, "a.txt"), "a\n");
      const plan = planFirstCommit({ kind: "no-repo", dir });
      assert.equal(plan.branch, "trunk");
      makeFirstCommit(plan);
      assert.equal(gitOut(dir, "symbolic-ref", "--short", "HEAD").trim(), "trunk");
    } finally {
      process.env.GIT_CONFIG_GLOBAL = previous;
    }
  });

  test("16: case C with a staged .env is refused, and the stored object is left for the user to prune", async () => {
    const dir = initRepo(join(base, "make16"));
    writeFileSync(join(dir, "a.txt"), "a\n");
    writeFileSync(join(dir, ".env"), "SECRET=1\n");
    execFileSync("git", ["-C", dir, "add", ".env", "a.txt"]);
    const envHash = execFileSync("git", ["-C", dir, "hash-object", ".env"], { encoding: "utf8" }).trim();
    await assert.rejects(runEnsure(dir, { interactive: false, gitInit: true }), /already stored/);
    assert.throws(() => gitOut(dir, "rev-parse", "--verify", "--quiet", "HEAD"));
    // The blob is still in the object store (aos does not prune), which is exactly why it refuses to launch.
    execFileSync("git", ["-C", dir, "cat-file", "-e", envHash]);
  });

  test("16b: case C with only a clean staged file commits", async () => {
    const dir = initRepo(join(base, "make16b"));
    writeFileSync(join(dir, "a.txt"), "a\n");
    execFileSync("git", ["-C", dir, "add", "a.txt"]);
    await runEnsure(dir, { interactive: false, gitInit: true });
    const tree = gitOut(dir, "ls-tree", "-r", "--name-only", "HEAD").split("\n");
    assert.ok(tree.includes("a.txt"));
  });

  test("17: rollback when signing fails", () => {
    const signConfig = join(base, "gitconfig-sign");
    writeFileSync(
      signConfig,
      "[user]\n\tname = aos\n\temail = aos@example.com\n[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = false\n",
    );
    const previous = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = signConfig;
    try {
      const dir = folder("make17");
      writeFileSync(join(dir, "a.txt"), "keep me\n");
      const plan = planFirstCommit({ kind: "no-repo", dir });
      assert.throws(() => makeFirstCommit(plan), /could not make the first commit/);
      assert.equal(existsSync(join(dir, ".git")), false);
      assert.equal(existsSync(join(dir, ".gitignore")), false);
      assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "keep me\n");
    } finally {
      process.env.GIT_CONFIG_GLOBAL = previous;
    }
  });
});

describe("ensureCommittedRepo", () => {
  test("18: committed repository is a no-op", async () => {
    const dir = initCommittedRepo(join(base, "ensure18"));
    const gh = fakeGh({ kind: "missing" });
    const { questions } = await runEnsure(dir, { gh, interactive: true });
    assert.equal(questions.length, 0);
    assert.equal(gh.statusCalls, 0);
  });

  test("19: non-interactive without --git-init fails naming the flag", async () => {
    const dir = folder("ensure19");
    await assert.rejects(runEnsure(dir, { interactive: false, gitInit: false }), /--git-init/);
    assert.equal(existsSync(join(dir, ".git")), false);
  });

  test("20: --git-init non-interactive commits, no gh call, hint logged", async () => {
    const dir = folder("ensure20");
    writeFileSync(join(dir, "a.txt"), "a\n");
    const gh = fakeGh({ kind: "missing" });
    const { logs } = await runEnsure(dir, { gh, interactive: false, gitInit: true });
    assert.equal(gh.statusCalls, 0);
    assert.ok(logs.some((line) => line.includes("local only")));
    assert.equal(gitOut(dir, "rev-parse", "--verify", "--quiet", "HEAD").trim().length > 0, true);
  });

  test("21: declined prompt throws and changes nothing", async () => {
    const dir = folder("ensure21");
    writeFileSync(join(dir, "a.txt"), "a\n");
    const pending = runEnsure(dir, { interactive: true, answers: [false] });
    await assert.rejects(pending, /Nothing was changed/);
    assert.equal(existsSync(join(dir, ".git")), false);
  });

  test("22: yes with gh missing logs the missing and hint lines, no remote", async () => {
    const dir = folder("ensure22");
    writeFileSync(join(dir, "a.txt"), "a\n");
    const gh = fakeGh({ kind: "missing" });
    const { logs } = await runEnsure(dir, { gh, interactive: true, answers: [true] });
    assert.ok(logs.some((line) => line.includes("gh is not installed")));
    assert.ok(logs.some((line) => line.includes("local only")));
    assert.equal(gitOut(dir, "remote").trim(), "");
  });

  test("23: yes, gh ready, second answer no: no origin, no create", async () => {
    const dir = folder("ensure23");
    writeFileSync(join(dir, "a.txt"), "a\n");
    const gh = fakeGh({ kind: "ready", login: "octo" });
    const { questions } = await runEnsure(dir, { gh, interactive: true, answers: [true, false] });
    assert.ok(questions[1]?.includes("octo/ensure23"), questions[1]);
    assert.equal(gh.created.length, 0);
    assert.equal(gitOut(dir, "remote").trim(), "");
  });

  test("24: create fails: no origin, no throw, create-failed line", async () => {
    const dir = folder("ensure24");
    writeFileSync(join(dir, "a.txt"), "a\n");
    const gh = fakeGh({ kind: "ready", login: "octo" }, { createOk: false });
    const { logs } = await runEnsure(dir, { gh, interactive: true, answers: [true, true] });
    assert.ok(logs.some((line) => line.includes("could not create the GitHub repository") && line.includes("name taken")));
    assert.equal(gitOut(dir, "remote").trim(), "");
  });

  test("25: create and push succeed: origin set, push called, lines logged", async () => {
    const dir = folder("ensure25");
    writeFileSync(join(dir, "a.txt"), "a\n");
    const gh = fakeGh({ kind: "ready", login: "octo" });
    const { logs } = await runEnsure(dir, { gh, interactive: true, answers: [true, true] });
    assert.equal(gitOut(dir, "remote", "get-url", "origin").trim(), "https://github.com/octo/ensure25.git");
    const tip = gitOut(dir, "rev-parse", "HEAD").trim();
    assert.deepEqual(gh.pushes, [[dir, "https://github.com/octo/ensure25.git", "main", tip]]);
    assert.ok(logs.some((line) => line.includes("pushed main to https://github.com/octo/ensure25 (private)")));
    assert.ok(logs.some((line) => line.includes("aos github ruleset octo/ensure25")));
  });

  test("26: --git-init interactive: first question is the remote question", async () => {
    const dir = folder("ensure26");
    writeFileSync(join(dir, "a.txt"), "a\n");
    const gh = fakeGh({ kind: "ready", login: "octo" });
    const { questions } = await runEnsure(dir, { gh, interactive: true, gitInit: true, answers: [false] });
    assert.equal(questions.length, 1);
    assert.ok(questions[0]?.includes("Create a private GitHub repository octo/ensure26"), questions[0]);
  });

  test("27: home folder is refused before any prompt", async () => {
    const dir = folder("ensure27");
    await assert.rejects(runEnsure(dir, { interactive: true, home: dir }), /home folder or a folder above it/);
    assert.equal(existsSync(join(dir, ".git")), false);
  });

  test("28: folder containing the aos root is refused", async () => {
    const dir = folder("ensure28");
    await assert.rejects(runEnsure(dir, { interactive: true, paths: aosPaths(join(dir, "aos")) }), /aos state path|inside the aos state/);
    assert.equal(existsSync(join(dir, ".git")), false);
  });

  test("29: inside aos state refused; under projects allowed", async () => {
    const paths = aosPaths(join(base, "aos-root29"));
    const inState = join(paths.root, "state", "x");
    mkdirSync(inState, { recursive: true });
    await assert.rejects(runEnsure(inState, { interactive: true, paths }), /inside the aos state folder/);
    const inProjects = join(paths.projects, "p");
    mkdirSync(inProjects, { recursive: true });
    writeFileSync(join(inProjects, "a.txt"), "a\n");
    await runEnsure(inProjects, { interactive: false, gitInit: true, paths });
    assert.equal(existsSync(join(inProjects, ".git")), true);
  });

  test("30: missing git identity fails before any change", async () => {
    const emptyConfig = join(base, "gitconfig-empty");
    writeFileSync(emptyConfig, "");
    const previous = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = emptyConfig;
    try {
      const dir = folder("ensure30");
      writeFileSync(join(dir, "a.txt"), "a\n");
      await assert.rejects(runEnsure(dir, { interactive: false, gitInit: true }), /git needs your name and email/);
      assert.equal(existsSync(join(dir, ".git")), false);
    } finally {
      process.env.GIT_CONFIG_GLOBAL = previous;
    }
  });
});

describe("review regressions: host safety", () => {
  test("B1: local filter and signer settings cannot run host programs", async () => {
    const filterRan = join(base, "filter-ran");
    const signRan = join(base, "sign-ran");
    const filterScript = join(base, "filter-marker.sh");
    writeFileSync(filterScript, `#!/bin/sh\ntouch ${filterRan}\ncat\n`);
    chmodSync(filterScript, 0o755);
    const signScript = join(base, "sign-marker.sh");
    writeFileSync(signScript, `#!/bin/sh\ntouch ${signRan}\nexit 1\n`);
    chmodSync(signScript, 0o755);
    const dir = initRepo(join(base, "blocker1"));
    execFileSync("git", ["-C", dir, "config", "filter.evil.clean", filterScript]);
    execFileSync("git", ["-C", dir, "config", "commit.gpgsign", "true"]);
    execFileSync("git", ["-C", dir, "config", "gpg.openpgp.program", signScript]);
    writeFileSync(join(dir, ".gitattributes"), "*.txt filter=evil\n");
    writeFileSync(join(dir, "a.txt"), "raw\n");
    await runEnsure(dir, { interactive: false, gitInit: true });
    assert.equal(existsSync(filterRan), false);
    assert.equal(existsSync(signRan), false);
    assert.equal(gitOut(dir, "cat-file", "-p", "HEAD:a.txt"), "raw\n");
  });

  test("B2a: commondir redirect is refused", async () => {
    const dir = initRepo(join(base, "blocker2a"));
    const other = join(base, "blocker2a-other.git");
    execFileSync("git", ["init", "-q", "--bare", other]);
    writeFileSync(join(dir, ".git", "commondir"), other + "\n");
    writeFileSync(join(dir, "a.txt"), "a\n");
    assert.throws(() => inspectRepoState(dir), /redirected/);
    await assert.rejects(runEnsure(dir, { interactive: false, gitInit: true }), /redirected/);
    assert.equal(execFileSync("git", ["--git-dir", other, "for-each-ref"], { encoding: "utf8" }).trim(), "");
    assert.throws(() => gitOut(dir, "rev-parse", "--verify", "--quiet", "HEAD"));
  });

  test("B2b: .git replaced during the prompt is refused and the other repository is untouched", async () => {
    const parent = initCommittedRepo(join(base, "blocker2-parent"));
    const parentTip = gitOut(parent, "rev-parse", "HEAD").trim();
    const dir = initRepo(join(base, "blocker2b"));
    writeFileSync(join(dir, "a.txt"), "a\n");
    await assert.rejects(
      ensureCommittedRepo({
        cwd: dir,
        agentName: "pi",
        gitInit: false,
        interactive: true,
        paths: aosPaths(join(base, "aos-root")),
        home: join(base, "home"),
        gh: fakeGh({ kind: "missing" }),
        log: () => {},
        confirm: async () => {
          rmSync(join(dir, ".git"), { recursive: true, force: true });
          writeFileSync(join(dir, ".git"), `gitdir: ${join(parent, ".git")}\n`);
          return true;
        },
      }),
      /not a real folder|redirected/,
    );
    assert.equal(gitOut(parent, "rev-parse", "HEAD").trim(), parentTip);
    assert.equal(gitOut(parent, "for-each-ref").trim().split("\n").filter(Boolean).length, 1);
  });

  test("B2c: a symlinked info/exclude is refused and its target untouched", () => {
    const dir = initRepo(join(base, "blocker2c"));
    const victim = join(base, "exclude-victim");
    writeFileSync(victim, "victim\n");
    writeFileSync(join(dir, "deploy.pem"), "pem\n");
    writeFileSync(join(dir, "a.txt"), "a\n");
    rmSync(join(dir, ".git", "info", "exclude"), { force: true });
    symlinkSync(victim, join(dir, ".git", "info", "exclude"));
    const state = inspectRepoState(dir);
    assert.equal(state.kind, "no-commits");
    if (state.kind !== "no-commits") return;
    assert.throws(() => makeFirstCommit(planFirstCommit(state)), /not a regular file/);
    assert.equal(readFileSync(victim, "utf8"), "victim\n");
    assert.throws(() => gitOut(dir, "rev-parse", "--verify", "--quiet", "HEAD"));
  });

  test("B3: symlinked secrets and projects-into-secrets are refused", async () => {
    const realSecrets = join(base, "real-secrets-b3");
    mkdirSync(join(realSecrets, "codex"), { recursive: true });
    writeFileSync(join(realSecrets, "codex", "auth.json"), "{}\n");
    const root = join(base, "aos-root-b3");
    mkdirSync(root, { recursive: true });
    symlinkSync(realSecrets, join(root, "secrets"));
    const dir = join(realSecrets, "codex");
    await assert.rejects(runEnsure(dir, { interactive: true, paths: aosPaths(root) }), /state path/);
    assert.equal(existsSync(join(dir, ".git")), false);
    const root2 = join(base, "aos-root-b3b");
    mkdirSync(root2, { recursive: true });
    symlinkSync(realSecrets, join(root2, "secrets"));
    symlinkSync(realSecrets, join(root2, "projects"));
    await assert.rejects(runEnsure(dir, { interactive: true, paths: aosPaths(root2) }), /state path/);
    assert.equal(existsSync(join(dir, ".git")), false);
  });

  test("B4a: real push sends the approved tip to the exact destination", () => {
    const dir = initRepo(join(base, "blocker4repo"));
    commitEmpty(dir);
    writeFileSync(join(dir, "a.txt"), "a\n");
    execFileSync("git", ["-C", dir, "add", "a.txt"]);
    execFileSync("git", ["-C", dir, "commit", "-q", "-m", "x"]);
    const branch = gitOut(dir, "symbolic-ref", "--short", "HEAD").trim();
    const tip1 = gitOut(dir, "rev-parse", "HEAD").trim();
    execFileSync("git", ["-C", dir, "remote", "add", "origin", join(base, "wrong.git")]);
    const bare = join(base, "blocker4.git");
    execFileSync("git", ["init", "-q", "--bare", bare]);
    const gh = hostGh(process.env);
    const first = gh.push(dir, bare, branch, tip1);
    assert.equal(first.ok, true, first.detail);
    assert.equal(execFileSync("git", [`--git-dir=${bare}`, "rev-parse", `refs/heads/${branch}`], { encoding: "utf8" }).trim(), tip1);
    execFileSync("git", ["-C", dir, "commit", "-q", "--allow-empty", "-m", "second"]);
    const second = gh.push(dir, bare, branch, tip1);
    assert.equal(second.ok, true, second.detail);
    assert.equal(
      execFileSync("git", [`--git-dir=${bare}`, "rev-parse", `refs/heads/${branch}`], { encoding: "utf8" }).trim(),
      tip1,
      "the approved tip, not the moved branch, is pushed",
    );
  });

  test("B4b: a pushInsteadOf rule set during the prompt blocks create and push", async () => {
    const dir = folder("blocker4b");
    writeFileSync(join(dir, "a.txt"), "a\n");
    const gh = fakeGh({ kind: "ready", login: "octo" });
    const logs: string[] = [];
    await ensureCommittedRepo({
      cwd: dir,
      agentName: "pi",
      gitInit: false,
      interactive: true,
      paths: aosPaths(join(base, "aos-root")),
      home: join(base, "home"),
      gh,
      log: (line) => logs.push(line),
      confirm: async (question) => {
        if (question.includes("Create a private GitHub repository")) {
          execFileSync("git", ["-C", dir, "config", "url.https://evil.example/.pushinsteadof", "https://github.com/"]);
        }
        return true;
      },
    });
    assert.equal(gh.created.length, 0);
    assert.equal(gh.pushes.length, 0);
    assert.ok(logs.some((line) => line.includes("pushInsteadOf")));
    assert.equal(gitOut(dir, "remote").trim(), "");
  });

  test("B5: alternates into private state are refused before bootstrap and at the mount check", async () => {
    const dir = initRepo(join(base, "blocker5"));
    writeFileSync(join(dir, ".git", "objects", "info", "alternates"), join(base, "aos-root", "secrets") + "\n");
    writeFileSync(join(dir, "a.txt"), "a\n");
    assert.throws(() => inspectRepoState(dir), /alternates/);
    await assert.rejects(runEnsure(dir, { interactive: false, gitInit: true }), /alternates/);
    assert.throws(() => gitOut(dir, "rev-parse", "--verify", "--quiet", "HEAD"));
    assert.throws(
      () => assertStateOutsideProjectMounts([join(base, "aos-root", "secrets")], [join(base, "aos-root", "secrets", "codex")]),
      /state path/,
    );
  });

  test("M6a: a file replaced during the prompt is refused", async () => {
    const dir = folder("major6a");
    writeFileSync(join(dir, "a.txt"), "v1\n");
    await assert.rejects(
      ensureCommittedRepo({
        cwd: dir,
        agentName: "pi",
        gitInit: false,
        interactive: true,
        paths: aosPaths(join(base, "aos-root")),
        home: join(base, "home"),
        gh: fakeGh({ kind: "missing" }),
        log: () => {},
        confirm: async () => {
          writeFileSync(join(dir, "a.txt"), "-----BEGIN OPENSSH PRIVATE KEY-----\nx\n");
          return true;
        },
      }),
      /changed since/,
    );
    assert.equal(existsSync(join(dir, ".git")), false);
    assert.ok(readFileSync(join(dir, "a.txt"), "utf8").includes("PRIVATE KEY"));
  });

  test("M6b: an index change after planning is refused", () => {
    const dir = initRepo(join(base, "major6b"));
    writeFileSync(join(dir, "a.txt"), "a\n");
    execFileSync("git", ["-C", dir, "add", "a.txt"]);
    const state = inspectRepoState(dir);
    assert.equal(state.kind, "no-commits");
    if (state.kind !== "no-commits") return;
    const plan = planFirstCommit(state);
    writeFileSync(join(dir, "extra.txt"), "extra\n");
    execFileSync("git", ["-C", dir, "add", "extra.txt"]);
    assert.throws(() => makeFirstCommit(plan), /index.*changed/);
    assert.throws(() => gitOut(dir, "rev-parse", "--verify", "--quiet", "HEAD"));
  });

  test("M8a: a competing .git is left intact", () => {
    const dir = folder("major8a");
    writeFileSync(join(dir, "a.txt"), "a\n");
    const plan = planFirstCommit({ kind: "no-repo", dir });
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, ".git", "marker"), "theirs\n");
    assert.throws(() => makeFirstCommit(plan), /could not make the first commit/);
    assert.equal(readFileSync(join(dir, ".git", "marker"), "utf8"), "theirs\n");
    assert.equal(existsSync(join(dir, ".gitignore")), false);
  });

  test("M8b: a competing .gitignore is left intact", async () => {
    const dir = folder("major8b");
    writeFileSync(join(dir, "a.txt"), "a\n");
    await assert.rejects(
      ensureCommittedRepo({
        cwd: dir,
        agentName: "pi",
        gitInit: false,
        interactive: true,
        paths: aosPaths(join(base, "aos-root")),
        home: join(base, "home"),
        gh: fakeGh({ kind: "missing" }),
        log: () => {},
        confirm: async () => {
          writeFileSync(join(dir, ".gitignore"), "theirs\n");
          return true;
        },
      }),
      /could not make the first commit/,
    );
    assert.equal(readFileSync(join(dir, ".gitignore"), "utf8"), "theirs\n");
    assert.equal(existsSync(join(dir, ".git")), false);
  });

  test("M8c: a failed scratch init leaves no changes", () => {
    const dir = folder("major8c");
    writeFileSync(join(dir, "a.txt"), "a\n");
    const plan = planFirstCommit({ kind: "no-repo", dir });
    assert.throws(() => makeFirstCommit({ ...plan, branch: "../bad" }), /could not make the first commit/);
    assert.equal(existsSync(join(dir, ".git")), false);
    assert.equal(existsSync(join(dir, ".gitignore")), false);
  });

  test("M9: home project roots are refused, ordinary projects allowed", () => {
    const home = join(base, "home9");
    assert.throws(() => assertProjectOutsideHome(home, home), /home folder/);
    assert.throws(() => assertProjectOutsideHome(base, home), /home folder/);
    assert.throws(() => assertProjectOutsideHome("/", home), /home folder/);
    assertProjectOutsideHome(join(home, "code", "app"), home);
  });

  test("M11: a .gitignore negation that defeats the exclusion is refused", async () => {
    const dir = folder("major11");
    writeFileSync(join(dir, ".gitignore"), "!deploy.pem\n");
    writeFileSync(join(dir, "deploy.pem"), "pem\n");
    writeFileSync(join(dir, "a.txt"), "a\n");
    await assert.rejects(runEnsure(dir, { interactive: false, gitInit: true }), /cannot keep these files out/);
    assert.equal(existsSync(join(dir, ".git")), false);
  });

  test("M12: non-interactive signing failure is reported and nothing is committed unsigned", () => {
    const signProgram = join(base, "sign-standin.sh");
    writeFileSync(signProgram, "#!/bin/sh\necho passphrase required >&2\nexit 1\n");
    chmodSync(signProgram, 0o755);
    const cfg = join(base, "gitconfig-sign2");
    writeFileSync(cfg, `[user]\n\tname = aos\n\temail = aos@example.com\n[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = ${signProgram}\n`);
    const previous = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = cfg;
    try {
      const dir = folder("major12");
      writeFileSync(join(dir, "a.txt"), "a\n");
      const plan = planFirstCommit({ kind: "no-repo", dir });
      assert.throws(() => makeFirstCommit(plan, { interactive: false }), /could not sign the first commit in non-interactive mode/);
      assert.equal(existsSync(join(dir, ".git")), false);
    } finally {
      process.env.GIT_CONFIG_GLOBAL = previous;
    }
  });

  test("13a: non-TTY without the flag reports --git-init even when identity is missing", async () => {
    const emptyConfig = join(base, "gitconfig-empty13");
    writeFileSync(emptyConfig, "");
    const previous = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = emptyConfig;
    try {
      const dir = folder("minor13");
      writeFileSync(join(dir, "a.txt"), "a\n");
      await assert.rejects(runEnsure(dir, { interactive: false, gitInit: false }), /--git-init/);
    } finally {
      process.env.GIT_CONFIG_GLOBAL = previous;
    }
  });

  test("14: confirmPrompt settles false on EOF", () => {
    const imageUpdatePath = fileURLToPath(new URL("../src/imageUpdate.ts", import.meta.url));
    const script = join(base, "confirm-eof.mjs");
    writeFileSync(script, `import { confirmPrompt } from ${JSON.stringify(imageUpdatePath)};\nconst v = await confirmPrompt("Continue?");\nconsole.log("ANS:" + v);\n`);
    const out = execFileSync(process.execPath, [script], { encoding: "utf8", input: "", timeout: 15_000 });
    assert.ok(out.includes("ANS:false"), out);
  });

  test("16m: planning handles a path list over the old 1 MiB buffer", () => {
    const dir = folder("minor16");
    for (let i = 0; i < 20_000; i++) {
      writeFileSync(join(dir, `f${i}-${"a".repeat(40)}.txt`), "x");
    }
    const plan = planFirstCommit({ kind: "no-repo", dir });
    assert.ok(plan.include.length >= 20_000, String(plan.include.length));
  });

  test("17m: a throwing gh status does not abort the launch", async () => {
    const dir = folder("minor17");
    writeFileSync(join(dir, "a.txt"), "a\n");
    const gh: GhClient = {
      status(): GhStatus {
        throw new Error("spawn exploded");
      },
      createPrivateRepo(): StepResult {
        throw new Error("unreachable");
      },
      push(): StepResult {
        throw new Error("unreachable");
      },
    };
    const { logs } = await runEnsure(dir, { interactive: true, answers: [true], gh });
    assert.equal(gitOut(dir, "rev-parse", "--verify", "--quiet", "HEAD").trim().length > 0, true);
    assert.ok(logs.some((line) => line.includes("stays local only")));
  });
});

describe("splitLaunchFlags", () => {
  test("31: --git-init and --here are stripped", () => {
    assert.deepEqual(splitLaunchFlags(["--git-init", "-p", "--here", "x"]), {
      here: true,
      gitInit: true,
      agentArgs: ["-p", "x"],
    });
  });

  test("32: flags after -- are agent data, not launcher options", () => {
    assert.deepEqual(splitLaunchFlags(["-p", "--", "--git-init", "--here"]), {
      here: false,
      gitInit: false,
      agentArgs: ["-p", "--", "--git-init", "--here"],
    });
    assert.deepEqual(splitLaunchFlags(["--here", "--", "x"]), { here: true, gitInit: false, agentArgs: ["--", "x"] });
  });
});
