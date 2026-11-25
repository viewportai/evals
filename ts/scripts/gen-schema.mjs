// Writes schema/case.schema.json from the zod schema. Runs after `tsc` in `npm run build`.
import { writeFileSync, mkdirSync } from "node:fs";
import { caseJsonSchema } from "../dist/json-schema.js";

mkdirSync(new URL("../schema/", import.meta.url), { recursive: true });
writeFileSync(new URL("../schema/case.schema.json", import.meta.url), JSON.stringify(caseJsonSchema(), null, 2) + "\n");
console.log("wrote schema/case.schema.json");
