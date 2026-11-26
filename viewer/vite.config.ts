import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
// @ts-expect-error plain ESM module without types
import { createHandler } from "./scripts/handler.mjs";

/** The prebuilt static app. Served at BUNDLE_PATH, separate from the results files (console/DESIGN.md 7.2). */
export const BUNDLE_PATH = "/_viewer/";

export default defineConfig({
  root: "app",
  base: BUNDLE_PATH,
  publicDir: false,
  plugins: [
    react(),
    {
      name: "viewport-evals-dev-results",
      configureServer(server) {
        const handle = createHandler({
          resultsDir: resolve(import.meta.dirname, process.env.VIEWPORT_EVALS_RESULTS_DIR ?? "fixtures/results"),
          live: true,
        });
        server.middlewares.use((req, res, next) => {
          if (req.url?.startsWith("/results/")) handle(req, res);
          else next();
        });
      },
    },
  ],
  css: { postcss: resolve(import.meta.dirname) },
  build: {
    outDir: resolve(import.meta.dirname, "dist/app"),
    emptyOutDir: true,
    assetsDir: "assets",
    sourcemap: false,
  },
});
