import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { AGENT_NAMES, AGENT_SPECS, agentSpec } from "../src/agents.ts";
import { dockerEndpointEnv, hostToolEnv, aosHostEnv, terminalEnv } from "../src/hostenv.ts";
import { parseSecretsEnv, selectAgentEnv, unroutedKeys } from "../src/secrets.ts";

describe("selectAgentEnv", () => {
  const secrets = parseSecretsEnv(
    [
      "ANTHROPIC_API_KEY=ant",
      "CLAUDE_CODE_OAUTH_TOKEN=oauth",
      "OPENAI_API_KEY=oai",
      "OPENROUTER_API_KEY=or",
      "OPENCODE_API_KEY=zen",
      "[pi]",
      "TOKENROUTER_API_KEY=tr",
      "OPENROUTER_API_KEY=or-pi",
    ].join("\n"),
  );

  test("claude gets only Anthropic credentials", () => {
    assert.deepEqual(selectAgentEnv(agentSpec("claude"), secrets), {
      ANTHROPIC_API_KEY: "ant",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth",
    });
  });

  test("codex gets OpenAI and OpenRouter keys", () => {
    assert.deepEqual(selectAgentEnv(agentSpec("codex"), secrets), { OPENAI_API_KEY: "oai", OPENROUTER_API_KEY: "or" });
  });

  test("opencode gets the provider and router keys but not the claude subscription token", () => {
    assert.deepEqual(selectAgentEnv(agentSpec("opencode"), secrets), {
      ANTHROPIC_API_KEY: "ant",
      OPENAI_API_KEY: "oai",
      OPENROUTER_API_KEY: "or",
      OPENCODE_API_KEY: "zen",
    });
  });

  test("an [agent] section adds keys for that agent and overrides shared values", () => {
    assert.deepEqual(selectAgentEnv(agentSpec("pi"), secrets), {
      ANTHROPIC_API_KEY: "ant",
      OPENAI_API_KEY: "oai",
      OPENROUTER_API_KEY: "or-pi",
      OPENCODE_API_KEY: "zen",
      TOKENROUTER_API_KEY: "tr",
    });
    for (const name of AGENT_NAMES.filter((agent) => agent !== "pi")) {
      assert.equal(selectAgentEnv(agentSpec(name), secrets).TOKENROUTER_API_KEY, undefined, name);
    }
  });

  test("command-code gets only COMMAND_CODE_API_KEY of the shared keys", () => {
    const s = parseSecretsEnv("COMMAND_CODE_API_KEY=cc\nGEMINI_API_KEY=g\nGOOGLE_GEMINI_BASE_URL=https://x\nANTHROPIC_API_KEY=a\n");
    assert.deepEqual(selectAgentEnv(agentSpec("command-code"), s), { COMMAND_CODE_API_KEY: "cc" });
  });

  test("agy gets GEMINI_API_KEY and GOOGLE_GEMINI_BASE_URL only", () => {
    const s = parseSecretsEnv("COMMAND_CODE_API_KEY=cc\nGEMINI_API_KEY=g\nGOOGLE_GEMINI_BASE_URL=https://x\nANTHROPIC_API_KEY=a\n");
    assert.deepEqual(selectAgentEnv(agentSpec("agy"), s), { GEMINI_API_KEY: "g", GOOGLE_GEMINI_BASE_URL: "https://x" });
  });

  test("shared keys no agent knows are reported", () => {
    const withTypo = parseSecretsEnv("OPENROUTER_API_KEY=or\nOPENROUTR_API_KEY=typo\n[pi]\nCUSTOM=1\n");
    assert.deepEqual(unroutedKeys(withTypo, AGENT_SPECS), ["OPENROUTR_API_KEY"]);
  });
});

describe("aosHostEnv", () => {
  const hostEnv = {
    PATH: "/usr/bin",
    HOME: "/Users/me",
    LANG: "en_US.UTF-8",
    LC_CTYPE: "UTF-8",
    DOCKER_HOST: "unix:///tmp/docker.sock",
    AOS_MEMORY: "8g",
    AOS_PIDS_LIMIT: "512",
    ANTHROPIC_API_KEY: "host-secret",
    GH_TOKEN: "host-gh",
    SSH_AUTH_SOCK: "/tmp/ssh.sock",
    GIT_DIR: "/elsewhere/.git",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: "/host/hooks",
  };

  test("keeps what docker and session tuning need and drops host secrets and git overrides", () => {
    const env = aosHostEnv(hostEnv, "/nonexistent-home");
    assert.equal(env.PATH, "/usr/bin");
    assert.equal(env.HOME, "/Users/me");
    assert.equal(env.LC_CTYPE, "UTF-8");
    assert.equal(env.DOCKER_HOST, "unix:///tmp/docker.sock");
    assert.equal(env.AOS_MEMORY, "8g");
    assert.equal(env.AOS_PIDS_LIMIT, "512");
    for (const key of ["ANTHROPIC_API_KEY", "GH_TOKEN", "SSH_AUTH_SOCK", "GIT_DIR"]) assert.equal(env[key], undefined, key);
  });

  test("disables repository hooks and fsmonitor for host git", () => {
    const env = aosHostEnv(hostEnv, "/nonexistent-home");
    assert.deepEqual(
      {
        count: env.GIT_CONFIG_COUNT,
        pairs: [
          [env.GIT_CONFIG_KEY_0, env.GIT_CONFIG_VALUE_0],
          [env.GIT_CONFIG_KEY_1, env.GIT_CONFIG_VALUE_1],
        ],
      },
      {
        count: "2",
        pairs: [
          ["core.hooksPath", "/dev/null"],
          ["core.fsmonitor", "false"],
        ],
      },
    );
  });
});

describe("hostToolEnv", () => {
  const host = {
    PATH: "/usr/bin",
    HOME: "/Users/me",
    LC_ALL: "en_US.UTF-8",
    https_proxy: "http://proxy:3128",
    SSL_CERT_FILE: "/etc/ca.pem",
    GH_TOKEN: "gh-token",
    GITHUB_TOKEN: "github-token",
    GH_HOST: "ghe.example.com",
    GH_ENTERPRISE_TOKEN: "ghe-token",
    GH_DEBUG: "api",
    NPM_CONFIG_REGISTRY: "https://mirror.example.com/",
    NPM_CONFIG_JSON: "true",
    npm_config_parseable: "true",
    NODE_OPTIONS: "--require /tmp/x.js",
    NODE_EXTRA_CA_CERTS: "/etc/extra.pem",
    CURL_HOME: "/tmp/curlrc-dir",
    CURL_CA_BUNDLE: "/etc/curl-ca.pem",
    AWS_SECRET_ACCESS_KEY: "aws",
  };

  test("gh keeps github.com auth and drops host retargeting and debug output", () => {
    assert.deepEqual(hostToolEnv("gh", host), {
      PATH: "/usr/bin",
      HOME: "/Users/me",
      LC_ALL: "en_US.UTF-8",
      https_proxy: "http://proxy:3128",
      SSL_CERT_FILE: "/etc/ca.pem",
      GH_TOKEN: "gh-token",
      GITHUB_TOKEN: "github-token",
    });
  });

  test("npm keeps registry and CA settings in either case and drops output and NODE_OPTIONS", () => {
    assert.deepEqual(hostToolEnv("npm", host), {
      PATH: "/usr/bin",
      HOME: "/Users/me",
      LC_ALL: "en_US.UTF-8",
      https_proxy: "http://proxy:3128",
      SSL_CERT_FILE: "/etc/ca.pem",
      NPM_CONFIG_REGISTRY: "https://mirror.example.com/",
      NODE_EXTRA_CA_CERTS: "/etc/extra.pem",
    });
  });

  test("curl keeps proxy and CA bundle but not CURL_HOME", () => {
    assert.deepEqual(hostToolEnv("curl", host), {
      PATH: "/usr/bin",
      HOME: "/Users/me",
      LC_ALL: "en_US.UTF-8",
      https_proxy: "http://proxy:3128",
      SSL_CERT_FILE: "/etc/ca.pem",
      CURL_CA_BUNDLE: "/etc/curl-ca.pem",
    });
  });
});

describe("dockerEndpointEnv", () => {
  const home = mkdtempSync(join(tmpdir(), "aos-home-"));
  after(() => rmSync(home, { recursive: true, force: true }));
  const noDefaultSocket = join(home, "no-default.sock");
  mkdirSync(join(home, ".docker", "run"), { recursive: true });
  writeFileSync(join(home, ".docker", "run", "docker.sock"), "");

  test("points at the Docker Desktop socket when nothing else selects an endpoint", () => {
    assert.deepEqual(dockerEndpointEnv({}, home, noDefaultSocket), {
      DOCKER_HOST: `unix://${join(home, ".docker", "run", "docker.sock")}`,
    });
  });

  test("leaves an explicit DOCKER_HOST, DOCKER_CONTEXT or default socket alone", () => {
    assert.deepEqual(dockerEndpointEnv({ DOCKER_HOST: "tcp://x" }, home, noDefaultSocket), {});
    assert.deepEqual(dockerEndpointEnv({ DOCKER_CONTEXT: "colima" }, home, noDefaultSocket), {});
    assert.deepEqual(dockerEndpointEnv({}, home, join(home, ".docker", "run", "docker.sock")), {});
  });

  test("leaves the docker CLI's current context alone", () => {
    const configDir = join(home, "cfg");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config.json"), JSON.stringify({ currentContext: "orbstack" }));
    assert.deepEqual(dockerEndpointEnv({ DOCKER_CONFIG: configDir }, home, noDefaultSocket), {});
  });
});

describe("terminalEnv", () => {
  test("uses a TERM the image has terminfo for and forwards terminal hints", () => {
    assert.deepEqual(terminalEnv({ TERM: "xterm-ghostty", COLORTERM: "truecolor", TERM_PROGRAM: "ghostty", SECRET: "x" }), {
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      TERM_PROGRAM: "ghostty",
    });
  });
});
