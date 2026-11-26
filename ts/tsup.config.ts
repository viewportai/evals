import { cpSync, rmSync } from "node:fs";
import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "cli/bin": "src/cli/bin.ts",
    "vitest/setup": "src/vitest/setup.ts",
    "vitest/cases": "src/vitest/cases.ts",
    "testing/index": "src/testing/index.ts",
    "worlds/index": "src/worlds/index.ts",
    "ai-sdk/index": "src/ai-sdk/index.ts",
    "claude-agent-sdk/index": "src/claude-agent-sdk/index.ts",
    "openai-agents/index": "src/openai-agents/index.ts",
    "langgraph/index": "src/langgraph/index.ts",
    "anthropic/index": "src/anthropic/index.ts",
    "openai/index": "src/openai/index.ts",
    "otel/index": "src/otel/index.ts",
    "promptfoo/index": "src/promptfoo/index.ts",
    "results/index": "src/report/results/index.ts",
  },
  format: ["esm"],
  dts: true,
  clean: true,
  target: "node22",
  sourcemap: true,
  // Ship the JSON Schemas (`@viewportai/evals/schemas/evals/case/v1.json`) for editors and validators.
  onSuccess: async () => {
    rmSync("schemas", { recursive: true, force: true });
    cpSync("../spec/schemas", "schemas", { recursive: true });
  },
  splitting: true,
  external: [
    /^@viewportai\/core/,
    "vitest",
    /^@ai-sdk\//,
    "ai",
    /^@anthropic-ai\//,
    /^@openai\//,
    /^@langchain\//,
    "openai",
    /^@opentelemetry\//,
  ],
});
