import { defineConfig } from "vitest/config";

export default defineConfig({
  // The Claude Code child process takes a few seconds to start.
  test: { include: ["main.ts"], setupFiles: ["@viewportai/evals/vitest"], testTimeout: 60_000 },
});
