#!/usr/bin/env python3
"""Summarize rpc.jsonl and http.jsonl per step as sorted multisets (call order inside
a step depends on timers, so only the set of calls per step is compared).
Background calls from timers (step attribution is by wall clock) are reported apart.
Usage: normalize_rpc.py <run-dir>
"""
import collections, json, re, sys

run = sys.argv[1]
HEX_SIG = re.compile(r"[1-9A-HJ-NP-Za-km-z]{80,90}")


def key(e):
    params = json.dumps(e.get("params"), sort_keys=True)
    params = HEX_SIG.sub("<SIG>", params)
    # serialized messages (getFeeForMessage) embed the fresh blockhash: keep only length
    if e.get("method") in ("getFeeForMessage", "simulateTransaction", "sendTransaction"):
        params = f"<{len(params)} chars>"
    return f"{'ws ' if e.get('ws') else ''}{e.get('method')} {params}" + (" ERROR" if e.get("error") else "")


per_step = collections.defaultdict(collections.Counter)
tx = []
for raw in open(f"{run}/rpc.jsonl"):
    e = json.loads(raw)
    per_step[e["step"]][key(e)] += 1
    if e.get("tx"):
        tx.append(e["step"])
http = collections.defaultdict(collections.Counter)
for raw in open(f"{run}/http.jsonl"):
    e = json.loads(raw)
    http[e["step"]][f"{e['host']} {e['method']} {e['path']} {e.get('body','')[:200]}"] += 1

for step in sorted(set(per_step) | set(http)):
    print(f"=== step {step}")
    for k, n in sorted(per_step[step].items()):
        print(f"  rpc x{n} {k}")
    for k, n in sorted(http[step].items()):
        print(f"  http x{n} {k}")
print(f"=== sendTransaction attempts at steps: {tx}")
