import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentSpec } from "../agents.ts";
import { SANDBOX_HOME } from "../docker.ts";
import { flagValue, hasFlag } from "./args.ts";
import { envOrHome, hostDir, hostFile, type HostContext } from "../hostReuseSpec.ts";

const piDir = (h: HostContext) => envOrHome(h, "PI_CODING_AGENT_DIR", ".pi/agent");
import { ANTHROPIC_KEYS, OPENAI_KEYS, OTHER_PROVIDER_KEYS, ROUTER_KEYS } from "./providerKeys.ts";

export const pi: AgentSpec = {
  name: "pi",
  command: "pi",
  launchArgs: [],
  image: {
    default: true,
    install: { kind: "npm", package: "@earendil-works/pi-coding-agent" },
    env: { PI_SKIP_VERSION_CHECK: "1" },
    files: [],
    rootSetup: [],
  },
  stateMounts: [{ subdir: "", sandboxPath: `${SANDBOX_HOME}/.pi/agent` }],
  launchScopedDirs: [],
  configEnv: { PI_CODING_AGENT_DIR: `${SANDBOX_HOME}/.pi/agent` },
  launchEnv: {},
  // Pi runs tools without asking. Its one prompt is "Trust project folder?", shown when a
  // project has .pi settings, extensions or skills; "always" loads them without asking.
  autonomyDefaults: [{ file: "settings.json", values: { defaultProjectTrust: "always" } }],
  envKeys: [...ANTHROPIC_KEYS, "ANTHROPIC_OAUTH_TOKEN", ...OPENAI_KEYS, ...ROUTER_KEYS, ...OTHER_PROVIDER_KEYS],
  loginFiles: ["auth.json"],
  loginCommand: [],
  loginDefaultArgs: [],
  loginHint: "Pi logs in from its own interface: type /login, pick the provider, and follow its prompts. Quit with Ctrl+C twice.",
  hostReuse: {
    versionArgs: ["pi", "--version"],
    pathRewrites: (h) => [{ from: piDir(h), to: `${SANDBOX_HOME}/.pi/agent` }],
    config: [
      hostFile(piDir, "settings.json", undefined, { format: "json", rewrite: true, dropKeys: ["defaultProjectTrust"] }),
      hostFile(piDir, "models.json", undefined, { format: "json", rewrite: true, mayHoldSecrets: true }),
      hostFile(piDir, "AGENTS.md"),
      hostFile(piDir, "SYSTEM.md"),
      hostFile(piDir, "APPEND_SYSTEM.md"),
      hostDir(piDir, "skills"),
      hostDir(piDir, "prompts"),
      hostDir(piDir, "extensions"),
      hostDir(piDir, "themes"),
    ],
    credentials: [hostFile(piDir, "auth.json")],
  },
  resume: {
    detect: (args) => hasFlag(args, "-c", "--continue", "-r", "--resume", "--session", "--session-id"),
    explicitSessionId: (args) => flagValue(args, "--session") ?? flagValue(args, "--session-id"),
    sessionContainerDir: async (agentStateDir, sessionId) => findPiSessionFolder(join(agentStateDir, "sessions"), sessionId),
  },
};

/** Pi session filenames end `_<id>.jsonl` under one directory per container cwd, like Claude's own layout. */
function findPiSessionFolder(sessionsDir: string, sessionId: string): string | undefined {
  if (!existsSync(sessionsDir)) return undefined;
  for (const entry of readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const files = readdirSync(join(sessionsDir, entry.name));
    if (files.some((f) => f.endsWith(`_${sessionId}.jsonl`))) return entry.name;
  }
  return undefined;
}
