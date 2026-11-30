#!/usr/bin/env python3
"""Compare two real-chain runs step by step.

Usage: python3 compare.py <runs/left> <runs/right> [--markdown]

Replies are compared after signatures, base58 hashes, times and amounts of
elapsed time are masked. Send counts, landed statuses and every balance must
match exactly. Prints the differences, or a Markdown table with --markdown.
"""
import json
import re
import sys

B58 = re.compile(r"\b[1-9A-HJ-NP-Za-km-z]{80,90}\b")  # signatures
HASH = re.compile(r"\b[1-9A-HJ-NP-Za-km-z]{32,44}\b")  # blockhashes and addresses
TIME = re.compile(r"\b\d{1,2}:\d{2}(:\d{2})?\b|\b\d{4}-\d{2}-\d{2}T[\d:.]+Z\b")
AGO = re.compile(r"\b\d+\s?(ms|s|sec|seconds?|m|min|minutes?) ago\b")


def load(run):
    rows = []
    with open(f"{run}/out/steps.jsonl") as f:
        for line in f:
            if line.strip():
                rows.append(json.loads(line))
    return rows


def norm(text, addresses):
    text = B58.sub("<sig>", text)
    for name, addr in addresses.items():
        text = text.replace(addr, f"<{name}>")
        text = text.replace(f"{addr[:4]}...{addr[-4:]}", f"<{name}>")
    text = HASH.sub(lambda m: m.group(0) if m.group(0).startswith("<") else "<hash>", text)
    text = TIME.sub("<time>", text)
    return AGO.sub("<ago>", text)


def addresses(run):
    state = json.load(open(f"{run}/out/state.json"))
    out = dict(state["wallets"])
    out.update({m["ticker"]: a for a, m in state["mints"].items()})
    return out


def landed_view(row):
    return [(x["status"], json.dumps(x["err"], sort_keys=True)) for x in row.get("landed", [])]


def sends_view(row):
    return [(s["mode"], s.get("clientGaveUp")) for s in row.get("sends", [])]


def compare(left, right):
    la, ra = addresses(left), addresses(right)
    lrows, rrows = load(left), load(right)
    diffs = []
    if len(lrows) != len(rrows):
        diffs.append(f"step count differs: {len(lrows)} vs {len(rrows)}")
    for i, (l, r) in enumerate(zip(lrows, rrows)):
        if l.get("name") != r.get("name"):
            diffs.append(f"[{i}] step name differs: {l.get('name')} vs {r.get('name')}")
            continue
        lr = [norm(t, la) for t in l.get("replies", [])]
        rr = [norm(t, ra) for t in r.get("replies", [])]
        if lr != rr:
            diffs.append(f"[{i}] {l['name']}: replies differ\n  main: {lr}\n  head: {rr}")
        for key, view in (("sendTransaction", lambda x: x.get("sendTransaction")), ("sends", sends_view), ("landed", landed_view), ("balances", lambda x: x.get("balances"))):
            if view(l) != view(r):
                diffs.append(f"[{i}] {l['name']}: {key} differs\n  main: {view(l)}\n  head: {view(r)}")
    return lrows, rrows, diffs


def fmt_bal(b):
    parts = []
    for who, v in b.items():
        toks = ", ".join(f"{k} {a}" for k, a in sorted(v["tokens"].items()))
        parts.append(f"{who} {v['lamports']}" + (f" ({toks})" if toks else ""))
    return "; ".join(parts)


def short(replies, addrs):
    """The replies of one step as one table cell: no HTML, each reply cut to 110 characters."""
    if not replies:
        return "(no reply)"
    parts = []
    for t in replies:
        t = norm(re.sub(r"<[^>]+>", "", t), addrs)
        t = re.sub(r"^(sendMessage|sendVideo|editMessageText|editMessageCaption|editMessageMedia): ", "", t)
        t = re.sub(r"\s+", " ", t.replace(" | ", " ")).strip()
        parts.append(t if len(t) <= 110 else t[:107] + "...")
    return " / ".join(parts).replace("|", "\\|")


def markdown(lrows, rrows, la, ra):
    out = ["| # | Step | main | head | sendTransaction (main/head) | Landed (main/head) | Balances after the step (lamports; token raw units), main = head |", "|---|---|---|---|---|---|---|"]
    for i, (l, r) in enumerate(zip(lrows, rrows)):
        if "replies" not in l:
            continue
        same = l.get("balances") == r.get("balances")
        bal = fmt_bal(l["balances"]) if same else f"DIFFERS. main: {fmt_bal(l['balances'])}. head: {fmt_bal(r['balances'])}"
        def landed(x):
            # One entry per signature: a rebroadcast repeats one.
            seen = {s["signature"]: s["status"] + (f" with {json.dumps(s['err'])}" if s.get("err") else "") for s in x.get("landed", [])}
            return ", ".join(seen.values()) or "none"
        left_text, right_text = short(l["replies"], la), short(r["replies"], ra)
        name = norm(l["name"], la).replace("|", "/")
        out.append(f"| {i} | {name} | {left_text} | {'same' if right_text == left_text else right_text} | {l['sendTransaction']}/{r['sendTransaction']} | {landed(l)} / {landed(r)} | {bal} |")
    return "\n".join(out)


if __name__ == "__main__":
    left, right = sys.argv[1], sys.argv[2]
    lrows, rrows, diffs = compare(left, right)
    if "--markdown" in sys.argv:
        print(markdown(lrows, rrows, addresses(left), addresses(right)))
    else:
        print("\n".join(diffs) if diffs else "no differences")
