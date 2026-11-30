#!/usr/bin/env python3
"""Whole-run multiset of RPC and HTTP calls (step attribution of timer calls is noise).
Usage: rpc_totals.py <left-out> <right-out>"""
import collections, json, sys
sys.path.insert(0, __file__.rsplit('/', 1)[0])
def load(d):
    c = collections.Counter()
    for raw in open(f"{d}/rpc.jsonl"):
        e = json.loads(raw)
        if e.get("method") == "ping": continue
        p = json.dumps(e.get("params"), sort_keys=True)
        if e.get("method") in ("getFeeForMessage", "simulateTransaction", "sendTransaction"): p = "<msg>"
        c[f"rpc {'ws ' if e.get('ws') else ''}{e.get('method')} {p[:160]}"] += 1
    for raw in open(f"{d}/http.jsonl"):
        e = json.loads(raw)
        c[f"http {e['host']} {e['method']} {e['path'][:120]}"] += 1
    return c
a, b = load(sys.argv[1]), load(sys.argv[2])
print("left total", sum(a.values()), "right total", sum(b.values()))
for k in sorted(set(a) | set(b)):
    if a[k] != b[k]: print(f"{a[k]:5d} {b[k]:5d}  {k}")
