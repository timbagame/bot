import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "mutants-comment-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// A fake gh: logs each call without its body, keeps the last body, and lists comment 7 as ours
// when OLD=1 or after a new comment. The calls whose numbers are in FAIL do their work and lose
// their answer. The fake sleep ends at once.
const gh = join(dir, "gh");
writeFileSync(
  gh,
  [
    "#!/usr/bin/env bash",
    'all="$*"',
    'echo "${all%% -f *}" >> "$LOG"',
    '[[ $all == *" -f body="* ]] && echo "${all#* -f body=}" > "$LOG.body"',
    'if [[ " $FAIL " == *" $(wc -l < "$LOG") "* ]]; then',
    '  echo \'{"message":"Server Error"}\'; result=1',
    'elif [[ $* == *--paginate* && ($OLD == 1 || -e "$LOG.new") ]]; then echo 7; fi',
    '[[ $* == "api repos/o/r/issues/5/comments -f"* ]] && touch "$LOG.new"',
    'exit "${result:-0}"',
  ].join("\n"),
);
writeFileSync(join(dir, "sleep"), "#!/usr/bin/env bash\n");
for (const program of ["gh", "sleep"]) chmodSync(join(dir, program), 0o755);

let body = "";

interface Trouble {
  fail: string;
  status?: number;
}

function comment(
  lived: string,
  old: boolean,
  fork = false,
  language?: string,
  { fail, status = 0 }: Trouble = { fail: "" },
): string[] {
  const results = mkdtempSync(join(dir, "results-"));
  const log = join(results, "log");
  writeFileSync(log, "");
  writeFileSync(join(results, "lived.txt"), lived);
  writeFileSync(join(results, "tally.txt"), "1 of 2\n");
  const script = join(import.meta.dir, "mutants-comment.sh");
  const run = spawnSync("bash", [script, results, ...(language ? [language] : [])], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${dir}:${process.env["PATH"]}`,
      LOG: log,
      OLD: old ? "1" : "0",
      FAIL: fail,
      FORK: String(fork),
      GITHUB_REPOSITORY: "o/r",
      PR: "5",
      RUN: "https://run",
    },
  });
  expect(run.stderr).toBe("");
  expect(run.status).toBe(status);
  body = existsSync(`${log}.body`) ? readFileSync(`${log}.body`, "utf8") : "";
  return readFileSync(log, "utf8").split("\n").filter(Boolean);
}

describe("mutants comment", () => {
  const list = "api --paginate repos/o/r/issues/5/comments --jq";
  test("what lived is posted once, then edited in place", () => {
    const first = comment("src/a.ts:3  survived: X\n", false);
    expect(first[0]).toStartWith(list);
    expect(first.slice(1)).toEqual(["api repos/o/r/issues/5/comments"]);
    expect(body).toStartWith("<!-- mutants -->\n**Mutation testing:** 1 of 2 changes caught");
    expect(body).toContain("\nsrc/a.ts:3  survived: X\n");
    expect(body).toContain("[Full report](https://run)");
    expect(comment("src/a.ts:3  survived: X\n", true).slice(1)).toEqual([
      "api -X PATCH repos/o/r/issues/comments/7",
    ]);
  });

  test("the comment goes once every change is caught", () => {
    expect(comment("", true).slice(1)).toEqual(["api -X DELETE repos/o/r/issues/comments/7"]);
    expect(comment("", false).slice(1)).toEqual([]);
  });

  test("Rust has a comment of its own", () => {
    const calls = comment("src/a.rs:3: replace x\n", false, false, "Rust");
    expect(calls[0]).toContain('startswith("<!-- mutants Rust -->")');
    expect(body).toStartWith("<!-- mutants Rust -->\n**Mutation testing of Rust:** 1 of 2 changes");
  });

  test("trouble at GitHub starts the search for our comment again", () => {
    const calls = (old: boolean, trouble: Trouble, lived = "src/a.ts:3  survived: X\n") =>
      comment(lived, old, false, undefined, trouble).map((call) => call.split(" --jq")[0]);
    const search = "api --paginate repos/o/r/issues/5/comments";
    const create = "api repos/o/r/issues/5/comments";
    const change = "api -X PATCH repos/o/r/issues/comments/7";
    const remove = "api -X DELETE repos/o/r/issues/comments/7";
    expect(calls(false, { fail: "1" })).toEqual([search, search, create]);
    expect(calls(true, { fail: "1" })).toEqual([search, search, change]);
    // The new comment is there, and only its answer was lost.
    expect(calls(false, { fail: "2" })).toEqual([search, create, search, change]);
    expect(calls(true, { fail: "2 4" }, "")).toEqual([
      search,
      remove,
      search,
      remove,
      search,
      remove,
    ]);
    expect(calls(true, { fail: "1 2 3", status: 1 })).toEqual([search, search, search]);
  });

  test("a fork's run only summarizes", () => {
    expect(comment("src/a.ts:3  survived: X\n", false, true)).toEqual([]);
  });
});

test("long comments fit GitHub and keep whole rows and balanced fences", () => {
  comment('src/f.ts:12:3  survived: Literal → "á"\n'.repeat(3000), false);
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(60000);
  expect(body).toContain("Report trimmed. [Full report artifact](https://run#artifacts)");
  expect(body.match(/^```/gm)?.length).toBe(2);
  expect(body).not.toContain("�");
});
