import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { AgentSpec } from "../agents.ts";
import { SANDBOX_HOME } from "../docker.ts";
import { flagValue, hasFlag } from "./args.ts";
import { envOrHome, hostDir, hostFile, type HostContext } from "../hostReuseSpec.ts";

const claudeDir = (h: HostContext) => envOrHome(h, "CLAUDE_CONFIG_DIR", ".claude");
import { ANTHROPIC_KEYS } from "./providerKeys.ts";

export const claude: AgentSpec = {
  name: "claude",
  command: "claude",
  launchArgs: [],
  image: {
    default: true,
    install: { kind: "npm", package: "@anthropic-ai/claude-code" },
    // Claude Code's background auto-updater would replace the pinned CLI.
    env: { DISABLE_AUTOUPDATER: "1" },
    files: [],
    rootSetup: [],
  },
  stateMounts: [{ subdir: "", sandboxPath: `${SANDBOX_HOME}/.claude` }],
  launchScopedDirs: [],
  // Without CLAUDE_CONFIG_DIR, Claude Code keeps .claude.json in $HOME, outside the mount.
  configEnv: { CLAUDE_CONFIG_DIR: `${SANDBOX_HOME}/.claude` },
  // Claude Code asks "Do you trust this folder?" for every new project directory. This
  // variable, which Claude Code sets for its own sandboxed runners, marks the workspace
  // trusted. The image and every project mount are already the sandbox.
  launchEnv: { CLAUDE_CODE_SANDBOXED: "1" },
  autonomyDefaults: [
    {
      file: "settings.json",
      values: { permissions: { defaultMode: "bypassPermissions" }, skipDangerousModePermissionPrompt: true },
    },
  ],
  envKeys: [...ANTHROPIC_KEYS, "CLAUDE_CODE_OAUTH_TOKEN"],
  loginFiles: [".credentials.json"],
  loginCommand: ["auth", "login"],
  loginDefaultArgs: [],
  loginHint: "Open the printed URL on the Mac, sign in with the Claude subscription, and paste the code back here.",
  hostReuse: {
    versionArgs: ["claude", "--version"],
    pathRewrites: (h) => [{ from: claudeDir(h), to: `${SANDBOX_HOME}/.claude` }],
    config: [
      hostFile(claudeDir, "settings.json", undefined, {
        format: "json",
        rewrite: true,
        mayHoldSecrets: true,
        dropKeys: ["permissions.defaultMode", "skipDangerousModePermissionPrompt", "sandbox"],
      }),
      hostFile(claudeDir, "CLAUDE.md"),
      hostDir(claudeDir, "agents"),
      hostDir(claudeDir, "commands"),
      hostDir(claudeDir, "skills"),
      hostDir(claudeDir, "output-styles"),
      hostDir(claudeDir, "hooks"),
      hostFile(claudeDir, "plugins/installed_plugins.json", undefined, { format: "json", rewrite: true }),
      hostFile(claudeDir, "plugins/known_marketplaces.json", undefined, { format: "json", rewrite: true }),
      hostDir(claudeDir, "plugins/marketplaces"),
      hostDir(claudeDir, "plugins/cache"),
      {
        kind: "file",
        source: (h) => (h.env.CLAUDE_CONFIG_DIR?.trim() ? join(claudeDir(h), ".claude.json") : join(h.home, ".claude.json")),
        root: (h) => (h.env.CLAUDE_CONFIG_DIR?.trim() ? claudeDir(h) : h.home),
        target: ".claude.json",
        format: "json",
        jsonKeys: ["mcpServers"],
        rewrite: true,
        mayHoldSecrets: true,
      },
    ],
    credentials: [hostFile(claudeDir, ".credentials.json")],
    credentialHint:
      'Claude Code on a Mac keeps its login in the Keychain, and aos does not read the Keychain. Run "aos secrets login claude" to log in the containers.',
  },
  resume: {
    detect: (args) => hasFlag(args, "-r", "--resume", "-c", "--continue"),
    explicitSessionId: (args) => flagValue(args, "--resume") ?? flagValue(args, "-r"),
    sessionContainerDir: async (agentStateDir, sessionId) => {
      const found = await findClaudeSession(join(agentStateDir, "projects"), sessionId);
      return found ? basename(dirname(found)) : undefined;
    },
  },
};

/** Claude keeps `<projectsDir>/<encoded cwd>/<id>.jsonl`. */
async function findClaudeSession(projectsDir: string, sessionId: string): Promise<string | undefined> {
  const entries = await readdir(projectsDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const candidate = join(projectsDir, entry.name, `${sessionId}.jsonl`);
    if (entry.isDirectory() && existsSync(candidate)) return candidate;
  }
  return undefined;
}
