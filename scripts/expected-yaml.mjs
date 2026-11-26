// Writes `expected` into a conformance vector file for `conformance.mjs --fill/--refill`, editing only the lines of
// each filled vector's `expected` block: the rest of the file (comments, flow style, blank lines) stays byte for byte.
// Reads with core's loader (positions from `locate`), writes with the evals block emitter (ts/src/cli/yaml-write.ts).
//
//   spliceExpected(text, file, pending, { loadYaml, dumpLines, stableJson }) -> { text, filled }
//
// `pending` maps a vector name to its new `expected` value. A vector written as a flow mapping is skipped.

const indentOf = (line) => line.length - line.trimStart().length;
/** Blank and comment-only lines never end a block, and a block never ends on one. */
const blank = (line) => line.trim() === "" || line.trimStart().startsWith("#");

/**
 * The end (exclusive) of the block that starts at `from`: lines indented at least `min` (or `- ` items at `min - 1`
 * when `items`: a sequence written at its key's indent), plus blank and comment lines between them.
 */
function blockEnd(lines, from, min, items = false) {
  let end = from;
  for (let i = from; i < lines.length; i++) {
    const line = lines[i];
    if (blank(line)) continue;
    const n = indentOf(line);
    if (n < min && !(items && n === min - 1 && line.startsWith("- ", n))) break;
    end = i + 1;
  }
  return end;
}

export function spliceExpected(text, file, pending, { loadYaml, dumpLines, stableJson }) {
  const doc = loadYaml(text, { file });
  const vectors = doc.value?.vectors;
  if (!Array.isArray(vectors)) return { text, filled: 0 };
  const lines = text.split("\n");
  const edits = [];
  vectors.forEach((vector, i) => {
    const value = pending.get(vector?.name);
    if (value === undefined) return;
    const item = doc.locate(["vectors", i]);
    const indent = item.column - 1;
    if (lines[item.line - 1][indent] === "{") return;
    const block = dumpLines({ expected: JSON.parse(stableJson(value)) }, indent);
    if (Object.hasOwn(vector, "expected")) {
      const key = doc.locate(["vectors", i, "expected"], "key");
      const start = key.line - 1;
      edits.push({ start, end: blockEnd(lines, start + 1, indent + 1, Array.isArray(vector.expected)), block });
    } else {
      const end = blockEnd(lines, item.line, indent);
      edits.push({ start: end, end, block });
    }
  });
  edits.sort((a, b) => b.start - a.start);
  for (const e of edits) lines.splice(e.start, e.end - e.start, ...e.block);
  return { text: lines.join("\n"), filled: edits.length };
}
