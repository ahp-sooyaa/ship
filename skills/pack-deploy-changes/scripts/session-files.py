#!/usr/bin/env python3
"""List files the agent changed in the current Claude Code session.

Reads the session transcript (~/.claude/projects/*/<session-id>.jsonl) and
collects file_path from successful Edit / Write / MultiEdit / NotebookEdit
tool calls. Prints repo-relative paths, one per line, for paths inside the
current git repo. Shared by pack-deploy-changes, deploy-site and pack-and-deploy.

Usage:
  session-files.py [--mode last|since-ship|session] [--session-id ID]
                   [--transcript FILE] [--include-missing] [-v]

Modes:
  last        files from the most recent turn (user prompt -> reply) that changed files (default)
  since-ship  files changed since the last /pack-deploy-changes, /deploy-site or
              /pack-and-deploy in this session (whole session if none yet)
  session     every file changed in this session

Notes:
  - Edits made through Bash (sed, heredocs, scripts) are NOT in the transcript as
    file edits; the agent must add those paths itself.
  - Subagent edits live in separate transcripts and are not included.
"""
import argparse
import glob
import json
import os
import subprocess
import sys

EDIT_TOOLS = {"Edit", "Write", "MultiEdit", "NotebookEdit"}
SHIP_SKILLS = ("pack-deploy-changes", "deploy-site", "pack-and-deploy")


def die(msg, code=1):
    print("error: " + msg, file=sys.stderr)
    sys.exit(code)


def find_transcript(session_id):
    hits = glob.glob(os.path.expanduser("~/.claude/projects/*/%s.jsonl" % session_id))
    if not hits:
        die("no transcript found for session %s" % session_id)
    return max(hits, key=os.path.getmtime)


def is_human_prompt(d):
    if d.get("type") != "user" or d.get("isMeta") or d.get("isSidechain"):
        return False
    c = (d.get("message") or {}).get("content")
    if isinstance(c, str):
        return True
    if isinstance(c, list):
        return not any(isinstance(x, dict) and x.get("type") == "tool_result" for x in c)
    return False


def prompt_text(d):
    c = d["message"]["content"]
    if isinstance(c, str):
        return c
    return " ".join(x.get("text", "") for x in c if isinstance(x, dict))


def is_ship_command(text):
    return any("<command-name>/%s</command-name>" % s in text for s in SHIP_SKILLS)


def main():
    ap = argparse.ArgumentParser(add_help=True)
    ap.add_argument("--mode", default="last", choices=["last", "since-ship", "session"])
    ap.add_argument("--session-id", default=os.environ.get("CLAUDE_CODE_SESSION_ID", ""))
    ap.add_argument("--transcript", default=os.environ.get("SESSION_TRANSCRIPT") or None,
                    help="transcript file (or env SESSION_TRANSCRIPT); default: this session")
    ap.add_argument("--include-missing", action="store_true",
                    help="also print paths that no longer exist on disk")
    ap.add_argument("-v", "--verbose", action="store_true")
    a = ap.parse_args()

    path = a.transcript
    if not path:
        if not a.session_id:
            die("no session id (CLAUDE_CODE_SESSION_ID unset); pass --session-id or --transcript")
        path = find_transcript(a.session_id)

    try:
        repo = subprocess.check_output(["git", "rev-parse", "--show-toplevel"],
                                       stderr=subprocess.DEVNULL, text=True).strip()
    except subprocess.CalledProcessError:
        die("not inside a git repository")
    repo = os.path.realpath(repo)

    # turns: list of [prompt_text, [(tool_use_id, file_path)]]
    turns = [["", []]]
    failed = set()
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            try:
                d = json.loads(line)
            except ValueError:
                continue
            if d.get("isSidechain"):
                continue
            if is_human_prompt(d):
                turns.append([prompt_text(d), []])
                continue
            c = (d.get("message") or {}).get("content")
            if not isinstance(c, list):
                continue
            for x in c:
                if not isinstance(x, dict):
                    continue
                if x.get("type") == "tool_use" and x.get("name") in EDIT_TOOLS:
                    inp = x.get("input") or {}
                    fp = inp.get("file_path") or inp.get("notebook_path")
                    if fp:
                        turns[-1][1].append((x.get("id"), fp))
                elif x.get("type") == "tool_result" and x.get("is_error"):
                    failed.add(x.get("tool_use_id"))

    def edits(ts):
        return [fp for t in ts for (tid, fp) in t[1] if tid not in failed]

    if a.mode == "session":
        chosen = turns
    elif a.mode == "since-ship":
        start = 0
        # the current prompt (last turn) is usually the ship command itself; look before it
        for i in range(len(turns) - 2, -1, -1):
            if is_ship_command(turns[i][0]):
                start = i
                break
        chosen = turns[start:]
    else:  # last
        chosen = []
        for t in reversed(turns):
            if edits([t]):
                chosen = [t]
                break

    seen, out = set(), []
    for fp in edits(chosen):
        real = os.path.realpath(fp)
        if not (real == repo or real.startswith(repo + os.sep)):
            if a.verbose:
                print("outside repo: " + fp, file=sys.stderr)
            continue
        rel = os.path.relpath(real, repo)
        if rel in seen:
            continue
        seen.add(rel)
        if not os.path.exists(real) and not a.include_missing:
            if a.verbose:
                print("missing now: " + rel, file=sys.stderr)
            continue
        out.append(rel)

    if a.verbose:
        print("transcript: %s (mode %s, %d file(s))" % (path, a.mode, len(out)), file=sys.stderr)
    for rel in out:
        print(rel)


if __name__ == "__main__":
    main()
