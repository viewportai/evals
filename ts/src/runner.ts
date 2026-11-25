import type { Agent, AgentInput } from "./agent.js";
import { evaluate, type AssertionResult, type EvalContext } from "./assertions/index.js";
import type { ResolvedConfig } from "./config.js";
import { readFixture, writeFixture } from "./fixtures.js";
import type { LoadedCase } from "./loader.js";
import type { JudgeVerdict } from "./matchers.js";
import { errorMessage } from "./recorder.js";
import type { Case, ChatMessage, JudgeSpec } from "./schema.js";
import { mergeTrajectories, parseTrajectory, type Trajectory } from "./trajectory.js";

export type Mode = "replay" | "live" | "record";

export interface RunAttempt {
  index: number;
  pass: boolean;
  assertions: AssertionResult[];
  trajectory: Trajectory;
  /** Agent errors that were retried before this attempt's final trajectory. */
  retries: number;
}

export type CaseStatus = "pass" | "fail" | "skip" | "error";

export interface CaseResult {
  id: string;
  file: string;
  description?: string;
  tags: string[];
  status: CaseStatus;
  /** Runs that passed and runs required to pass. */
  passed: number;
  required: number;
  total: number;
  runs: RunAttempt[];
  durationMs: number;
  /** Set for skip (reason) and error (what went wrong). */
  message?: string;
}

export interface RunSummary {
  mode: Mode;
  results: CaseResult[];
  durationMs: number;
  counts: Record<CaseStatus, number>;
  ok: boolean;
}

export interface RunOptions {
  mode: Mode;
  config: ResolvedConfig;
  concurrency?: number;
  onCaseStart?: (c: LoadedCase) => void;
  onCaseDone?: (r: CaseResult) => void;
}

/** Turn pass_threshold into a required count. Values below 1 are fractions; 1 and above are counts. */
export function requiredPasses(total: number, threshold: number | undefined): number {
  if (threshold === undefined) return total;
  if (threshold < 1) return Math.max(1, Math.ceil(threshold * total));
  if (!Number.isInteger(threshold)) throw new Error(`pass_threshold ${threshold} must be an integer count or a fraction below 1`);
  if (threshold > total) throw new Error(`pass_threshold ${threshold} is greater than runs (${total})`);
  return threshold;
}

function resolveAgent(c: Case, config: ResolvedConfig): { name: string; agent: Agent } {
  const names = Object.keys(config.agents);
  const name = c.agent ?? (names.length === 1 ? names[0] : undefined);
  if (!name) {
    throw new Error(
      names.length === 0
        ? "no agents configured: add `agents` to your config to run live"
        : `case has no \`agent\` and config defines several (${names.join(", ")})`,
    );
  }
  const agent = config.agents[name];
  if (!agent) throw new Error(`unknown agent "${name}"; config defines ${names.join(", ") || "none"}`);
  return { name, agent };
}

function baseInput(c: Case): { history: ChatMessage[]; turns: string[]; context: Record<string, unknown> } {
  if (typeof c.input === "string") return { history: [], turns: [c.input], context: {} };
  const history = [...(c.input.messages ?? [])];
  const turns = [...(c.input.turns ?? [])];
  if (c.input.prompt !== undefined) turns.unshift(c.input.prompt);
  // A conversation given only as messages already ends with the user turn.
  return { history, turns, context: c.input.context ?? {} };
}

function asText(output: unknown): string {
  return typeof output === "string" ? output : JSON.stringify(output ?? "");
}

async function withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>, ms: number | undefined): Promise<T> {
  const ac = new AbortController();
  if (!ms) return fn(ac.signal);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ac.abort();
      reject(new Error(`timed out after ${ms}ms`));
    }, ms);
  });
  try {
    return await Promise.race([fn(ac.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Run the agent once over all turns of the case and return the merged trajectory. */
export async function runAgentOnce(c: Case, agent: Agent, timeoutMs?: number): Promise<Trajectory> {
  const { history, turns, context } = baseInput(c);
  const run = async (signal: AbortSignal) => {
    const parts: Trajectory[] = [];
    const messages = [...history];
    const steps = turns.length ? turns : [undefined];
    for (const [turn, text] of steps.entries()) {
      if (text !== undefined) messages.push({ role: "user", content: text });
      const lastUser = [...messages].reverse().find((m) => m.role === "user");
      const input: AgentInput = {
        messages: [...messages],
        prompt: lastUser?.content ?? "",
        context,
        caseId: c.id,
        turn,
        signal,
      };
      let t: Trajectory;
      try {
        t = parseTrajectory(await agent.run(input));
      } catch (err) {
        t = { events: [], output: undefined, error: errorMessage(err) };
      }
      parts.push(t);
      if (t.error !== undefined) break;
      messages.push({ role: "assistant", content: asText(t.output) });
    }
    return mergeTrajectories(parts);
  };
  try {
    return await withTimeout(run, timeoutMs);
  } catch (err) {
    return { events: [], output: undefined, error: errorMessage(err) };
  }
}

function evalContext(c: Case, t: Trajectory, config: ResolvedConfig): EvalContext {
  return {
    case: c,
    prices: config.pricing,
    plugins: config.assertions,
    match: {
      judge: Object.keys(config.judges).length
        ? async (spec: JudgeSpec, value: unknown): Promise<JudgeVerdict> => {
            const name = spec.judge ?? "default";
            const judge = config.judges[name];
            if (!judge) return { pass: false, reason: `no judge named "${name}" in config` };
            return judge({ value, spec, case: c, trajectory: t });
          }
        : undefined,
    },
  };
}

async function assertRun(c: Case, t: Trajectory, index: number, retries: number, config: ResolvedConfig): Promise<RunAttempt> {
  const assertions = await evaluate(c, t, evalContext(c, t, config));
  return { index, pass: assertions.every((a) => a.pass), assertions, trajectory: t, retries };
}

/** Run or replay one case. */
export async function runCase(lc: LoadedCase, opts: RunOptions): Promise<CaseResult> {
  const { case: c } = lc;
  const { config, mode } = opts;
  const t0 = performance.now();
  const base = {
    id: c.id,
    file: lc.file,
    tags: c.tags ?? [],
    ...(c.description ? { description: c.description } : {}),
  };
  const done = (r: Omit<CaseResult, "durationMs" | keyof typeof base>): CaseResult => ({
    ...base,
    ...r,
    durationMs: Math.round(performance.now() - t0),
  });

  if (c.skip) {
    return done({ status: "skip", passed: 0, required: 0, total: 0, runs: [], message: typeof c.skip === "string" ? c.skip : undefined });
  }

  const d = config.defaults;
  const threshold = c.pass_threshold ?? d.pass_threshold;

  try {
    if (mode === "replay") {
      const fixture = await readFixture(lc.fixturePath);
      if (!fixture) {
        return done({
          status: "error",
          passed: 0,
          required: 0,
          total: 0,
          runs: [],
          message: `no fixture at ${lc.fixturePath}; record one with --mode record`,
        });
      }
      const total = fixture.runs.length;
      const required = requiredPasses(total, threshold);
      const runs: RunAttempt[] = [];
      for (const [i, t] of fixture.runs.entries()) runs.push(await assertRun(c, t, i, 0, config));
      const passed = runs.filter((r) => r.pass).length;
      return done({ status: passed >= required ? "pass" : "fail", passed, required, total, runs });
    }

    const { name: agentName, agent } = resolveAgent(c, config);
    const total = c.runs ?? d.runs ?? 1;
    const required = requiredPasses(total, threshold);
    const maxRetries = c.retries ?? d.retries ?? 0;
    const timeout = c.timeout_ms ?? d.timeout_ms;
    const expectsError = c.expect.error !== undefined && c.expect.error !== false;

    const runs: RunAttempt[] = [];
    for (let i = 0; i < total; i++) {
      let t = await runAgentOnce(c, agent, timeout);
      let retries = 0;
      // Retries absorb infrastructure errors (rate limits, timeouts); they do not retry failed assertions.
      while (t.error !== undefined && !expectsError && retries < maxRetries) {
        retries++;
        t = await runAgentOnce(c, agent, timeout);
      }
      runs.push(await assertRun(c, t, i, retries, config));
      const passed = runs.filter((r) => r.pass).length;
      const remaining = total - runs.length;
      // In live mode, stop as soon as the outcome is decided. Record mode keeps every run.
      if (mode === "live" && (passed >= required || passed + remaining < required)) break;
    }
    const passed = runs.filter((r) => r.pass).length;
    if (mode === "record") await writeFixture(lc.fixturePath, c.id, runs.map((r) => r.trajectory), agentName);
    return done({ status: passed >= required ? "pass" : "fail", passed, required, total, runs });
  } catch (err) {
    return done({ status: "error", passed: 0, required: 0, total: 0, runs: [], message: errorMessage(err) });
  }
}

async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function runCases(cases: LoadedCase[], opts: RunOptions): Promise<RunSummary> {
  const t0 = performance.now();
  const results = await pool(cases, opts.concurrency ?? opts.config.concurrency, async (lc) => {
    opts.onCaseStart?.(lc);
    const r = await runCase(lc, opts);
    opts.onCaseDone?.(r);
    return r;
  });
  const counts: Record<CaseStatus, number> = { pass: 0, fail: 0, skip: 0, error: 0 };
  for (const r of results) counts[r.status]++;
  return {
    mode: opts.mode,
    results,
    durationMs: Math.round(performance.now() - t0),
    counts,
    ok: counts.fail === 0 && counts.error === 0,
  };
}
