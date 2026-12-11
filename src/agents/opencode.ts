import type { AgentSpec } from "../agents.ts";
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
  resume: {
    detect: (args) => hasFlag(args, "-c", "--continue", "-s", "--session"),
    explicitSessionId: (args) => flagValue(args, "-s") ?? flagValue(args, "--session"),
    // OpenCode keeps sessions in one SQLite database with no per-session host index: no sessionContainerDir.
  },
};
