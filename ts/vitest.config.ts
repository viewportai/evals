import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    coverage: {
      include: ["src/**"],
      exclude: ["src/generated/**", "src/cli/bin.ts"],
      reporter: ["text-summary", "text"],
    },
  },
});
