/**
 * `defineAssertion`: a typed assertion plugin for YAML `use:`. Options are validated with any Standard Schema
 * (zod, valibot, arktype) before `check` runs, so a bad option reads as a clear failure, never a crash.
 */
import type { Trajectory } from "@viewportai/core";
import type { Case } from "../case/types.js";
import { ViewportEvalsError } from "../errors.js";
import type { AssertionPlugin, PluginOutcome } from "./evaluate.js";

/** The Standard Schema v1 surface this needs (https://standardschema.dev). */
export interface StandardSchemaV1<Output = unknown> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => StandardResult<Output> | Promise<StandardResult<Output>>;
    readonly types?: { readonly input: unknown; readonly output: Output } | undefined;
  };
}
type StandardResult<O> =
  | { readonly value: O; readonly issues?: undefined }
  | {
      readonly issues: ReadonlyArray<{
        readonly message: string;
        readonly path?: ReadonlyArray<PropertyKey | { key: PropertyKey }>;
      }>;
    };

export interface AssertionDefinition<O> {
  /** Validates and types the options given in YAML (`use: [{ max-words: { max: 80 } }]`). */
  options?: StandardSchemaV1<O>;
  check: (args: { trajectory: Trajectory; options: O; case?: Case }) => PluginOutcome | Promise<PluginOutcome>;
}

export interface DefinedAssertion<O> extends AssertionPlugin<unknown> {
  readonly optionsSchema?: StandardSchemaV1<O>;
}

const pathText = (path: ReadonlyArray<PropertyKey | { key: PropertyKey }> | undefined): string =>
  (path ?? []).map((p) => String(typeof p === "object" ? p.key : p)).join(".");

/** Validate plugin options; returns the parsed value or throws `evals.plugin_options_invalid`. */
export async function validatePluginOptions<O>(schema: StandardSchemaV1<O>, value: unknown): Promise<O> {
  const r = await schema["~standard"].validate(value);
  if (r.issues) {
    const text = r.issues.map((i) => (i.path?.length ? `${pathText(i.path)}: ${i.message}` : i.message)).join("; ");
    throw new ViewportEvalsError("evals.plugin_options_invalid", `invalid options: ${text}`);
  }
  return r.value;
}

export function defineAssertion<O = undefined>(definition: AssertionDefinition<O>): DefinedAssertion<O> {
  const plugin = async ({
    trajectory,
    options,
    case: c,
  }: {
    trajectory: Trajectory;
    options: unknown;
    case?: Case;
  }) => {
    const parsed = definition.options ? await validatePluginOptions(definition.options, options) : (options as O);
    return definition.check(
      c === undefined ? { trajectory, options: parsed } : { trajectory, options: parsed, case: c },
    );
  };
  return definition.options ? Object.assign(plugin, { optionsSchema: definition.options }) : plugin;
}
