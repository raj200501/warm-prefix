/**
 * Argument parsing shared by the CLI entry point and its commands.
 */

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

export class UsageError extends Error {
  override readonly name = 'UsageError';
}

export interface Args {
  positional: string[];
  flags: Map<string, string[]>;
}

/** Splits argv into positionals and --flag [value] pairs. A flag may repeat. */
export function parseArgs(argv: readonly string[], booleans: readonly string[]): Args {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--') || a === '--') {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const name = eq < 0 ? a.slice(2) : a.slice(2, eq);
    let value: string;
    if (eq >= 0) value = a.slice(eq + 1);
    else if (booleans.includes(name)) value = 'true';
    else {
      const next = argv[++i];
      if (next === undefined) throw new UsageError(`--${name} needs a value`);
      value = next;
    }
    const list = flags.get(name);
    if (list) list.push(value);
    else flags.set(name, [value]);
  }
  return { positional, flags };
}
