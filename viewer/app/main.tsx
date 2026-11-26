import { RiComputerLine, RiMoonLine, RiSunLine } from "@remixicon/react";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { EvalsViewer } from "../src/index.js";
import "./app.css";

type Theme = "light" | "dark" | "system";
const KEY = "viewport-evals-theme";

const meta = (name: string, fallback: string): string =>
  document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content || fallback;

function readTheme(): Theme {
  try {
    const t = localStorage.getItem(KEY);
    return t === "light" || t === "dark" ? t : "system";
  } catch {
    return "system";
  }
}

function applyTheme(theme: Theme): void {
  const dark = theme === "dark" || (theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark);
}

function ThemeControl() {
  const [theme, setTheme] = useState<Theme>(readTheme);
  useEffect(() => {
    applyTheme(theme);
    try {
      if (theme === "system") localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, theme);
    } catch {
      /* storage blocked: the choice lasts for this page */
    }
    if (theme !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const on = (): void => applyTheme("system");
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [theme]);
  const opts: Array<[Theme, string, typeof RiSunLine]> = [
    ["light", "Light", RiSunLine],
    ["dark", "Dark", RiMoonLine],
    ["system", "System", RiComputerLine],
  ];
  return (
    <fieldset className="flex items-center rounded-md border border-border bg-surface-2 p-0.5">
      <legend className="sr-only">Theme</legend>
      {opts.map(([t, label, Icon]) => (
        <label
          key={t}
          title={label}
          className={`grid h-7 w-7 cursor-pointer place-items-center rounded-[3px] transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-primary/40 motion-reduce:transition-none ${
            theme === t ? "bg-surface text-ink shadow-xs" : "text-muted hover:text-ink"
          }`}
        >
          <input type="radio" name="theme" className="sr-only" checked={theme === t} onChange={() => setTheme(t)} />
          <Icon aria-hidden="true" size={14} />
          <span className="sr-only">{label}</span>
        </label>
      ))}
    </fieldset>
  );
}

function App() {
  const baseUrl = meta("viewport-evals-base-url", "/results/");
  const basePath = meta("viewport-evals-base-path", "/");
  const home = basePath.replace(/\/?$/, "/");
  return (
    <div className="min-h-screen bg-bg">
      <header className="z-10 sm:sticky sm:top-0 border-b border-border bg-bg/90 backdrop-blur supports-[backdrop-filter]:bg-bg/75">
        <div className="mx-auto flex h-14 max-w-[1240px] items-center justify-between gap-4 px-4 sm:px-6">
          <a
            href={home}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
              e.preventDefault();
              window.history.pushState(null, "", home);
              window.dispatchEvent(new PopStateEvent("popstate"));
            }}
            className="flex min-w-0 items-center gap-2.5 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <span
              aria-hidden="true"
              className="grid h-6 w-6 shrink-0 place-items-center rounded bg-ink font-mono text-xs font-medium text-bg"
            >
              v
            </span>
            <span className="text-[14px] font-medium tracking-[-0.01em] text-ink">Viewport Evals</span>
            <span className="hidden truncate font-mono text-[11.5px] text-muted sm:inline">{baseUrl}</span>
          </a>
          <ThemeControl />
        </div>
      </header>
      <main className="mx-auto max-w-[1240px] px-4 pb-16 pt-6 sm:px-6 sm:pt-8">
        <EvalsViewer baseUrl={baseUrl} basePath={basePath} upgradeHint="Update viewport-evals to read them." />
      </main>
    </div>
  );
}

applyTheme(readTheme());
const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
