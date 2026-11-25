/**
 * `@viewportai/evals/results`: the results directory the viewer reads (DESIGN 20.7, 20.10). Write it during a run
 * with `resultsReporter` (on by default in `viewport-evals run` outside CI), rebuild its indexes with `reindex`, and
 * serve it with `startResultsServer` (`viewport-evals ui`). Hosts with their own server (Console) reuse
 * `isResultsPath`, `resultsContentType` and `containedFile` to apply the same serving rules.
 */
export {
  caseInvariants,
  displayPath,
  documentText,
  invariantsDocument,
  trajectoryHeader,
  trajectoryText,
  verdictDocument,
  type WorldStates,
  worldDocument,
} from "./documents.js";
export { type LockOptions, withLock, writeAtomic } from "./fs.js";
export { type ReindexResult, readRunsIndex, reindex, runSummary, scanRuns, upsertRun } from "./indexes.js";
export {
  attemptFile,
  caseDirName,
  isResultsPath,
  LOCK_FILE,
  RESULTS_SCHEMAS,
  RUNS_PAGE_SIZE,
  resultsContentType,
} from "./layout.js";
export { type ResultsReporter, resultsEnabled, resultsReporter } from "./reporter.js";
export {
  containedFile,
  DEFAULT_UI_PORT,
  parseRange,
  placeholderPage,
  RESULTS_PREFIX,
  type ResultsServer,
  type ResultsServerOptions,
  resultsHandler,
  startResultsServer,
} from "./server.js";
export { ResultsWriter, type ResultsWriterOptions } from "./writer.js";
