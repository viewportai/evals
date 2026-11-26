import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["main.ts"], setupFiles: ["@viewportai/evals/vitest"] },
});
