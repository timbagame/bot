#!/usr/bin/env python3
"""Compare two normalized transcripts step by step.
For each step: identical / same calls in another order / different (unified diff).
Usage: diff_runs.py <left-run-dir> <right-run-dir> [label-left label-right]
"""
import difflib, re, subprocess, sys
from pathlib import Path

HERE = Path(__file__).parent


def transcript(run):
    out = subprocess.run([sys.executable, str(HERE / "normalize.py"), f"{run}/out"], capture_output=True, text=True, check=True).stdout
    Path(f"{run}/transcript.txt").write_text(out)
    return out


def steps(text):
    blocks, cur, name = {}, [], None
    for line in text.splitlines():
        m = re.match(r"=== step (\d+): (.*)|=== done", line)
        if m:
            if name is not None:
                blocks[name] = cur
            name = (int(m.group(1)), m.group(2)) if m.group(1) else (10**9, "done")
            cur = []
        elif name is not None:
            cur.append(line)
    if name is not None:
        blocks[name] = cur
    return blocks


def calls(block):
    """Split a step block into call units (a header line plus its indented details)."""
    units, cur = [], []
    for line in block:
        if line.startswith("  ") and not line.startswith("    "):
            if cur:
                units.append("\n".join(cur))
            cur = [line]
        else:
            cur.append(line)
    if cur:
        units.append("\n".join(cur))
    return units


left, right = sys.argv[1], sys.argv[2]
ll, rl = (sys.argv[3], sys.argv[4]) if len(sys.argv) > 4 else (left, right)
a, b = steps(transcript(left)), steps(transcript(right))
same = order = diff = 0
for key in sorted(set(a) | set(b)):
    x, y = a.get(key, ["<missing step>"]), b.get(key, ["<missing step>"])
    if x == y:
        same += 1
        continue
    if sorted(calls(x)) == sorted(calls(y)):
        order += 1
        print(f"### step {key[0]} ({key[1]}): same calls, different order")
        continue
    diff += 1
    print(f"### step {key[0]} ({key[1]}): DIFFERENT")
    for line in difflib.unified_diff(x, y, ll, rl, n=2, lineterm=""):
        print(line)
print(f"\nSUMMARY identical={same} order-only={order} different={diff}")
