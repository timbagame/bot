import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  changedRanges,
  instrumentRanges,
  inScope,
  lived,
  partRanges,
  readGit,
  writeMutationOutputs,
} from "./mutants";

const scope = {
  roots: ["src"],
  extensions: [".ts"],
  exclude: ["*.d.ts", "*.test.ts", "*/tests/*", "src/types/index.ts"],
};

describe("mutants", () => {
  test("keeps each complete report beside its own tally when a second scope is run", () => {
    const dir = mkdtempSync(join(tmpdir(), "mutants-outputs-"));
    try {
      const changed = join(dir, "build", "mutants");
      const trial = join(dir, "build", "mutants-part");
      const changedReport = '{"files":{"src/changed.ts":{"mutants":[]}}}\n';
      const trialReport = '{"files":{"src/trial.ts":{"mutants":[]}}}\n';

      writeMutationOutputs(changed, ["changed fixture"], "3 of 4", changedReport);
      writeMutationOutputs(trial, ["trial fixture"], "1 of 2", trialReport);

      expect(readFileSync(join(changed, "mutation.json"), "utf8")).toBe(changedReport);
      expect(readFileSync(join(changed, "lived.txt"), "utf8")).toBe("changed fixture\n");
      expect(readFileSync(join(changed, "tally.txt"), "utf8")).toBe("3 of 4\n");
      expect(readFileSync(join(trial, "mutation.json"), "utf8")).toBe(trialReport);
      expect(readFileSync(join(trial, "lived.txt"), "utf8")).toBe("trial fixture\n");
      expect(readFileSync(join(trial, "tally.txt"), "utf8")).toBe("1 of 2\n");

      writeMutationOutputs(changed, [], "0 of 0", undefined);
      expect(existsSync(join(changed, "mutation.json"))).toBe(false);
      expect(readFileSync(join(changed, "tally.txt"), "utf8")).toBe("0 of 0\n");
      expect(readFileSync(join(trial, "mutation.json"), "utf8")).toBe(trialReport);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("only source the coverage gate counts is mutated", () => {
    expect(inScope("src/bot.ts", scope)).toBe(true);
    expect(inScope("src/utils/amount.ts", scope)).toBe(true);
    for (const file of [
      "scripts/mutants.ts",
      "src/types/index.ts",
      "src/global.d.ts",
      "src/a.test.ts",
      "src/x/tests/helper.ts",
      "src/readme.md",
      "srcs/a.ts",
    ]) {
      expect(inScope(file, scope)).toBe(false);
    }
  });

  test("a diff's added and changed lines become ranges, deletions none", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -3 +3 @@ x",
      "@@ -10,0 +11,4 @@ y",
      "@@ -20,2 +24,0 @@ z",
      "diff --git a/src/gone.ts b/src/gone.ts",
      "--- a/src/gone.ts",
      "+++ /dev/null",
      "@@ -1,3 +0,0 @@",
      "--- a/src/b.ts",
      "+++ b/src/b.ts",
      "@@ -1,2 +1,2 @@",
    ].join("\n");
    expect(changedRanges(diff)).toEqual([
      { file: "src/a.ts", from: 3, to: 3 },
      { file: "src/a.ts", from: 11, to: 14 },
      { file: "src/b.ts", from: 1, to: 2 },
    ]);
  });

  test("reads the last source hunk after more than one MiB of Git output", () => {
    const repo = mkdtempSync(join(tmpdir(), "mutants-git-"));
    const git = (...args: string[]) => readGit(args, repo);
    const commit = (message: string) =>
      git(
        // The hooks of the machine do not apply to the fixture repository.
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-qm",
        message,
      );
    try {
      git("init", "-q");
      mkdirSync(join(repo, "src"));
      const source = join(repo, "src", "last.ts");
      writeFileSync(source, "export const value = 1;\n");
      git("add", ".");
      commit("baseline");

      writeFileSync(join(repo, "bulk-fixture.txt"), `${"test fixture\n".repeat(160_000)}é\n`);
      writeFileSync(source, "export const value = 2;\n");
      git("add", ".");
      commit("large diff");

      const diff = git("diff", "-U0", "--no-color", "HEAD^", "HEAD");
      expect(Buffer.byteLength(diff, "utf8")).toBeGreaterThan(1_048_576);
      expect(diff).toContain("+é\n");
      expect(changedRanges(diff).filter(({ file }) => inScope(file, scope))).toEqual([
        { file: "src/last.ts", from: 1, to: 1 },
      ]);
      expect(() => git("rev-parse", "--verify", "missing-fixture-ref")).toThrow("fatal:");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("parts cover every line once, as equal as whole lines allow", () => {
    const files = [
      { file: "src/a.ts", lines: 5 },
      { file: "src/b.ts", lines: 1 },
      { file: "src/c.ts", lines: 4 },
    ];
    for (const n of [1, 3, 4, 10, 12]) {
      const lines = Array.from({ length: n }, (_, k) =>
        partRanges(files, k, n).flatMap(({ file, from, to }) =>
          Array.from({ length: to - from + 1 }, (_, i) => `${file}:${from + i}`),
        ),
      );
      expect(lines.flat()).toEqual([
        ...Array.from({ length: 5 }, (_, i) => `src/a.ts:${i + 1}`),
        "src/b.ts:1",
        ...Array.from({ length: 4 }, (_, i) => `src/c.ts:${i + 1}`),
      ]);
      const sizes = lines.map((part) => part.length);
      expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
    }
    expect(partRanges(files, 1, 3)).toEqual([
      { file: "src/a.ts", from: 4, to: 5 },
      { file: "src/b.ts", from: 1, to: 1 },
    ]);
    for (const k of [-1, 4, 1.5]) {
      expect(() => partRanges(files, k, 4)).toThrow();
    }
  });

  test("what no test caught is listed by file and line", () => {
    const mutant = (
      status: string,
      line: number,
      mutatorName = "EqualityOperator",
      replacement?: string,
    ) => ({
      status,
      mutatorName,
      replacement,
      location: { start: { line, column: 7 }, end: { line, column: 9 } },
    });
    const { rows, total } = lived({
      files: {
        "src/b.ts": {
          mutants: [mutant("Survived", 9, "BooleanLiteral", "false"), mutant("Killed", 1)],
        },
        "src/a.ts": {
          mutants: [
            mutant("NoCoverage", 12),
            mutant("Timeout", 2, "UpdateOperator"),
            mutant("CompileError", 3),
            mutant("Ignored", 4),
          ],
        },
      },
    });
    expect(total).toBe(4);
    expect(rows).toEqual([
      "src/a.ts:2:7-2:9  timeout: UpdateOperator",
      "src/a.ts:12:7-12:9  no coverage: EqualityOperator",
      'src/b.ts:9:7-9:9  survived: BooleanLiteral → "false"',
    ]);
  });
});

test("crossing nodes are instrumented whole and owned only by their start lines", () => {
  const content = "export function f() {\n  if (true) {\n    return 1;\n  }\n}\n";
  const ranges = [{ file: "src/a.ts", from: 2, to: 2 }];
  expect(instrumentRanges(ranges, () => content)).toEqual([{ file: "src/a.ts", from: 2, to: 4 }]);
  const make = (line: number, column: number, end = column + 1) => ({
    status: "Survived",
    mutatorName: "BooleanLiteral",
    replacement: "false",
    location: { start: { line, column }, end: { line, column: end } },
  });
  const report = {
    files: { "src/a.ts": { mutants: [make(2, 7, 14), make(2, 7, 21), make(3, 7)] } },
  };
  const { rows, total } = lived(report, ranges);
  expect(total).toBe(2);
  expect(new Set(rows).size).toBe(2);
  expect(lived(report, [{ file: "src/a.ts", from: 3, to: 4 }]).rows).toHaveLength(1);
});
