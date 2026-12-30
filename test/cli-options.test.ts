/**
 * Options that the other command-line tests do not exercise: each one changes what it is
 * documented to change, and a value that makes no sense is refused by name.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';

/** Output with every run of white space as one blank, so a wrapped line reads as one. */
const flat = (text: string): string => text.replace(/\s+/g, ' ');

const fixtures = new URL('./fixtures/', import.meta.url).pathname;
const detour = new URL('../examples/traces/detour.jsonl', import.meta.url).pathname;

function run(...argv: string[]): { code: number; out: string; err: string } {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(argv, { out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('cli: assumption options of replay', () => {
  it('--placement tail keeps the total of this trace and says what is not found', () => {
    const r = run('replay', detour, '--placement', 'tail');
    expect(r.code).toBe(0);
    expect(r.out).toContain('total $0.132887');
    expect(flat(r.out)).toContain(
      'stable system/tools boundary and prompt tail; entries more than 20 blocks before the tail are not found',
    );
  });

  it('--tokenizer-ratio scales the tokens of the named model', () => {
    const r = run('replay', detour, '--tokenizer-ratio', 'syn-medium=1.5');
    expect(r.code).toBe(0);
    expect(r.out).toContain('total $0.139712');
  });

  it('--compact-at re-places compactions, and --summary-tokens sets their size', () => {
    expect(run('replay', detour, '--compact-at', '6000').out).toContain('total $0.583195');
    const small = run('replay', detour, '--compact-at', '6000', '--summary-tokens', '500');
    expect(small.code).toBe(0);
    expect(small.out).toContain('total $0.143832');
  });

  it.each([
    [['--compact-at', '-5'], '--compact-at must not be negative'],
    [['--compact-at', '6000', '--summary-tokens', '-1'], '--summary-tokens must not be negative'],
  ])('refuses %j', (options, message) => {
    const r = run('replay', detour, ...options);
    expect(r.code).toBe(2);
    expect(r.err).toContain(message);
  });
});

describe('cli: regret options', () => {
  it.each([
    [['--horizon', '-4'], '--horizon must be a whole number of turns, at least 1'],
    [['--horizon', '0'], '--horizon must be a whole number of turns, at least 1'],
    [['--horizon', '2.5'], '--horizon must be a whole number of turns, at least 1'],
    [['--hysteresis', '-1'], '--hysteresis must not be negative'],
  ])('refuses %j', (options, message) => {
    const r = run('regret', detour, ...options);
    expect(r.code).toBe(2);
    expect(r.err).toContain(message);
  });

  it('takes a horizon and a hysteresis and names them in its output', () => {
    const r = run('regret', detour, '--horizon', '4', '--hysteresis', '0.5');
    expect(r.code).toBe(0);
    expect(flat(r.out)).toContain('break-even: horizon 4 turns, hysteresis 0.5.');
  });
});

describe('cli: breakeven options', () => {
  const compaction = [
    'breakeven',
    'compaction',
    '--model',
    'syn-large',
    '--prompt',
    '120000',
    '--stable',
    '3000',
    '--summary',
    '4000',
  ];

  it('--instruction sets the size of the compaction request beyond the history', () => {
    expect(run(...compaction).out).toContain('one-time cost $0.128375');
    const none = run(...compaction, '--instruction', '0');
    expect(none.code).toBe(0);
    expect(none.out).toContain('one-time cost $0.126500, then $0.056500 saved per turn');
  });

  it('--summarizer writes the summary on another model', () => {
    const r = run(...compaction, '--summarizer', 'syn-small');
    expect(r.code).toBe(0);
    expect(r.out).toContain('one-time cost $0.000575');
    expect(flat(r.out)).toContain('pays from turn 2 after the compaction');
  });

  it('--child-system-warm reads the worker system prompt from the cache', () => {
    const fork = [
      'breakeven',
      'fork-spec',
      '--parent',
      'syn-large',
      '--child',
      'syn-small',
      '--parent-prompt',
      '60000',
      '--spec',
      '1200',
      '--child-system',
      '3000',
      '--growth',
      '1500',
      '--output',
      '600',
    ];
    const first = (text: string): string =>
      text.split('\n').find((line) => /^\s+1\s/.test(line)) ?? '';
    expect(first(run(...fork).out)).toMatch(/\$0\.046875\s+\$0\.031650\s+brief/);
    expect(first(run(...fork, '--child-system-warm').out)).toMatch(
      /\$0\.046875\s+\$0\.030960\s+brief/,
    );
  });
});

describe('cli: keepalive options', () => {
  const base = ['keepalive', '--model', 'syn-large', '--warm', '100000'];

  it('--margin moves the pings earlier', () => {
    expect(run(...base).out).toContain('pings go out every 295 s');
    expect(run(...base, '--margin', '30s').out).toContain('pings go out every 270 s');
  });

  it('--ping-output sets the output tokens billed per ping', () => {
    expect(run(...base).out).toContain('one ping costs $0.050025');
    expect(run(...base, '--ping-output', '100').out).toContain('one ping costs $0.052500');
  });

  it('refuses a negative --ping-output', () => {
    const r = run(...base, '--ping-output', '-1');
    expect(r.code).toBe(2);
    expect(r.err).toContain('--ping-output must not be negative');
  });
});

describe('cli: import options', () => {
  const turns = (text: string): { append: { tokens: number }[] }[] =>
    text
      .split('\n')
      .filter((line) => line.startsWith('{"type":"turn"'))
      .map((line) => JSON.parse(line) as { append: { tokens: number }[] });
  const prompt = (turn: { append: { tokens: number }[] } | undefined): number =>
    (turn?.append ?? []).reduce((sum, block) => sum + block.tokens, 0);

  it('--session-id names the session of entries that carry none', () => {
    const file = `${fixtures}usage-chat.jsonl`;
    expect(run('import', file, '--format', 'chat').out).toContain('"id":"imported"');
    expect(run('import', file, '--format', 'chat', '--session-id', 'my-run').out).toContain(
      '"id":"my-run"',
    );
  });

  it('--input-excludes-cache adds the cached tokens to the reported input', () => {
    const file = `${fixtures}usage-otel.json`;
    const included = turns(run('import', file, '--format', 'otel').out);
    const excluded = turns(run('import', file, '--format', 'otel', '--input-excludes-cache').out);
    expect(included).toHaveLength(8);
    expect(excluded).toHaveLength(8);
    expect(prompt(included[0])).toBe(3_400);
    expect(prompt(excluded[0])).toBe(6_800);
  });
});

describe('cli: an error in a file names the file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'warm-prefix-files-'));
  const file = (name: string, text: string): string => {
    const path = join(dir, name);
    writeFileSync(path, text);
    return path;
  };
  const empty = file('empty.jsonl', '');
  const broken = file('broken.jsonl', '{"type":"session"');
  const profile = file('not-a-profile.json', '{}');

  it.each([
    ['replay', [empty], 'holds no session header'],
    ['optimal', [broken], 'line 1'],
    ['regret', [detour, '--corpus', broken], 'line 1'],
    ['import', [empty, '--format', 'messages'], 'the log is empty'],
    ['import', [broken, '--format', 'messages'], 'not valid JSON'],
    ['replay', [detour, '--profile', profile], 'profile schema must be'],
    ['keepalive', ['--model', 'syn-large', '--warm', '1000', '--profile', profile], 'schema'],
  ])('%s %j', (command, rest, what) => {
    const r = run(command, ...rest);
    const path = rest.find((part) => part.startsWith(dir)) ?? '';
    expect(r.code).toBe(1);
    expect(r.err.split('\n')).toHaveLength(1);
    expect(r.err).toContain(`error: ${path}: `);
    expect(r.err).toContain(what);
  });
});
