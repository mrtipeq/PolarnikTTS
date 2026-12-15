#!/usr/bin/env python3
"""Chrome native messaging host for PolarnikTTS.

Chrome launches this process when the extension calls
chrome.runtime.sendNativeMessage("pl.polarnik.launcher", ...). It answers a few commands:

  {"cmd": "status"}  -> {"ok": true, "running": bool, "port": 8765}
  {"cmd": "start"}   -> starts the engine server in the background (pythonw, no window) and
                        waits until it answers /health; a hung server holding the port is
                        killed first. {"ok": true, "running": true, "startup_s": ...}
  {"cmd": "start", "progress": true}
                     -> same, but streams {"event": "progress", "stage": ...} messages while it
                        works and ends with {"event": "done", ...} (used over connectNative so the
                        extension can show what the launcher is waiting for)
  {"cmd": "stop"}    -> {"ok": true, "stopped": n}  (kills polarnik_server processes, waits
                        until the port is free)

Protocol: 4-byte little-endian length + UTF-8 JSON, on stdin/stdout. Registered by
install_host.ps1 / install.sh; see host/ for the manifest template.
"""

from __future__ import annotations

import json
import os
import socket
import struct
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import yaml

SERVER_DIR = Path(__file__).resolve().parent
CONFIG = SERVER_DIR / "config.yaml"
LOG = SERVER_DIR / "logs" / "host.log"


def log(msg: str) -> None:
    try:
        LOG.parent.mkdir(parents=True, exist_ok=True)
        with open(LOG, "a", encoding="utf-8") as fh:
            fh.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {msg}\n")
    except Exception:  # noqa: BLE001
        pass


def read_message() -> dict | None:
    raw = sys.stdin.buffer.read(4)
    if len(raw) < 4:
        return None
    (length,) = struct.unpack("<I", raw)
    data = sys.stdin.buffer.read(length)
    return json.loads(data.decode("utf-8"))


def send_message(obj: dict) -> None:
    data = json.dumps(obj).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(data)) + data)
    sys.stdout.buffer.flush()


def server_port() -> tuple[str, int]:
    host, port = "127.0.0.1", 8765
    try:
        cfg = yaml.safe_load(CONFIG.read_text(encoding="utf-8")) or {}
        srv = cfg.get("server") or {}
        host = str(srv.get("host", host))
        port = int(srv.get("port", port))
    except Exception:  # noqa: BLE001
        pass
    return ("127.0.0.1" if host in ("0.0.0.0", "") else host), port


# never route the local health probe through a system proxy (Windows reads IE proxy settings)
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def probe(timeout: float = 3.0) -> str:
    """State of the configured port: "ok" (a PolarnikTTS server answers /health),
    "busy" (something holds the port but does not answer - a hung or foreign process) or "down"."""
    host, port = server_port()
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.5)
        if s.connect_ex((host, port)) != 0:
            return "down"
    try:
        with _OPENER.open(f"http://{host}:{port}/health", timeout=timeout) as r:
            body = json.loads(r.read().decode("utf-8") or "{}")
        return "ok" if body.get("name") == "PolarnikTTS" else "busy"
    except Exception:  # noqa: BLE001
        return "busy"


def is_running() -> bool:
    return probe() == "ok"


def python_for_server() -> Path:
    exe = Path(sys.executable)
    if os.name == "nt":
        pyw = exe.with_name("pythonw.exe")
        return pyw if pyw.exists() else exe
    return exe


def log_tail(path: Path, lines: int = 4) -> str:
    """Last non-empty lines of a log file, for error messages shown in the extension."""
    try:
        text = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except Exception:  # noqa: BLE001
        return ""
    tail = [ln.strip() for ln in text if ln.strip()][-lines:]
    return " | ".join(tail)


def kill_servers() -> int:
    """Kill every `python -m polarnik_server[.worker]` process (hung server, leftover after sleep,
    old version, orphaned engine workers). Matches the module switch only, so a shell or an
    editor that merely mentions the name is left alone."""
    if os.name == "nt":
        ps = ("Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -match '-m polarnik_server' } "
              "| ForEach-Object { Stop-Process -Id $_.ProcessId -Force; $_.ProcessId }")
        r = subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True, text=True,  # noqa: S603,S607
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), timeout=30)
        return len([x for x in r.stdout.split() if x.isdigit()])
    r = subprocess.run(["pkill", "-f", "--", "-m polarnik_server"], capture_output=True, text=True)  # noqa: S603,S607
    return 1 if r.returncode == 0 else 0


def wait_port_free(seconds: float) -> bool:
    deadline = time.time() + seconds
    while time.time() < deadline:
        if probe(timeout=1.0) == "down":
            return True
        time.sleep(0.3)
    return probe(timeout=1.0) == "down"


START_LOCK = SERVER_DIR / "logs" / "start.lock"
LOCK_STALE_S = 120.0


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        import ctypes

        kernel32 = ctypes.windll.kernel32
        kernel32.OpenProcess.restype = ctypes.c_void_p
        handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return False
        code = ctypes.c_ulong()
        ok = kernel32.GetExitCodeProcess(ctypes.c_void_p(handle), ctypes.byref(code))
        kernel32.CloseHandle(ctypes.c_void_p(handle))
        return bool(ok) and code.value == 259          # STILL_ACTIVE
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _lock_owner_alive() -> bool:
    try:
        pid = int(START_LOCK.read_text(encoding="utf-8").split()[0])
    except (OSError, ValueError, IndexError):
        return True                                    # being written right now - assume alive
    return _pid_alive(pid)


def _acquire_start_lock() -> bool:
    """Only one launcher may start the server at a time (a second click on "Start server" or a
    second Chrome window would otherwise spawn a second server that loses the race for the port).
    A lock whose launcher is gone (Chrome kills the launcher when the extension disconnects) or
    that is older than LOCK_STALE_S is taken over."""
    START_LOCK.parent.mkdir(parents=True, exist_ok=True)
    for _ in range(2):
        try:
            fd = os.open(str(START_LOCK), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.write(fd, f"{os.getpid()} {time.time():.0f}".encode())
            os.close(fd)
            return True
        except FileExistsError:
            try:
                age = time.time() - START_LOCK.stat().st_mtime
            except OSError:
                continue                      # removed meanwhile - try again
            if age < LOCK_STALE_S and (age < 1.0 or _lock_owner_alive()):
                return False
            log(f"removing stale start lock ({age:.0f} s old, owner gone)")
            try:
                START_LOCK.unlink()
            except OSError:
                return False
    return False


def _release_start_lock() -> None:
    try:
        START_LOCK.unlink()
    except OSError:
        pass


def _log_size(path: Path) -> int:
    try:
        return path.stat().st_size
    except OSError:
        return 0


def _last_line_since(path: Path, offset: int) -> str:
    """Last non-empty line written to a log after `offset` (what the server is doing right now)."""
    try:
        with open(path, "rb") as fh:
            fh.seek(max(offset, _log_size(path) - 4096))
            text = fh.read().decode("utf-8", errors="replace")
    except OSError:
        return ""
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    if not lines:
        return ""
    line = lines[-1]
    # drop the "2026-12-15 10:00:00,123 INFO    module: " prefix - the dialog has little room
    parts = line.split(": ", 1)
    return (parts[1] if len(parts) == 2 and len(parts[0]) < 80 else line)[:160]


def _spawn(args: list[str], stderr_fh) -> subprocess.Popen:
    kwargs: dict = {
        "cwd": str(SERVER_DIR),
        "stdin": subprocess.DEVNULL, "stdout": subprocess.DEVNULL, "stderr": stderr_fh,
        "close_fds": True,
    }
    if os.name != "nt":
        kwargs["start_new_session"] = True
        return subprocess.Popen(args, **kwargs)  # noqa: S603
    base = (subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
            | getattr(subprocess, "CREATE_NO_WINDOW", 0))
    # Chrome runs native hosts inside a job object; without CREATE_BREAKAWAY_FROM_JOB the server
    # can be killed together with this launcher when Chrome closes the native port. Breakaway is
    # refused (access denied) when the job does not allow it - then start inside the job.
    try:
        return subprocess.Popen(args, creationflags=base | 0x01000000, **kwargs)  # noqa: S603
    except OSError as exc:
        log(f"breakaway from job refused ({exc}) - starting inside the job")
        return subprocess.Popen(args, creationflags=base, **kwargs)  # noqa: S603


def _noop(_stage: str, **_kw) -> None:
    pass


def start_server(timeout_s: float = 90.0, report=_noop) -> dict:
    """Start the engine server and wait for /health. `report(stage, **info)` receives progress:
    check, other_start, busy_wait, kill, spawn, wait, ready."""
    t0 = time.time()
    report("check")
    state = probe()
    if state == "ok":
        return {"ok": True, "running": True, "already": True}

    if _acquire_start_lock():
        try:
            return _start_locked(t0, timeout_s, report, state)
        finally:
            _release_start_lock()
    else:
        # another launcher (second click, second window) is starting the server right now: wait for it
        log("another start is in progress - waiting for it")
        while time.time() - t0 < timeout_s:
            report("other_start", elapsed=round(time.time() - t0, 1))
            if probe(timeout=3.0) == "ok":
                return {"ok": True, "running": True, "already": True, "startup_s": round(time.time() - t0, 1)}
            if _acquire_start_lock():
                break                          # the other launcher gave up - take over
            time.sleep(0.7)
        else:
            return {"ok": False, "running": False,
                    "error": f"another start did not finish within {int(timeout_s)} s (see logs/server.log)"}
    try:
        return _start_locked(t0, timeout_s, report, probe())
    finally:
        _release_start_lock()


def _start_locked(t0: float, timeout_s: float, report, state: str) -> dict:
    if state == "ok":
        return {"ok": True, "running": True, "already": True}
    if state == "busy":
        # The port is taken but /health does not answer. A server that is still starting (or busy
        # right after the PC woke up) answers within a few seconds - give it that chance before
        # killing it; a hung or foreign process is killed and the start begins clean.
        busy_deadline = time.time() + 15.0
        report("busy_wait", elapsed=round(time.time() - t0, 1))
        while time.time() < busy_deadline:
            report("busy_wait", elapsed=round(time.time() - t0, 1))
            state = probe(timeout=3.0)
            if state != "busy":
                break
            time.sleep(0.5)
        if state == "ok":
            log(f"busy port started answering after {time.time() - t0:.1f}s")
            return {"ok": True, "running": True, "already": True, "startup_s": round(time.time() - t0, 1)}
        if state == "busy":
            report("kill")
            n = kill_servers()
            log(f"port busy and /health silent for 15 s - killed {n} server process(es)")
            if not wait_port_free(10):
                return {"ok": False, "running": False,
                        "error": f"port {server_port()[1]} is held by another program (not PolarnikTTS) - "
                                 "change server.port in config.yaml or close that program"}
    py = python_for_server()
    args = [str(py), "-m", "polarnik_server", "--config", str(CONFIG)]
    server_log = SERVER_DIR / "logs" / "server.log"
    stderr_path = SERVER_DIR / "logs" / "server-stderr.log"
    stderr_path.parent.mkdir(parents=True, exist_ok=True)
    log_offset = _log_size(server_log)
    stderr_fh = open(stderr_path, "w", encoding="utf-8")  # noqa: SIM115 - inherited by the child
    log(f"starting: {' '.join(args)}")
    t_spawn = time.time()
    try:
        proc = _spawn(args, stderr_fh)
    finally:
        stderr_fh.close()
    report("spawn", pid=proc.pid)
    deadline = t_spawn + timeout_s
    while time.time() < deadline:
        if probe(timeout=3.0) == "ok":
            log(f"server answers after {time.time() - t_spawn:.1f}s (pid {proc.pid})")
            return {"ok": True, "running": True, "pid": proc.pid, "startup_s": round(time.time() - t_spawn, 1)}
        if proc.poll() is not None:
            if probe(timeout=3.0) == "ok":       # another instance won the race for the port
                return {"ok": True, "running": True, "already": True}
            detail = log_tail(stderr_path) or log_tail(server_log)
            return {"ok": False, "running": False, "log": _last_line_since(server_log, log_offset),
                    "error": f"server exited with code {proc.returncode}" + (f": {detail}" if detail else " (see logs/server.log)")}
        report("wait", elapsed=round(time.time() - t_spawn, 1), pid=proc.pid,
               log=_last_line_since(server_log, log_offset))
        time.sleep(0.5)
    detail = log_tail(server_log, 2)
    return {"ok": False, "running": False,
            "error": f"server did not answer within {int(timeout_s)} s" + (f" - last log: {detail}" if detail else " (see logs/server.log)")}


def stop_server() -> dict:
    n = kill_servers()
    wait_port_free(10)
    return {"ok": True, "stopped": n, "running": is_running()}


def main() -> None:
    log(f"host started (argv={sys.argv[1:]})")
    while True:
        try:
            msg = read_message()
        except Exception as exc:  # noqa: BLE001
            log(f"bad message: {exc}")
            break
        if msg is None:
            break
        cmd = msg.get("cmd")
        host, port = server_port()
        try:
            if cmd == "status":
                resp = {"ok": True, "running": is_running()}
            elif cmd == "start" and msg.get("progress"):
                last = [0.0, ""]

                gone = [False]

                def report(stage: str, **info) -> None:
                    # throttle the repeated "wait"/"busy" ticks to about one message per second
                    now = time.time()
                    if gone[0] or (stage == last[1] and now - last[0] < 0.9):
                        return
                    last[0], last[1] = now, stage
                    try:
                        send_message({"event": "progress", "stage": stage, **info})
                    except OSError:
                        gone[0] = True            # the extension went away - finish the start anyway
                        log("extension disconnected during start - continuing")

                resp = start_server(report=report)
                if resp.get("ok"):
                    report("ready", startup_s=resp.get("startup_s"))
                resp["event"] = "done"
            elif cmd == "start":
                resp = start_server()
            elif cmd == "stop":
                resp = stop_server()
            else:
                resp = {"ok": False, "error": f"unknown cmd {cmd}"}
        except Exception as exc:  # noqa: BLE001
            resp = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
            if msg.get("progress"):
                resp["event"] = "done"
        resp.update({"host": host, "port": port, "server_dir": str(SERVER_DIR)})
        log(f"{cmd} -> {resp}")
        try:
            send_message(resp)
        except OSError:
            break                                  # Chrome closed the pipe



if __name__ == "__main__":
    main()
