"""Runs scripts/mutants-comment.sh with a fake `gh` that can lose its answers."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("mutants-comment.sh")
# Logs each call without its body, keeps the last body, and lists comment 7 as ours when OLD=1 or
# after a new comment. The calls whose numbers are in FAIL do their work and lose their answer.
GH = r"""#!/usr/bin/env bash
all="$*"
echo "${all%% -f *}" >> "$LOG"
[[ $all == *" -f body="* ]] && echo "${all#* -f body=}" > "$LOG.body"
if [[ " $FAIL " == *" $(wc -l < "$LOG") "* ]]; then
  echo '{"message":"Server Error"}'; result=1
elif [[ $* == *--paginate* && ($OLD == 1 || -e "$LOG.new") ]]; then echo 7; fi
[[ $* == "api repos/o/r/issues/5/comments -f"* ]] && touch "$LOG.new"
exit "${result:-0}"
"""
SEARCH = "api --paginate repos/o/r/issues/5/comments"
CREATE = "api repos/o/r/issues/5/comments"
CHANGE = "api -X PATCH repos/o/r/issues/comments/7"
REMOVE = "api -X DELETE repos/o/r/issues/comments/7"
LIVED = "crates/a/src/a.rs:3:1: replace a with b\n"


class MutantsCommentTest(unittest.TestCase):
    def comment(self, lived, old=False, fork=False, fail="", status=0):
        """Returns the calls of `gh`, and leaves the comment in `self.body`."""
        with tempfile.TemporaryDirectory() as name:
            work = Path(name)
            # The fake `sleep` ends at once.
            for program, text in (("gh", GH), ("sleep", "#!/usr/bin/env bash\n")):
                (work / program).write_text(text)
                (work / program).chmod(0o755)
            log = work / "log"
            log.touch()
            (work / "lived.txt").write_text(lived)
            (work / "tally.txt").write_text("1 of 2\n")
            env = {
                **os.environ, "PATH": f"{work}:{os.environ['PATH']}", "LOG": str(log), "OLD": str(int(old)),
                "FAIL": fail, "FORK": str(fork).lower(), "GITHUB_REPOSITORY": "o/r", "PR": "5", "RUN": "https://run",
            }
            run = subprocess.run(["bash", SCRIPT, work], env=env, capture_output=True, text=True)
            self.assertEqual((run.stderr, run.returncode), ("", status))
            body = work / "log.body"
            self.body = body.read_text() if body.exists() else ""
            return [call.split(" --jq")[0] for call in log.read_text().splitlines()]

    def test_what_lived_is_posted_once_then_edited(self):
        self.assertEqual(self.comment(LIVED), [SEARCH, CREATE])
        self.assertTrue(self.body.startswith("<!-- mutants -->\n**Mutation testing:** 1 of 2 changes caught"))
        self.assertIn("\n" + LIVED, self.body)
        self.assertIn("[Full report](https://run)", self.body)
        self.assertEqual(self.comment(LIVED, old=True), [SEARCH, CHANGE])

    def test_the_comment_goes_once_every_change_is_caught(self):
        self.assertEqual(self.comment("", old=True), [SEARCH, REMOVE])
        self.assertEqual(self.comment(""), [SEARCH])

    def test_trouble_at_github_starts_the_search_again(self):
        self.assertEqual(self.comment(LIVED, fail="1"), [SEARCH, SEARCH, CREATE])
        self.assertEqual(self.comment(LIVED, old=True, fail="1"), [SEARCH, SEARCH, CHANGE])
        # The new comment is there, and only its answer was lost.
        self.assertEqual(self.comment(LIVED, fail="2"), [SEARCH, CREATE, SEARCH, CHANGE])
        self.assertEqual(self.comment("", old=True, fail="2 4"), [SEARCH, REMOVE] * 3)
        self.assertEqual(self.comment(LIVED, old=True, fail="1 2 3", status=1), [SEARCH] * 3)

    def test_a_run_of_a_fork_only_summarizes(self):
        self.assertEqual(self.comment(LIVED, fork=True), [])

    def test_long_comments_fit_github(self):
        self.comment('a.rs:12:3: replace "x" with "á"\n' * 3000)
        self.assertLessEqual(len(self.body.encode()), 60_000)
        self.assertIn("Report trimmed. [Full report artifact](https://run#artifacts)", self.body)
        self.assertEqual(sum(line.startswith("```") for line in self.body.splitlines()), 2)
        self.assertNotIn("�", self.body)


if __name__ == "__main__":
    unittest.main()
