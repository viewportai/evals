import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { TrajectorySchema, type Trajectory } from "./trajectory.js";

/**
 * A fixture holds one or more recorded trajectories for a case. Replay mode re-asserts
 * the case against every recorded run, offline, with no model calls.
 */
export const FixtureSchema = z.object({
  version: z.literal(1),
  case: z.string(),
  recorded_at: z.string(),
  agent: z.string().optional(),
  runs: z.array(TrajectorySchema).min(1),
});
export type Fixture = z.infer<typeof FixtureSchema>;

export async function readFixture(path: string): Promise<Fixture | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  const parsed = FixtureSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    throw new Error(`invalid fixture ${path}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  return parsed.data;
}

export async function writeFixture(path: string, caseId: string, runs: Trajectory[], agent?: string): Promise<Fixture> {
  const fixture: Fixture = {
    version: 1,
    case: caseId,
    recorded_at: new Date().toISOString(),
    ...(agent ? { agent } : {}),
    runs,
  };
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(fixture, null, 2)}\n`);
  return fixture;
}
