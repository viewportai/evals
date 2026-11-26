import type { ReactNode } from "react";
import { useViewer } from "../context.js";
import type { Load } from "../data/client.js";
import { Loading, Notice } from "./ui.js";

/** The "newer version" state (console/DESIGN.md 7.4). */
export function Unsupported({
  found,
  supported,
  what = "These results",
}: {
  found: number;
  supported: number;
  what?: string;
}) {
  const { upgradeHint } = useViewer();
  return (
    <Notice tone="warning" title={`Made by a newer viewport-evals (v${found})`}>
      {what} use format v{found}; this viewer reads up to v{supported}. {upgradeHint}
    </Notice>
  );
}

export interface LoadedProps<T> {
  load: Load<T>;
  children: (data: T) => ReactNode;
  /** Title and body for a missing file. */
  missing?: { title: string; body?: ReactNode };
  what?: string;
  loadingLines?: number;
}

/** Renders a document's load state, or `children` with the data. */
export function Loaded<T>({ load, children, missing, what, loadingLines }: LoadedProps<T>) {
  switch (load.state) {
    case "loading":
      return <Loading lines={loadingLines} />;
    case "ok":
      return <>{children(load.data)}</>;
    case "missing":
      return (
        <Notice title={missing?.title ?? "Not found"}>
          {missing?.body ?? <span className="font-mono text-[12px] [overflow-wrap:anywhere]">{load.url}</span>}
        </Notice>
      );
    case "unsupported":
      return <Unsupported found={load.found} supported={load.supported} what={what} />;
    case "invalid":
      return (
        <Notice tone="danger" title="This file does not match the results format">
          <span className="font-mono text-[12px] [overflow-wrap:anywhere]">{load.url}</span>: {load.message}
        </Notice>
      );
    case "error":
      return (
        <Notice tone="danger" title="Could not load">
          <span className="font-mono text-[12px] [overflow-wrap:anywhere]">{load.url}</span>: {load.message}
        </Notice>
      );
  }
}
