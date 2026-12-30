/**
 * Usage-log adapters. The three fixture logs hold the requests of the hand-derived reconcile
 * fixtures (test/reconcile.test.ts) the way a provider reports them:
 *
 *   usage-messages.jsonl  the eight requests of fx-explicit as Messages-style responses in a
 *                         harness log, with tool lines in between and one streamed duplicate
 *   usage-otel.json       the same eight requests as an OTLP/JSON span export, under an
 *                         agent span that carries the aggregate usage
 *   usage-chat.jsonl      the five requests of fx-automatic as chat-completion objects
 *   usage-responses.jsonl the same five requests as Responses-style objects and stream
 *                         events, one of them logged twice
 *   usage-generate.jsonl  the same five requests with generateContent-style usage metadata
 *   usage-converse.jsonl  the eight requests of fx-explicit with Converse-style usage
 *
 * A usage log has no prompt structure, so the import reconstructs one. The tests check that
 * the reconstruction replays to exactly the usage that was reported.
 */
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  expandPrompts,
  importUsageLog,
  loadProfile,
  parseLog,
  parseTrace,
  reconcile,
  recordsFromMessagesLog,
  replay,
  serializeTrace,
  sessionsFromUsage,
  type Session,
  type UsageRecord,
} from '../src/index.js';

const read = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

const explicit = loadProfile('generic-explicit');
const automatic = loadProfile('generic-automatic');

const sizes = (s: Session) =>
  expandPrompts(s.turns).map((prompt) => prompt.reduce((n, seg) => n + seg.tokens, 0));

describe('messages-style usage log', () => {
  const result = importUsageLog(read('usage-messages.jsonl'), 'messages');
  const session = result.sessions[0]!;

  it('reads the requests, skips lines without usage and merges a streamed duplicate', () => {
    expect(result.sessions).toHaveLength(1);
    expect(session.id).toBe('fx-explicit');
    expect(result.records).toBe(8);
    expect(result.skipped).toBe(3);
    expect(result.merged).toBe(1);
    expect(session.turns.map((t) => t.model)).toEqual([
      'syn-large',
      'syn-large',
      'syn-medium',
      'syn-large',
      'syn-large',
      'syn-large',
      'syn-medium',
      'syn-medium',
    ]);
    // The duplicate of request 3 reported one output token; the final entry wins.
    expect(session.turns[3]!.outputTokens).toBe(150);
    expect(session.turns[3]!.startMs).toBe(Date.parse('2026-11-03T09:02:30.000Z'));
    expect(session.turns[3]!.endMs - session.turns[3]!.startMs).toBe(4000);
  });

  it('reconstructs prompt sizes and one rewrite at the reported read', () => {
    expect(sizes(session)).toEqual([3400, 4550, 5450, 6150, 7300, 3800, 4620, 5100]);
    expect(result.rewrites).toBe(1);
    // Request 5 read 3,000 tokens after the rewrite, so the first prompt is split there and
    // the stable prefix is those 3,000 tokens.
    expect(session.turns[0]!.append.map((s) => [s.kind, s.tokens])).toEqual([
      ['system', 3000],
      ['other', 400],
    ]);
    expect(session.turns[1]!.append.map((s) => [s.kind, s.tokens])).toEqual([
      ['assistant', 250],
      ['other', 900],
    ]);
    expect(session.turns[5]!.keep).toBe(1);
    expect(session.turns[5]!.append.map((s) => [s.kind, s.tokens])).toEqual([['other', 800]]);
  });

  it('replays to the usage the provider reported, request by request', () => {
    const r = reconcile(session, explicit);
    expect(r.rows.filter((row) => !row.match)).toEqual([]);
    expect(r.compared).toBe(8);
    // Same total as the hand-written trace of the same session.
    const original = parseTrace(read('reconcile-explicit.jsonl'))[0]!;
    expect(r.ledger.totals.total).toBe(replay(original, explicit).totals.total);
  });

  it('survives a round trip through the trace format', () => {
    const again = parseTrace(serializeTrace(result.sessions));
    expect(again).toEqual(result.sessions);
  });

  it('records the 1-hour lifetime when most written tokens went there', () => {
    const line = (hour: number, five: number) =>
      JSON.stringify({
        timestamp: '2026-11-03T09:00:00Z',
        model: 'syn-large',
        usage: {
          input_tokens: 10,
          cache_creation_input_tokens: hour + five,
          cache_read_input_tokens: 0,
          output_tokens: 5,
          cache_creation: { ephemeral_5m_input_tokens: five, ephemeral_1h_input_tokens: hour },
        },
      });
    expect(recordsFromMessagesLog(line(4000, 100)).records[0]!.lifetime).toBe('1h');
    expect(recordsFromMessagesLog(line(100, 4000)).records[0]!.lifetime).toBeUndefined();
    const session1h = importUsageLog(line(4000, 100), 'messages').sessions[0]!;
    expect(session1h.turns[0]!.lifetime).toBe('1h');
    expect(session1h.id).toBe('imported');
    expect(session1h.turns[0]!.append.map((s) => [s.kind, s.tokens])).toEqual([
      ['system', 4100],
      ['user', 10],
    ]);
  });
});

describe('OpenTelemetry GenAI spans', () => {
  const result = importUsageLog(read('usage-otel.json'), 'otel');

  it('keeps model-request spans and skips the tool spans and the agent span', () => {
    expect(result.records).toBe(8);
    // Two execute_tool spans and the invoke_agent span, which repeats its children's usage.
    expect(result.skipped).toBe(3);
    expect(result.merged).toBe(0);
    expect(result.sessions.map((s) => s.id)).toEqual(['fx-explicit']);
  });

  it('drops a span that aggregates the usage of spans below it', () => {
    const span = (id: string, parent: string | undefined, input: number) => ({
      traceId: 't9',
      spanId: id,
      ...(parent === undefined ? {} : { parentSpanId: parent }),
      startTimeUnixNano: '1793696400000000000',
      endTimeUnixNano: '1793696401000000000',
      attributes: [
        { key: 'gen_ai.request.model', value: { stringValue: 'syn-large' } },
        { key: 'gen_ai.usage.input_tokens', value: { intValue: String(input) } },
        { key: 'gen_ai.usage.output_tokens', value: { intValue: '7' } },
      ],
    });
    const log = JSON.stringify([
      span('root', undefined, 5000),
      span('wrapper', 'root', 5000),
      { traceId: 't9', spanId: 'plain', parentSpanId: 'wrapper', attributes: [] },
      span('request', 'plain', 5000),
    ]);
    const nested = importUsageLog(log, 'otel');
    expect(nested).toMatchObject({ records: 1, skipped: 1, merged: 2 });
    expect(nested.sessions[0]!.turns[0]!.usage!.inputTokens).toBe(5000);
  });

  it('gives the same turns as the messages-style log of the same session', () => {
    const fromMessages = importUsageLog(read('usage-messages.jsonl'), 'messages').sessions[0]!;
    expect(result.sessions[0]!.turns).toEqual(fromMessages.turns);
    expect(reconcile(result.sessions[0]!, explicit).matched).toBe(8);
  });

  it('accepts flat spans, attribute maps and input counts that exclude the cache', () => {
    const span = (startNs: string, extra: Record<string, unknown>) =>
      JSON.stringify({
        trace_id: 't1',
        span_id: startNs,
        start_time_unix_nano: startNs,
        end_time_unix_nano: String(BigInt(startNs) + 2_000_000_000n),
        attributes: { 'gen_ai.request.model': 'syn-large', ...extra },
      });
    const log = [
      span('1793696400000000000', {
        'gen_ai.usage.input_tokens': 40,
        'gen_ai.usage.output_tokens': 20,
        'gen_ai.usage.cache_creation.input_tokens': 2000,
      }),
      span('1793696410000000000', {
        'gen_ai.usage.input_tokens': 300,
        'gen_ai.usage.output_tokens': 30,
        'gen_ai.usage.cache_read.input_tokens': 2000,
      }),
    ].join('\n');
    expect(() => importUsageLog(log, 'otel')).toThrow(/exceeds gen_ai.usage.input_tokens/);
    const flat = importUsageLog(log, 'otel', { inputIncludesCache: false });
    expect(flat.sessions[0]!.id).toBe('t1');
    expect(flat.sessions[0]!.turns.map((t) => t.usage)).toEqual([
      { inputTokens: 40, cacheWriteTokens: 2000, cacheReadTokens: 0, outputTokens: 20 },
      { inputTokens: 300, cacheWriteTokens: 0, cacheReadTokens: 2000, outputTokens: 30 },
    ]);
    expect(flat.sessions[0]!.turns[0]!.endMs - flat.sessions[0]!.turns[0]!.startMs).toBe(2000);
  });
});

describe('chat-completions-style usage log', () => {
  const result = importUsageLog(read('usage-chat.jsonl'), 'chat', { sessionId: 'fx-automatic' });
  const session = result.sessions[0]!;

  it('splits the prompt into cached and uncached tokens', () => {
    expect(session.id).toBe('fx-automatic');
    expect(session.turns.map((t) => t.usage)).toEqual([
      { inputTokens: 3400, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 250 },
      { inputTokens: 1222, cacheWriteTokens: 0, cacheReadTokens: 3328, outputTokens: 300 },
      { inputTokens: 5450, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 200 },
      { inputTokens: 856, cacheWriteTokens: 0, cacheReadTokens: 2944, outputTokens: 100 },
      { inputTokens: 688, cacheWriteTokens: 0, cacheReadTokens: 3712, outputTokens: 90 },
    ]);
    // `created` is in seconds.
    expect(session.turns[1]!.startMs - session.turns[0]!.startMs).toBe(30_000);
    expect(session.turns[0]!.endMs - session.turns[0]!.startMs).toBe(8000);
  });

  it('replays to the reported usage under the automatic-cache profile', () => {
    expect(sizes(session)).toEqual([3400, 4550, 5450, 3800, 4400]);
    const r = reconcile(session, automatic);
    expect(r.rows.filter((row) => !row.match)).toEqual([]);
    const original = parseTrace(read('reconcile-automatic.jsonl'))[0]!;
    expect(r.ledger.totals.total).toBe(replay(original, automatic).totals.total);
  });

  it('rejects more cached tokens than prompt tokens', () => {
    const bad = JSON.stringify({
      created: 1793696400,
      model: 'syn-auto-large',
      usage: {
        prompt_tokens: 100,
        completion_tokens: 5,
        prompt_tokens_details: { cached_tokens: 101 },
      },
    });
    expect(() => importUsageLog(bad, 'chat')).toThrow(/cached_tokens \(101\) exceeds/);
  });
});

describe('responses-style usage log', () => {
  const chat = importUsageLog(read('usage-chat.jsonl'), 'chat', { sessionId: 'fx-automatic' });
  const result = importUsageLog(read('usage-responses.jsonl'), 'responses', {
    sessionId: 'fx-automatic',
  });

  it('reads bare responses and stream events, skips the one without usage, merges the repeat', () => {
    expect(result.records).toBe(5);
    expect(result.skipped).toBe(1); // response.created has "usage": null
    expect(result.merged).toBe(1); // resp_03 was logged twice
    expect(result.sessions).toEqual(chat.sessions);
  });

  it('replays to the reported usage under the automatic-cache profile', () => {
    const r = reconcile(result.sessions[0]!, automatic);
    expect(r.rows).toHaveLength(5);
    expect(r.rows.filter((row) => !row.match)).toEqual([]);
  });

  it('rejects more cached tokens than input tokens', () => {
    const bad = JSON.stringify({
      created_at: 1793696400,
      model: 'syn-auto-large',
      usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 101 }, output_tokens: 5 },
    });
    expect(() => importUsageLog(bad, 'responses')).toThrow(
      /cached_tokens \(101\) exceeds input_tokens \(100\)/,
    );
    // A chat-completions log has no input_tokens: every prompt would be empty.
    expect(() => importUsageLog(read('usage-chat.jsonl'), 'responses')).toThrow(
      /request 1 has an empty prompt/,
    );
  });
});

describe('generateContent-style usage log', () => {
  const chat = importUsageLog(read('usage-chat.jsonl'), 'chat', { sessionId: 'fx-automatic' });
  const result = importUsageLog(read('usage-generate.jsonl'), 'generate', {
    sessionId: 'fx-automatic',
  });

  it('reads usageMetadata, modelVersion and createTime, and counts thoughts as output', () => {
    expect(result.records).toBe(5);
    expect(result.skipped).toBe(0);
    // Same requests as the chat log: 200 + 50, 240 + 60, ... output tokens; zero fields left out.
    expect(result.sessions).toEqual(chat.sessions);
    const r = reconcile(result.sessions[0]!, automatic);
    expect(r.rows.filter((row) => !row.match)).toEqual([]);
  });

  it('rejects more cached tokens than prompt tokens and entries of another shape', () => {
    const bad = JSON.stringify({
      createTime: '2026-11-03T09:00:00Z',
      modelVersion: 'syn-auto-large',
      usageMetadata: { promptTokenCount: 10, cachedContentTokenCount: 11, candidatesTokenCount: 1 },
    });
    expect(() => importUsageLog(bad, 'generate')).toThrow(
      /cachedContentTokenCount \(11\) exceeds promptTokenCount \(10\)/,
    );
    // The other logs have "usage", not "usageMetadata".
    expect(() => importUsageLog(read('usage-chat.jsonl'), 'generate')).toThrow(
      /no model requests found in the log \(5 entries without usage\); is --format generate the right format\?/,
    );
  });
});

describe('converse-style usage log', () => {
  const messages = importUsageLog(read('usage-messages.jsonl'), 'messages');
  const result = importUsageLog(read('usage-converse.jsonl'), 'converse');

  it('reads modelId, sessionId, requestId and metrics.latencyMs', () => {
    expect(result.records).toBe(8);
    expect(result.skipped).toBe(3);
    expect(result.merged).toBe(1);
    expect(result.rewrites).toBe(messages.rewrites);
    expect(result.sessions).toEqual(messages.sessions);
    const first = result.sessions[0]!.turns[0]!;
    expect(first.model).toBe('syn-large');
    expect(first.endMs - first.startMs).toBe(8000);
  });

  it('replays to the usage the provider reported, request by request', () => {
    const r = reconcile(result.sessions[0]!, explicit);
    expect(r.rows).toHaveLength(8);
    expect(r.rows.filter((row) => !row.match)).toEqual([]);
  });
});

describe('log parsing', () => {
  it('reads JSON Lines, a JSON array and a single pretty-printed object', () => {
    expect(parseLog('{"a":1}\n\n{"a":2}\n').entries).toEqual([{ a: 1 }, { a: 2 }]);
    expect(parseLog('[{"a":1},{"a":2}]').entries).toEqual([{ a: 1 }, { a: 2 }]);
    expect(parseLog('{\n "a": [\n  {"b": 1},\n  {"b": 2}\n ]\n}').entries).toEqual([
      { a: [{ b: 1 }, { b: 2 }] },
    ]);
    expect(parseLog('{"a":1}').entries).toEqual([{ a: 1 }]);
  });

  it('names the line of a syntax error', () => {
    expect(() => parseLog('{"a":1}\n{"a":\n')).toThrow(/line 2: not valid JSON/);
    expect(() => parseLog('[1, 2')).toThrow(/not valid JSON/);
    expect(() => parseLog('  \n')).toThrow(/empty/);
  });

  it('explains what is missing from an entry', () => {
    const usage = { input_tokens: 5, output_tokens: 1 };
    expect(() => importUsageLog(JSON.stringify({ model: 'm', usage }), 'messages')).toThrow(
      /line 1|entry 1/,
    );
    expect(() => importUsageLog(JSON.stringify({ model: 'm', usage }), 'messages')).toThrow(
      /no timestamp; expected one of startMs/,
    );
    expect(() => importUsageLog(JSON.stringify({ timestamp: 5, usage }), 'messages')).toThrow(
      /no "model" next to the usage object/,
    );
    expect(() =>
      importUsageLog(
        JSON.stringify({ timestamp: 5, model: 'm', usage: { input_tokens: -1 } }),
        'messages',
      ),
    ).toThrow(/usage.input_tokens must be a non-negative whole number, got -1/);
    expect(() =>
      importUsageLog(JSON.stringify({ timestamp: 'soon', model: 'm', usage }), 'messages'),
    ).toThrow(/is not a timestamp: "soon"/);
    expect(() => importUsageLog('{"note":"nothing here"}', 'chat')).toThrow(
      /no model requests found in the log \(1 entries without usage\)/,
    );
    expect(() =>
      importUsageLog(
        JSON.stringify({ timestamp: 5, model: 'm', usage: { input_tokens: 0 } }),
        'messages',
      ),
    ).toThrow(/request 1 has an empty prompt/);
  });

  it('takes small numbers as seconds, large ones as milliseconds, and *Ms keys verbatim', () => {
    const rec = (time: Record<string, unknown>) =>
      recordsFromMessagesLog(
        JSON.stringify({ ...time, model: 'm', usage: { input_tokens: 5, output_tokens: 1 } }),
      ).records[0]!;
    expect(rec({ timestamp: 1793696400 }).startMs).toBe(1793696400000);
    expect(rec({ timestamp: 1793696400123 }).startMs).toBe(1793696400123);
    expect(rec({ timestamp: '2026-11-03T09:00:00Z' }).startMs).toBe(1793696400000);
    expect(rec({ startMs: 30000, endMs: 36000 })).toMatchObject({ startMs: 30000, endMs: 36000 });
    expect(rec({ timestamp: 10, duration_ms: 250 })).toMatchObject({
      startMs: 10000,
      endMs: 10250,
    });
    // An end before the start is clamped to the start.
    expect(rec({ startMs: 500, endMs: 100 })).toMatchObject({ startMs: 500, endMs: 500 });
  });
});

describe('prompt reconstruction', () => {
  const record = (startMs: number, usage: [number, number, number, number]): UsageRecord => ({
    startMs,
    endMs: startMs + 1000,
    model: 'syn-large',
    usage: {
      inputTokens: usage[0],
      cacheWriteTokens: usage[1],
      cacheReadTokens: usage[2],
      outputTokens: usage[3],
    },
  });

  it('orders requests by start time and separates sessions', () => {
    const a = { ...record(2000, [0, 500, 3000, 10]), session: 'a' };
    const b = { ...record(1000, [0, 3000, 0, 40]), session: 'a' };
    const c = { ...record(1500, [700, 0, 0, 5]), session: 'b' };
    const { sessions } = sessionsFromUsage([a, c, b]);
    expect(sessions.map((s) => [s.id, s.turns.length])).toEqual([
      ['a', 2],
      ['b', 1],
    ]);
    expect(sessions[0]!.turns.map((t) => t.startMs)).toEqual([1000, 2000]);
    expect(sessions[0]!.turns[1]!.append.map((s) => [s.kind, s.tokens])).toEqual([
      ['assistant', 40],
      ['other', 460],
    ]);
  });

  it('keeps a boundary for every rewrite, also when rewrites nest', () => {
    const { sessions, rewrites } = sessionsFromUsage([
      record(0, [0, 10_000, 0, 100]),
      record(10_000, [0, 2_000, 10_000, 100]), // 12,000
      record(20_000, [0, 1_000, 7_000, 100]), // rewrite: keeps 7,000 of 12,000 -> 8,000
      record(30_000, [0, 500, 8_000, 100]), // 8,500
      record(40_000, [0, 900, 2_500, 100]), // rewrite: keeps 2,500 -> 3,400
      record(50_000, [0, 0, 3_400, 100]), // same prompt again
      record(60_000, [0, 0, 3_000, 100]), // rewrite to a prefix: keeps 3,000, adds nothing
    ]);
    const session = sessions[0]!;
    expect(rewrites).toBe(3);
    expect(sizes(session)).toEqual([10_000, 12_000, 8_000, 8_500, 3_400, 3_400, 3_000]);
    expect(session.turns[0]!.append.map((s) => [s.kind, s.tokens])).toEqual([
      ['system', 2_500],
      ['other', 4_500],
      ['other', 3_000],
    ]);
    expect(session.turns.map((t) => t.keep)).toEqual([0, 3, 2, 3, 1, 3, 2]);
    expect(session.turns[5]!.append).toEqual([]);
    expect(session.turns[6]!.append).toEqual([]);
    // The fourth prompt's rewrite content is split where the last rewrite cut it.
    expect(session.turns[4]!.append.map((s) => s.tokens)).toEqual([500, 400]);
    // Explicit caching has entries only at breakpoints, and the replay assumes one at the
    // stable prefix (2,500) and one at the tail. The reads of 7,000 and 3,000 tokens needed a
    // breakpoint that it does not assume, and reconcile reports exactly that difference.
    expect(reconcile(session, explicit).rows.map((r) => r.delta?.cacheReadTokens)).toEqual([
      0, 0, 4_500, 0, 0, 0, 500,
    ]);
    // Automatic caching reads any shared prefix (rounded down to 1,024 + k * 128 tokens), so
    // there the same reconstruction reads the kept length at every rewrite.
    const autoSession = {
      ...session,
      turns: session.turns.map((t) => ({ ...t, model: 'syn-auto-large' })),
    };
    expect(replay(autoSession, automatic).turns.map((c) => c.cacheReadTokens)).toEqual([
      0, 9_984, 6_912, 7_936, 2_432, 3_328, 2_944,
    ]);
  });

  it('property: sizes are preserved, kept tokens equal the reported read, the trace is valid', () => {
    const usageArb = fc.record({
      grow: fc.boolean(),
      size: fc.integer({ min: 1, max: 40_000 }),
      readShare: fc.double({ min: 0, max: 1, noNaN: true }),
      writeShare: fc.double({ min: 0, max: 1, noNaN: true }),
      output: fc.integer({ min: 0, max: 3_000 }),
      gap: fc.integer({ min: 0, max: 900_000 }),
    });
    fc.assert(
      fc.property(fc.array(usageArb, { minLength: 1, maxLength: 30 }), (steps) => {
        const records: UsageRecord[] = [];
        let previous = 0;
        let now = 0;
        for (const s of steps) {
          // Either extend the previous prompt or pick a strictly shorter one.
          const size = s.grow || previous <= 1 ? previous + s.size : 1 + (s.size % (previous - 1));
          const readTokens = Math.floor(size * s.readShare);
          const write = Math.floor((size - readTokens) * s.writeShare);
          now += s.gap;
          records.push(record(now, [size - readTokens - write, write, readTokens, s.output]));
          previous = size;
        }
        const { sessions, rewrites } = sessionsFromUsage(records);
        const session = sessions[0]!;
        const prompts = expandPrompts(session.turns);
        let expectedRewrites = 0;
        records.forEach((r, t) => {
          const size = r.usage.inputTokens + r.usage.cacheWriteTokens + r.usage.cacheReadTokens;
          expect(prompts[t]!.reduce((n, seg) => n + seg.tokens, 0)).toBe(size);
          expect(prompts[t]!.every((seg) => seg.tokens > 0)).toBe(true);
          if (t === 0) return;
          const before = prompts[t - 1]!;
          const keptTokens = before
            .slice(0, session.turns[t]!.keep)
            .reduce((n, seg) => n + seg.tokens, 0);
          const beforeSize = before.reduce((n, seg) => n + seg.tokens, 0);
          if (size < beforeSize) {
            expectedRewrites++;
            expect(keptTokens).toBe(r.usage.cacheReadTokens);
          } else {
            expect(keptTokens).toBe(beforeSize);
          }
        });
        expect(rewrites).toBe(expectedRewrites);
        expect(parseTrace(serializeTrace(sessions))).toEqual(sessions);
        // The reconstruction prices without error and bills every prompt token once.
        const ledger = replay(session, explicit);
        ledger.turns.forEach((c, t) => {
          expect(c.freshTokens + c.cacheWriteTokens + c.cacheReadTokens).toBe(
            prompts[t]!.reduce((n, seg) => n + seg.tokens, 0),
          );
        });
      }),
      { numRuns: 300 },
    );
  });
});
