/**
 * @viewportai/evals-viewer: the Viewport Evals results viewer, as React components.
 *
 * Ships no CSS. Hosts run Tailwind with the Viewport preset over `dist/**\/*.js` and set `.dark` for dark mode.
 */

export { CaseTimeline, type CaseTimelineProps, EventDetail } from "./components/CaseTimeline.js";
export { EvalsViewer, type EvalsViewerProps, invariantsFromVerdict } from "./components/EvalsViewer.js";
export { JsonView, type JsonViewProps } from "./components/JsonView.js";
export {
  Assertions,
  type AssertionsProps,
  InvariantResults,
  type InvariantResultsProps,
  TrajectoryDiff,
  type TrajectoryDiffProps,
} from "./components/Results.js";
export { filterCases, RunDetail, type RunDetailProps, sortCases } from "./components/RunDetail.js";
export { CountsBar, RunList, type RunListProps } from "./components/RunList.js";
export { TruncatedValue } from "./components/Truncated.js";
export { Visible } from "./components/ui.js";
export { WorldDiff, type WorldDiffProps } from "./components/WorldDiff.js";

export {
  type LinkComponent,
  type LinkProps,
  useViewer,
  type ViewerChrome,
  type ViewerConfig,
  ViewerProvider,
  type ViewerProviderProps,
} from "./context.js";
export * from "./contract/types.js";
export { checkSchema, parseSchemaId } from "./contract/version.js";
export { type DocName, type FetchLike, joinPath, type Load, loadJson, validateDoc } from "./data/client.js";
export { type TrajectoryLoad, useDoc, useTrajectory } from "./data/hooks.js";
export {
  JsonlTrajectory,
  parseTrajectoryJsonl,
  TrajectoryMissingError,
  TrajectoryReader,
  TrajectoryUnsupportedError,
} from "./data/trajectory.js";
export { CASE_TABS, type CaseFilter, type CaseTab, hrefFor, parseRoute, type Route } from "./routing.js";
export {
  HIDDEN_CHARS,
  type HiddenCharRange,
  hasHidden,
  hiddenCharEntry,
  hiddenCharLabel,
  isHiddenChar,
  type Segment as VisibleSegment,
  type VisibleOptions,
  visibleSegments,
  visibleText,
} from "./text/visible.js";
export {
  buildTimeline,
  dedupeEvents,
  type Episode,
  type Gap,
  type Timeline,
  type TimelineRow,
  type TimeMode,
} from "./timeline/build.js";
export { type Truncation, truncationsOf } from "./timeline/truncation.js";
