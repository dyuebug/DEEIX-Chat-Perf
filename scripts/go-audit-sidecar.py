"""Run a separately built local binary against a fresh temporary database only."""
import http.client
from contextlib import closing
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import tempfile
import time

import psutil


def ms(start):
    return round((time.perf_counter() - start) * 1000, 3)


def seed_history(root):
    # 仅在本脚本新建的临时目录、子进程完全退出后写入合成数据。
    path = (root / "data" / "deeix.db").resolve(strict=True)
    if not path.is_relative_to(root.resolve()):
        raise RuntimeError("unexpected fixture location")
    with closing(sqlite3.connect(path)) as db, db:
        if db.execute("SELECT count(*) FROM chat_messages").fetchone()[0] != 0:
            raise RuntimeError("fixture is not empty")
        (cid, uid, public_id), = db.execute("SELECT id, user_id, public_id FROM chat_conversations")
        db.executemany("""
            INSERT INTO chat_messages
            (id,created_at,updated_at,conversation_id,user_id,public_id,parent_message_id,role,content_type,content,status)
            VALUES (?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,?,?,?,?,?,'text',?,'success')
        """, ((i, cid, uid, f"fixture{i}", i - 1 or None, "user" if i % 2 else "assistant",
               "x" * 1024) for i in range(1, 3001)))
        db.execute("UPDATE chat_conversations SET message_count=3000 WHERE id=?", (cid,))
        return public_id


def exercise_history(call, public_id, iteration, result):
    url = f"conversations/{public_id}/messages"
    tail = "?page=1&page_size=30&tail=true&trace=summary"
    page = call("longTail", "GET", url + tail)
    if iteration == 2:
        if page["total"] != 3000 or [m["id"] for m in page["results"]] != list(range(2971, 3001)):
            raise RuntimeError("wrong initial page")
        saved = call("edit", "PATCH", "messages/fixture2999", {"content": "edited"})
        if saved["content"] != "edited":
            raise RuntimeError("edit not reflected")
        deleted = call("delete", "DELETE", url + "/fixture2")
        if not deleted["deleted"] or deleted["reparentedMessageCount"] != 1:
            raise RuntimeError("delete mismatch")
        return

    # 第三轮重启后逐页回读，校验编辑、软删除、重挂、顺序和正文。
    expected = 3000
    pages = 0
    while True:
        pages += 1
        if page["total"] != 2999 or not page["results"]:
            raise RuntimeError("unexpected history size")
        for message in reversed(page["results"]):
            parent = 1 if expected == 3 else (expected - 1 or None)
            content = "edited" if expected == 2999 else "x" * 1024
            if (message["id"], message["parentMessageID"], message["content"]) != (expected, parent, content):
                raise RuntimeError(f"persisted row mismatch at {expected}")
            expected = parent
        if expected is None:
            break
        before = page["results"][0]["id"]
        page = call("older", "GET", url + f"?page=1&page_size=30&trace=summary&before_id={before}")
    result["verifiedPages"] = pages


def run(binary, root, iteration, history_id=None):
    keep = {"SYSTEMROOT", "WINDIR", "TEMP", "TMP", "PATH", "SYSTEMDRIVE"}
    env = {k: v for k, v in os.environ.items() if k.upper() in keep}
    started = time.perf_counter()
    proc = subprocess.Popen([binary, "--local", "--data-dir", str(root / "data")],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            cwd=root, env=env)
    result = {"iteration": iteration}
    try:
        ready = proc.stdout.readline()
        result["readyMs"] = ms(started)
        if not ready:
            raise RuntimeError("sidecar did not start")
        handoff = json.loads(ready)
        match = re.fullmatch(r"http://127\.0\.0\.1:(\d+)", handoff["origin"])
        if not match or handoff["pid"] != proc.pid:
            raise RuntimeError("unexpected handoff")
        conn = http.client.HTTPConnection("127.0.0.1", int(match[1]), timeout=10)
        headers = {"Content-Type": "application/json", "X-Client-Platform": "desktop"}

        def call(key, method, path, data=None):
            start = time.perf_counter()
            body = json.dumps(data).encode() if data is not None else None
            conn.request(method, "/api/v1/" + path, body=body, headers=headers)
            resp = conn.getresponse()
            raw = resp.read()
            if resp.status != 200:
                raise RuntimeError(f"{key}: HTTP {resp.status}")
            payload = json.loads(raw)["data"]
            result[key] = [ms(start), len(raw)]
            return payload

        auth = call("exchange", "POST", "auth/local/exchange", {"grant": handoff["grant"]})
        headers["Authorization"] = "Bearer " + auth["accessToken"]
        created = call("create", "POST", "conversations", {"title": "synthetic"})
        items = call("list", "GET", "conversations?page=1&page_size=30")
        if items["total"] != iteration:
            raise RuntimeError("conversation persistence mismatch")
        page = call("history", "GET", "conversations/" + created["publicID"] +
                    "/messages?page=1&page_size=30&tail=true&trace=summary")
        if page["total"] != 0:
            raise RuntimeError("fixture must be empty")
        if history_id:
            exercise_history(call, history_id, iteration, result)
        conn.close()
        if iteration == 2 and not history_id:
            p = psutil.Process(proc.pid)
            def sample():
                cpu = p.cpu_times()
                io = p.io_counters()
                return [round((cpu.user + cpu.system) * 1000, 2), p.memory_info().rss,
                        p.num_threads(), p.num_handles(), io.read_count, io.write_count]
            time.sleep(1)
            result["idleStart"] = sample()
            time.sleep(10)
            result["idleEnd"] = sample()
    finally:
        stop = time.perf_counter()
        proc.stdin.close()
        try:
            code = proc.wait(timeout=22)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
            raise
        proc.stdout.close()
        result["eofMs"] = ms(stop)
        if code:
            raise RuntimeError(f"exit {code}")
    print(json.dumps(result), flush=True)


if __name__ == "__main__":
    exe = Path(sys.argv[1]).resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="deeix-audit-") as temp:
        history_id = None
        for iteration in (1, 2, 3):
            run(exe, Path(temp), iteration, history_id)
            if iteration == 1 and "--history" in sys.argv[2:]:
                history_id = seed_history(Path(temp))
