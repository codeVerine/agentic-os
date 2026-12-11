import { join } from "node:path";
import type { AgentSpec, ArchiveArtifact, ArchivePin } from "../agents.ts";
import { SANDBOX_HOME } from "../docker.ts";
import { addJsonListEntry } from "../trust.ts";
import { flagValue, hasFlag } from "./args.ts";

const MANIFESTS = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
const ARTIFACT_PREFIX = "https://storage.googleapis.com/antigravity-public/antigravity-cli/";

export const agy: AgentSpec = {
  name: "agy",
  command: "agy",
  launchArgs: [],
  image: {
    // About 110 MB to download and 340 MB installed, so it is in the image only when asked for.
    default: false,
    install: { kind: "archive", member: "antigravity", latest: latestAgyRelease },
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
    files: [],
    rootSetup: [],
  },
  stateMounts: [
    { subdir: "", sandboxPath: `${SANDBOX_HOME}/.gemini` },
    // A mount of its own, so the container cannot swap the folder aos writes settings.json into for a symlink.
    { subdir: "antigravity-cli", sandboxPath: `${SANDBOX_HOME}/.gemini/antigravity-cli` },
  ],
  launchScopedDirs: [],
  configEnv: {},
  launchEnv: {},
  trustProject: (agentDir, sandboxProjectRoot) =>
    addJsonListEntry(join(agentDir, "antigravity-cli"), "settings.json", "trustedWorkspaces", sandboxProjectRoot),
  // agy has no config layer below settings.json. "auto" mode needs agy's own sandbox, which a container lacks.
  autonomyDefaults: [
    {
      file: "antigravity-cli/settings.json",
      values: {
        toolPermission: "always-proceed",
        agentMode: "accept-edits",
        allowNonWorkspaceAccess: true,
        colorScheme: "terminal",
        altScreenMode: "default",
      },
    },
  ],
  // GEMINI_API_KEY only takes effect with "modelProvider": "gemini" in settings.json (README).
  envKeys: ["GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL"],
  // With no D-Bus keyring in a container, auth.RunLogin's file storage writes the OAuth token
  // (JSON) to ~/.gemini/jetski-standalone-oauth-token; see codeassistclient.DefaultTokenFilePath
  // in the pinned binary. Recheck with verification V5 (plan section 12) under a real login.
  loginFiles: ["jetski-standalone-oauth-token"],
  loginCommand: ["login"],
  loginDefaultArgs: ["--no-browser"],
  loginHint: "Open the printed URL on the Mac, sign in with your Google account, and paste the code back here.",
  resume: {
    detect: (args) => hasFlag(args, "-c", "--continue", "-r", "--resume", "--conversation"),
    explicitSessionId: (args) => flagValue(args, "--conversation") ?? flagValue(args, "--resume") ?? flagValue(args, "-r"),
  },
};

/** The release both Linux manifests name, when they agree and point at Google's release bucket. */
function latestAgyRelease(fetchText: (url: string) => string | undefined): ArchivePin | undefined {
  const amd64 = readManifest(fetchText, "amd64");
  const arm64 = readManifest(fetchText, "arm64");
  if (!amd64 || !arm64 || amd64.version !== arm64.version) return undefined;
  return { version: amd64.version, artifacts: { amd64: amd64.artifact, arm64: arm64.artifact } };
}

function readManifest(fetchText: (url: string) => string | undefined, arch: "amd64" | "arm64"): { version: string; artifact: ArchiveArtifact } | undefined {
  const text = fetchText(`${MANIFESTS}/linux_${arch}.json`);
  if (text === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { version, url, sha512 } = parsed as Record<string, unknown>;
  if (typeof version !== "string" || typeof url !== "string" || typeof sha512 !== "string" || !url.startsWith(ARTIFACT_PREFIX)) return undefined;
  return { version, artifact: { url, sha512 } };
}
