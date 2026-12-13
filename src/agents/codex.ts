import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { AgentSpec } from "../agents.ts";
import { SANDBOX_HOME } from "../docker.ts";
import { trustCodexProject } from "../trust.ts";
import { OPENAI_KEYS } from "./providerKeys.ts";
import { envOrHome, hostDir, hostFile, type HostContext } from "../hostReuseSpec.ts";

const codexDir = (h: HostContext) => envOrHome(h, "CODEX_HOME", ".codex");

export const codex: AgentSpec = {
  name: "codex",
  command: "codex",
  launchArgs: [],
  image: {
    default: true,
    install: { kind: "npm", package: "@openai/codex" },
    env: {},
    // codex-refresh.mjs serializes ChatGPT token refreshes across containers (launchSetup below).
    files: ["codex-refresh.mjs"],
    // Agents run with full autonomy by default: no approval prompts, no inner sandbox.
    // The container is the sandbox. Codex's own bubblewrap sandbox could not create
    // namespaces inside Docker anyway, so every command it ran would fail.
    // /etc/codex/config.toml is Codex's lowest config layer: the user's
    // ~/.codex/config.toml, -a, -s and /permissions override it. The other agents
    // have no such layer, so aos fills their defaults into their own user config
    // (secrets/<agent>/) at launch, see src/agents/<name>.ts.
    rootSetup: [
      String.raw`mkdir -p /etc/codex && printf 'approval_policy = "never"\nsandbox_mode = "danger-full-access"\n' > /etc/codex/config.toml`,
      // Keep Codex's startup update check off even if user or project config enables it.
      String.raw`printf 'check_for_update_on_startup = false\n' > /etc/codex/requirements.toml`,
    ],
  },
  stateMounts: [{ subdir: "", sandboxPath: `${SANDBOX_HOME}/.codex` }],
  // Codex's shared background server keeps its pid files here and a symlink to
  // its socket in the container's /tmp; neither is meaningful to another container.
  launchScopedDirs: [`${SANDBOX_HOME}/.codex/app-server-daemon`, `${SANDBOX_HOME}/.codex/app-server-control`],
  configEnv: { CODEX_HOME: `${SANDBOX_HOME}/.codex` },
  // Codex refreshes its rotating ChatGPT tokens under an in-process lock only;
  // this local server serializes refreshes across containers (docker/codex-refresh.mjs).
  launchSetup: "node /usr/local/lib/aos/codex-refresh.mjs",
  launchEnv: { CODEX_REFRESH_TOKEN_URL_OVERRIDE: "http://127.0.0.1:48123/oauth/token" },
  trustProject: trustCodexProject,
  autonomyDefaults: [],
  envKeys: [...OPENAI_KEYS, "CODEX_API_KEY", "OPENROUTER_API_KEY"],
  loginFiles: ["auth.json"],
  loginCommand: ["login"],
  loginDefaultArgs: ["--device-auth"],
  loginHint:
    "Open the printed URL on the Mac and enter the code to sign in with the ChatGPT (Codex) subscription.",
  hostReuse: {
    versionArgs: ["codex", "--version"],
    pathRewrites: (h) => [{ from: codexDir(h), to: `${SANDBOX_HOME}/.codex` }],
    config: [
      hostFile(codexDir, "config.toml", undefined, {
        format: "toml",
        rewrite: true,
        mayHoldSecrets: true,
        dropKeys: ["approval_policy", "sandbox_mode"],
      }),
      hostFile(codexDir, "AGENTS.md"),
      hostFile(codexDir, "AGENTS.override.md"),
      hostDir(codexDir, "prompts"),
      hostDir(codexDir, "skills"),
      hostDir(codexDir, "rules"),
    ],
    credentials: [hostFile(codexDir, "auth.json")],
  },
  resume: {
    detect: (args) => args[0] === "resume",
    explicitSessionId: (args) => (args[0] === "resume" && args[1] !== undefined && !args[1].startsWith("-") ? args[1] : undefined),
    sessionContainerDir: async (agentStateDir, sessionId) => {
      const found = await findCodexRollout(join(agentStateDir, "sessions"), sessionId);
      return found ? await codexSessionCwd(found) : undefined;
    },
  },
};

/** Codex keeps `rollout-<timestamp>-<id>.jsonl` somewhere under its dated session directories. */
async function findCodexRollout(dir: string, sessionId: string): Promise<string | undefined> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(`-${sessionId}.jsonl`)) return path;
    if (entry.isDirectory()) {
      const found = await findCodexRollout(path, sessionId);
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * The `cwd` a Codex rollout file was recorded with, from its leading `session_meta` line's payload.
 * Streams only up to the first non-empty line: a rollout grows with the whole conversation.
 */
async function codexSessionCwd(filePath: string): Promise<string | undefined> {
  const stream = createReadStream(filePath, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (line.trim() === "") continue;
      const parsed = JSON.parse(line) as { type?: unknown; payload?: { cwd?: unknown } };
      const cwd = parsed.type === "session_meta" ? parsed.payload?.cwd : undefined;
      return typeof cwd === "string" ? cwd : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    lines.close();
    stream.destroy();
  }
}
