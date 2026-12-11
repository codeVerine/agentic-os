import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { AgentSpec } from "./agents.ts";
import { hardeningArgs, mountSpec, newLaunchId, PROXY_ENV_NAMES, SESSION_ENV_FILE, SESSION_ENV_MOUNT, writeEnvFile } from "./container.ts";
import { dockerSelectionArgs, hostIds, IMAGE, LAUNCH_LABEL, SANDBOX_HOME } from "./docker.ts";
import { assertImageReady, assertImageStillAvailable } from "./image.ts";
import { AosError } from "./errors.ts";
import { cleanupOnExit } from "./exit.ts";
import { sandboxTuning } from "./hardening.ts";
import { terminalEnv } from "./hostenv.ts";
import { type AosPaths, assertInitialised } from "./paths.ts";
import { ensureAgentStateDirs, missingLoginFiles, readSecretsEnv, selectAgentEnv } from "./secrets.ts";

/**
 * Entrypoint wrapper for the login container: loads the mounted env file as data (exporting each
 * KEY=VALUE line literally, never evaluating it), unlinks it, then exec's the login command. The
 * file is written only by aos with validated names, so loading it cannot smuggle code, and the
 * values never pass through docker run arguments or the container's configuration.
 */
export const LOGIN_LOADER_SCRIPT = `while IFS= read -r line; do case "$line" in *=*) export "$line" ;; esac; done < "$1"; rm -f "$1"; shift; exec "$@"`;

/**
 * Runs the agent's own login flow in a throwaway aos-dev container whose only
 * mounts are the agent's state directories, so the resulting login is stored
 * in secrets/<agent>/ and shared by every project.
 */
export function loginAgent(spec: AgentSpec, loginArgs: readonly string[], paths: AosPaths, hostEnv: NodeJS.ProcessEnv): number {
  assertInitialised(paths);
  const ids = hostIds();
  const ready = assertImageReady(ids, spec);
  const agentDir = ensureAgentStateDirs(paths.secrets, spec);

  // Only the agent's configured proxy variables join the login environment (never its API keys):
  // hardeningArgs blanks the Docker CLI's own proxies, so a login that needs the user's proxy uses
  // the one from secrets/env, exactly as a session would.
  const selected = selectAgentEnv(spec, readSecretsEnv(paths.secretsEnv));
  const proxyEnv = Object.fromEntries(Object.entries(selected).filter(([name]) => (PROXY_ENV_NAMES as readonly string[]).includes(name)));
  const containerEnv = { ...terminalEnv(hostEnv), ...spec.configEnv };
  const envNames = Object.keys(containerEnv).filter((name) => !(PROXY_ENV_NAMES as readonly string[]).includes(name));
  // Validated before any secret is staged on disk, so a tuning typo cannot leak the proxy file.
  const pidsLimit = sandboxTuning(hostEnv).pidsLimit;
  mkdirSync(paths.run, { recursive: true });
  const runDir = mkdtempSync(join(paths.run, `login-${spec.name}-`));
  const release = cleanupOnExit(() => {
    try {
      rmSync(runDir, { recursive: true, force: true });
    } catch {
      // Nothing else can be done during exit.
    }
  });
  let result: ReturnType<typeof spawnSync>;
  try {
    const sessionEnvDir = join(runDir, "session-env");
    mkdirSync(sessionEnvDir);
    writeEnvFile(join(sessionEnvDir, "session.env"), proxyEnv);
    const launchId = newLaunchId();
    const args = [
      "run",
      "--rm",
      process.stdin.isTTY ? "-it" : "-i",
      "--name",
      `aos-login-${spec.name}-${launchId}`,
      "--label",
      `${LAUNCH_LABEL}=${launchId}`,
      ...hardeningArgs(pidsLimit),
      "--user",
      `${ids.uid}:${ids.gid}`,
      "--workdir",
      SANDBOX_HOME,
      ...envNames.flatMap((key) => ["--env", key]),
      ...spec.stateMounts.flatMap((mount) => [
        "--mount",
        `type=bind,src=${mount.subdir ? join(agentDir, mount.subdir) : agentDir},dst=${mount.sandboxPath}`,
      ]),
      "--mount",
      mountSpec({ hostPath: sessionEnvDir, sandboxPath: SESSION_ENV_MOUNT }),
      "--entrypoint",
      "/bin/sh",
      ready.id,
      "-c",
      LOGIN_LOADER_SCRIPT,
      "aos",
      SESSION_ENV_FILE,
      spec.command,
      ...spec.loginCommand,
      ...(loginArgs.length > 0 ? loginArgs : spec.loginDefaultArgs),
    ];

    console.error(`aos: logging in ${spec.name} inside ${IMAGE}; login state is saved in ${agentDir}`);
    if (loginArgs.length === 0) console.error(`aos: ${spec.loginHint}`);
    assertImageStillAvailable(ready);
    result = spawnSync("docker", [...dockerSelectionArgs(), ...args], { stdio: "inherit", env: { ...process.env, ...containerEnv } });
  } finally {
    try {
      release();
    } catch {
      // The cleanup step is already guarded.
    }
  }
  if (result.error) throw new AosError(`docker run failed to start: ${result.error.message}`);

  const missing = missingLoginFiles(spec, agentDir);
  if (missing.length === 0) console.error(`aos: ${spec.name} login saved in ${agentDir}`);
  else console.error(`aos: no ${spec.name} login found yet (missing ${missing.join(", ")} in ${agentDir})`);
  return result.status ?? 1;
}
