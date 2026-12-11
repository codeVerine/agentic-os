import { join } from "node:path";
import { AosError } from "./errors.ts";
import { lockPathForFile, readTextFileInside, withFileLock, withSyncFileLock, writePrivateFileAtomic } from "./fsutil.ts";

/**
 * Adds `value` to the JSON list at `key` of `root/file`, creating the file or the list when absent. A list that
 * already holds the value is left alone. Runs under one lock, like trustCodexProject.
 * The synchronous lock, not withFileLock: applyDefaults takes the same `${path}.lock` for this file
 * synchronously, and one lock domain must serialize both writers.
 */
export async function addJsonListEntry(root: string, file: string, key: string, value: string): Promise<void> {
  const path = join(root, file);
  withSyncFileLock(`${path}.lock`, () => {
    const text = readTextFileInside(root, path);
    let obj: Record<string, unknown> = {};
    if (text !== undefined) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        throw new AosError(`${path} is not valid JSON (${(error as Error).message}). Fix or remove it, then run again.`);
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new AosError(`${path} must hold a JSON object.`);
      }
      obj = parsed as Record<string, unknown>;
    }
    const existing = obj[key];
    if (existing !== undefined && !Array.isArray(existing)) throw new AosError(`${path}: "${key}" must be a list.`);
    const list = (existing as unknown[] | undefined) ?? [];
    if (list.includes(value)) return;
    obj[key] = [...list, value];
    writePrivateFileAtomic(path, `${JSON.stringify(obj, null, 2)}\n`);
  });
}

/**
 * Appends the entry Codex writes itself when its "Trust this folder?" prompt is
 * accepted, so a new project starts without that prompt. Codex only consults the
 * saved entry; a `-c` override does not skip the prompt from a subdirectory.
 * A config.toml that already mentions the path is left alone.
 * The read, update and write run under one lock, so launches that start together keep each other's entries.
 */
export async function trustCodexProject(codexHome: string, sandboxProjectRoot: string): Promise<void> {
  const path = join(codexHome, "config.toml");
  const key = JSON.stringify(sandboxProjectRoot);
  await withFileLock(`${path}.lock`, async () => {
    const current = readTextFileInside(codexHome, path) ?? "";
    if (current.includes(key)) return;
    const separator = current === "" || current.endsWith("\n\n") ? "" : current.endsWith("\n") ? "\n" : "\n\n";
    writePrivateFileAtomic(path, `${current}${separator}[projects.${key}]\ntrust_level = "trusted"\n`);
  });
}
