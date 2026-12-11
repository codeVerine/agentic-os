import { existsSync } from "node:fs";
import { join } from "node:path";
import { assertValidAgentSpecs, type AgentPin, type AgentSpec } from "./agents.ts";
import { AGENT_PINS_FILE, SANDBOX_HOME } from "./docker.ts";
import { AosError } from "./errors.ts";
import { pinFor, validatePin } from "./imageUpdate.ts";

export const TEMPLATE_FILE = "Dockerfile.template";
export const AGENT_STAGES_MARKER = "# @aos agent-stages";
export const AGENT_INSTALL_MARKER = "# @aos agent-install";
export const HOME_DIRS_MARKER = "# @aos home-dirs";
export const AGENT_ENV_MARKER = "# @aos agent-env";
/** Home directories every image has, whatever its agents. */
export const BASE_HOME_DIRS: readonly string[] = [".cache", ".config", ".local", ".local/share", ".local/share/aos-tools", ".local/state"];

const MARKERS = [AGENT_STAGES_MARKER, AGENT_INSTALL_MARKER, HOME_DIRS_MARKER, AGENT_ENV_MARKER] as const;

function stageBlock(spec: AgentSpec, pin: AgentPin): string[] {
  const dir = `/opt/aos/agents/${spec.name}`;
  const install = spec.image.install;
  if (install.kind === "npm") {
    if (!("version" in pin)) throw new AosError(`${spec.name}: bad pin`);
    return [
      `FROM base AS agent-${spec.name}`,
      `RUN npm install -g --prefix ${dir} --no-fund --no-audit --no-update-notifier ${install.package}@${pin.version} \\`,
      `  && test -x ${dir}/bin/${spec.command}`,
    ];
  }
  if (!("artifacts" in pin)) throw new AosError(`${spec.name}: bad pin`);
  const { amd64, arm64 } = pin.artifacts;
  return [
    `FROM base AS agent-${spec.name}`,
    "ARG TARGETARCH",
    "RUN set -eu; \\",
    '  case "$TARGETARCH" in \\',
    `    amd64) url='${amd64.url}'; sha512='${amd64.sha512}' ;; \\`,
    `    arm64) url='${arm64.url}'; sha512='${arm64.sha512}' ;; \\`,
    `    *) echo "${spec.name} has no build for $TARGETARCH" >&2; exit 1 ;; \\`,
    "  esac; \\",
    `  mkdir -p /tmp/agent ${dir}/bin; \\`,
    `  curl -fsSL --proto '=https' --proto-redir '=https' -o /tmp/agent/archive.tar.gz "$url"; \\`,
    '  echo "$sha512  /tmp/agent/archive.tar.gz" | sha512sum -c -; \\',
    `  tar -xzf /tmp/agent/archive.tar.gz -C /tmp/agent '${install.member}'; \\`,
    `  install -m 0755 '/tmp/agent/${install.member}' ${dir}/bin/${spec.command}; \\`,
    "  rm -rf /tmp/agent",
  ];
}

/**
 * The image's Dockerfile: the template with each marker line replaced by the blocks for `specs`, in the order of
 * `specs`. Every interpolated value is validated first, so no spec or pin value can change the Dockerfile's
 * structure. Throws AosError for a missing or repeated marker, a missing pin, an invalid value, or a missing file.
 */
export function generateDockerfile(
  template: string,
  specs: readonly AgentSpec[],
  pins: ReadonlyMap<string, AgentPin>,
  dockerDir: string,
): string {
  const lines = template.split("\n");
  for (const marker of MARKERS) {
    const count = lines.filter((line) => line === marker).length;
    if (count !== 1) throw new AosError(`Dockerfile template must contain exactly one "${marker}" marker line (found ${count}).`);
  }

  const pinsPath = join(dockerDir, AGENT_PINS_FILE);
  const validatedPins = new Map<string, AgentPin>();
  for (const spec of specs) {
    assertValidAgentSpecs([spec]);
    const pin = pinFor(spec, pins, dockerDir);
    validatedPins.set(spec.name, validatePin(pin, `${pinsPath}: ${spec.name}`));
    for (const file of spec.image.files) {
      if (!existsSync(join(dockerDir, file))) throw new AosError(`${spec.name}: image file ${file} is not in ${dockerDir}.`);
    }
  }

  const env = new Map<string, { value: string; agent: string }>();
  for (const spec of specs) {
    for (const [key, value] of Object.entries(spec.image.env)) {
      const existing = env.get(key);
      if (existing && existing.value !== value) {
        throw new AosError(`Agents ${existing.agent} and ${spec.name} set image env ${key} to different values.`);
      }
      env.set(key, { value, agent: existing?.agent ?? spec.name });
    }
  }

  const stageLines: string[] = [];
  for (const spec of specs) stageLines.push(...stageBlock(spec, validatedPins.get(spec.name)!), "");

  const installLines: string[] = [];
  for (const spec of specs) installLines.push(`COPY --from=agent-${spec.name} /opt/aos/agents/${spec.name} /opt/aos/agents/${spec.name}`);
  if (specs.length > 0) {
    specs.forEach((spec, index) => {
      const link = `ln -s /opt/aos/agents/${spec.name}/bin/${spec.command} /usr/local/bin/${spec.command}`;
      installLines.push(index === 0 ? `RUN ${link}${specs.length === 1 ? "" : " \\"}` : `  && ${link}${index === specs.length - 1 ? "" : " \\"}`);
    });
  }
  for (const spec of specs) for (const file of spec.image.files) installLines.push(`COPY ${file} /usr/local/lib/aos/`);
  for (const spec of specs) for (const line of spec.image.rootSetup) installLines.push(`RUN ${line}`);

  const homeDirs = new Set<string>(BASE_HOME_DIRS);
  for (const spec of specs) {
    for (const mount of spec.stateMounts) {
      const relative = mount.sandboxPath.slice(SANDBOX_HOME.length + 1);
      const parts = relative.split("/");
      for (let i = 1; i <= parts.length; i++) homeDirs.add(parts.slice(0, i).join("/"));
    }
  }
  const sortedHomeDirs = [...homeDirs].map((rel) => `${SANDBOX_HOME}/${rel}`).sort();
  const homeLines = [
    'RUN install -d -o "$AGENT_UID" -g "$AGENT_GID" \\',
    ...sortedHomeDirs.map((dir) => `    ${dir} \\`),
    "  && ln -s /home/agent/.local/share/aos-tools/bin /home/agent/.local/bin",
  ];

  const envKeys = [...env.keys()].sort();
  const envLines =
    envKeys.length === 0
      ? []
      : [
          `ENV ${envKeys[0]}=${env.get(envKeys[0]!)!.value} \\`,
          ...envKeys.slice(1).map((key, index) => `    ${key}=${env.get(key)!.value}${index === envKeys.length - 2 ? "" : " \\"}`),
        ];
  // A single env entry still needs no trailing backslash on its only line.
  if (envLines.length === 1) envLines[0] = envLines[0]!.replace(/ \\$/, "");

  const blocks = new Map<string, string[]>([
    [AGENT_STAGES_MARKER, stageLines],
    [AGENT_INSTALL_MARKER, installLines],
    [HOME_DIRS_MARKER, homeLines],
    [AGENT_ENV_MARKER, envLines],
  ]);
  const out: string[] = [];
  for (const line of lines) {
    const block = blocks.get(line);
    if (block) out.push(...block);
    else out.push(line);
  }
  return out.join("\n");
}
