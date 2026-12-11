import type { AgentSpec } from "../agents.ts";
import { SANDBOX_HOME } from "../docker.ts";
import { flagValue, hasFlag } from "./args.ts";

export const commandCode: AgentSpec = {
  name: "command-code",
  command: "cmd",
  // Command Code asks once per folder whether to trust its files; --trust answers yes. The container is the sandbox.
  launchArgs: ["--trust"],
  image: {
    default: false,
    install: { kind: "npm", package: "command-code" },
    env: { COMMANDCODE_SKIP_UPDATES: "1" },
    files: [],
    rootSetup: [],
  },
  // Command Code keeps all its state in ~/.commandcode and has no variable to move it.
  stateMounts: [{ subdir: "", sandboxPath: `${SANDBOX_HOME}/.commandcode` }],
  launchScopedDirs: [],
  configEnv: {},
  launchEnv: {},
  // settings.json is Command Code's user layer; a project's .commandcode/settings.json can only lower the mode.
  autonomyDefaults: [{ file: "settings.json", values: { permissions: { defaultMode: "bypass" } } }],
  envKeys: ["COMMAND_CODE_API_KEY"],
  loginFiles: ["auth.json"],
  loginCommand: ["login"],
  loginDefaultArgs: [],
  loginHint:
    "Create an API key at https://commandcode.ai/studio and paste it when cmd login asks for it. Its browser sign-in cannot reach the container.",
  resume: {
    detect: (args) => hasFlag(args, "-c", "--continue", "-r", "--resume", "--session"),
    explicitSessionId: (args) => flagValue(args, "--resume") ?? flagValue(args, "-r") ?? flagValue(args, "--session"),
  },
};
