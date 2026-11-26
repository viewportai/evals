/** Conformance data files cannot compute, so a fake secret is written `{{fake:<head>|<tail>}}` and joined on load. */
const FAKE = /\{\{fake:([^|}]*)\|([^}]*)\}\}/g;

/** Expand `{{fake:head|tail}}` to `headtail` in every string value of a loaded document. */
export function expandFakes<T>(value: T): T {
  if (typeof value === "string") return value.replace(FAKE, "$1$2") as T;
  if (Array.isArray(value)) return value.map(expandFakes) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandFakes(v)])) as T;
  }
  return value;
}
