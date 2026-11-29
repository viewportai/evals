"""The model qualification matrix and flake detection (DESIGN 20.8): pure summaries over verdicts, shared by the
runner, the reporters and the results writer. Identical rules to ts/src/matrix.ts."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Literal, cast

from viewportai.core import round_ms

from ._expect.result import round4
from ._messages import usd
from .reporters._format import md_code, seconds, to_fixed

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

STATUSES = ("pass", "fail", "error", "skip", "xfail", "xpass")
FlakeStatus = Literal["flaky", "regressed"]


def model_summary(verdicts: Sequence[Mapping[str, Any]], models: Sequence[str]) -> list[dict[str, Any]]:
    """One row per model, in ``models`` order: verdict counts, pass rate (pass / (pass + fail + error), 4 decimals),
    cost summed over every run (None when one could not be priced) and mean run latency (None when none ran)."""
    rows: list[dict[str, Any]] = []
    for model in models:
        mine = [v for v in verdicts if v.get("model") == model]
        counts = {s: sum(1 for v in mine if v["status"] == s) for s in STATUSES}
        judged = counts["pass"] + counts["fail"] + counts["error"]
        runs = [r for v in mine for r in cast("list[Mapping[str, Any]]", v.get("runs") or [])]
        stats: list[Mapping[str, Any]] = [r["stats"] for r in runs if r.get("stats") is not None]
        costs: list[float | None] = [s.get("cost_usd") for s in stats]
        cost: float | None = None
        if stats and all(c is not None for c in costs):
            cost = 0.0
            for c in costs:
                cost += c or 0.0  # in run order, so both languages add the same floats
        latency: float | None = None
        if stats:
            total = 0.0
            for s in stats:
                total += float(s["latency_ms"])
            latency = round_ms(total / len(stats))
        rows.append(
            {
                "model": model,
                "counts": counts,
                "pass_rate": round4(counts["pass"] / judged) if judged else None,
                "cost_usd": cost,
                "latency_ms": latency,
            }
        )
    return rows


def classify_flake(passes: int, reruns: int) -> dict[str, Any]:
    """A failed case re-run ``reruns`` times: flaky when any re-run passed, regressed when none did."""
    status: FlakeStatus = "flaky" if passes > 0 else "regressed"
    return {"status": status, "passes": passes, "reruns": reruns}


def flake_counts(verdicts: Sequence[Mapping[str, Any]]) -> dict[str, int]:
    flakes = [v["flake"]["status"] for v in verdicts if v.get("flake")]
    return {"flaky": flakes.count("flaky"), "regressed": flakes.count("regressed")}


def models_table(rows: Sequence[Mapping[str, Any]]) -> list[str]:
    """The side-by-side table the pretty reporter prints (aligned plain text)."""
    head = ["model", "pass", "fail", "error", "pass rate", "cost", "latency"]
    body = [
        [
            str(r["model"]),
            str(r["counts"]["pass"]),
            str(r["counts"]["fail"]),
            str(r["counts"]["error"]),
            "-" if r["pass_rate"] is None else f"{to_fixed(r['pass_rate'] * 100, 1)}%",
            "-" if r["cost_usd"] is None else usd(r["cost_usd"]),
            "-" if r["latency_ms"] is None else seconds(r["latency_ms"]),
        ]
        for r in rows
    ]
    widths = [max(len(row[i]) for row in [head, *body]) for i in range(len(head))]

    def line(cells: Sequence[str]) -> str:
        return "  ".join(
            c.ljust(w) if i == 0 else c.rjust(w) for i, (c, w) in enumerate(zip(cells, widths, strict=True))
        )

    return [line(head), *(line(b) for b in body)]


def models_markdown(rows: Sequence[Mapping[str, Any]]) -> list[str]:
    """The same table as Markdown (the markdown and GitHub reporters)."""
    out = ["| Model | Pass | Fail | Error | Pass rate | Cost | Latency |", "|---|---:|---:|---:|---:|---:|---:|"]
    for r in rows:
        rate = "-" if r["pass_rate"] is None else f"{to_fixed(r['pass_rate'] * 100, 1)}%"
        cost = "-" if r["cost_usd"] is None else usd(r["cost_usd"])
        lat = "-" if r["latency_ms"] is None else seconds(r["latency_ms"])
        c = r["counts"]
        out.append(
            f"| {md_code(r['model'], cell=True)} | {c['pass']} | {c['fail']} | {c['error']} | {rate} | {cost} | {lat} |"
        )
    return out


def flake_line(v: Mapping[str, Any]) -> str | None:
    """``flaky: 2 of 3 re-runs passed`` for a verdict that was re-run, else None."""
    f = v.get("flake")
    if not f:
        return None
    return f"{f['status']}: {f['passes']} of {f['reruns']} re-run{'' if f['reruns'] == 1 else 's'} passed"
