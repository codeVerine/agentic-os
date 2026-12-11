import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { contextHash, imageProblem, parseAgentsLabel } from "../src/docker.ts";

describe("contextHash", () => {
  const root = mkdtempSync(join(tmpdir(), "aos-context-"));
  after(() => rmSync(root, { recursive: true, force: true }));

  const context = (name: string, files: Record<string, string>): string => {
    const dir = join(root, name);
    mkdirSync(dir);
    for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), content);
    return dir;
  };

  test("is stable for identical contents and changes when the text or any file changes", () => {
    const a = context("a", { "Dockerfile.template": "FROM node", "codex-refresh.mjs": "one" });
    const b = context("b", { "codex-refresh.mjs": "one", "Dockerfile.template": "FROM node" });
    const edited = context("edited", { "Dockerfile.template": "FROM node", "codex-refresh.mjs": "two" });
    const added = context("added", { "Dockerfile.template": "FROM node", "codex-refresh.mjs": "one", "extra.sh": "" });
    const renamed = context("renamed", { "Dockerfile.template": "FROM node", "codex-refresh2.mjs": "one" });
    assert.equal(contextHash("FROM node", a), contextHash("FROM node", b));
    for (const other of [edited, added, renamed]) assert.notEqual(contextHash("FROM node", other), contextHash("FROM node", a));
    assert.notEqual(contextHash("FROM debian", a), contextHash("FROM node", a));
  });

  test("ignores the lock file, hidden files and editor backups that the build context excludes", () => {
    const clean = context("clean", { "Dockerfile.template": "FROM node", "codex-refresh.mjs": "one" });
    const cluttered = context("cluttered", {
      "Dockerfile.template": "FROM node",
      "codex-refresh.mjs": "one",
      "agents.lock.json": "{}",
      ".DS_Store": "finder",
      ".dockerignore": "**/.*",
      "Dockerfile.template~": "backup",
    });
    mkdirSync(join(cluttered, ".git"));
    assert.equal(contextHash("FROM node", cluttered), contextHash("FROM node", clean));
    const otherLock = context("otherlock", {
      "Dockerfile.template": "FROM node",
      "codex-refresh.mjs": "one",
      "agents.lock.json": "{ \"claude\": { \"version\": \"9.9.9\" } }",
    });
    assert.equal(contextHash("FROM node", otherLock), contextHash("FROM node", clean));
  });
});

describe("parseAgentsLabel", () => {
  test("parses a comma list and rejects missing or malformed values", () => {
    assert.deepEqual(parseAgentsLabel("claude,codex"), ["claude", "codex"]);
    assert.equal(parseAgentsLabel(undefined), undefined);
    assert.equal(parseAgentsLabel(""), undefined);
    assert.equal(parseAgentsLabel("Claude"), undefined);
    assert.equal(parseAgentsLabel("claude,"), undefined);
    assert.equal(parseAgentsLabel("claude,,codex"), undefined);
  });
});

describe("imageProblem", () => {
  const ids = { uid: 501, gid: 20 };
  const hashFor = (agents: readonly string[]): string | undefined => (agents.join(",") === "claude" ? "abc" : undefined);
  const current = { User: "501:20", Labels: { "aos.context-hash": "abc", "aos.agents": "claude" } };

  test("accepts an image built for this user from the shipped context", () => {
    assert.equal(imageProblem(current, ids, hashFor), undefined);
  });

  test("asks for a build when the image is missing", () => {
    assert.match(imageProblem(undefined, ids, hashFor) ?? "", /is not built\. Run "aos image build" first/);
  });

  test("asks for a rebuild when the image user differs", () => {
    assert.match(imageProblem({ ...current, User: "" }, ids, hashFor) ?? "", /runs as root, but this Mac user is 501:20/);
  });

  test("asks for a rebuild when the agents label is missing (an older aos built it)", () => {
    for (const config of [{ User: "501:20", Labels: null }, { User: "501:20" }, { User: "501:20", Labels: { "aos.context-hash": "abc" } }]) {
      assert.match(imageProblem(config, ids, hashFor) ?? "", /has no agent list, so an older aos built it\. Run "aos image build" again/);
    }
  });

  test("asks for a rebuild when the image lists an agent this aos does not know", () => {
    const config = { User: "501:20", Labels: { "aos.context-hash": "abc", "aos.agents": "claude,nope" } };
    assert.match(imageProblem(config, ids, hashFor) ?? "", /has agents this aos does not know \(claude, nope\)\. Run "aos image build" again/);
  });

  test("asks for a rebuild when the context hash label differs", () => {
    const config = { ...current, Labels: { "aos.context-hash": "old", "aos.agents": "claude" } };
    assert.match(imageProblem(config, ids, hashFor) ?? "", /different version of aos's docker\/ directory\. Run "aos image update" or "aos image build" again/);
  });
});
