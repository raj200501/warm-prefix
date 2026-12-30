/**
 * Counterfactual compaction: the same session with its history compacted at a different point
 * or not at all.
 *
 * The content each turn adds is kept; what changes is how much of the earlier content the
 * prompt still carries. Compactions recorded in the trace are undone first (their summary
 * segments and summarisation requests are dropped), then the new rule is applied: when a
 * prompt would exceed `thresholdTokens`, a summarisation request is inserted and the history
 * after the stable system/tools prefix is replaced by a summary of `summaryTokens` tokens.
 */
import { TraceError } from './prefix.js';
import type { Segment, Session, Turn } from './types.js';

export interface CompactionRule {
  /** Compact before a prompt would exceed this many recorded tokens. 0 or Infinity: never. */
  thresholdTokens: number;
  /** Size of every summary. Default 4,000. */
  summaryTokens?: number;
  /** Tokens of the instruction appended to the summarisation request. Default 300. */
  instructionTokens?: number;
  /** Minimum tier of the summarisation request. Default: none. */
  summarizerTier?: number;
}

const sum = (segments: readonly Segment[]): number => segments.reduce((n, s) => n + s.tokens, 0);

/** Number of leading system/tools segments: the stable prefix a compaction keeps. */
function leadCount(prompt: readonly Segment[]): number {
  let n = 0;
  while (n < prompt.length && (prompt[n]!.kind === 'system' || prompt[n]!.kind === 'tools')) n++;
  return n;
}

/** Rewrites a session under a different compaction rule. Pure; the input is not modified. */
export function recompact(session: Session, rule: CompactionRule): Session {
  const threshold = rule.thresholdTokens > 0 ? rule.thresholdTokens : Infinity;
  const summaryTokens = rule.summaryTokens ?? 4_000;
  const instructionTokens = rule.instructionTokens ?? 300;
  const turns: Turn[] = [];
  let recorded = 0; // segments of the recorded prompt
  let prompt: Segment[] = []; // the rewritten prompt
  let compactions = 0;
  let carry: Segment[] = [];

  session.turns.forEach((turn, t) => {
    const rewrite = turn.keep < recorded;
    if (rewrite && turn.compaction === undefined) {
      throw new TraceError(
        `session "${session.id}" turn ${String(t)} truncates its prompt without a compaction annotation; ` +
          'recompact needs prompts that only grow between compactions',
      );
    }
    recorded = turn.keep + turn.append.length;
    if (turn.summarizer === true) {
      // Dropped: the new rule inserts its own. What it appended before the instruction (its
      // last segment) is ordinary content and moves to the next turn.
      carry.push(...turn.append.slice(0, -1));
      return;
    }
    const added = [...carry, ...turn.append.filter((s) => s.kind !== 'summary')];
    carry = [];
    const rest: Turn = { ...turn };
    delete rest.compaction;
    delete rest.summarizer;
    const lead = leadCount(prompt);
    const history = prompt.slice(lead);
    if (history.length > 0 && sum(prompt) + sum(added) > threshold) {
      compactions++;
      const tag = `recompact-${String(compactions)}`;
      const request: Turn = {
        startMs: turn.startMs,
        endMs: turn.startMs,
        model: turn.model,
        keep: prompt.length,
        append: [{ kind: 'user', tokens: instructionTokens, hash: `${tag}-instruction` }],
        outputTokens: summaryTokens,
        summarizer: true,
      };
      if (rule.summarizerTier !== undefined) request.minTier = rule.summarizerTier;
      if (turn.lifetime !== undefined) request.lifetime = turn.lifetime;
      turns.push(request);
      const summary: Segment = { kind: 'summary', tokens: summaryTokens, hash: `${tag}-summary` };
      turns.push({
        ...rest,
        keep: lead,
        append: [summary, ...added],
        compaction: { droppedTokens: sum(history), summaryTokens },
      });
      prompt = [...prompt.slice(0, lead), summary, ...added];
    } else {
      turns.push({ ...rest, keep: prompt.length, append: added });
      prompt = [...prompt, ...added];
    }
  });

  const meta = {
    ...(session.meta ?? {}),
    recompacted: {
      thresholdTokens: Number.isFinite(threshold) ? threshold : 0,
      summaryTokens,
      instructionTokens,
      compactions,
    },
  };
  const out: Session = { ...session, meta, turns };
  // Recorded keep-alives name recorded turn positions, which the rewrite changes: drop them.
  delete out.keepAlives;
  return out;
}
