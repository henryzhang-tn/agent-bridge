"""One PTY per local shell. Parent writes JSON lines and receives raw terminal bytes."""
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


def resize(master, cols, rows):
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def relay(master):
    os.set_blocking(master, False)
    incoming = b""
    pending = bytearray()
    while True:
        readable, writable, _ = select.select([0, master], [master] if pending else [], [])
        if 0 in readable:
            chunk = os.read(0, 16384)
            if not chunk:  # Parent closed the terminal or exited.
                return
            incoming += chunk
            while b"\n" in incoming:
                line, incoming = incoming.split(b"\n", 1)
                event = json.loads(line)
                if "text" in event:
                    pending.extend(event["text"].encode("utf-8", errors="replace"))
                else:
                    resize(master, event["cols"], event["rows"])
            if len(pending) > 256 * 1024 or len(incoming) > 128 * 1024:
                raise ValueError("Terminal input overflow")
        if master in readable:
            data = os.read(master, 32768)
            if not data:
                return
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()
        if master in writable:
            try:
                del pending[:os.write(master, pending)]
            except BlockingIOError:
                pass


def shutdown(pid, master):
    # The foreground command can be in a different process group from bash.
    groups = {pid}
    try:
        foreground = os.tcgetpgrp(master)
        if foreground > 0:
            groups.add(foreground)
    except OSError:
        pass
    for sig in (signal.SIGHUP, signal.SIGKILL):
        for group in groups:
            try:
                if os.getsid(group) == pid:
                    os.killpg(group, sig)
            except (ProcessLookupError, PermissionError):
                # Darwin can return EPERM for an already exited, unreaped process.
                pass
        if sig == signal.SIGHUP:
            # Let bash forward SIGHUP to its jobs before tearing down the tty.
            time.sleep(0.1)
    os.close(master)
    os.waitpid(pid, 0)


def terminate(*_):
    raise SystemExit(0)


if __name__ == "__main__":
    if os.getcwd() != sys.argv[1]:
        raise SystemExit("Task directory changed")
    pid, master = pty.fork()
    if pid == 0:
        # Python ignores SIGPIPE, but shell pipelines rely on its default action.
        signal.signal(signal.SIGPIPE, signal.SIG_DFL)
        os.execv("/bin/bash", ["bash", "--noprofile", "--norc", "-i"])
    try:
        for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            signal.signal(sig, terminate)
        resize(master, 100, 30)
        relay(master)
    except OSError as error:
        # Linux PTYs report EIO on slave close. A vanished parent breaks the pipe.
        if error.errno not in (errno.EIO, errno.EPIPE, errno.ECONNRESET):
            raise
    finally:
        shutdown(pid, master)
