/** A long option's name without any `=value`; any other argument unchanged. */
export function flagName(arg: string): string {
  return arg.startsWith("--") ? arg.split("=", 1)[0]! : arg;
}

export function hasFlag(args: readonly string[], ...flags: string[]): boolean {
  return args.some((arg) => flags.includes(flagName(arg)));
}

/** The value given as `--flag=value` or `--flag value`, unless it is empty or looks like another flag. */
export function flagValue(args: readonly string[], flag: string): string | undefined {
  const i = args.findIndex((a) => flagName(a) === flag);
  if (i < 0) return undefined;
  const arg = args[i]!;
  const value = arg.length > flag.length ? arg.slice(flag.length + 1) : args[i + 1];
  return value !== undefined && value !== "" && !value.startsWith("-") ? value : undefined;
}
