/**
 * Simulated worlds (DESIGN 20.1, 20.10 item 6): plain JSON state plus tools that act on it. World tools are core
 * Tools, so adapters, HITL gates and Context binding work on them unchanged and every call is a `tool_call` span.
 *
 * Each call runs on a draft copy of the state, one call at a time per instance. When the handler returns, the
 * draft must still be plain JSON; it becomes the state and the snapshot diff is emitted as one `world_change`
 * event (only when something changed) whose parent is the tool call. When the handler throws, the draft is
 * dropped, so the state is exactly as before. A `WorldError` is a domain error for the model to read and react to;
 * any other exception is a bug in the tool or the test: it is recorded as a fault (a `world_fault` event), it
 * still reaches the caller, and reading the instance's end state afterwards throws, so the test fails.
 */
import {
  currentSpanId,
  type DefineToolOptions,
  defineTool,
  type ErrorInfo,
  type Event,
  emit,
  type JsonSchemaObject,
  type StandardJsonSchema,
  type Tool,
  type ToolContext,
  toErrorInfo,
  ViewportError,
} from "@viewportai/core";
import { ViewportEvalsError } from "../errors.js";
import type { Invariant } from "../invariants/types.js";
import { stubTool } from "../replay/tools.js";
import { didYouMean } from "../util.js";
import { copyJson, diffState, jsonIssue, mergeSeed, type WorldChange } from "./diff.js";

/**
 * A domain error the model should see: `throw new WorldError("not_found", "no order A-1001")`. The call is rolled
 * back and recorded with `error: { type: "not_found", message: "no order A-1001" }`.
 */
export class WorldError extends ViewportError {}

/** A seed: any part of the state. Objects merge key by key; arrays and scalars replace. */
export type Seed<S> = S extends readonly unknown[] ? S : S extends object ? { [K in keyof S]?: Seed<S[K]> } : S;

type ArgsOf<Schema> = Parameters<DefineToolOptions<Schema, unknown>["execute"]>[0];

/** `.tool()` options: the descriptor fields of core's `defineTool`, minus `name` and `execute`. */
export interface WorldToolOptions<Schema> {
  description?: string;
  /** JSON Schema (its properties type the handler's `args`) or a Standard Schema such as zod. */
  input_schema: Schema;
  output_schema?: Record<string, unknown>;
  attributes?: Record<string, unknown>;
  /** `false` skips argument validation, as in core's `defineTool`. Default `true`. */
  validate?: boolean;
}

/** Runs on a draft of the state: mutate it in place and return what the model should see. */
export type WorldHandler<S, Args, R> = (state: S, args: Args, context: ToolContext) => R | Promise<R>;

interface ToolDef<S> {
  name: string;
  options: WorldToolOptions<unknown>;
  handler: WorldHandler<S, unknown, unknown>;
}

export interface WorldOptions<S> {
  /** Names the world in events, assertions and YAML `use:`. Letters, digits, `_` and `-`, starting with a letter. */
  name: string;
  /** The default state (plain JSON). Every instance starts from a copy, with its seed merged over it. */
  state: S;
  description?: string;
  /** Invariants every case that declares this world also checks (unioned into `expect.invariants`). */
  invariants?: readonly Invariant[];
}

/** One tool call that changed the state. */
export interface WorldCall {
  tool: string;
  /** The `tool_call` event id, when the call was recorded. */
  tool_call_id?: string;
  changes: WorldChange[];
}

/** A tool call that threw something other than `WorldError`. */
export interface WorldFault {
  tool: string;
  tool_call_id?: string;
  error: ErrorInfo;
}

export interface CreateOptions {
  /** The instance name in events and `expect.world`. Default: the world's name. */
  name?: string;
}

const NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;

function checkName(name: unknown, what: string): string {
  if (typeof name !== "string" || !NAME.test(name))
    throw new ViewportEvalsError(
      "evals.world_invalid",
      `${what} ${JSON.stringify(name)} must be letters, digits, "_" and "-", starting with a letter`,
    );
  return name;
}

function checkState(state: unknown, what: string): void {
  if (typeof state !== "object" || state === null || Array.isArray(state))
    throw new ViewportEvalsError("evals.world_invalid", `${what} must be a JSON object`);
  const bad = jsonIssue(state);
  if (bad)
    throw new ViewportEvalsError(
      "evals.world_invalid",
      `${what} holds ${bad.found} at ${bad.path}; state must be plain JSON`,
    );
}

/**
 * A world definition: default state, tools and invariants. Immutable: `.tool()` returns a new world, so extending a
 * pack never changes the pack. Make instances with `create(seed)`.
 */
export class World<S extends object = Record<string, unknown>> {
  readonly name: string;
  readonly description?: string;
  readonly invariants: readonly Invariant[];
  readonly #state: S;
  readonly #tools: readonly ToolDef<S>[];

  /** Use `defineWorld`. */
  constructor(options: WorldOptions<S>, tools: readonly ToolDef<S>[] = []) {
    this.name = checkName(options.name, "world name");
    checkState(options.state, `world "${this.name}" state`);
    if (options.description !== undefined) this.description = options.description;
    this.invariants = Object.freeze([...(options.invariants ?? [])]);
    this.#state = copyJson(options.state);
    this.#tools = Object.freeze([...tools]);
  }

  /** A copy of the default state. */
  get state(): S {
    return copyJson(this.#state);
  }

  get toolNames(): string[] {
    return this.#tools.map((t) => t.name);
  }

  #options(): WorldOptions<S> {
    const o: WorldOptions<S> = { name: this.name, state: this.#state, invariants: this.invariants };
    if (this.description !== undefined) o.description = this.description;
    return o;
  }

  /** A new world with one more tool. The handler gets a draft of the state and the validated arguments. */
  tool<const Schema extends JsonSchemaObject | StandardJsonSchema, R>(
    name: string,
    options: WorldToolOptions<Schema>,
    handler: WorldHandler<S, ArgsOf<Schema>, R>,
  ): World<S> {
    if (typeof name !== "string" || name === "")
      throw new ViewportEvalsError("evals.world_invalid", `world "${this.name}": a tool needs a non-empty name`);
    if (this.#tools.some((t) => t.name === name))
      throw new ViewportEvalsError("evals.world_invalid", `world "${this.name}" already has a tool named "${name}"`);
    const def: ToolDef<S> = {
      name,
      options: options as WorldToolOptions<unknown>,
      handler: handler as WorldHandler<S, unknown, unknown>,
    };
    return new World(this.#options(), [...this.#tools, def]);
  }

  /** A copy of this world under another name (or with extra invariants), for a second, differently named pack. */
  extend(options: { name?: string; invariants?: readonly Invariant[] } = {}): World<S> {
    const base = this.#options();
    return new World(
      { ...base, name: options.name ?? this.name, invariants: [...this.invariants, ...(options.invariants ?? [])] },
      this.#tools,
    );
  }

  /** The state an instance created with `seed` starts from. */
  initialState(seed?: Seed<S>): S {
    if (seed === undefined) return copyJson(this.#state);
    checkState(seed, `world "${this.name}" seed`);
    return mergeSeed(this.#state, seed) as S;
  }

  /** A fresh, isolated instance: the default state with `seed` deep-merged over it. */
  create(seed?: Seed<S>, options: CreateOptions = {}): WorldInstance<S> {
    const name = options.name === undefined ? this.name : checkName(options.name, "world instance name");
    return new WorldInstance(this, name, this.initialState(seed), this.#tools);
  }
}

/** Any world, whatever its state type (config maps and pack registries hold these). */
export type AnyWorld = World<any>;

/** Define a world: `defineWorld({ name, state }).tool(name, { input_schema }, (state, args) => ...)`. */
export function defineWorld<S extends object>(options: WorldOptions<S>): World<S> {
  return new World(options);
}

const noop = (): void => {};

/** A live world: its tools, current state and what changed. Tools run one call at a time. */
export class WorldInstance<S extends object = Record<string, unknown>> {
  readonly name: string;
  readonly world: World<S>;
  /** Core Tools bound to this instance, in definition order. Give them to any agent stack. */
  readonly tools: readonly Tool[];
  readonly #initial: S;
  #state: S;
  readonly #history: WorldCall[] = [];
  readonly #faults: WorldFault[] = [];
  #queue: Promise<void> = Promise.resolve();

  /** Use `world.create(seed)`. */
  constructor(world: World<S>, name: string, initial: S, defs: readonly ToolDef<S>[]) {
    this.world = world;
    this.name = name;
    this.#initial = initial;
    this.#state = copyJson(initial);
    this.tools = Object.freeze(
      defs.map((def) => {
        const { input_schema, ...rest } = def.options;
        // Stubbed: inside a `replay: { tools: recorded }` run, calls are served from the imported trace.
        return stubTool(
          defineTool({
            ...rest,
            name: def.name,
            input_schema: input_schema as JsonSchemaObject,
            execute: (args: unknown, context: ToolContext) => this.#call(def, args, context),
          }) as Tool,
        );
      }),
    );
  }

  /** The tool with this name. */
  tool(name: string): Tool {
    const t = this.tools.find((x) => x.name === name);
    if (t) return t;
    const hint = didYouMean(
      name,
      this.tools.map((x) => x.name),
    );
    throw new ViewportEvalsError(
      "evals.world_invalid",
      `world "${this.name}" has no tool "${name}"${hint ? `. Did you mean "${hint}"?` : ""}`,
    );
  }

  /** A copy of the state the instance started from. */
  get initial(): S {
    return copyJson(this.#initial);
  }

  /** A copy of the current state. Throws `evals.world_fault` after a fault. */
  get state(): S {
    this.#healthy();
    return copyJson(this.#state);
  }

  /** The net changes from the initial state to now, in path order. Throws after a fault. */
  get changes(): WorldChange[] {
    this.#healthy();
    return diffState(this.#initial, this.#state);
  }

  /** Paths of the net changes, sorted (structural order, keys by code point). Throws after a fault. */
  get changed(): string[] {
    return this.changes.map((c) => c.path);
  }

  /** Every call that changed the state, in order, with its own changes. */
  get history(): WorldCall[] {
    return copyJson(this.#history);
  }

  /** Calls that threw something other than `WorldError`. */
  get faults(): WorldFault[] {
    return copyJson(this.#faults);
  }

  #healthy(): void {
    const f = this.#faults[0];
    if (f)
      throw new ViewportEvalsError(
        "evals.world_fault",
        `world "${this.name}": ${f.tool} raised ${f.error.type}: ${f.error.message}; the call was rolled back. Raise WorldError for errors the model should see`,
        { details: { faults: this.faults } },
      );
  }

  #call(def: ToolDef<S>, args: unknown, context: ToolContext): Promise<unknown> {
    const toolCallId = currentSpanId();
    const run = this.#queue.then(() => this.#apply(def, args, context, toolCallId));
    this.#queue = run.then(noop, noop);
    return run;
  }

  async #apply(def: ToolDef<S>, args: unknown, context: ToolContext, toolCallId: string | undefined): Promise<unknown> {
    const draft = copyJson(this.#state);
    let result: unknown;
    try {
      result = await def.handler(draft, args, context);
      const bad = jsonIssue(draft);
      if (bad)
        throw new ViewportEvalsError(
          "evals.world_invalid",
          `${def.name} left ${bad.found} at ${bad.path}; world state must be plain JSON`,
        );
    } catch (err) {
      if (!(err instanceof WorldError)) this.#fault(def.name, toolCallId, err);
      throw err;
    }
    const changes = diffState(this.#state, draft);
    // Commit a copy: a handler that kept `draft` (a closure, a timer) must not edit the committed state later.
    this.#state = copyJson(draft);
    if (changes.length > 0) {
      const call: WorldCall = { tool: def.name, changes };
      if (toolCallId !== undefined) call.tool_call_id = toolCallId;
      this.#history.push(call);
      this.#emit({ type: "world_change", world: this.name, changes: copyJson(changes) }, toolCallId);
    }
    // The model gets its own copy: a result that points into the state must not become a way to edit it.
    return jsonIssue(result) === undefined ? copyJson(result) : result;
  }

  #fault(tool: string, toolCallId: string | undefined, err: unknown): void {
    const fault: WorldFault = { tool, error: toErrorInfo(err) };
    if (toolCallId !== undefined) fault.tool_call_id = toolCallId;
    this.#faults.push(fault);
    this.#emit({ type: "world_fault", world: this.name, tool_name: tool, error: fault.error }, toolCallId);
  }

  #emit(fields: Record<string, unknown>, toolCallId: string | undefined): void {
    const event = toolCallId === undefined ? fields : { ...fields, tool_call_id: toolCallId, parent_id: toolCallId };
    emit(event as unknown as Event);
  }
}
