import { join } from "node:path";
import { describeCases } from "../../src/vitest/cases.js";

describeCases("evals/*.yaml", {
  cwd: join(import.meta.dirname),
  mode: "live",
  config: { agent: (input) => `you said ${input.prompt}` },
  name: "yaml cases",
});
