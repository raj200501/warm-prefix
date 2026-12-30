/**
 * The Markdown files: every relative link points at a file of the repository, every anchor at
 * a heading of its target, every repository path written as code exists, and no code block
 * is wider than GitHub shows.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(new URL('..', import.meta.url).pathname);
/** Directories that are generated or installed, not written. */
const SKIP = new Set(['node_modules', 'dist', '.git', 'coverage', 'smoke-results']);

function markdownFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (SKIP.has(name)) return [];
    if (statSync(path).isDirectory()) return markdownFiles(path);
    return name.endsWith('.md') ? [path] : [];
  });
}

/** The text outside fenced code blocks, line numbers kept. */
function prose(text: string): string[] {
  let fenced = false;
  return text.split('\n').map((line) => {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      return '';
    }
    return fenced ? '' : line;
  });
}

/** Anchors of the headings of a file, as GitHub derives them. */
function anchors(text: string): Set<string> {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const line of prose(text)) {
    const m = /^#{1,6}\s+(.*)$/.exec(line);
    if (!m) continue;
    const slug = (m[1] ?? '')
      .trim()
      .toLowerCase()
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .replace(/\s/g, '-');
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    out.add(count === 0 ? slug : `${slug}-${String(count)}`);
  }
  return out;
}

const files = markdownFiles(root);
const name = (path: string): string => relative(root, path);

describe('the Markdown files', () => {
  it('are found', () => {
    expect(files.map(name)).toEqual(expect.arrayContaining(['README.md', 'docs/DESIGN.md']));
  });

  it('link only to files and headings that exist', () => {
    const broken: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      prose(text).forEach((line, i) => {
        for (const m of line.replace(/`[^`]*`/g, '').matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
          const target = m[1] ?? '';
          if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
          const [path = '', anchor] = target.split('#');
          const where = `${name(file)}:${String(i + 1)}: ${target}`;
          const dest = path === '' ? file : resolve(dirname(file), path);
          if (!existsSync(dest)) broken.push(`${where} (no such file)`);
          else if (anchor !== undefined && dest.endsWith('.md')) {
            if (!anchors(readFileSync(dest, 'utf8')).has(anchor)) {
              broken.push(`${where} (no such heading)`);
            }
          }
        }
      });
    }
    expect(broken).toEqual([]);
  });

  it('name only repository paths that exist', () => {
    const missing: string[] = [];
    const tops = readdirSync(root).filter((entry) => !SKIP.has(entry));
    for (const file of files) {
      prose(readFileSync(file, 'utf8')).forEach((line, i) => {
        for (const m of line.matchAll(/`([^`\s]+)`/g)) {
          const path = (m[1] ?? '').replace(/[.,;:]$/, '');
          const first = path.split('/')[0] ?? '';
          const looksLikePath =
            /^[\w.@-]+(\/[\w.@-]+)+\/?$/.test(path) &&
            tops.includes(first) &&
            !path.includes('smoke-results');
          if (looksLikePath && !existsSync(join(root, path))) {
            missing.push(`${name(file)}:${String(i + 1)}: ${path}`);
          }
        }
      });
    }
    expect(missing).toEqual([]);
  });

  it('keep code blocks within the width GitHub shows without cutting them off', () => {
    const wide: string[] = [];
    for (const file of files) {
      let fence = '';
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          const m = /^\s*(?:```|~~~)(\w*)/.exec(line);
          if (m) {
            fence = fence === '' ? (m[1] ?? '') || 'text' : '';
            return;
          }
          // A JSONL record is one line whatever its length.
          if (fence !== '' && fence !== 'jsonl' && line.length > 88) {
            wide.push(`${name(file)}:${String(i + 1)}: ${String(line.length)} columns`);
          }
        });
    }
    expect(wide).toEqual([]);
  });
});
