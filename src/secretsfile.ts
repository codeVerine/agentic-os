import { AosError } from "./errors.ts";
import { writePrivateFileAtomic } from "./fsutil.ts";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const UNSUPPORTED_VALUE = /[\0\n\r]/;

/**
 * Renders variables as `export NAME='value'` lines for a POSIX shell to source. The output is shell code, so
 * every name is checked and every value is single-quoted, with `'` written as `'\''`: the shell expands nothing
 * inside single quotes. Line breaks and NUL are refused rather than encoded, since `docker exec --env-file`
 * cannot carry them either, and no value parsed from secrets/env holds one.
 */
export function renderSecretsFile(env: Readonly<Record<string, string>>): string {
  let content = "";
  for (const [name, value] of Object.entries(env)) {
    if (!NAME.test(name)) throw new AosError(`Secret name ${JSON.stringify(name)} is not a valid variable name.`);
    if (UNSUPPORTED_VALUE.test(value)) {
      throw new AosError(`Secret ${name} contains a line break or NUL byte, which aos cannot pass to an agent.`);
    }
    content += `export ${name}='${value.replaceAll("'", `'\\''`)}'\n`;
  }
  return content;
}

/** Writes the agent's keys to a mode 0600 file, so they never appear in `docker run` arguments or `docker inspect`. */
export function writeSecretsFile(path: string, env: Readonly<Record<string, string>>): void {
  writePrivateFileAtomic(path, renderSecretsFile(env));
}

/**
 * Start of a launcher `sh -c` script whose first argument is the secrets file's container path: exports its
 * variables, deletes it, and shifts the path off, so `$1` is the launcher's next argument.
 */
export const LOAD_SECRETS_FILE = `. "$1" && rm -f "$1" && shift && `;
