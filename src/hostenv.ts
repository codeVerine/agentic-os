import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { hookSafeGitEnv } from "./git.ts";

const KEPT_HOST_VARS = new Set([
  "HOME",
  "LANG",
  "LOGNAME",
  "PATH",
  "SHELL",
  "TMPDIR",
  "USER",
  "AOS_NETWORK",
  "AOS_CPUS",
  "AOS_MEMORY",
  "AOS_PIDS_LIMIT",
  "DOCKER_CERT_PATH",
  "DOCKER_CONFIG",
  "DOCKER_CONTEXT",
  "DOCKER_HOST",
  "DOCKER_TLS_VERIFY",
]);

/** Terminal hints forwarded into the container so the agent TUI renders like it does on the host. */
const TERMINAL_VARS = ["COLORTERM", "TERM_PROGRAM", "TERM_PROGRAM_VERSION"];

/**
 * Environment for the aos process while it drives Docker, git and treehouse on the Mac. Only what those
 * need is kept, so variables such as `GIT_DIR` or `GIT_CONFIG_*` in the user's shell cannot redirect
 * aos's own git calls, and `hookSafeGitEnv` keeps every host git process from running repository hooks
 * or an fsmonitor daemon. Tools that need the user's own environment get it from `hostToolEnv`.
 */
export function aosHostEnv(hostEnv: NodeJS.ProcessEnv, home = homedir()): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(hostEnv)) {
    if (value !== undefined && (KEPT_HOST_VARS.has(key) || key.startsWith("LC_"))) env[key] = value;
  }
  Object.assign(env, dockerEndpointEnv(env, home));
  env.DOCKER_CLI_HINTS = "false";
  Object.assign(env, hookSafeGitEnv());
  return env;
}

const HOST_TOOL_BASE_VARS = [
  "HOME",
  "LANG",
  "LOGNAME",
  "PATH",
  "SHELL",
  "TMPDIR",
  "USER",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
];

const HOST_TOOL_VARS = {
  // GH_HOST, GH_ENTERPRISE_TOKEN, GH_REPO and GH_DEBUG are left out: aos only ever talks to github.com.
  gh: ["GH_TOKEN", "GITHUB_TOKEN", "GH_CONFIG_DIR", "XDG_CONFIG_HOME"],
  // Registry, auth file, CA and proxy only; output and mode settings (json, parseable, global, NODE_OPTIONS) are left out.
  npm: [
    "NODE_EXTRA_CA_CERTS",
    "npm_config_registry",
    "npm_config_userconfig",
    "npm_config_cafile",
    "npm_config_proxy",
    "npm_config_https_proxy",
    "npm_config_noproxy",
    "npm_config_strict_ssl",
  ],
  curl: ["CURL_CA_BUNDLE"],
  // Only the base vars: a version probe needs PATH and HOME, never the user's config or keys.
  agent: [],
} as const;

export type HostTool = keyof typeof HOST_TOOL_VARS;

/**
 * Environment for a tool aos runs on the Mac on the user's behalf (`gh`, `npm`, `curl`): the user's own
 * paths, locale, auth, CA and proxy settings, and nothing that can retarget the host or change the output
 * format aos parses. Names match case-insensitively, as proxies and npm settings are read in either case.
 */
export function hostToolEnv(tool: HostTool, hostEnv: NodeJS.ProcessEnv): Record<string, string> {
  const kept = new Set([...HOST_TOOL_BASE_VARS, ...HOST_TOOL_VARS[tool]].map((name) => name.toLowerCase()));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(hostEnv)) {
    if (value !== undefined && (kept.has(key.toLowerCase()) || key.startsWith("LC_"))) env[key] = value;
  }
  return env;
}

/** Replaces process.env in place; child processes spawned afterwards inherit only `env`. */
export function replaceProcessEnv(env: Record<string, string>): void {
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env);
}

/**
 * Docker Desktop on macOS serves its socket at ~/.docker/run/docker.sock and
 * may not create /var/run/docker.sock. When nothing else selects an endpoint
 * (no DOCKER_HOST, no DOCKER_CONTEXT, no current context in the docker CLI
 * config), point DOCKER_HOST at the Desktop socket.
 */
export function dockerEndpointEnv(
  env: NodeJS.ProcessEnv,
  home = homedir(),
  defaultSocket = "/var/run/docker.sock",
): Record<string, string> {
  if (env.DOCKER_HOST || env.DOCKER_CONTEXT) return {};
  if (currentDockerContext(env.DOCKER_CONFIG ?? join(home, ".docker"))) return {};
  if (existsSync(defaultSocket)) return {};
  const desktopSocket = join(home, ".docker", "run", "docker.sock");
  return existsSync(desktopSocket) ? { DOCKER_HOST: `unix://${desktopSocket}` } : {};
}

function currentDockerContext(configDir: string): string | undefined {
  try {
    const config = JSON.parse(readFileSync(join(configDir, "config.json"), "utf8")) as { currentContext?: unknown };
    const context = config.currentContext;
    return typeof context === "string" && context !== "" && context !== "default" ? context : undefined;
  } catch {
    return undefined;
  }
}

export function terminalEnv(hostEnv: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = { TERM: "xterm-256color" };
  for (const key of TERMINAL_VARS) {
    const value = hostEnv[key];
    if (value) env[key] = value;
  }
  return env;
}
