/**
 * Prose printed by the commands stays within the line width.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { LINE_WIDTH, wrap } from '../src/format.js';
import { main } from '../src/cli.js';

const examples = new URL('../examples/traces/', import.meta.url).pathname;
const fixtures = new URL('./fixtures/', import.meta.url).pathname;

describe('wrap', () => {
  it('leaves a short line alone and breaks a long one at spaces', () => {
    expect(wrap('short')).toBe('short');
    const lines = wrap('word '.repeat(30).trim()).split('\n');
    expect(lines).toHaveLength(2);
    expect(lines.every((line) => line.length <= LINE_WIDTH)).toBe(true);
    expect(lines[1]?.startsWith('  word')).toBe(true);
  });

  it('keeps the indentation of a bullet and puts what follows under its text', () => {
    const [first, second] = wrap(`  - ${'abcdefghi '.repeat(12).trim()}`, '    ').split('\n');
    expect(first?.startsWith('  - abcdefghi')).toBe(true);
    expect(second?.startsWith('    abcdefghi')).toBe(true);
  });

  it('keeps a word longer than the line whole, and the line breaks of the text', () => {
    const long = 'x'.repeat(120);
    expect(wrap(`see ${long} here`)).toBe(`see\n  ${long}\n  here`);
    expect(wrap('one\ntwo')).toBe('one\ntwo');
    expect(wrap('a  =  b')).toBe('a  =  b');
  });

  it('loses no word and is too long only where one word is', () => {
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[a-z0-9$.,()]{1,30}$/), { minLength: 1, maxLength: 80 }),
        fc.integer({ min: 20, max: 100 }),
        (words, width) => {
          const out = wrap(words.join(' '), '  ', width);
          expect(out.split(/\s+/).filter((word) => word !== '')).toEqual(words);
          for (const line of out.split('\n')) {
            if (line.length > width) expect(line.trim()).not.toContain(' ');
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe('what the commands print', () => {
  const run = (...argv: string[]): string[] => {
    const lines: string[] = [];
    const push = (text: string): void => {
      lines.push(...text.split('\n'));
    };
    expect(main(argv, { out: push, err: push })).toBe(0);
    return lines;
  };
  const cases: string[][] = [
    ['replay', `${examples}detour.jsonl`],
    ['optimal', `${examples}detour.jsonl`],
    ['regret', `${examples}detour.jsonl`],
    ['reconcile', `${fixtures}reconcile-explicit.jsonl`],
    ['import', `${fixtures}usage-messages.jsonl`, '--format', 'messages', '--out', '/dev/null'],
    ['keepalive', '--model', 'syn-large', '--warm', '100000'],
    [
      'breakeven',
      'switch',
      '--from',
      'syn-large',
      '--to',
      'syn-medium',
      '--prompt',
      '100000',
      '--growth',
      '2000',
      '--output',
      '500',
    ],
    [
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
    ],
    [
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
    ],
  ];

  it.each(cases)('%s stays within the line width', (...argv) => {
    const wide = run(...argv).filter((line) => line.length > LINE_WIDTH);
    expect(wide).toEqual([]);
  });
});
