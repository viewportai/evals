/**
 * Import vectors (spec/conformance/import): `importTraces(<vector dir>/<source>, { redact })`, sampled when `sample`
 * is set; the output is each trace's `{ id, format, trajectory }`.
 */
import { dirname, join } from "node:path";
import { importTraces, sampleTraces } from "./index.js";

export interface ImportVector {
  name: string;
  source: string;
  redact?: string[];
  sample?: number;
  expected?: unknown;
}

export async function runImportVector(file: string, v: ImportVector): Promise<unknown> {
  let traces = await importTraces(join(dirname(file), v.source), { redact: v.redact ?? [] });
  if (v.sample !== undefined) traces = sampleTraces(traces, v.sample);
  return traces;
}
