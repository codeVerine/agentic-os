import { join } from "node:path";
import type { AgentSpec } from "../agents.ts";
import { envOrHome, hostDir, hostFile, type HostContext } from "../hostReuseSpec.ts";

const opencodeConfigDir = (h: HostContext) => join(envOrHome(h, "XDG_CONFIG_HOME", ".config"), "opencode");
const opencodeDataDir = (h: HostContext) => join(envOrHome(h, "XDG_DATA_HOME", ".local/share"), "opencode");
const opencodeStateDir = (h: HostContext) => join(envOrHome(h, "XDG_STATE_HOME", ".local/state"), "opencode");
const opencodeDirs = ["agent", "agents", "command", "commands", "mode", "modes", "plugin", "plugins", "skill", "skills", "tool", "tools", "themes"];
import { SANDBOX_HOME } from "../docker.ts";
import { flagValue, hasFlag } from "./args.ts";
import { ANTHROPIC_KEYS, OPENAI_KEYS, OTHER_PROVIDER_KEYS, ROUTER_KEYS } from "./providerKeys.ts";

export const opencode: AgentSpec = {
  name: "opencode",
  command: "opencode",
  launchArgs: [],
  image: {
    default: true,
    install: { kind: "npm", package: "opencode-ai" },
    env: { OPENCODE_DISABLE_AUTOUPDATE: "1" },
    files: [],
    rootSetup: [],
  },
  stateMounts: [
    { subdir: "data", sandboxPath: `${SANDBOX_HOME}/.local/share/opencode` },
    { subdir: "config", sandboxPath: `${SANDBOX_HOME}/.config/opencode` },
    { subdir: "state", sandboxPath: `${SANDBOX_HOME}/.local/state/opencode` },
  ],
  launchScopedDirs: [],
  configEnv: {},
  launchEnv: {},
  // OpenCode merges config.json, then opencode.json, then opencode.jsonc from its config
  // directory, later files winning. aos owns config.json, so the user's own opencode.json(c) overrides it.
  autonomyDefaults: [{ file: "config/config.json", values: { permission: { "*": "allow" } } }],
  envKeys: [...ANTHROPIC_KEYS, ...OPENAI_KEYS, ...ROUTER_KEYS, ...OTHER_PROVIDER_KEYS],
  loginFiles: ["data/auth.json"],
  loginCommand: ["auth", "login"],
  loginDefaultArgs: [],
  loginHint: "Pick the provider (OpenCode Zen or Go for the OpenCode subscription) and follow its prompts.",
  hostReuse: {
    versionArgs: ["opencode", "--version"],
    pathRewrites: (h) => [
      { from: opencodeConfigDir(h), to: `${SANDBOX_HOME}/.config/opencode` },
      { from: opencodeDataDir(h), to: `${SANDBOX_HOME}/.local/share/opencode` },
      { from: opencodeStateDir(h), to: `${SANDBOX_HOME}/.local/state/opencode` },
    ],
    config: [
      hostFile(opencodeConfigDir, "opencode.json", "config/opencode.json", {
        format: "json",
        rewrite: true,
        mayHoldSecrets: true,
        dropKeys: ["permission"],
      }),
      hostFile(opencodeConfigDir, "opencode.jsonc", "config/opencode.jsonc", { format: "jsonc", rewrite: true, mayHoldSecrets: true, dropKeys: ["permission"] }),
      hostFile(opencodeConfigDir, "AGENTS.md", "config/AGENTS.md"),
      ...opencodeDirs.map((name) => hostDir(opencodeConfigDir, name, `config/${name}`)),
    ],
    credentials: [hostFile(opencodeDataDir, "auth.json", "data/auth.json")],
    notImported: [
      {
        source: (h) => join(opencodeConfigDir(h), "config.json"),
        reason: "aos owns config/config.json; move these settings to opencode.json to import them",
      },
    ],
  },
  resume: {
    detect: (args) => hasFlag(args, "-c", "--continue", "-s", "--session"),
    explicitSessionId: (args) => flagValue(args, "-s") ?? flagValue(args, "--session"),
    // OpenCode keeps sessions in one SQLite database with no per-session host index: no sessionContainerDir.
  },
};
