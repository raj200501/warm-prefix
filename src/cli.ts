#!/usr/bin/env node
/**
 * warm-prefix command line interface. `main` is exported so tests can drive it in-process.
 */
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs, UsageError, type Io } from './args.js';
import { analysisCommands } from './cli-analysis.js';
import { toolCommands } from './cli-tools.js';
import { coreCommands, type Command } from './commands.js';
import { ProfileError } from './profile.js';
import { TraceError } from './prefix.js';
import { InfeasibleError } from './ledger.js';

const commands: Command[] = [...coreCommands, ...analysisCommands, ...toolCommands];

function version(): string {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string;
  };
  return pkg.version;
}

function help(): string {
  const width = Math.max(...commands.map((c) => c.name.length));
  return [
    `warm-prefix ${version()} - cache-exact cost accounting for model routing in agent sessions`,
    '',
    'usage: warm-prefix <command> [options]',
    '',
    'commands:',
    ...commands.map((c) => `  ${c.name.padEnd(width)}  ${c.summary}`),
    '',
    'Run "warm-prefix <command> --help" for the options of one command.',
    'All prices come from a provider profile with an as-of date; none is a live price.',
  ].join('\n');
}

function commandHelp(c: Command): string {
  return [
    `usage: warm-prefix ${c.usage}`,
    '',
    c.summary,
    '',
    'options:',
    ...c.options.map((o) => `  ${o}`),
  ].join('\n');
}

export function main(argv: readonly string[], io: Io): number {
  const [name, ...rest] = argv;
  if (name === undefined || name === 'help' || name === '--help' || name === '-h') {
    io.out(help());
    return name === undefined ? 2 : 0;
  }
  if (name === '--version' || name === '-v' || name === 'version') {
    io.out(version());
    return 0;
  }
  const command = commands.find((c) => c.name === name);
  if (!command) {
    io.err(`unknown command "${name}"\n\n${help()}`);
    return 2;
  }
  try {
    const args = parseArgs(rest, ['help', ...command.booleans]);
    if (args.flags.has('help')) {
      io.out(commandHelp(command));
      return 0;
    }
    return command.run(args, io);
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(`${err.message}\n\n${commandHelp(command)}`);
      return 2;
    }
    if (
      err instanceof TraceError ||
      err instanceof ProfileError ||
      err instanceof InfeasibleError ||
      err instanceof RangeError
    ) {
      io.err(`error: ${err.message}`);
      return 1;
    }
    if (
      (err as NodeJS.ErrnoException).code === 'ENOENT' ||
      (err as NodeJS.ErrnoException).code === 'EISDIR'
    ) {
      io.err(`error: cannot read ${(err as NodeJS.ErrnoException).path ?? 'file'}`);
      return 1;
    }
    throw err;
  }
}

function isEntryPoint(): boolean {
  const script = process.argv[1];
  if (script === undefined) return false;
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  // `warm-prefix replay trace.jsonl | head` closes the pipe while lines are still being
  // written. That is the reader's decision, not an error: stop without a stack trace.
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EPIPE') process.exit(0);
      throw err;
    });
  }
  process.exitCode = main(process.argv.slice(2), {
    out: (text) => process.stdout.write(text + '\n'),
    err: (text) => process.stderr.write(text + '\n'),
  });
}
