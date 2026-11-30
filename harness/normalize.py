#!/usr/bin/env python3
"""Turn a run's telegram.jsonl into a per-step, masked transcript for diffing.

Masked noise (decided from two runs of the same side):
  - update ids, callback query ids, Telegram dates (wall clock)
  - message ids are renumbered per run in order of first appearance (M1, M2, ...)
  - ISO timestamps and unix times in text
Usage: normalize.py <run-dir> > transcript.txt
"""
import json, re, sys

run = sys.argv[1]
mid_map: dict[tuple, str] = {}
per_chat: dict = {}


def mid(v, chat=None):
    try:
        n = int(v)
    except Exception:
        return v
    if n >= 100000:  # user message ids are fixed by the script
        return f"U{n - 100000}"
    # Numbered per chat: a different number of messages in one chat must not shift the others.
    key = (chat, n)
    if key not in mid_map:
        per_chat[chat] = per_chat.get(chat, 0) + 1
        mid_map[key] = f"M{per_chat[chat]}"
    return mid_map[key]


TS = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z")
UNIX = re.compile(r"\b1[789]\d{8}\b")


UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
SWAPTOK = re.compile(r"(swap_(?:from|to|amount|confirm)_)([0-9a-z]{9,13})(?=_|\b|$)")
ATTACH = re.compile(r"attach://[a-z0-9]{16}")


def clean_text(s):
    if not isinstance(s, str):
        return s
    s = UUID.sub("<UUID>", s)
    s = SWAPTOK.sub(lambda m: m.group(1) + "<TOK>", s)
    s = ATTACH.sub("attach://<file>", s)
    s = TS.sub("<ISO>", s)
    s = UNIX.sub("<UNIX>", s)
    s = re.sub(r"\b\d+(s|m|h|d) ago\b", "<AGE> ago", s)
    return s


def keyboard(rm):
    if not rm:
        return None
    if isinstance(rm, str):
        rm = json.loads(rm)
    if "inline_keyboard" in rm:
        rows = []
        for row in rm["inline_keyboard"]:
            rows.append(" | ".join(
                f"[{b.get('text')}" + (f" ->{b['callback_data']}" if 'callback_data' in b else f" url={b.get('url')}" if 'url' in b else "") + "]"
                for b in row))
        return rows
    return [json.dumps(rm, sort_keys=True)]


SKIP_KEYS = {"chat_id", "message_id", "text", "caption", "reply_markup", "reply_to_message_id", "reply_parameters", "date"}


def render_call(e):
    p = e["payload"]
    m = e["method"]
    out = [f"  {m} chat={p.get('chat_id')}" + (f" msg={mid(p['message_id'], p.get('chat_id'))}" if "message_id" in p else "")]
    rp = p.get("reply_parameters") or {}
    rt = p.get("reply_to_message_id") or rp.get("message_id")
    if rt:
        out[0] += f" reply_to={mid(rt, p.get('chat_id'))}"
    extra = {k: v for k, v in p.items() if k not in SKIP_KEYS}
    if m == "answerCallbackQuery":
        extra.pop("callback_query_id", None)
    if m == "setMyCommands":
        extra["commands"] = [c["command"] for c in p.get("commands", [])]
    for k in ("video", "photo", "animation", "document"):
        if k in extra and isinstance(extra[k], dict):
            extra[k] = f"<file {extra[k].get('size')}b {extra[k].get('sha256')}>"
    for k in list(extra):
        if re.fullmatch(r"[a-z0-9]{16}", k) and isinstance(extra[k], dict) and extra[k].get("file"):
            extra["<attached>"] = f"<file {extra[k].get('size')}b {extra[k].get('sha256')}>"
            del extra[k]
    if extra:
        out.append("    " + clean_text(json.dumps(extra, sort_keys=True, ensure_ascii=False)))
    media = p.get("media")
    if isinstance(media, dict):
        extra["media"] = {k: v for k, v in media.items() if k != "caption"}
        if isinstance(extra["media"].get("media"), str) and extra["media"]["media"].startswith("attach://"):
            extra["media"]["media"] = "attach://<file>"
        for k in list(extra):
            if isinstance(extra[k], dict) and extra[k].get("file"):
                extra[k] = f"<file {extra[k].get('size')}b {extra[k].get('sha256')}>"
                extra["<attached>"] = extra.pop(k)
        if "caption" in media:
            for line in clean_text(str(media["caption"])).split("\n"):
                out.append(f"    | {line}")
    for k in ("text", "caption"):
        if k in p:
            for line in clean_text(str(p[k])).split("\n"):
                out.append(f"    | {line}")
    kb = keyboard(p.get("reply_markup"))
    if kb:
        for row in kb:
            out.append(f"    # {clean_text(row)}")
    return out


lines = []
for raw in open(f"{run}/telegram.jsonl"):
    e = json.loads(raw)
    d = e["dir"]
    if d == "step":
        lines.append(f"=== step {e['step']}: {e['name']}")
    elif d in ("step-skip", "step-error"):
        lines.append(f"  !! {d}: {e.get('reason') or e.get('error')}")
    elif d == "deliver":
        for u in e["updates"]:
            if "message" in u:
                msg = u["message"]
                if "reply_to_message" in msg:
                    lines.append(f"  > user {msg['from']['id']} replies to {mid(msg['reply_to_message']['message_id'], msg['chat']['id'])}: {msg.get('text')!r}")
                else:
                    lines.append(f"  > user {msg['from']['id']} in {msg['chat']['id']}: {msg.get('text')!r}")
            elif "callback_query" in u:
                cq = u["callback_query"]
                lines.append(f"  > user {cq['from']['id']} presses on {mid(cq['message']['message_id'], cq['message']['chat']['id'])}: {clean_text(cq.get('data'))!r}")
    elif d == "call":
        lines.extend(render_call(e))
    elif d == "done":
        lines.append("=== done")
print("\n".join(lines))
