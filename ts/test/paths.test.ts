import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type Fixture, fileFixtureStoreAt, fixturePathFor, memoryFixtureStore } from "../src/fixture.js";
import { isWithin, posixRelative, renameWithRetry, samePath, showPath, toPosix } from "../src/paths.js";
import { displayPath } from "../src/report/results/documents.js";

const { win32, posix } = path;

describe("paths at the boundary", () => {
  it("toPosix turns win32 separators into / and leaves POSIX paths alone", () => {
    expect(toPosix("C:\\Users\\dev\\evals\\a.yaml", win32)).toBe("C:/Users/dev/evals/a.yaml");
    expect(toPosix("evals\\__fixtures__\\a.fixture.json", win32)).toBe("evals/__fixtures__/a.fixture.json");
    expect(toPosix("\\\\server\\share\\a.yaml", win32)).toBe("//server/share/a.yaml");
    expect(toPosix("C:/mixed\\seps/a.yaml", win32)).toBe("C:/mixed/seps/a.yaml");
    // On POSIX a backslash is a file name character, not a separator.
    expect(toPosix("/p/odd\\name.yaml", posix)).toBe("/p/odd\\name.yaml");
  });

  it("posixRelative and showPath print relative POSIX paths, with drive letters compared case-insensitively", () => {
    expect(posixRelative("C:\\proj", "C:\\proj\\evals\\a.yaml", win32)).toBe("evals/a.yaml");
    expect(posixRelative("c:\\Proj", "C:\\proj\\evals\\a.yaml", win32)).toBe("evals/a.yaml");
    expect(posixRelative("C:\\proj", "C:\\proj", win32)).toBe("");
    expect(posixRelative("C:\\proj", "D:\\other\\a.yaml", win32)).toBe("D:/other/a.yaml");
    expect(showPath("C:\\proj\\.viewport\\evals\\runs", "C:\\proj", win32)).toBe(".viewport/evals/runs");
    expect(showPath("C:\\proj", "C:\\proj", win32)).toBe(".");
    expect(showPath("C:\\proj\\a.yaml", undefined, win32)).toBe("C:/proj/a.yaml");
    expect(showPath("/proj/evals/a.yaml", "/proj", posix)).toBe("evals/a.yaml");
    // A relative path is relative to the process working directory, as for any file API.
    expect(showPath(path.join("evals", "a.yaml"), process.cwd())).toBe("evals/a.yaml");
  });

  it("isWithin and samePath never compare raw strings", () => {
    expect(isWithin("C:\\runs", "C:\\runs\\evr_A\\run.json", win32)).toBe(true);
    expect(isWithin("C:\\runs", "c:\\RUNS\\evr_A\\run.json", win32)).toBe(true);
    expect(isWithin("C:\\runs\\", "C:/runs/evr_A", win32)).toBe(true);
    expect(isWithin("C:\\runs", "C:\\runs", win32)).toBe(true);
    expect(isWithin("C:\\runs", "C:\\runs-old\\run.json", win32)).toBe(false);
    expect(isWithin("C:\\runs", "C:\\runs\\..\\secret", win32)).toBe(false);
    expect(isWithin("C:\\runs", "D:\\runs\\x", win32)).toBe(false);
    expect(isWithin("/runs", "/runs/..data/x", posix)).toBe(true);
    expect(isWithin("/runs", "/runsx/a", posix)).toBe(false);
    expect(samePath("C:\\Proj\\a.json", "c:/proj/A.json", win32)).toBe(true);
    expect(samePath("/proj/a.json", "/proj/A.json", posix)).toBe(false);
  });

  it("fixture paths and memory store keys are POSIX on every OS", async () => {
    expect(fixturePathFor({ id: "a" }, "evals/a.yaml")).toBe("evals/__fixtures__/a.fixture.json");
    expect(fixturePathFor({ id: "a" }, "evals/a.yaml", path.join("fx", "nested"))).toBe("fx/nested/a.fixture.json");
    const store = memoryFixtureStore({ [path.join("evals", "__fixtures__", "a.fixture.json")]: { id: "a", runs: [] } });
    expect(await store.read("evals/__fixtures__/a.fixture.json")).toEqual({ id: "a", runs: [] });
    expect([...store.files.keys()]).toEqual(["evals/__fixtures__/a.fixture.json"]);
    const native = path.join("evals", "__fixtures__", "a.fixture.json");
    expect(store.files.has(native) && store.files.get(native)?.id).toBe("a");
    expect(store.files.delete(native)).toBe(true);
  });

  it("displayPath shows a case file relative to cwd with / separators", () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "vpe-paths-"));
    expect(displayPath(path.join(cwd, "evals", "a.yaml"), cwd)).toBe("evals/a.yaml");
    expect(displayPath(path.join("evals", "a.yaml"))).toBe("evals/a.yaml");
  });

  it("renameWithRetry replaces an existing file", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "vpe-paths-"));
    writeFileSync(path.join(dir, "a.tmp"), "new");
    writeFileSync(path.join(dir, "a.json"), "old");
    await renameWithRetry(path.join(dir, "a.tmp"), path.join(dir, "a.json"));
    expect(readFileSync(path.join(dir, "a.json"), "utf8")).toBe("new");
    await expect(renameWithRetry(path.join(dir, "missing"), path.join(dir, "b.json"))).rejects.toThrow(/ENOENT/);
  });
});

describe("fixture writes stay inside the project", () => {
  const fixture: Fixture = { id: "a", runs: [] };

  function layout() {
    const root = mkdtempSync(path.join(tmpdir(), "vpe-contain-"));
    const project = path.join(root, "project");
    const elsewhere = path.join(root, "elsewhere");
    mkdirSync(path.join(project, "evals"), { recursive: true });
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, path.join(project, "evals", "__fixtures__"), "dir");
    return { root, project, elsewhere };
  }

  it("refuses a fixture whose directory is a symlink out of the project, and creates nothing there", async () => {
    const { root, project, elsewhere } = layout();
    try {
      const store = fileFixtureStoreAt(project);
      await expect(store.write(path.join(project, "evals/__fixtures__/a.fixture.json"), fixture)).rejects.toThrow(
        /not writing outside the project/,
      );
      await expect(
        store.write(path.join(project, "evals/__fixtures__/deep/er/a.fixture.json"), fixture),
      ).rejects.toThrow(/not writing outside the project/);
      expect(readdirSync(elsewhere)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("writes inside the project, through links that stay inside it, and to explicit paths outside it", async () => {
    const { root, project, elsewhere } = layout();
    try {
      const store = fileFixtureStoreAt(project);
      mkdirSync(path.join(project, "real"));
      symlinkSync(path.join(project, "real"), path.join(project, "inner"), "dir");
      await store.write(path.join(project, "evals/new/a.fixture.json"), fixture);
      await store.write(path.join(project, "inner/a.fixture.json"), fixture);
      await store.write(path.join(elsewhere, "explicit.fixture.json"), fixture);
      expect(existsSync(path.join(project, "evals/new/a.fixture.json"))).toBe(true);
      expect(existsSync(path.join(project, "real/a.fixture.json"))).toBe(true);
      expect(readdirSync(elsewhere)).toEqual(["explicit.fixture.json"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
