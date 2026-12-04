import base64
import errno
import fcntl
import json
import os
import pty
import selectors
import signal
import struct
import sys
import termios

command = sys.argv[1:]
child_pid, terminal = pty.fork()

if child_pid == 0:
    os.environ["TERM"] = "xterm-256color"
    os.execv(command[0], command)

def resize(cols, rows):
    fcntl.ioctl(terminal, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

def stop(_signal=None, _frame=None):
    try:
        os.killpg(child_pid, signal.SIGHUP)
    except ProcessLookupError:
        pass
    try:
        os.waitpid(child_pid, os.WNOHANG)
    except ChildProcessError:
        pass
    raise SystemExit(0)

signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
resize(80, 24)
os.set_blocking(terminal, False)
selector = selectors.DefaultSelector()
selector.register(terminal, selectors.EVENT_READ)
selector.register(sys.stdin.buffer, selectors.EVENT_READ)
pending = b""
discarding = False
write_queue = bytearray()
MAX_PENDING = 128 * 1024
MAX_WRITE_QUEUE = 256 * 1024

def update_terminal_events():
    events = selectors.EVENT_READ | (selectors.EVENT_WRITE if write_queue else 0)
    selector.modify(terminal, events)

try:
    while True:
        for key, mask in selector.select():
            if key.fileobj == terminal:
                if mask & selectors.EVENT_READ:
                    try:
                        data = os.read(terminal, 16384)
                    except BlockingIOError:
                        data = None
                    except OSError as error:
                        if error.errno != errno.EIO:
                            raise
                        data = b""
                    if data == b"":
                        sys.exit(os.waitstatus_to_exitcode(os.waitpid(child_pid, 0)[1]))
                    if data:
                        sys.stdout.buffer.write(data)
                        sys.stdout.buffer.flush()
                if (mask & selectors.EVENT_WRITE) and write_queue:
                    try:
                        written = os.write(terminal, write_queue)
                        del write_queue[:written]
                    except BlockingIOError:
                        pass
                    except OSError as error:
                        if error.errno != errno.EIO:
                            raise
                        write_queue.clear()
                    update_terminal_events()
            else:
                data = os.read(sys.stdin.fileno(), 16384)
                if not data:
                    stop()
                pending += data
                if discarding:
                    if b"\n" not in pending:
                        pending = b""
                        continue
                    pending = pending.split(b"\n", 1)[1]
                    discarding = False
                if len(pending) > MAX_PENDING and b"\n" not in pending:
                    pending = b""
                    discarding = True
                    continue
                while b"\n" in pending:
                    line, pending = pending.split(b"\n", 1)
                    try:
                        event = json.loads(line)
                    except (json.JSONDecodeError, UnicodeDecodeError):
                        continue
                    if not isinstance(event, dict):
                        continue
                    if "data" in event:
                        try:
                            to_write = base64.b64decode(event["data"], validate=True)
                        except (ValueError, TypeError):
                            continue
                        if len(write_queue) + len(to_write) <= MAX_WRITE_QUEUE:
                            write_queue.extend(to_write)
                            update_terminal_events()
                    elif isinstance(event.get("cols"), int) and isinstance(event.get("rows"), int):
                        resize(event["cols"], event["rows"])
finally:
    selector.close()
    os.close(terminal)
