"""``viewportai.evals.results``: the results directory the viewer reads (DESIGN 20.7, 20.10). Write it during a run
with ``results_reporter`` (on by default in ``viewport-evals run`` and the pytest plugin outside CI), rebuild its
indexes with ``reindex``, and serve it with ``ResultsServer`` (``viewport-evals ui``). Same files, names and
serving rules as ``@viewportai/evals/results``."""

from ._documents import (
    case_invariants,
    display_path,
    document_text,
    invariants_document,
    trajectory_header,
    trajectory_text,
    verdict_document,
    world_document,
)
from ._fs import with_lock, write_atomic
from ._indexes import ReindexResult, read_runs_index, reindex, run_summary, scan_runs, upsert_run
from ._layout import (
    LOCK_FILE,
    RESULTS_SCHEMAS,
    RUNS_PAGE_SIZE,
    attempt_file,
    case_dir_name,
    is_results_path,
    results_content_type,
)
from ._server import DEFAULT_UI_PORT, RESULTS_PREFIX, ResultsServer, contained_file, parse_range, placeholder_page
from ._writer import ResultsReporter, ResultsWriter, results_enabled, results_reporter

__all__ = [
    "DEFAULT_UI_PORT",
    "LOCK_FILE",
    "RESULTS_PREFIX",
    "RESULTS_SCHEMAS",
    "RUNS_PAGE_SIZE",
    "ReindexResult",
    "ResultsReporter",
    "ResultsServer",
    "ResultsWriter",
    "attempt_file",
    "case_dir_name",
    "case_invariants",
    "contained_file",
    "display_path",
    "document_text",
    "invariants_document",
    "is_results_path",
    "parse_range",
    "placeholder_page",
    "read_runs_index",
    "reindex",
    "results_content_type",
    "results_enabled",
    "results_reporter",
    "run_summary",
    "scan_runs",
    "trajectory_header",
    "trajectory_text",
    "upsert_run",
    "verdict_document",
    "with_lock",
    "world_document",
    "write_atomic",
]
