import {
  type AnchorHTMLAttributes,
  type ComponentType,
  createContext,
  type MouseEvent,
  type ReactNode,
  useContext,
  useMemo,
} from "react";
import type { FetchLike } from "./data/client.js";
import { hrefFor, type Route } from "./routing.js";

/** The host's link component. Receives a ready href under `basePath`, plus the usual anchor props. */
export type LinkComponent = ComponentType<LinkProps>;
export interface LinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> {
  href: string;
  children?: ReactNode;
}

export interface ViewerConfig {
  /** Directory that holds `runs/index.json`, as a URL (relative or absolute). Always ends with `/` internally. */
  baseUrl: string;
  /** Path the viewer's routes are relative to (`/evals/src_1`). */
  basePath: string;
  link: LinkComponent;
  navigate: (href: string) => void;
  fetch: FetchLike;
  /** Poll interval for live runs, ms. 2000 by contract (DESIGN.md 20.10). */
  pollMs: number;
  /** Shown in the "newer version" state: what the reader should update. */
  upgradeHint: string;
  /** Clock for relative times; tests pin it. */
  now: () => number;
  /** `full` draws the viewer's page header (breadcrumb, title, status); `embedded` leaves it to the host. */
  chrome: ViewerChrome;
}

export type ViewerChrome = "full" | "embedded";

/** Default navigation for hosts that pass none: push history and tell listeners. */
export function defaultNavigate(href: string): void {
  if (typeof window === "undefined") return;
  window.history.pushState(null, "", href);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

const isPlainLeftClick = (e: MouseEvent<HTMLAnchorElement>): boolean =>
  e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && !e.defaultPrevented;

/** Builds a plain anchor that hands plain left clicks to `navigate`. Used when the host passes no `link`. */
export function anchorLink(navigate: (href: string) => void): LinkComponent {
  return function ViewerAnchor({ href, onClick, children, ...rest }: LinkProps) {
    return (
      <a
        href={href}
        onClick={(e) => {
          onClick?.(e);
          if (!isPlainLeftClick(e) || rest.target === "_blank") return;
          e.preventDefault();
          navigate(href);
        }}
        {...rest}
      >
        {children}
      </a>
    );
  };
}

const defaultFetch: FetchLike = (input, init) => globalThis.fetch(input, init);

const DEFAULTS: ViewerConfig = {
  baseUrl: "./",
  basePath: "/",
  link: anchorLink(defaultNavigate),
  navigate: defaultNavigate,
  fetch: defaultFetch,
  pollMs: 2000,
  upgradeHint: "Update the viewer to read it.",
  now: () => Date.now(),
  chrome: "full",
};

const ViewerContext = createContext<ViewerConfig>(DEFAULTS);

export type ViewerProviderProps = Partial<ViewerConfig> & { children?: ReactNode };

/** Supplies config to the viewer's components. `EvalsViewer` sets it up; use it directly to render pieces alone. */
export function ViewerProvider({ children, ...props }: ViewerProviderProps) {
  const parent = useContext(ViewerContext);
  const { baseUrl, basePath, link, navigate, fetch, pollMs, upgradeHint, now, chrome } = props;
  const value = useMemo<ViewerConfig>(() => {
    const nav = navigate ?? parent.navigate;
    return {
      baseUrl: withSlash(baseUrl ?? parent.baseUrl),
      basePath: basePath ?? parent.basePath,
      link: link ?? (navigate ? anchorLink(navigate) : parent.link),
      navigate: nav,
      fetch: fetch ?? parent.fetch,
      pollMs: pollMs ?? parent.pollMs,
      upgradeHint: upgradeHint ?? parent.upgradeHint,
      now: now ?? parent.now,
      chrome: chrome ?? parent.chrome,
    };
  }, [parent, baseUrl, basePath, link, navigate, fetch, pollMs, upgradeHint, now, chrome]);
  return <ViewerContext.Provider value={value}>{children}</ViewerContext.Provider>;
}

const withSlash = (u: string): string => (u.endsWith("/") ? u : `${u}/`);

export const useViewer = (): ViewerConfig => useContext(ViewerContext);

/** Href for a route under the configured basePath. */
export function useHref(): (route: Route) => string {
  const { basePath } = useViewer();
  return (route) => hrefFor(route, basePath);
}
