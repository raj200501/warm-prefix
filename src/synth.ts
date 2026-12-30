/**
 * Seeded generator of synthetic agent sessions.
 *
 * Nothing here is measured from real users. The generator produces sessions with the shape of
 * ordinary software-engineering agent work (bursts of tool calls, pauses for a person or a
 * build, phases that need a stronger or a weaker model, compactions, worker subagents) from a
 * handful of documented parameters, so that experiments are reproducible from a seed. Every
 * session it writes is labelled `"synthetic": true` in its `meta`.
 */
import { Rng } from './rng.js';
import { TRACE_SCHEMA, type Segment, type Session, type Turn } from './types.js';

export interface PhaseParams {
  /** Minimum tier of the turns in this phase. */
  tier: number;
  /** Relative frequency with which a phase of this kind starts. */
  weight: number;
  /** Mean number of turns a phase lasts (geometric). */
  meanTurns: number;
}

export interface ScenarioParams {
  description: string;
  /** Turns of the main session: uniform in [min, max]. */
  turns: [number, number];
  systemTokens: number;
  toolsTokens: number;
  /** Tokens of the first user message: uniform in [min, max]. */
  firstUserTokens: [number, number];
  /** Tool result appended per turn: log-normal median and sigma, in tokens. */
  resultMedianTokens: number;
  resultSigma: number;
  /** Output per turn: log-normal median and sigma, in tokens. */
  outputMedianTokens: number;
  outputSigma: number;
  /** Probability that the pause before a turn is an idle gap (a person, a build) and not a tool call. */
  idleProbability: number;
  /** Tool-call pause: uniform in [min, max] milliseconds. */
  toolGapMs: [number, number];
  /** Idle pause: log-normal median (ms) and sigma. */
  idleMedianMs: number;
  idleSigma: number;
  phases: PhaseParams[];
  /** Compact when the prompt exceeds this many tokens; 0 disables compaction. */
  compactAtTokens: number;
  /** Tokens of a summary: uniform in [min, max]. */
  summaryTokens: [number, number];
  /** Probability that a turn spawns a worker subagent. */
  spawnProbability: number;
  /** Turns of a worker: uniform in [min, max]. */
  workerTurns: [number, number];
  /** Share of workers that fork the parent's prompt; the rest start from a written brief. */
  forkShare: number;
}

export const SCENARIOS = {
  interactive: {
    description: 'short interactive session: a person asks, the agent makes a few tool calls',
    turns: [8, 30],
    systemTokens: 2_500,
    toolsTokens: 5_500,
    firstUserTokens: [300, 2_000],
    resultMedianTokens: 900,
    resultSigma: 1.0,
    outputMedianTokens: 350,
    outputSigma: 0.8,
    idleProbability: 0.4,
    toolGapMs: [2_000, 15_000],
    idleMedianMs: 60_000,
    idleSigma: 1.3,
    phases: [
      { tier: 3, weight: 0.35, meanTurns: 2 },
      { tier: 2, weight: 0.35, meanTurns: 3 },
      { tier: 1, weight: 0.3, meanTurns: 3 },
    ],
    compactAtTokens: 0,
    summaryTokens: [3_000, 5_000],
    spawnProbability: 0,
    workerTurns: [0, 0],
    forkShare: 0,
  },
  implementation: {
    description: 'long implementation session: plan, edit, run tests, debug, with compactions',
    turns: [120, 260],
    systemTokens: 3_500,
    toolsTokens: 9_000,
    firstUserTokens: [800, 4_000],
    resultMedianTokens: 1_800,
    resultSigma: 1.1,
    outputMedianTokens: 500,
    outputSigma: 0.9,
    idleProbability: 0.12,
    toolGapMs: [3_000, 25_000],
    idleMedianMs: 150_000,
    idleSigma: 1.2,
    phases: [
      { tier: 3, weight: 0.25, meanTurns: 5 },
      { tier: 2, weight: 0.35, meanTurns: 10 },
      { tier: 1, weight: 0.4, meanTurns: 14 },
    ],
    compactAtTokens: 150_000,
    summaryTokens: [3_000, 6_000],
    spawnProbability: 0,
    workerTurns: [0, 0],
    forkShare: 0,
  },
  mission: {
    description: 'multi-hour mission: several hundred turns, waits on builds, worker subagents',
    turns: [320, 520],
    systemTokens: 4_000,
    toolsTokens: 12_000,
    firstUserTokens: [2_000, 6_000],
    resultMedianTokens: 1_500,
    resultSigma: 1.1,
    outputMedianTokens: 450,
    outputSigma: 0.9,
    idleProbability: 0.08,
    toolGapMs: [3_000, 30_000],
    idleMedianMs: 420_000,
    idleSigma: 1.0,
    phases: [
      { tier: 3, weight: 0.2, meanTurns: 6 },
      { tier: 2, weight: 0.3, meanTurns: 12 },
      { tier: 1, weight: 0.5, meanTurns: 20 },
    ],
    compactAtTokens: 160_000,
    summaryTokens: [4_000, 7_000],
    spawnProbability: 0.03,
    workerTurns: [8, 40],
    forkShare: 0.4,
  },
} as const satisfies Record<string, ScenarioParams>;

export type ScenarioName = keyof typeof SCENARIOS;
export const SCENARIO_NAMES = Object.keys(SCENARIOS) as ScenarioName[];

export interface SynthOptions {
  scenario: ScenarioName | ScenarioParams;
  seed: number;
  /** Main sessions to generate. Default 1. Workers are added on top. */
  sessions?: number;
  /** Model name recorded on every turn. Default "syn-large", the top tier of generic-explicit. */
  model?: string;
  /** Prefix of the session ids. Default: the scenario name. */
  idPrefix?: string;
}

const clamp = (x: number, lo: number, hi: number): number =>
  Math.max(lo, Math.min(hi, Math.round(x)));

class PhaseChain {
  private current: PhaseParams;
  private left: number;

  constructor(
    private readonly phases: readonly PhaseParams[],
    private readonly rng: Rng,
  ) {
    this.current = this.draw(undefined);
    this.left = this.length();
  }

  private draw(not: PhaseParams | undefined): PhaseParams {
    const pool = this.phases.length > 1 ? this.phases.filter((p) => p !== not) : this.phases;
    let x = this.rng.next() * pool.reduce((n, p) => n + p.weight, 0);
    for (const p of pool) {
      x -= p.weight;
      if (x < 0) return p;
    }
    return pool[pool.length - 1]!;
  }

  private length(): number {
    return 1 + this.rng.geometric(1 / this.current.meanTurns);
  }

  /** Minimum tier of the next turn. */
  next(): number {
    if (this.left === 0) {
      this.current = this.draw(this.current);
      this.left = this.length();
    }
    this.left--;
    return this.current.tier;
  }
}

interface Pending {
  readyMs: number;
  segment: Segment;
}

function generate(
  p: ScenarioParams,
  rng: Rng,
  id: string,
  model: string,
  meta: Record<string, unknown>,
): Session[] {
  const out: Session[] = [];
  const main: Session = { schema: TRACE_SCHEMA, id, meta, turns: [] };
  out.push(main);
  const chain = new PhaseChain(p.phases, rng);
  const count = rng.int(p.turns[0], p.turns[1]);
  const result = (): number =>
    clamp(rng.logNormal(p.resultMedianTokens, p.resultSigma), 20, 40_000);
  const output = (): number => clamp(rng.logNormal(p.outputMedianTokens, p.outputSigma), 20, 8_000);

  let prompt: Segment[] = [];
  let promptTokens = 0;
  let clock = 0;
  let previousOutput = 0;
  let workers = 0;
  let summaries = 0;
  const pending: Pending[] = [];
  const push = (turn: Turn): void => {
    main.turns.push(turn);
    prompt = [...prompt.slice(0, turn.keep), ...turn.append];
    promptTokens = prompt.reduce((n, s) => n + s.tokens, 0);
    previousOutput = turn.outputTokens;
    clock = turn.endMs;
  };
  const latency = (tokens: number): number => 1_500 + tokens * 20;

  for (let i = 0; i < count; i++) {
    let append: Segment[];
    let gap = 0;
    if (i === 0) {
      append = [
        { kind: 'system', tokens: p.systemTokens, hash: 'system-v1' },
        { kind: 'tools', tokens: p.toolsTokens, hash: 'tools-v1' },
        {
          kind: 'user',
          tokens: rng.int(p.firstUserTokens[0], p.firstUserTokens[1]),
          hash: `${id}-u0`,
        },
      ];
    } else {
      const idle = rng.chance(p.idleProbability);
      gap = idle
        ? Math.round(rng.logNormal(p.idleMedianMs, p.idleSigma))
        : rng.int(p.toolGapMs[0], p.toolGapMs[1]);
      append = [{ kind: 'assistant', tokens: previousOutput, hash: `${id}-a${String(i - 1)}` }];
      append.push(
        idle
          ? {
              kind: 'user',
              tokens: clamp(rng.logNormal(250, 0.9), 10, 4_000),
              hash: `${id}-u${String(i)}`,
            }
          : { kind: 'tool_result', tokens: result(), hash: `${id}-r${String(i)}` },
      );
      const startMs = clock + gap;
      for (let k = pending.length - 1; k >= 0; k--) {
        if (pending[k]!.readyMs <= startMs) append.push(pending.splice(k, 1)[0]!.segment);
      }
    }
    const startMs = clock + gap;
    const minTier = chain.next();
    const lead = 2;
    const added = append.reduce((n, s) => n + s.tokens, 0);
    if (p.compactAtTokens > 0 && i > 0 && promptTokens + added > p.compactAtTokens) {
      // A summarisation request over the current prompt, then the turn on lead + summary.
      summaries++;
      const size = rng.int(p.summaryTokens[0], p.summaryTokens[1]);
      const ask: Segment = { kind: 'user', tokens: 300, hash: `${id}-compact${String(summaries)}` };
      const dropped = promptTokens + previousOutput + ask.tokens - p.systemTokens - p.toolsTokens;
      push({
        startMs,
        endMs: startMs + latency(size),
        model,
        keep: prompt.length,
        // The transcript to summarise ends with the previous reply; the instruction comes last.
        append: [...append.filter((s) => s.kind === 'assistant'), ask],
        outputTokens: size,
        minTier: 2,
        summarizer: true,
      });
      const outputTokens = output();
      const begin = clock + 500;
      push({
        startMs: begin,
        endMs: begin + latency(outputTokens),
        model,
        keep: lead,
        append: [
          { kind: 'summary', tokens: size, hash: `${id}-summary${String(summaries)}` },
          ...append.filter((s) => s.kind !== 'assistant'),
        ],
        outputTokens,
        minTier,
        toolWaitMs: 0,
        compaction: { droppedTokens: dropped, summaryTokens: size },
      });
      continue;
    }
    const outputTokens = output();
    const turn: Turn = {
      startMs,
      endMs: startMs + latency(outputTokens),
      model,
      keep: prompt.length,
      append,
      outputTokens,
      minTier,
    };
    if (i > 0) main.turns[main.turns.length - 1]!.toolWaitMs = gap;
    if (i >= 5 && workers < 12 && rng.chance(p.spawnProbability)) {
      workers++;
      const mode = rng.chance(p.forkShare) ? 'fork' : 'spec';
      const childId = `${id}/worker-${String(workers)}`;
      turn.spawns = [{ childSession: childId, mode }];
      const tag = childId.replace('/', '-');
      const first: Segment[] =
        mode === 'fork'
          ? [
              ...prompt,
              ...append,
              { kind: 'assistant', tokens: outputTokens, hash: `${id}-a${String(i)}` },
              { kind: 'user', tokens: rng.int(150, 600), hash: `${tag}-task` },
            ]
          : [
              { kind: 'system', tokens: 2_000, hash: 'worker-system-v1' },
              { kind: 'tools', tokens: p.toolsTokens, hash: 'tools-v1' },
              { kind: 'user', tokens: rng.int(800, 2_500), hash: `${tag}-brief` },
            ];
      const child: Session = {
        schema: TRACE_SCHEMA,
        id: childId,
        parent: { session: id, turn: main.turns.length, mode },
        meta: { ...meta, worker: true },
        turns: [],
      };
      const childRng = rng.fork();
      // Workers get the routine work: phases below the top tier, when the scenario has any.
      const routine = p.phases.filter((ph) => ph.tier < 3);
      const childChain = new PhaseChain(routine.length > 0 ? routine : p.phases, childRng);
      let childClock = turn.endMs;
      let childPrevious = 0;
      let childSegments = 0;
      const childTurns = childRng.int(p.workerTurns[0], p.workerTurns[1]);
      for (let j = 0; j < childTurns; j++) {
        const childAppend: Segment[] =
          j === 0
            ? first
            : [
                { kind: 'assistant', tokens: childPrevious, hash: `${tag}-a${String(j - 1)}` },
                {
                  kind: 'tool_result',
                  tokens: clamp(
                    childRng.logNormal(p.resultMedianTokens, p.resultSigma),
                    20,
                    40_000,
                  ),
                  hash: `${tag}-r${String(j)}`,
                },
              ];
        const childStart =
          childClock + (j === 0 ? 500 : childRng.int(p.toolGapMs[0], p.toolGapMs[1]));
        const childOutput = clamp(
          childRng.logNormal(p.outputMedianTokens, p.outputSigma),
          20,
          8_000,
        );
        child.turns.push({
          startMs: childStart,
          endMs: childStart + latency(childOutput),
          model,
          keep: childSegments,
          append: childAppend,
          outputTokens: childOutput,
          minTier: childChain.next(),
        });
        childSegments += childAppend.length;
        childPrevious = childOutput;
        childClock = childStart + latency(childOutput);
      }
      out.push(child);
      pending.push({
        readyMs: childClock,
        segment: { kind: 'tool_result', tokens: rng.int(300, 1_500), hash: `${tag}-result` },
      });
    }
    push(turn);
  }
  return out;
}

/**
 * Generates sessions for a scenario. The same options always give the same sessions. The
 * result lists each main session followed by its workers.
 */
export function synthesize(options: SynthOptions): Session[] {
  const named = typeof options.scenario === 'string';
  const params: ScenarioParams = named
    ? SCENARIOS[options.scenario as ScenarioName]
    : (options.scenario as ScenarioParams);
  const name = named ? (options.scenario as string) : 'custom';
  const prefix = options.idPrefix ?? name;
  const model = options.model ?? 'syn-large';
  const count = options.sessions ?? 1;
  const out: Session[] = [];
  for (let i = 0; i < count; i++) {
    // An independent stream per session, so session i does not depend on how many are asked for.
    const rng = new Rng(
      (Math.imul(options.seed | 0, 0x9e3779b1) ^ Math.imul(i + 1, 0x85ebca6b)) >>> 0,
    );
    const meta = {
      synthetic: true,
      generator: 'warm-prefix synth',
      scenario: name,
      seed: options.seed,
      index: i,
    };
    out.push(
      ...generate(params, rng, `${prefix}-${String(options.seed)}-${String(i)}`, model, meta),
    );
  }
  return out;
}
