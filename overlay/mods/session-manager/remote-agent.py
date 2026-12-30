#!/usr/bin/env python3
"""Zero-dependency Python 3.9+ remote session manager worker for Herdr Desktop.
Supports:
  python3 remote-agent.py index <machineName> [limit]
  python3 remote-agent.py detail <jsonArray>
  python3 remote-agent.py op <action> <jsonPayload>
"""
import calendar
import contextlib
import datetime
import glob
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
import urllib.parse

HEAD_BYTES = 98304
TAIL_BYTES = 98304

GENERIC_TITLES = {
    "", "~", "/", "terminal", "shell", "zsh", "bash", "fish", "sh",
    "agy", "antigravity", "antigravity cli", "claude", "claude code",
    "codex", "openai codex", "opencode", "pi", "gemini", "gemini cli", "cursor", "agent",
}
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)
OC_ID_RE = re.compile(r"^ses_[A-Za-z0-9_-]{6,}$")
BARE_SLASH_RE = re.compile(r"^/[A-Za-z0-9_.:-]+$")
SLASH_CTRL_RE = re.compile(
    r"^/(?:model|effort|plan|clear|compact|context|usage|stats|help|resume|exit|quit|status|cost|login|logout|config|vim|memory|mcp|hooks|agents|skills|init|review|bug|doctor|permissions|ide|terminal-setup|upgrade|fast|reload-skills|reload-plugins)(?:\s+\S+)?$",
    re.I,
)
PLACEHOLDER_RE = re.compile(r"^(?:new\s+session(?:\s*[-–—].*)?|new\s+chat|untitled(?:\s+session|\s+chat)?|未命名会话)$", re.I)
AUTOMATED_RE = re.compile(
    r"^(?:You\s+write\s+git\s+commit\s+messages\b|Generate\s+a\s+concise\s+title\b|You\s+are\s+an\s+independent\s+strict\b|Reply\s+with\s+(?:only|exactly)\b|Output\s+only\s*:|Use\s+Bash\s+to\s+run\s+exactly\b|Look\s+around:\s*find\s+what\s+is\s+waiting\s+on\s+your\s+owner\b)",
    re.I,
)
SCHEDULED_RE = re.compile(r"^(?:\[定时\]|\[(?:cron|sched|scheduled)\]|定时任务\s*[:：]|Scheduled\s+task\b)", re.I)
EPHEMERAL_DIR_RE = re.compile(
    r"^(?:/(?:private/)?tmp(?:/|$)|/(?:private/)?var/folders/[^/]+/[^/]+/T(?:/|$))|ablation-runs|/worktrees/|BLIND-\d+|magpie-agy-models-|better-paseo-title-helper|/\.orca/bots(?:/|$)|/\.herdr/bots(?:/|$)|/codex-[^/]*(?:audit|smoke)",
    re.I,
)
NON_INTERACTIVE_SRC_RE = re.compile(r"^(?:exec|acp|sdk|subagent|swarm|cron|bot|headless|batch)", re.I)


def get_home():
    return os.environ.get("HERDR_REMOTE_HOME") or os.path.expanduser("~")


def get_data_dir(home_dir):
    return os.path.join(home_dir, ".config", "herdr-session-manager")


def get_overrides_path(home_dir):
    return os.path.join(get_data_dir(home_dir), "overrides.json")


def is_raw_id(text):
    t = str(text or "").strip()
    return bool(t and (UUID_RE.match(t) or OC_ID_RE.match(t)))


def is_slash_ctrl(text):
    t = str(text or "").strip()
    return bool(t and (BARE_SLASH_RE.match(t) or SLASH_CTRL_RE.match(t)))


def is_automated(text):
    t = str(text or "").strip()
    return bool(t and AUTOMATED_RE.match(t))


def is_ephemeral_dir(d):
    s = str(d or "")
    return bool(s and EPHEMERAL_DIR_RE.search(s))


def is_scheduled_title(text):
    t = str(text or "").strip()
    return bool(t and SCHEDULED_RE.match(t))


def clean_title(raw, fallback=""):
    s = str(raw or "").strip()
    if not s:
        return str(fallback or "").strip()
    m = re.search(r"<USER_REQUEST>\s*([\s\S]*?)\s*</USER_REQUEST>", s, re.I)
    if m and m.group(1):
        s = m.group(1).strip()
    s = re.sub(r"<ADDITIONAL_METADATA>[\s\S]*$", "", s, flags=re.I).strip()
    s = re.sub(r"<environment_context>[\s\S]*?</environment_context>", " ", s, flags=re.I)
    s = re.sub(r"<local-command-[^>]*>[\s\S]*?</local-command-[^>]*>", " ", s, flags=re.I)
    s = re.sub(r"<command-(?:name|message|args)>[\s\S]*?</command-(?:name|message|args)>", " ", s, flags=re.I).strip()
    rm = re.search(r"##\s*My\s+request\s*:", s, re.I)
    if rm:
        s = re.sub(r"^##\s*My\s+request\s*:\s*", "", s[rm.start():], flags=re.I).strip()
    s = re.sub(r"\[\$[A-Za-z0-9_.-]+\]\([^)]*\)", " ", s)
    s = re.sub(r"^[\u2800-\u28ff\u25cc\u25cb\u25cf\u2713\u2714\u26a0\s]+", "", s)
    s = re.sub(r"^(?:π\s*-\s*|OC\s*\|\s*|✳\s*)", "", s)
    s = re.sub(r"\s+", " ", s).strip()
    low = s.lower()
    if (
        not s
        or low in GENERIC_TITLES
        or is_raw_id(s)
        or is_slash_ctrl(s)
        or PLACEHOLDER_RE.match(s)
        or re.match(r"^/(?:Users|home|tmp|var|opt|etc)/\S+$", s)
        or re.match(r"^<[a-z_-]+>", s, re.I)
    ):
        return str(fallback or "").strip()
    return (s[:71].rstrip() + "…") if len(s) > 72 else s


def to_iso(val):
    if isinstance(val, (int, float)) and val > 0:
        sec = val / 1000.0 if val > 1e12 else float(val)
        try:
            return datetime.datetime.fromtimestamp(sec, tz=datetime.timezone.utc).isoformat().replace("+00:00", "Z")
        except Exception:
            return ""
    s = str(val or "").strip()
    if not s or s.startswith("0001-01-01"):
        return ""
    return s


def decode_file_uri(uri):
    s = str(uri or "").strip()
    if s.startswith("file://"):
        try:
            return urllib.parse.unquote(s[7:])
        except Exception:
            return s[7:]
    return s


RECORD_LISTS = ("titles", "archived", "deleted", "pinned", "deletedMeta")


def read_records(path_str):
    """The names, pins, archive and trash, none when there is no file yet. Raises ValueError for a file that can't be used, with
    what to tell the person. See parseRecords in core.js."""
    try:
        with open(path_str, "r", encoding="utf-8") as f:
            text = f.read()
        if not text.strip():
            raise ValueError("文件是空的")
        ov = json.loads(text)
        if not isinstance(ov, dict) or not all(ov.get(k) is None or isinstance(ov[k], dict) for k in RECORD_LISTS):
            raise ValueError("内容的格式不对")
        return ov
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as e:
        raise ValueError("会话的置顶、改名、归档和回收站记录读不了，所以暂时看不到，也改不了。文件原样留在 %s（%s）。请修好它，或把它移到别处从头开始，然后刷新。" % (path_str, e))


def write_json_atomic(path_str, obj):
    os.makedirs(os.path.dirname(path_str), exist_ok=True)
    tmp = "%s.tmp.%d.%d" % (path_str, os.getpid(), int(time.time() * 1000) % 100000)
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
        f.write("\n")
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path_str)


@contextlib.contextmanager
def file_lock(path_str):
    """Nobody else changes the file meanwhile. See withFileLock in state-file.mjs."""
    os.makedirs(os.path.dirname(path_str), exist_ok=True)
    conn = sqlite3.connect(path_str + ".lock", timeout=5, isolation_level=None)
    try:
        try:
            conn.execute("BEGIN EXCLUSIVE")
        except sqlite3.OperationalError as e:
            sys.exit("另一个会话操作还没结束，请稍后再试（%s）" % e)
        yield
    finally:
        conn.close()


def read_bounded_text(fp):
    if not fp or not os.path.isfile(fp):
        return "", 0
    size = os.path.getsize(fp)
    if size <= 0:
        return "", 0
    if size <= HEAD_BYTES + TAIL_BYTES:
        with open(fp, "r", encoding="utf-8", errors="replace") as f:
            return f.read(), size
    with open(fp, "rb") as f:
        head = f.read(HEAD_BYTES).decode("utf-8", errors="replace")
        f.seek(max(0, size - TAIL_BYTES))
        tail = f.read(TAIL_BYTES).decode("utf-8", errors="replace")
    nl = tail.find("\n")
    if nl >= 0:
        tail = tail[nl + 1:]
    return head + "\n" + tail, size


def open_sqlite_ro(db_path):
    if not db_path or not os.path.isfile(db_path):
        return None
    try:
        return sqlite3.connect("file:" + urllib.parse.quote(db_path) + "?mode=ro", uri=True, timeout=3.0)
    except Exception:
        try:
            return sqlite3.connect(db_path, timeout=3.0)
        except Exception:
            return None


def read_agy_annotation(home_dir, sid):
    fp = os.path.join(home_dir, ".gemini", "antigravity-cli", "annotations", sid + ".pbtxt")
    if not os.path.isfile(fp):
        return ""
    try:
        with open(fp, "r", encoding="utf-8", errors="replace") as f:
            raw = f.read()
        m = re.search(r'\btitle\s*:\s*"((?:\\.|[^"\\])*)"', raw)
        if not m:
            return ""
        return re.sub(r'\\([\\"rn])', lambda x: {"n": "\n", "r": "\r"}.get(x.group(1), x.group(1)), m.group(1)).strip()
    except Exception:
        return ""


def scan_agy(home_dir, machine, limit):
    db_path = os.path.join(home_dir, ".gemini", "antigravity-cli", "conversation_summaries.db")
    conn = open_sqlite_ro(db_path)
    if not conn:
        return []
    out = []
    sub_ids = set()
    try:
        cur = conn.cursor()
        try:
            for row in cur.execute("SELECT conversation_id FROM conversation_parents WHERE parent_id IS NOT NULL AND parent_id != ''"):
                if row and row[0]:
                    sub_ids.add(str(row[0]))
        except Exception:
            pass
        try:
            rows = cur.execute(
                "SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth, source, agent_name, battle_id FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT ?",
                (limit,),
            ).fetchall()
        except Exception:
            rows = cur.execute(
                "SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth, '', '', '' FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT ?",
                (limit,),
            ).fetchall()
        for r in rows:
            sid = str(r[0] or "").strip()
            if not sid:
                continue
            src = str(r[8] or "").strip()
            ag_name = str(r[9] or "").strip()
            battle_id = str(r[10] or "").strip()
            is_sub = bool(
                sid in sub_ids
                or (r[6] and str(r[6]).strip())
                or (int(r[7] or 0) > 0)
                or ag_name
                or battle_id
                or (src and NON_INTERACTIVE_SRC_RE.match(src))
            )
            directory = home_dir
            try:
                uris = json.loads(str(r[5] or "[]"))
                if isinstance(uris, list) and uris:
                    directory = decode_file_uri(uris[0]) or home_dir
            except Exception:
                pass
            ann = read_agy_annotation(home_dir, sid)
            raw_title = ann or str(r[1] or "").strip()
            raw_prev = str(r[2] or "").strip()
            db_t = clean_title(raw_title, "")
            prev_t = clean_title(raw_prev, "")
            steps = int(r[3] or 0)
            display = db_t or prev_t or sid
            is_helper = is_automated(raw_title) or is_automated(raw_prev)
            is_sched = is_scheduled_title(raw_title or raw_prev)
            out.append({
                "id": sid,
                "machine": machine,
                "remote_home": home_dir,
                "agent": "antigravity",
                "title": display,
                "db_title": db_t or prev_t,
                "original_title": raw_title or raw_prev or sid,
                "preview": re.sub(r"\s+", " ", raw_prev or raw_title).strip()[:220],
                "source_path": os.path.join(home_dir, ".gemini", "antigravity-cli", "brain", sid, ".system_generated", "logs", "transcript.jsonl"),
                "directory": directory,
                "timestamp": to_iso(r[4]),
                "message_count": steps,
                "pinned": False,
                "hidden": False,
                "is_scheduled": is_sched,
                "is_subagent": False if is_sched else bool(is_sub or is_ephemeral_dir(directory) or is_helper),
                "is_empty": bool(not db_t and not prev_t and steps <= 0),
                "forked_from": None,
                "resume_command": ["agy", "--conversation", sid],
            })
    except Exception:
        pass
    finally:
        try:
            conn.close()
        except Exception:
            pass
    return out


def scan_codex(home_dir, machine, limit):
    db_path = os.path.join(home_dir, ".codex", "state_5.sqlite")
    conn = open_sqlite_ro(db_path)
    if not conn:
        return []
    idx_map = {}
    idx_path = os.path.join(home_dir, ".codex", "session_index.jsonl")
    if os.path.isfile(idx_path):
        try:
            with open(idx_path, "r", encoding="utf-8", errors="replace") as f:
                for line in f:
                    if not line.startswith("{"):
                        continue
                    try:
                        obj = json.loads(line)
                        tid = str(obj.get("id") or "").strip()
                        if tid:
                            nm = str(obj.get("thread_name") or "").strip()
                            if nm:
                                idx_map[tid] = nm
                            elif "thread_name" in obj:
                                idx_map.pop(tid, None)
                    except Exception:
                        pass
        except Exception:
            pass
    hist_map = {}
    hist_path = os.path.join(home_dir, ".codex", "history.jsonl")
    if os.path.isfile(hist_path):
        try:
            with open(hist_path, "r", encoding="utf-8", errors="replace") as f:
                for line in f:
                    if not line.startswith("{"):
                        continue
                    try:
                        obj = json.loads(line)
                        sid = str(obj.get("session_id") or "").strip()
                        txt = str(obj.get("text") or "").strip()
                        if sid and txt and sid not in hist_map and not is_slash_ctrl(txt):
                            hist_map[sid] = txt
                    except Exception:
                        pass
        except Exception:
            pass
    out = []
    sub_ids = set()
    try:
        cur = conn.cursor()
        try:
            for row in cur.execute("SELECT child_thread_id FROM thread_spawn_edges"):
                if row and row[0]:
                    sub_ids.add(str(row[0]))
        except Exception:
            pass
        rows = cur.execute(
            "SELECT id, cwd, title, name, preview, first_user_message, rollout_path, has_user_event, tokens_used, updated_at, updated_at_ms, source, is_pinned, archived, attached_thread_parent_id FROM threads ORDER BY updated_at DESC LIMIT ?",
            (limit,),
        ).fetchall()
        for r in rows:
            sid = str(r[0] or "").strip()
            if not sid:
                continue
            src = str(r[11] or "").strip().lower()
            is_user_src = src in ("", "cli", "vscode")
            is_sub = bool(sid in sub_ids or (r[14] and str(r[14]).strip()) or not is_user_src)
            directory = str(r[1] or "").strip() or home_dir
            explicit_name = str(r[3] or "").strip()
            idx_name = idx_map.get(sid, "")
            raw_title = str(r[2] or "").strip()
            raw_prev = str(r[4] or "").strip()
            first_msg = str(r[5] or "").strip()
            hist_txt = hist_map.get(sid, "")
            best = (
                clean_title(explicit_name, "")
                or clean_title(idx_name, "")
                or clean_title(raw_title, "")
                or clean_title(raw_prev, "")
                or clean_title(first_msg, "")
                or clean_title(hist_txt, "")
            )
            is_helper = is_automated(raw_title or raw_prev or first_msg)
            is_sched = is_scheduled_title(explicit_name or idx_name or raw_title)
            has_ev = int(r[7] or 0)
            toks = int(r[8] or 0)
            out.append({
                "id": sid,
                "machine": machine,
                "remote_home": home_dir,
                "agent": "codex",
                "title": best or sid,
                "db_title": best,
                "original_title": explicit_name or idx_name or raw_title or raw_prev or first_msg or hist_txt or sid,
                "preview": re.sub(r"\s+", " ", first_msg or raw_prev or hist_txt or raw_title).strip()[:220],
                "source_path": str(r[6] or ""),
                "directory": directory,
                "timestamp": to_iso(r[10] or r[9]),
                "message_count": 0,
                "pinned": bool(r[12]),
                "hidden": bool(r[13]),
                "is_scheduled": is_sched,
                "is_subagent": False if is_sched else bool(is_sub or is_ephemeral_dir(directory) or is_helper),
                "is_empty": bool(not best and has_ev <= 0 and toks <= 0 and not hist_txt),
                "forked_from": None,
                "resume_command": ["codex", "--no-daemon", "resume", sid],
            })
    except Exception:
        pass
    finally:
        try:
            conn.close()
        except Exception:
            pass
    return out


def scan_opencode(home_dir, machine, limit):
    db_path = os.path.join(home_dir, ".local", "share", "opencode", "opencode.db")
    conn = open_sqlite_ro(db_path)
    if not conn:
        return []
    out = []
    try:
        cur = conn.cursor()
        rows = cur.execute(
            "SELECT id, title, directory, parent_id, time_updated, time_archived FROM session_v2 ORDER BY time_updated DESC LIMIT ?",
            (limit,),
        ).fetchall()
        for r in rows:
            sid = str(r[0] or "").strip()
            if not sid:
                continue
            is_sub = bool(r[3] and str(r[3]).strip())
            archived = bool(r[5])
            directory = str(r[2] or "").strip() or home_dir
            raw_title = str(r[1] or "").strip()
            db_t = clean_title(raw_title, "")
            recovered = ""
            is_empty = False
            if not db_t:
                try:
                    for pr in cur.execute("SELECT data FROM session_part WHERE session_id = ? ORDER BY time_created ASC LIMIT 8", (sid,)):
                        try:
                            obj = json.loads(str(pr[0] or ""))
                            if obj.get("type") == "text" and obj.get("text"):
                                cand = clean_title(obj.get("text"), "")
                                if cand:
                                    recovered = cand
                                    break
                        except Exception:
                            pass
                except Exception:
                    pass
                if recovered:
                    db_t = recovered
                else:
                    try:
                        cnt = cur.execute("SELECT count(*) FROM session_message WHERE session_id = ?", (sid,)).fetchone()
                        if not cnt or int(cnt[0] or 0) == 0:
                            is_empty = True
                    except Exception:
                        is_empty = True
            is_helper = is_automated(raw_title or recovered)
            is_sched = is_scheduled_title(raw_title or recovered)
            out.append({
                "id": sid,
                "machine": machine,
                "remote_home": home_dir,
                "agent": "opencode",
                "title": db_t or sid,
                "db_title": db_t,
                "original_title": raw_title or recovered or sid,
                "preview": re.sub(r"\s+", " ", recovered or raw_title).strip()[:220],
                "source_path": "",
                "directory": directory,
                "timestamp": to_iso(r[4]),
                "message_count": 0,
                "pinned": False,
                "hidden": archived,
                "is_scheduled": is_sched,
                "is_subagent": False if is_sched else bool(is_sub or is_ephemeral_dir(directory) or is_helper),
                "is_empty": is_empty,
                "forked_from": None,
                "resume_command": ["opencode", directory, "--session", sid],
            })
    except Exception:
        pass
    finally:
        try:
            conn.close()
        except Exception:
            pass
    return out


def scan_claude(home_dir, machine, proj_root=None):
    # A folder in the trash holds transcripts the way a project folder does.
    proj_root = proj_root or os.path.join(home_dir, ".claude", "projects")
    if not os.path.isdir(proj_root):
        return []
    hist_map = {}
    hist_path = os.path.join(home_dir, ".claude", "history.jsonl")
    if os.path.isfile(hist_path):
        try:
            with open(hist_path, "r", encoding="utf-8", errors="replace") as f:
                for line in f:
                    if not line.startswith("{"):
                        continue
                    try:
                        obj = json.loads(line)
                        sid = str(obj.get("sessionId") or "").strip()
                        if not sid:
                            continue
                        rec = hist_map.setdefault(sid, {"project": "", "first": "", "last": ""})
                        if not rec["project"] and obj.get("project"):
                            rec["project"] = str(obj.get("project")).strip()
                        disp = str(obj.get("display") or "").strip()
                        if disp and not is_slash_ctrl(disp):
                            if not rec["first"]:
                                rec["first"] = disp
                            rec["last"] = disp
                    except Exception:
                        pass
        except Exception:
            pass
    out = []
    for pdir in glob.glob(os.path.join(proj_root, "*")):
        if not os.path.isdir(pdir):
            continue
        for fp in glob.glob(os.path.join(pdir, "*.jsonl")):
            base = os.path.basename(fp)
            sid = base[:-6]
            if sid.startswith("agent-"):
                continue
            try:
                mtime = os.path.getmtime(fp)
            except Exception:
                continue
            text, _ = read_bounded_text(fp)
            cwd = ""
            custom_t = ""
            ai_t = ""
            summ = ""
            last_p = ""
            first_u = ""
            ep = ""
            sidechain = False
            for line in text.split("\n"):
                if len(line) < 2 or line[0] != "{":
                    continue
                try:
                    obj = json.loads(line)
                except Exception:
                    continue
                if not cwd and obj.get("cwd"):
                    cwd = str(obj.get("cwd"))
                if not ep and obj.get("entrypoint"):
                    ep = str(obj.get("entrypoint")).strip().lower()
                if obj.get("isSidechain") is True:
                    sidechain = True
                t = obj.get("type")
                if t == "custom-title" and isinstance(obj.get("customTitle"), str):
                    custom_t = obj["customTitle"].strip()
                elif t == "ai-title" and obj.get("aiTitle"):
                    ai_t = str(obj["aiTitle"])
                elif t == "summary" and obj.get("summary"):
                    summ = str(obj["summary"])
                elif t == "last-prompt" and obj.get("lastPrompt"):
                    lp = str(obj["lastPrompt"]).strip()
                    if lp and not lp.startswith("<") and not is_slash_ctrl(lp):
                        last_p = lp
                elif not first_u and t == "user" and not obj.get("isMeta") and isinstance(obj.get("message"), dict):
                    c = obj["message"].get("content")
                    txt = ""
                    if isinstance(c, str):
                        txt = c
                    elif isinstance(c, list):
                        for b in c:
                            if isinstance(b, dict) and b.get("type") == "text" and b.get("text"):
                                txt = str(b["text"])
                                break
                    tr = txt.strip()
                    if tr and not tr.startswith("<") and not is_slash_ctrl(tr):
                        first_u = tr
            hist = hist_map.get(sid)
            directory = cwd or (hist["project"] if hist else "") or home_dir
            best_db = clean_title(custom_t or ai_t or summ, "")
            fb = clean_title((hist["first"] if hist else "") or first_u or last_p or (hist["last"] if hist else ""), "")
            display = best_db or fb or sid
            is_helper = is_automated(custom_t or first_u)
            is_non_user_ep = bool(ep and ep not in ("cli", "claude-desktop-3p", "desktop"))
            is_sched = is_scheduled_title(custom_t or first_u or (hist["first"] if hist else ""))
            is_sub = bool(sidechain or is_non_user_ep or is_ephemeral_dir(directory) or is_helper)
            out.append({
                "id": sid,
                "machine": machine,
                "remote_home": home_dir,
                "agent": "claude",
                "title": display,
                "db_title": best_db or fb,
                "original_title": custom_t or first_u or (hist["first"] if hist else "") or sid,
                "preview": re.sub(r"\s+", " ", first_u or (hist["first"] if hist else "") or custom_t).strip()[:220],
                "source_path": fp,
                "directory": directory,
                "timestamp": to_iso(mtime),
                "message_count": 0,
                "pinned": False,
                "hidden": False,
                "is_scheduled": is_sched,
                "is_subagent": False if is_sched else is_sub,
                "is_empty": bool(not best_db and not fb),
                "forked_from": None,
                "resume_command": ["claude", "--resume", sid],
            })
    return out


def scan_pi(home_dir, machine):
    pi_root = os.path.join(home_dir, ".pi", "agent", "sessions")
    if not os.path.isdir(pi_root):
        return []
    out = []
    for pdir in glob.glob(os.path.join(pi_root, "*")):
        if not os.path.isdir(pdir):
            continue
        for fp in glob.glob(os.path.join(pdir, "*.jsonl")):
            try:
                mtime = os.path.getmtime(fp)
            except Exception:
                continue
            text, _ = read_bounded_text(fp)
            sid = ""
            cwd = ""
            custom_t = ""
            first_u = ""
            user_cnt = 0
            for line in text.split("\n"):
                if len(line) < 2 or line[0] != "{":
                    continue
                try:
                    obj = json.loads(line)
                except Exception:
                    continue
                t = obj.get("type")
                if t == "session":
                    if not sid and obj.get("id"):
                        sid = str(obj["id"]).strip()
                    if not cwd and obj.get("cwd"):
                        cwd = str(obj["cwd"]).strip()
                elif t == "session_info" and isinstance(obj.get("name"), str) and obj["name"].strip():
                    custom_t = obj["name"].strip()
                elif t == "message" and isinstance(obj.get("message"), dict) and obj["message"].get("role") == "user":
                    c = obj["message"].get("content")
                    txt = ""
                    if isinstance(c, str):
                        txt = c
                    elif isinstance(c, list):
                        for b in c:
                            if isinstance(b, dict) and b.get("type") == "text" and b.get("text"):
                                txt = str(b["text"])
                                break
                    tr = txt.strip()
                    if tr and not tr.startswith("<") and not is_slash_ctrl(tr):
                        user_cnt += 1
                        if not first_u:
                            first_u = tr
            if not sid:
                sid = os.path.basename(fp)[:-6].split("_")[-1]
            if not sid:
                continue
            directory = cwd or home_dir
            best_db = clean_title(custom_t, "")
            fb = clean_title(first_u, "")
            display = best_db or fb or sid
            is_helper = is_automated(custom_t or first_u)
            is_sched = is_scheduled_title(custom_t or first_u)
            is_sub = bool(is_ephemeral_dir(directory) or is_helper)
            out.append({
                "id": sid,
                "machine": machine,
                "remote_home": home_dir,
                "agent": "pi",
                "title": display,
                "db_title": best_db or fb,
                "original_title": custom_t or first_u or sid,
                "preview": re.sub(r"\s+", " ", first_u or custom_t).strip()[:220],
                "source_path": fp,
                "directory": directory,
                "timestamp": to_iso(mtime),
                "message_count": user_cnt,
                "pinned": False,
                "hidden": False,
                "is_scheduled": is_sched,
                "is_subagent": False if is_sched else is_sub,
                "is_empty": bool(user_cnt == 0 and not best_db and not fb),
                "forked_from": None,
                "resume_command": ["pi", "--session", sid],
            })
    return out


def apply_overrides(sessions, ov):
    deleted = ov.get("deleted") or {}
    archived = ov.get("archived") or {}
    titles = ov.get("titles") or {}
    pinned = ov.get("pinned") or {}
    out = []
    for s in sessions:
        k = "%s:%s" % (str(s.get("agent") or "").lower(), str(s.get("id") or ""))
        if deleted.get(k):
            continue
        is_arch = bool(s.get("hidden") or s.get("archived") or archived.get(k))
        s["archived"] = is_arch
        s["hidden"] = is_arch
        if k in pinned:
            s["pinned"] = bool(pinned[k])
        ct = titles.get(k)
        if isinstance(ct, str) and ct.strip():
            cleaned = clean_title(ct, ct.strip())
            s["db_title"] = cleaned
            s["title"] = cleaned
            s["_hasCustomTitle"] = True
            s["is_empty"] = False
        out.append(s)
    return out


def trashed_claude_origin(home_dir, sid, directory, meta):
    """Where a deleted Claude session's file belongs. Older deletes did not note it; Claude names the folder after the directory."""
    if meta.get("from"):
        return meta["from"]
    project_dir = os.path.join(home_dir, ".claude", "projects", re.sub(r"[^A-Za-z0-9]", "-", str(directory or "")))
    return os.path.join(project_dir, sid + ".jsonl") if directory and os.path.isdir(project_dir) else ""


def list_trashed(rows, ov, trash_base, home_dir):
    """The deleted sessions that can still be restored, as they will be once they are back."""
    out = {}
    for s in rows:
        k = "%s:%s" % (s["agent"], s["id"])
        at = (ov.get("deleted") or {}).get(k)
        if not at:
            continue
        meta = (ov.get("deletedMeta") or {}).get(k) or {}
        src = s["source_path"]
        if src.startswith(trash_base + os.sep):
            if os.path.basename(os.path.dirname(src)) != str(at):
                continue
            src = trashed_claude_origin(home_dir, s["id"], s["directory"], meta)
            if not src:
                continue
        out[k] = apply_overrides([dict(s, source_path=src, archived=False, hidden=False, deleted_at=at)], {
            "titles": {k: meta.get("title")},
            "archived": {k: meta.get("archived")},
            "pinned": {} if meta.get("pinned") is None else {k: meta["pinned"]},
        })[0]
    return list(out.values())


def running_agy(home_dir):
    """See runningAgy in session-ops.mjs."""
    root = os.path.realpath(os.path.join(home_dir, ".gemini", "antigravity-cli", "presence")) + os.sep
    if not os.path.isdir(root):
        return {}
    try:
        out = subprocess.run(
            ["lsof", "-nP", "-c", "agy", "-a", "-Fpn"], env=dict(os.environ, PATH=os.environ.get("PATH", "") + ":/usr/sbin:/usr/bin"),
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8,
        ).stdout.decode("utf-8", "replace")
    except (OSError, subprocess.SubprocessError):
        return {}
    running = {}
    for one in re.split(r"^p", out, flags=re.M)[1:]:
        lines = one.split("\n")
        ids = {l[len(root) + 1:-5] for l in lines if l.startswith("n" + root) and l.endswith(".lock")}
        if len(ids) == 1:
            running["antigravity:" + ids.pop()] = int(lines[0])
    return running


def running_agents(home_dir):
    """"agent:session id" -> pid of every agent running on this machine. See runningAgents in session-ops.mjs."""
    running = running_agy(home_dir)
    started = None
    for fp in glob.glob(os.path.join(home_dir, ".claude", "sessions", "*.json")):
        try:
            with open(fp, encoding="utf-8") as f:
                note = json.load(f)
            if started is None:
                out = subprocess.run(
                    ["ps", "-A", "-o", "pid=", "-o", "lstart="],
                    env=dict(os.environ, LC_ALL="C", TZ="UTC"), stdout=subprocess.PIPE, timeout=8, check=True,
                ).stdout.decode("utf-8", "replace")
                started = {}
                for line in out.splitlines():
                    pid, at = line.strip().split(None, 1)
                    started[int(pid)] = calendar.timegm(time.strptime(at.strip(), "%a %b %d %H:%M:%S %Y"))
            if note.get("sessionId") and started[note["pid"]] <= os.path.getmtime(fp) + 10:
                running["claude:" + str(note["sessionId"])] = note["pid"]
        except Exception:
            pass
    return running


def cmd_index(machine, limit):
    home_dir = get_home()
    by_key = {}
    for arr in (
        scan_agy(home_dir, machine, limit),
        scan_codex(home_dir, machine, limit),
        scan_opencode(home_dir, machine, limit),
        scan_claude(home_dir, machine),
        scan_pi(home_dir, machine),
    ):
        for s in arr:
            by_key["%s:%s" % (s["agent"], s["id"])] = s
    damaged = ""
    try:
        ov = read_records(get_overrides_path(home_dir))
    except ValueError as e:
        ov, damaged = {}, str(e)
    trash_base = os.path.join(get_data_dir(home_dir), "trash")
    trashed = list_trashed(list(by_key.values()) + scan_claude(home_dir, machine, trash_base), ov, trash_base, home_dir)
    sessions = apply_overrides(list(by_key.values()), ov)
    sessions.sort(key=lambda x: str(x.get("timestamp") or ""), reverse=True)
    sessions = sessions[:limit]
    running = running_agents(home_dir)
    for s in sessions:
        pid = running.get("%s:%s" % (s["agent"], s["id"]))
        if pid:
            s["running_pid"] = pid
    print(json.dumps({
        "v": 2,
        "ts": int(time.time() * 1000),
        "source": "remote-py",
        "machine": machine,
        "homeDir": home_dir,
        "sessions": sessions,
        "trashed": trashed,
        "damaged": damaged,
    }, ensure_ascii=False))


def clean_snippet(raw, max_len=320):
    s = str(raw or "").strip()
    m = re.search(r"<USER_REQUEST>\s*([\s\S]*?)\s*</USER_REQUEST>", s, re.I)
    if m and m.group(1):
        s = m.group(1).strip()
    s = re.sub(r"<ADDITIONAL_METADATA>[\s\S]*$", "", s, flags=re.I)
    s = re.sub(r"<environment_context>[\s\S]*?</environment_context>", " ", s, flags=re.I)
    s = re.sub(r"\s+", " ", s).strip()
    if not s or is_slash_ctrl(s):
        return ""
    return (s[: max_len - 1].rstrip() + "…") if len(s) > max_len else s


def detail_opencode(conn, sid):
    t0 = time.time()
    first_prompt = ""
    turns = []
    model = ""
    if conn:
        cur = conn.cursor()
        try:
            for row in cur.execute(
                "SELECT p.data FROM session_part p JOIN session_message m ON m.id = p.message_id WHERE p.session_id = ? AND p.type = 'text' AND m.type = 'user' ORDER BY p.time_created ASC LIMIT 3",
                (sid,),
            ):
                try:
                    txt = clean_snippet(json.loads(str(row[0] or "")).get("text", ""))
                    if txt:
                        first_prompt = txt
                        break
                except Exception:
                    pass
            trows = cur.execute(
                "SELECT m.type, m.data, p.data FROM session_part p JOIN session_message m ON m.id = p.message_id WHERE p.session_id = ? AND p.type = 'text' AND m.type IN ('user', 'assistant') ORDER BY p.time_created DESC LIMIT 12",
                (sid,),
            ).fetchall()
            trows.reverse()
            for role, mdata, pdata in trows:
                if not model and mdata:
                    try:
                        md = json.loads(str(mdata))
                        if isinstance(md.get("model"), dict) and md["model"].get("id"):
                            model = str(md["model"]["id"])
                    except Exception:
                        pass
                try:
                    txt = clean_snippet(json.loads(str(pdata or "")).get("text", ""))
                    if txt:
                        r = "user" if role == "user" else "assistant"
                        if not turns or turns[-1]["role"] != r or turns[-1]["text"] != txt:
                            turns.append({"role": r, "text": txt})
                except Exception:
                    pass
        except Exception:
            pass
    return {
        "firstPrompt": first_prompt,
        "recentTurns": turns[-6:],
        "model": model,
        "fileSize": 0,
        "elapsedMs": round((time.time() - t0) * 1000.0, 2),
    }


def detail_jsonl(fp, agent):
    t0 = time.time()
    text, fsize = read_bounded_text(fp)
    first_prompt = ""
    turns = []
    model = ""
    for line in text.split("\n"):
        if len(line) < 2 or line[0] != "{":
            continue
        try:
            obj = json.loads(line)
        except Exception:
            continue
        role = ""
        txt = ""
        if agent == "claude":
            t = obj.get("type")
            if t in ("user", "assistant") and not obj.get("isMeta") and isinstance(obj.get("message"), dict):
                role = t
                if not model and obj["message"].get("model"):
                    model = str(obj["message"]["model"])
                c = obj["message"].get("content")
                if isinstance(c, str):
                    txt = c
                elif isinstance(c, list):
                    for b in c:
                        if isinstance(b, dict) and b.get("type") == "text" and b.get("text"):
                            txt = str(b["text"])
                            break
        elif agent == "codex":
            if obj.get("type") == "event_msg" and isinstance(obj.get("payload"), dict):
                pt = obj["payload"].get("type")
                if pt == "user_message":
                    role = "user"
                    txt = str(obj["payload"].get("message") or "")
                elif pt == "agent_message":
                    role = "assistant"
                    txt = str(obj["payload"].get("message") or "")
        elif agent == "pi":
            if obj.get("type") == "model_change" and not model and obj.get("modelId"):
                model = str(obj["modelId"])
            elif obj.get("type") == "message" and isinstance(obj.get("message"), dict):
                mr = str(obj["message"].get("role") or "").lower()
                if mr in ("user", "assistant"):
                    role = mr
                    c = obj["message"].get("content")
                    if isinstance(c, str):
                        txt = c
                    elif isinstance(c, list):
                        for b in c:
                            if isinstance(b, dict) and b.get("type") == "text" and b.get("text"):
                                txt = str(b["text"])
                                break
        else:
            r = str(obj.get("role") or obj.get("type") or "").lower()
            if r in ("user", "user_input"):
                role = "user"
                txt = str(obj.get("content") or obj.get("text") or obj.get("prompt") or "")
            elif r in ("assistant", "model"):
                role = "assistant"
                txt = str(obj.get("content") or obj.get("text") or "")
        sn = clean_snippet(txt)
        if role and sn:
            if role == "user" and not first_prompt:
                first_prompt = sn
            if not turns or turns[-1]["role"] != role or turns[-1]["text"] != sn:
                turns.append({"role": role, "text": sn})
    return {
        "firstPrompt": first_prompt,
        "recentTurns": turns[-6:],
        "model": model,
        "fileSize": fsize,
        "elapsedMs": round((time.time() - t0) * 1000.0, 2),
    }


def cmd_detail(json_str):
    home_dir = get_home()
    reqs = json.loads(json_str or "[]")
    if not isinstance(reqs, list):
        reqs = [reqs]
    oc_conn = None
    results = {}
    try:
        for req in reqs:
            if not isinstance(req, dict):
                continue
            ag = str(req.get("agent") or "").lower()
            sid = str(req.get("id") or "")
            if not ag or not sid:
                continue
            key = "%s:%s" % (ag, sid)
            if ag == "opencode":
                if oc_conn is None:
                    oc_conn = open_sqlite_ro(os.path.join(home_dir, ".local", "share", "opencode", "opencode.db")) or False
                results[key] = detail_opencode(oc_conn if oc_conn else None, sid)
            else:
                fp = str(req.get("source_path") or "")
                if not fp and ag == "antigravity":
                    fp = os.path.join(home_dir, ".gemini", "antigravity-cli", "brain", sid, ".system_generated", "logs", "transcript.jsonl")
                elif not fp and ag == "claude":
                    matches = glob.glob(os.path.join(home_dir, ".claude", "projects", "*", sid + ".jsonl"))
                    if matches:
                        fp = matches[0]
                results[key] = detail_jsonl(fp, ag)
    finally:
        if oc_conn and oc_conn is not False:
            try:
                oc_conn.close()
            except Exception:
                pass
    print(json.dumps({"results": results}, ensure_ascii=False))


def run_sqlite_write(db_path, sql, params):
    if not os.path.isfile(db_path):
        return False
    conn = None
    try:
        conn = sqlite3.connect(db_path, timeout=3.0)
        conn.execute("PRAGMA busy_timeout = 3000;")
        changed = conn.execute(sql, params).rowcount > 0
        conn.commit()
        return changed
    except Exception:
        return False
    finally:
        if conn:
            try:
                conn.close()
            except Exception:
                pass


def update_agy_pbtxt(home_dir, sid, next_title):
    ann_dir = os.path.join(home_dir, ".gemini", "antigravity-cli", "annotations")
    fp = os.path.join(ann_dir, sid + ".pbtxt")
    try:
        raw = ""
        if os.path.isfile(fp):
            with open(fp, "r", encoding="utf-8", errors="replace") as f:
                raw = f.read()
        pat = re.compile(r'\btitle\s*:\s*"(?:\\.|[^"\\])*"\s*')
        if next_title:
            esc = next_title.replace("\\", "\\\\").replace('"', '\\"').replace("\r", "\\r").replace("\n", "\\n")
            rep = 'title:"%s"' % esc
            if pat.search(raw):
                raw = re.sub(r'\btitle\s*:\s*"(?:\\.|[^"\\])*"', lambda _: rep, raw, count=1)
            else:
                tr = raw.strip()
                raw = ("%s  %s\n" % (rep, tr)) if tr else (rep + "\n")
        else:
            raw = re.sub(r"[ \t]{3,}", "  ", pat.sub("", raw)).strip()
            if raw:
                raw += "\n"
        os.makedirs(ann_dir, exist_ok=True)
        tmp = "%s.tmp.%d" % (fp, os.getpid())
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(raw)
        os.replace(tmp, fp)
        return True
    except Exception:
        return False


def is_safe_sid(sid):
    s = str(sid or "").strip()
    return bool(s and s not in (".", "..") and re.match(r"^[A-Za-z0-9._-]+$", s))


def is_inside(target, root):
    if not target or not root:
        return False
    rt = os.path.realpath(os.path.abspath(target))
    rr = os.path.realpath(os.path.abspath(root))
    return rt.startswith(rr + os.sep)


def rm_safe(target, root, removed, left):
    """The path ends up in `removed` or, when it could not be removed, in `left`."""
    if not is_inside(target, root) or not os.path.lexists(target):
        return
    try:
        if os.path.isdir(target) and not os.path.islink(target):
            import shutil
            shutil.rmtree(target)
        else:
            os.remove(target)
        removed.append(target)
    except OSError:
        left.append(target)


def prune_jsonl(fp, drop_fn, left):
    if not fp or not os.path.isfile(fp):
        return False
    try:
        with open(fp, "r", encoding="utf-8", errors="replace") as f:
            lines = f.read().split("\n")
        dropped = 0
        kept = []
        for l in lines:
            tr = l.strip()
            if tr.startswith("{"):
                try:
                    if drop_fn(json.loads(tr)):
                        dropped += 1
                        continue
                except Exception:
                    pass
            kept.append(l)
        if not dropped:
            return False
        tmp = "%s.tmp.%d" % (fp, os.getpid())
        with open(tmp, "w", encoding="utf-8") as f:
            f.write("\n".join(kept))
        os.replace(tmp, fp)
        return True
    except Exception:
        left.append(fp)
        return False


def run_sqlite_tx(db_path, erase):
    """Runs `erase` in one transaction of the CLI's database, with None when it has none. When it raises, the rows are back."""
    if not os.path.isfile(db_path):
        return erase(None)
    conn = sqlite3.connect(db_path, timeout=3.0, isolation_level=None)
    try:
        conn.execute("PRAGMA foreign_keys = ON;")
        conn.execute("BEGIN IMMEDIATE;")
        count = erase(conn)
        conn.execute("COMMIT;")
        return count
    except sqlite3.OperationalError as e:
        raise ValueError("会话数据库正忙" if "locked" in str(e) or "busy" in str(e) else str(e))
    finally:
        conn.close()


def erase_rows(conn, statements):
    """How many rows went. A table or column that this version of the CLI does not have holds none."""
    count = 0
    for sql, params in statements if conn else ():
        try:
            count += max(conn.execute(sql, params).rowcount, 0)
        except sqlite3.OperationalError as e:
            if "no such " not in str(e):
                raise
    return count


def purge_session_on_host(home_dir, ag, sid, source_path=""):
    """See purgeLocalSession in session-ops.mjs. Raises ValueError when something is left."""
    if not is_safe_sid(sid):
        raise ValueError("无效的会话类型或 ID，已拒绝删除")
    removed = []
    left = []
    db_rows = 0

    def check_files():
        if left:
            raise ValueError("删不掉 " + "、".join(left))

    if ag == "antigravity":
        root = os.path.join(home_dir, ".gemini", "antigravity-cli")

        def erase(conn):
            n = erase_rows(conn, (
                ("DELETE FROM conversation_summaries WHERE conversation_id = ?", (sid,)),
                ("DELETE FROM conversation_parents WHERE conversation_id = ? OR parent_id = ?", (sid, sid)),
                ("DELETE FROM conversations_fts WHERE conversation_id = ?", (sid,)),
            ))
            for rel in (
                os.path.join("conversations", sid + ".db"),
                os.path.join("conversations", sid + ".db-wal"),
                os.path.join("conversations", sid + ".db-shm"),
                os.path.join("conversations", sid + ".pb"),
                os.path.join("brain", sid),
                os.path.join("annotations", sid + ".pbtxt"),
                os.path.join("presence", sid + ".lock"),
                os.path.join("implicit", sid + ".pb"),
            ):
                rm_safe(os.path.join(root, rel), root, removed, left)
            check_files()
            return n
        db_rows = run_sqlite_tx(os.path.join(root, "conversation_summaries.db"), erase)
    elif ag == "claude":
        root = os.path.join(home_dir, ".claude")
        trash = os.path.join(get_data_dir(home_dir), "trash")
        found = glob.glob(os.path.join(root, "projects", "*", sid + ".jsonl"))
        prune_jsonl(os.path.join(root, "history.jsonl"), lambda o: str(o.get("sessionId") or "").strip() == sid, left)
        # What its subagents did stands beside the transcript, and stays there when that one goes to the trash.
        for fp in glob.glob(os.path.join(root, "projects", "*", sid)):
            rm_safe(fp, root, removed, left)
        check_files()
        for fp in found + [source_path]:
            rm_safe(fp, root, removed, left)
        for fp in glob.glob(os.path.join(trash, "*", sid + ".jsonl")):
            rm_safe(fp, trash, removed, left)
    elif ag == "codex":
        root = os.path.join(home_dir, ".codex")

        def erase(conn):
            rollout = ""
            try:
                row = conn.execute("SELECT rollout_path FROM threads WHERE id = ?", (sid,)).fetchone() if conn else None
                rollout = str(row[0] or "") if row else ""
            except sqlite3.Error:
                pass
            n = erase_rows(conn, (
                ("DELETE FROM thread_dynamic_tools WHERE thread_id = ?", (sid,)),
                ("DELETE FROM thread_spawn_edges WHERE parent_thread_id = ? OR child_thread_id = ?", (sid, sid)),
                ("DELETE FROM thread_attachments WHERE thread_id = ?", (sid,)),
                ("DELETE FROM guardian_review_feedback WHERE thread_id = ?", (sid,)),
                ("DELETE FROM thread_read_receipts WHERE thread_id = ?", (sid,)),
                ("DELETE FROM session_model_ids WHERE session_id = ?", (sid,)),
                ("DELETE FROM threads WHERE id = ?", (sid,)),
            ))
            prune_jsonl(os.path.join(root, "session_index.jsonl"), lambda o: str(o.get("id") or "").strip() == sid, left)
            prune_jsonl(os.path.join(root, "history.jsonl"), lambda o: str(o.get("session_id") or "").strip() == sid, left)
            check_files()
            for cand in (rollout, source_path):
                rm_safe(cand, root, removed, left)
            check_files()
            return n
        db_rows = run_sqlite_tx(os.path.join(root, "state_5.sqlite"), erase)
    elif ag == "opencode":
        db_rows = run_sqlite_tx(os.path.join(home_dir, ".local", "share", "opencode", "opencode.db"), lambda conn: erase_rows(conn, (
            ("UPDATE automation SET session_id = NULL WHERE session_id = ?", (sid,)),
            ("DELETE FROM instruction_entry WHERE session_id = ?", (sid,)),
            ("DELETE FROM instruction_state WHERE session_id = ?", (sid,)),
            ("DELETE FROM session_inbox WHERE session_id = ?", (sid,)),
            ("DELETE FROM blob_ref WHERE session_id = ?", (sid,)),
            ("DELETE FROM session_part WHERE session_id = ?", (sid,)),
            ("DELETE FROM session_message WHERE session_id = ?", (sid,)),
            ("DELETE FROM job WHERE session_id = ? OR child_session_id = ?", (sid, sid)),
            ("DELETE FROM blob_v2 WHERE session_id = ?", (sid,)),
            ("DELETE FROM event WHERE aggregate_id = ?", (sid,)),
            ("DELETE FROM event_sequence WHERE aggregate_id = ?", (sid,)),
            ("DELETE FROM session_v2 WHERE id = ?", (sid,)),
        )))
    elif ag == "pi":
        root = os.path.join(home_dir, ".pi", "agent", "sessions")
        targets = set()
        if source_path and is_inside(source_path, root) and os.path.isfile(source_path):
            targets.add(source_path)
        for fp in glob.glob(os.path.join(root, "*", "*.jsonl")):
            base = os.path.basename(fp)
            if base == sid + ".jsonl" or base.endswith("_" + sid + ".jsonl"):
                targets.add(fp)
        for fp in targets:
            rm_safe(fp, root, removed, left)
    check_files()
    return removed, db_rows


def change_records(ov, ov_path, home_dir, action, payload, running):
    """What the action changes in the records and in the trash, under the lock. See changeRecords in session-ops.mjs."""
    for field in RECORD_LISTS:
        if not isinstance(ov.get(field), dict):
            ov[field] = {}
    items = payload.get("items") or []
    now = int(time.time() * 1000)
    trash_base = os.path.join(get_data_dir(home_dir), "trash")
    moved = []
    failed = []
    native = []
    done = {"affected": 0, "movedTrashFiles": moved, "failed": failed, "nativeSynced": False}

    def sync(*args):
        def write():
            if run_sqlite_write(*args) and action == "rename":
                done["nativeSynced"] = True
        native.append(write)

    for it in items:
        if not isinstance(it, dict) or not it.get("id") or not it.get("agent"):
            continue
        ag = str(it["agent"]).lower()
        sid = str(it["id"])
        key = "%s:%s" % (ag, sid)
        done["affected"] += 1
        if action == "rename":
            nt = clean_title(payload.get("title") or "", str(payload.get("title") or "").strip())
            if nt:
                ov["titles"][key] = nt
            else:
                ov["titles"].pop(key, None)
            if ag == "opencode":
                sync(os.path.join(home_dir, ".local", "share", "opencode", "opencode.db"), "UPDATE session_v2 SET title = ? WHERE id = ?", (nt, sid))
            elif ag == "codex":
                sync(os.path.join(home_dir, ".codex", "state_5.sqlite"), "UPDATE threads SET name = ? WHERE id = ?", (nt, sid))
                try:
                    idx_p = os.path.join(home_dir, ".codex", "session_index.jsonl")
                    os.makedirs(os.path.dirname(idx_p), exist_ok=True)
                    with open(idx_p, "a", encoding="utf-8") as f:
                        f.write(json.dumps({"id": sid, "thread_name": nt, "updated_at": to_iso(now)}, ensure_ascii=False) + "\n")
                    done["nativeSynced"] = True
                except Exception:
                    pass
            elif ag == "claude":
                matches = glob.glob(os.path.join(home_dir, ".claude", "projects", "*", sid + ".jsonl"))
                if matches:
                    try:
                        with open(matches[0], "a", encoding="utf-8") as f:
                            f.write(json.dumps({"type": "custom-title", "customTitle": nt, "sessionId": sid}, ensure_ascii=False) + "\n")
                        done["nativeSynced"] = True
                    except Exception:
                        pass
            elif ag == "antigravity":
                if update_agy_pbtxt(home_dir, sid, nt):
                    done["nativeSynced"] = True
                sync(os.path.join(home_dir, ".gemini", "antigravity-cli", "conversation_summaries.db"), "UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?", (nt, sid))
        elif action == "archive":
            ov["archived"][key] = now
            if ag == "codex":
                sync(os.path.join(home_dir, ".codex", "state_5.sqlite"), "UPDATE threads SET archived = 1, archived_at = ? WHERE id = ?", (now // 1000, sid))
            elif ag == "opencode":
                sync(os.path.join(home_dir, ".local", "share", "opencode", "opencode.db"), "UPDATE session_v2 SET time_archived = ? WHERE id = ?", (now, sid))
        elif action == "unarchive":
            ov["archived"].pop(key, None)
            if ag == "codex":
                sync(os.path.join(home_dir, ".codex", "state_5.sqlite"), "UPDATE threads SET archived = 0, archived_at = NULL WHERE id = ?", (sid,))
            elif ag == "opencode":
                sync(os.path.join(home_dir, ".local", "share", "opencode", "opencode.db"), "UPDATE session_v2 SET time_archived = NULL WHERE id = ?", (sid,))
        elif action == "pin":
            ov["pinned"][key] = True
        elif action == "unpin":
            ov["pinned"][key] = False
        elif action == "delete":
            # Deleted twice, for example from two windows: the first one noted what restore needs.
            if ov["deleted"].get(key):
                continue
            if key in running:
                failed.append({"agent": ag, "id": sid})
                continue
            matches = glob.glob(os.path.join(home_dir, ".claude", "projects", "*", sid + ".jsonl")) if ag == "claude" else []
            ov["deletedMeta"][key] = {
                "archived": ov["archived"].get(key) or (now if it.get("archived") else None),
                "title": ov["titles"].get(key),
                "pinned": ov["pinned"].get(key) if key in ov["pinned"] else None,
                "from": matches[0] if matches else None,
            }
            ov["deleted"][key] = now
            ov["archived"].pop(key, None)
            ov["titles"].pop(key, None)
            ov["pinned"].pop(key, None)
            if matches:
                # Saved before the file moves, so a delete that is cut short can still be restored.
                write_json_atomic(ov_path, ov)
                dst = os.path.join(trash_base, str(now), sid + ".jsonl")
                try:
                    os.makedirs(os.path.dirname(dst), exist_ok=True)
                    os.replace(matches[0], dst)
                    moved.append({"from": matches[0], "to": dst})
                except Exception:
                    pass
            elif ag == "codex":
                sync(os.path.join(home_dir, ".codex", "state_5.sqlite"), "UPDATE threads SET archived = 1, archived_at = ? WHERE id = ?", (now // 1000, sid))
            elif ag == "opencode":
                sync(os.path.join(home_dir, ".local", "share", "opencode", "opencode.db"), "UPDATE session_v2 SET time_archived = ? WHERE id = ?", (now, sid))
        elif action == "restore":
            if ag == "claude":
                dst = trashed_claude_origin(home_dir, sid, it.get("directory"), ov["deletedMeta"].get(key) or {})
                src = os.path.join(trash_base, str(ov["deleted"].get(key)), sid + ".jsonl")
                if dst and os.path.exists(src) and not os.path.exists(dst):
                    try:
                        os.makedirs(os.path.dirname(dst), exist_ok=True)
                        os.replace(src, dst)
                    except Exception:
                        pass
                if os.path.exists(src) or not glob.glob(os.path.join(home_dir, ".claude", "projects", "*", sid + ".jsonl")):
                    failed.append({"agent": ag, "id": sid})
                    continue
            ov["deleted"].pop(key, None)
            prev = ov["deletedMeta"].pop(key, None) or {}
            if prev.get("archived"):
                ov["archived"][key] = prev["archived"]
            if prev.get("title"):
                ov["titles"][key] = prev["title"]
            if prev.get("pinned") is not None:
                ov["pinned"][key] = prev["pinned"]
            if not prev.get("archived"):
                if ag == "codex":
                    sync(os.path.join(home_dir, ".codex", "state_5.sqlite"), "UPDATE threads SET archived = 0, archived_at = NULL WHERE id = ?", (sid,))
                elif ag == "opencode":
                    sync(os.path.join(home_dir, ".local", "share", "opencode", "opencode.db"), "UPDATE session_v2 SET time_archived = NULL WHERE id = ?", (sid,))
    write_json_atomic(ov_path, ov)
    return native, done


def cmd_op(action, json_str):
    home_dir = get_home()
    running = running_agents(home_dir) if action in ("running", "delete") else {}
    if action == "running":
        print(json.dumps({"ok": True, "action": action, "running": [dict(zip(("agent", "id"), k.split(":", 1)), pid=v) for k, v in running.items()]}))
        return
    payload = json.loads(json_str or "{}")
    ov_path = get_overrides_path(home_dir)
    if action == "purge":
        removed_files = []
        removed_db_rows = 0
        keys = []
        failed = []
        for it in payload.get("items") or []:
            if isinstance(it, dict) and it.get("id") and it.get("agent"):
                ag, sid = str(it["agent"]).lower(), str(it["id"])
                try:
                    rf, rd = purge_session_on_host(home_dir, ag, sid, str(it.get("source_path") or ""))
                except (OSError, ValueError, sqlite3.Error) as e:
                    failed.append({"agent": ag, "id": sid, "reason": "没删掉，会话还在：%s。处理后请再删一次" % e})
                    continue
                removed_files.extend(rf)
                removed_db_rows += rd
                keys.append("%s:%s" % (ag, sid))
        with file_lock(ov_path):
            try:
                ov = read_records(ov_path)
            except ValueError:
                ov = {}  # Left as it is: what it says about an erased session shows nowhere.
            for field in RECORD_LISTS:
                for key in keys:
                    (ov.get(field) or {}).pop(key, None)
            if ov:
                write_json_atomic(ov_path, ov)
        print(json.dumps({"ok": not failed, "action": action, "affected": len(keys), "failed": failed, "removedFiles": removed_files, "removedDbRows": removed_db_rows}, ensure_ascii=False))
        return
    try:
        with file_lock(ov_path):
            native, done = change_records(read_records(ov_path), ov_path, home_dir, action, payload, running)
    except ValueError as e:
        sys.exit(str(e))
    for write in native:
        write()
    print(json.dumps(dict(done, ok=True, action=action), ensure_ascii=False))


def main():
    if len(sys.argv) < 2:
        sys.exit(2)
    cmd = sys.argv[1]
    if cmd == "index":
        machine = sys.argv[2] if len(sys.argv) > 2 else ""
        limit = int(sys.argv[3]) if len(sys.argv) > 3 else 1000
        cmd_index(machine, max(20, min(5000, limit)))
    elif cmd == "detail":
        cmd_detail(sys.argv[2] if len(sys.argv) > 2 else "[]")
    elif cmd == "op":
        if len(sys.argv) < 3:
            sys.exit(2)
        cmd_op(sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else "{}")
    else:
        sys.exit(2)


if __name__ == "__main__":
    main()
