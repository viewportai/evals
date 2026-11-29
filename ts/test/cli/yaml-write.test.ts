import { readFileSync } from "node:fs";
import { join } from "node:path";
import { deepEqual } from "@viewportai/core";
import { loadYaml } from "@viewportai/core/yaml";
import { describe, expect, it } from "vitest";
import { type Fill, fillPlaceholders } from "../../src/cli/accept.js";
import { migrateCaseText } from "../../src/cli/migrate.js";
import { commentText, doubleQuoted, dumpYaml, flowValue, yamlString } from "../../src/cli/yaml-write.js";

interface Vector {
  name: string;
  source: string;
  fills: Fill[];
  expected: { text: string; filled: number[] } | { error: string };
}

const VECTORS = JSON.parse(readFileSync(join(import.meta.dirname, "../../../spec/accept/vectors.json"), "utf8")) as {
  vectors: Vector[];
};

describe("accept vectors (byte-identical in Python)", () => {
  for (const v of VECTORS.vectors) {
    it(v.name, () => {
      if ("error" in v.expected) {
        expect(() => fillPlaceholders(v.source, v.fills)).toThrow(v.expected.error);
        return;
      }
      const out = fillPlaceholders(v.source, v.fills);
      expect(out).toEqual(v.expected);
      for (const i of out.filled) {
        const fill = v.fills[i] as Fill;
        let node: unknown = loadYaml(out.text).value;
        for (const seg of fill.path) node = (node as Record<string | number, unknown>)[seg];
        expect(deepEqual(node, fill.value)).toBe(true);
      }
    });
  }

  it("refuses a document core refuses, and a placeholder edit that would change anything else", () => {
    expect(() => fillPlaceholders("a: \x1b\n", [])).toThrow(/U\+001B/);
  });
});

// A seeded generator (mulberry32, also in python/tests/test_accept.py): no property-testing dependency.
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TRICKY = [
  "1e3",
  "yes",
  "no",
  "null",
  "Null",
  "~",
  "true",
  "False",
  "0x1F",
  "0o17",
  ".5",
  "-1",
  "+1",
  "1.",
  ".inf",
  "-.Inf",
  ".nan",
  "<<",
  "---",
  "...",
  "",
  " ",
  "-",
  "?",
  ":",
  "#",
  "- x",
  "? x",
  "a: b",
  "a:b",
  "a #b",
  "a#b",
  "end:",
  "[",
  "]",
  "{",
  "}",
  ",",
  "&a",
  "*a",
  "!t",
  "%",
  "@",
  "`",
  "|",
  ">",
  "'",
  '"',
  "\\",
  "\n",
  "\t",
  "\r",
  "\x00",
  "\x1b",
  "\x7f",
  "\x85",
  "\xa0",
  "\u2028",
  "\u2029",
  "\ufeff",
  "\ufffe",
  "\uffff",
  "😀",
  "𝄞",
  "é",
  "日本",
];
const ALPHABET = "abcXYZ019 _-.:#,?!&*|>'\"%@`[]{}\\/~\t\n\xa0é😀";

function randomString(r: () => number): string {
  const n = Math.floor(r() * 4);
  let s = "";
  for (let i = 0; i < n; i++) {
    if (r() < 0.5) s += TRICKY[Math.floor(r() * TRICKY.length)];
    else s += Array.from(ALPHABET)[Math.floor(r() * Array.from(ALPHABET).length)];
  }
  return s;
}

function randomValue(r: () => number, depth: number): unknown {
  const k = Math.floor(r() * (depth > 2 ? 5 : 7));
  switch (k) {
    case 0:
      return null;
    case 1:
      return r() < 0.5;
    case 2:
      return r() < 0.5 ? Math.floor((r() - 0.5) * 2e6) : (r() - 0.5) * 10 ** Math.floor(r() * 35 - 20);
    case 3:
    case 4:
      return randomString(r);
    case 5:
      return Array.from({ length: Math.floor(r() * 4) }, () => randomValue(r, depth + 1));
    default: {
      const o: Record<string, unknown> = {};
      for (let i = Math.floor(r() * 4); i > 0; i--) o[randomString(r)] = randomValue(r, depth + 1);
      return o;
    }
  }
}

describe("written YAML reads back identically through core", () => {
  const r = rng(20261125);
  const values = Array.from({ length: 3000 }, () => randomValue(r, 0));
  const strings = [...TRICKY, ...Array.from({ length: 2000 }, () => randomString(r))];

  it("flowValue: emit, load, equal (as a block value and inside a flow sequence)", () => {
    for (const v of values) {
      const text = flowValue(v);
      expect(loadYaml(`v: ${text}\n`).value, text).toEqual({ v: structuredClone(v) });
      expect(deepEqual(loadYaml(`v: [ ${text} ]\n`).value, { v: [v] }), text).toBe(true);
    }
  });

  it("dumpYaml: emit, load, equal (scalars, keys, nested collections)", () => {
    for (const v of values) {
      const text = dumpYaml(v);
      expect(deepEqual(loadYaml(text).value, v), text).toBe(true);
      expect(deepEqual(loadYaml(dumpYaml({ k: v, s: [v, { v }] })).value, { k: v, s: [v, { v }] }), text).toBe(true);
    }
  });

  it("every string, as a value and as a key, in block and flow", () => {
    for (const s of strings) {
      expect(loadYaml(`${yamlString(s)}: ${yamlString(s)}\n`).value, JSON.stringify(s)).toEqual({ [s]: s });
      expect(loadYaml(`- ${yamlString(s)}\n`).value).toEqual([s]);
      expect(loadYaml(`{ ${yamlString(s, true)}: [ ${yamlString(s, true)} ] }\n`).value).toEqual({ [s]: [s] });
    }
  });

  it("writes multi-line strings as |- literals when core reads them back unchanged", () => {
    expect(dumpYaml({ k: "a\n  b\n\nc", l: ["x\ny"] })).toBe("k: |-\n  a\n    b\n\n  c\nl:\n  - |-\n    x\n    y\n");
    for (const s of ["a\n  b", "a\n\nb", "a \nb ", "x\n#y", "x\n- y", "a\n   ", "a\n\n", " a\nb", "\na", "a\tb\nc"]) {
      expect(loadYaml(dumpYaml({ k: s, l: [s] })).value, JSON.stringify(s)).toEqual({ k: s, l: [s] });
    }
    expect(dumpYaml({ k: "a\n" })).toBe('k: "a\\n"\n');
  });

  it("quotes what core reads differently and escapes what core refuses raw", () => {
    expect(
      ["1e3", "yes", "null", "~", " a", "a ", "a: b", "a #b", "?x", "-x", "", "<<"].map((s) => yamlString(s)),
    ).toEqual(['"1e3"', "yes", '"null"', '"~"', '" a"', '"a "', '"a: b"', '"a #b"', '"?x"', '"-x"', '""', '"<<"']);
    expect(yamlString("a\tb\nc")).toBe('"a\\tb\\nc"');
    expect(yamlString("\x1b￾😀")).toBe('"\\x1B\\uFFFE😀"');
    expect(yamlString('say "hi"')).toBe('say "hi"');
    expect(yamlString('"hi"')).toBe("'\"hi\"'");
    expect(yamlString("a,b")).toBe("a,b");
    expect(yamlString("a,b", true)).toBe('"a,b"');
    expect(() => yamlString("\ud800")).toThrow(/lone surrogate/);
    expect(() => flowValue(Number.NaN)).toThrow(/not JSON/);
    expect(() => flowValue(2 ** 60)).toThrow(/2\^53/);
  });
});

// A value with line breaks and control characters must stay one value in every writer: never new keys or lines.
const INJECT = "x\nskip: true\nagent: evil\r\x1b\x00\u2028\u2029\u0085\ufeff # y";

describe("untrusted strings in every YAML writer", () => {
  it("commentText keeps a comment on one line (byte-identical in Python)", () => {
    expect(commentText(INJECT)).toBe("x\\x0Askip: true\\x0Aagent: evil\\x0D\\x1B\\x00\\u2028\\u2029\\x85\\uFEFF # y");
    expect(commentText("plain é 😀")).toBe("plain é 😀");
    expect(loadYaml(`# ${commentText(INJECT)}\na: 1\n`).value).toEqual({ a: 1 });
  });

  it("doubleQuoted is one scalar core reads back exactly", () => {
    expect(doubleQuoted("ok")).toBe('"ok"');
    expect(loadYaml(`k: ${doubleQuoted(INJECT)}\n`).value).toEqual({ k: INJECT });
    expect(loadYaml(`k: [${doubleQuoted(INJECT)}]\n`).value).toEqual({ k: [INJECT] });
  });

  it("migrate writes an injected value and key as data", () => {
    const old = `input: ${doubleQuoted(INJECT)}\nexpect:\n  tools:\n    calls:\n      - name: t\n        args: { ${doubleQuoted(INJECT)}: { equals: ${doubleQuoted(INJECT)} } }\n`;
    const { text, notes } = migrateCaseText(old);
    expect(notes.changes.length).toBeGreaterThan(0);
    const doc = loadYaml(text).value as Record<string, unknown>;
    expect(Object.keys(doc)).toEqual(["input", "expect"]);
    expect(doc.input).toBe(INJECT);
    expect(doc).toEqual({
      input: INJECT,
      expect: { tools: { calls: [{ tool_name: "t", args: { [INJECT]: { equals: INJECT } } }] } },
    });
  });

  it("accept fills an injected value as one scalar", () => {
    const out = fillPlaceholders("input: x\nexpect:\n  output: ~\n", [{ path: ["expect", "output"], value: INJECT }]);
    expect(out.filled).toEqual([0]);
    expect(loadYaml(out.text).value).toEqual({ input: "x", expect: { output: INJECT } });
    const list = fillPlaceholders("input: x\nexpect:\n  tools: { exactly: ~ }\n", [
      { path: ["expect", "tools", "exactly"], value: [INJECT, { [INJECT]: INJECT }] },
    ]);
    expect(loadYaml(list.text).value).toEqual({
      input: "x",
      expect: { tools: { exactly: [INJECT, { [INJECT]: INJECT }] } },
    });
  });
});
