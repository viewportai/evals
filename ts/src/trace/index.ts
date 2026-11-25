export {
  currentTraceFixture,
  resetRunIndexes,
  setTraceFixtureResolver,
  slug,
  type TraceFixtureResolver,
  type TraceFixtureTarget,
} from "./context.js";
export {
  type CaptureSource,
  dedupeEvents,
  dedupeModelCalls,
  dedupeToolCalls,
  SOURCE_ATTRIBUTE,
  sourceOf,
} from "./dedupe.js";
export { AUTO_INSTRUMENT, type InstrumentOption, instrument, resetInstrumentation } from "./instrument.js";
export { type TraceOptions, trace } from "./trace.js";
export { type Check, Trace, type TraceUsage, type TraceViewOptions } from "./view.js";
