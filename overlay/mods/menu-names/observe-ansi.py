#!/usr/bin/env python3
"""Read-only first-paint ANSI observer via `hc attach --observe <terminal>`.

Never types into or resizes the target terminal; exits in ~40ms once the
initial screen paint settles. Outputs raw UTF-8 ANSI bytes to stdout.
"""
import fcntl
import os
import pty
import select
import shutil
import struct
import subprocess
import sys
import termios
import time


def find_hc():
    p = shutil.which("hc")
    if p:
        return p
    home = os.path.expanduser("~")
    for cand in (
        os.path.join(home, ".local", "bin", "hc"),
        "/opt/homebrew/bin/hc",
        "/usr/local/bin/hc",
    ):
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return "hc"


def main():
    if len(sys.argv) < 2 or not sys.argv[1].strip():
        return 0
    term = sys.argv[1].strip()
    hc_bin = find_hc()
    master, slave = pty.openpty()
    try:
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
    except OSError:
        pass
    env = {
        k: v
        for k, v in os.environ.items()
        if k not in ("HC_TERMINAL_ID", "HC_SCOPE", "HC_TERMINAL_SOCKET")
    }
    proc = subprocess.Popen(
        [hc_bin, "attach", "--observe", term],
        stdin=slave,
        stdout=slave,
        stderr=slave,
        env=env,
        close_fds=True,
    )
    os.close(slave)
    buf = bytearray()
    replied = False
    deadline = time.monotonic() + 0.35
    last_rx = time.monotonic()
    try:
        while time.monotonic() < deadline:
            r, _, _ = select.select([master], [], [], 0.015)
            if r:
                try:
                    chunk = os.read(master, 65536)
                except OSError:
                    break
                if not chunk:
                    break
                buf.extend(chunk)
                last_rx = time.monotonic()
                if not replied and b"\x1b[c" in buf:
                    replied = True
                    try:
                        os.write(
                            master,
                            b"\x1b]10;rgb:0000/0000/0000\x1b\\"
                            b"\x1b]11;rgb:ffff/ffff/ffff\x1b\\"
                            b"\x1b]12;rgb:0000/0000/0000\x1b\\"
                            b"\x1b[6;16;8t\x1b[?62;c",
                        )
                    except OSError:
                        break
            elif replied and len(buf) > 100 and (time.monotonic() - last_rx) > 0.025:
                break
    finally:
        try:
            proc.kill()
            proc.wait(timeout=0.5)
        except Exception:
            pass
        try:
            os.close(master)
        except OSError:
            pass

    if buf:
        sys.stdout.buffer.write(buf)
        sys.stdout.buffer.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
