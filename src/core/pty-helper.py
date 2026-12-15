#!/usr/bin/env python3
"""
Zero-compile Linux PTY bridge for Handoff v2 Web Terminal (FEAT-022).
Communicates over stdin/stdout using newline-delimited JSON frames so binary
ANSI/VT100 terminal streams never collide with control messages (resize/close).
"""

import argparse
import codecs
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import time


def emit(payload):
    try:
        sys.stdout.write(json.dumps(payload, separators=(",", ":")) + "\n")
        sys.stdout.flush()
    except BrokenPipeError:
        pass


def clamp_int(val, low, high, fallback):
    try:
        n = int(val)
    except (TypeError, ValueError):
        return fallback
    return max(low, min(high, n))


def set_winsize(fd, rows, cols):
    winsize = struct.pack("HHHH", rows, cols, 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)


def write_all(fd, data):
    view = memoryview(data)
    written = 0
    total = len(view)
    deadline = time.monotonic() + 5.0
    while written < total:
        try:
            n = os.write(fd, view[written:])
            if n <= 0:
                break
            written += n
        except BlockingIOError:
            if time.monotonic() > deadline:
                break
            select.select([], [fd], [], 0.05)
        except OSError as exc:
            if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                if time.monotonic() > deadline:
                    break
                select.select([], [fd], [], 0.05)
                continue
            break


def terminate_process_group(pgid, child_pid):
    if pgid <= 0:
        return None
    for sig in (signal.SIGHUP, signal.SIGTERM):
        try:
            os.killpg(pgid, sig)
        except ProcessLookupError:
            break
        except PermissionError:
            try:
                os.kill(child_pid, sig)
            except OSError:
                pass
        deadline = time.monotonic() + 0.75
        while time.monotonic() < deadline:
            try:
                wpid, status = os.waitpid(child_pid, os.WNOHANG)
                if wpid == child_pid:
                    return status
            except ChildProcessError:
                return 0
            time.sleep(0.03)
    try:
        os.killpg(pgid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    except PermissionError:
        try:
            os.kill(child_pid, signal.SIGKILL)
        except OSError:
            pass
    try:
        _, status = os.waitpid(child_pid, 0)
        return status
    except ChildProcessError:
        return 0


def parse_wait_status(status):
    if status is None:
        return None, ""
    if os.WIFEXITED(status):
        return os.WEXITSTATUS(status), ""
    if os.WIFSIGNALED(status):
        sig_num = os.WTERMSIG(status)
        try:
            sig_name = signal.Signals(sig_num).name
        except ValueError:
            sig_name = f"SIG{sig_num}"
        return 128 + sig_num, sig_name
    return 0, ""


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--cwd", default=os.getcwd())
    parser.add_argument("--shell", default=os.environ.get("SHELL", "/bin/bash"))
    parser.add_argument("--cols", type=int, default=80)
    parser.add_argument("--rows", type=int, default=24)
    args = parser.parse_args()

    # Refuse root shell (defense in depth alongside Node host runner check)
    if os.getuid() == 0 or os.geteuid() == 0:
        emit({
            "type": "error",
            "code": "ROOT_FORBIDDEN",
            "message": "Refusing to start Web Terminal PTY as root.",
        })
        return 1

    cols = clamp_int(args.cols, 20, 400, 80)
    rows = clamp_int(args.rows, 5, 150, 24)
    cwd = args.cwd if os.path.isdir(args.cwd) else os.path.expanduser("~")
    shell = args.shell if (args.shell and os.path.isfile(args.shell) and os.access(args.shell, os.X_OK)) else "/bin/sh"

    pid, master_fd = pty.fork()
    if pid == 0:
        # Child process: session & process group leader created by pty.fork()
        try:
            os.chdir(cwd)
        except OSError:
            pass
        try:
            set_winsize(0, rows, cols)
        except OSError:
            pass
        base = os.path.basename(shell)
        argv = [shell, "-i"] if base in ("bash", "zsh", "fish", "ash", "dash") else [shell]
        try:
            os.execvp(shell, argv)
        except OSError:
            os.execvp("/bin/sh", ["/bin/sh"])
        os._exit(127)

    # Parent controller process
    child_pgid = pid
    stop_reason = ""
    exit_status = None

    def handle_signal(_signum, _frame):
        nonlocal stop_reason
        if not stop_reason:
            stop_reason = "signal_terminated"

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)
    signal.signal(signal.SIGHUP, handle_signal)

    try:
        set_winsize(master_fd, rows, cols)
    except OSError:
        pass

    os.set_blocking(master_fd, False)
    stdin_fd = sys.stdin.fileno()
    os.set_blocking(stdin_fd, False)

    emit({"type": "ready", "pid": pid, "cwd": cwd, "cols": cols, "rows": rows})

    utf8_decoder = codecs.getincrementaldecoder("utf-8")("replace")
    stdin_buf = b""
    stdin_eof = False
    pty_eof = False

    try:
        while not stop_reason and not pty_eof:
            read_fds = [master_fd]
            if not stdin_eof:
                read_fds.append(stdin_fd)
            try:
                ready_r, _, _ = select.select(read_fds, [], [], 0.15)
            except InterruptedError:
                continue

            if master_fd in ready_r:
                while True:
                    try:
                        chunk = os.read(master_fd, 16384)
                        if not chunk:
                            pty_eof = True
                            break
                        text = utf8_decoder.decode(chunk, final=False)
                        if text:
                            emit({"type": "output", "data": text})
                    except BlockingIOError:
                        break
                    except OSError as exc:
                        if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                            break
                        # Linux PTY raises EIO when slave side closes
                        pty_eof = True
                        break

            if stdin_fd in ready_r:
                while True:
                    try:
                        chunk = os.read(stdin_fd, 16384)
                        if not chunk:
                            stdin_eof = True
                            stop_reason = "stdin_closed"
                            break
                        stdin_buf += chunk
                    except BlockingIOError:
                        break
                    except OSError as exc:
                        if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                            break
                        stdin_eof = True
                        stop_reason = "stdin_error"
                        break

                while b"\n" in stdin_buf:
                    raw_line, stdin_buf = stdin_buf.split(b"\n", 1)
                    line = raw_line.decode("utf-8", errors="replace").strip()
                    if not line:
                        continue
                    try:
                        msg = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    mtype = msg.get("type")
                    if mtype == "input":
                        data = msg.get("data")
                        if isinstance(data, str) and data:
                            write_all(master_fd, data.encode("utf-8"))
                    elif mtype == "resize":
                        cols = clamp_int(msg.get("cols"), 20, 400, cols)
                        rows = clamp_int(msg.get("rows"), 5, 150, rows)
                        try:
                            set_winsize(master_fd, rows, cols)
                            os.killpg(child_pgid, signal.SIGWINCH)
                        except OSError:
                            pass
                    elif mtype == "close":
                        stop_reason = str(msg.get("reason") or "client_closed")
                        break

            # Poll child exit even if slave fd is still referenced by a background child
            try:
                wpid, status = os.waitpid(pid, os.WNOHANG)
                if wpid == pid:
                    exit_status = status
                    # Drain any final output from master_fd
                    for _ in range(16):
                        try:
                            chunk = os.read(master_fd, 16384)
                            if not chunk:
                                break
                            text = utf8_decoder.decode(chunk, final=False)
                            if text:
                                emit({"type": "output", "data": text})
                        except OSError:
                            break
                    pty_eof = True
                    break
            except ChildProcessError:
                pty_eof = True
                break

        tail = utf8_decoder.decode(b"", final=True)
        if tail:
            emit({"type": "output", "data": tail})
    finally:
        if exit_status is None:
            exit_status = terminate_process_group(child_pgid, pid)
        try:
            os.close(master_fd)
        except OSError:
            pass

    code, sig_name = parse_wait_status(exit_status)
    emit({
        "type": "exit",
        "code": code,
        "signal": sig_name,
        "reason": stop_reason or "process_exit",
    })
    return 0


if __name__ == "__main__":
    sys.exit(main())
