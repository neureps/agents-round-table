"""Persistent per-session PTY host. The private socket survives web server restarts."""
import fcntl
import json
import os
import pty
import select
import signal
import socket
import struct
import sys
import termios
import time

config = json.load(open(sys.argv[1]))
endpoint = config['socket']
os.umask(0o077)
lock = open(endpoint + '.lock', 'a')
try:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(0)
try:
    os.unlink(endpoint)
except FileNotFoundError:
    pass
listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
listener.bind(endpoint)
listener.listen(4)
pid, terminal = pty.fork()
if pid == 0:
    os.chdir(config['cwd'])
    os.environ['TERM'] = 'xterm-256color'
    for key in config.get('clearEnv', []):
        os.environ[key] = ''
    os.execvp(config.get('command', 'claude'), [config.get('command', 'claude'), *config['args']])
fcntl.ioctl(terminal, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 140, 0, 0))
os.set_blocking(terminal, False)
pending = b''
requests = {}
running = True
started_at = int(time.time() * 1000)

def stop(*_):
    global running
    running = False

signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
try:
    while running:
        ready, writable, _ = select.select([terminal, listener], [terminal] if pending else [], [], 1)
        if terminal in writable:
            try:
                pending = pending[os.write(terminal, pending):]
            except BlockingIOError:
                pass
        if terminal in ready:
            try:
                chunk = os.read(terminal, 65536)
            except OSError:
                break
            if not chunk:
                break
            # Drain terminal output without persisting credentials or conversation text.
            pass
        if listener in ready:
            connection, _ = listener.accept()
            try:
                connection.settimeout(2)
                data = b''
                while b'\n' not in data:
                    chunk = connection.recv(65536)
                    if not chunk or len(data) + len(chunk) > 256000:
                        raise ValueError('Invalid request size')
                    data += chunk
                request = json.loads(data.split(b'\n', 1)[0])
                if request['op'] == 'status':
                    answer = {'alive': True, 'nativeId': config['nativeId'], 'cwd': config['cwd'], 'pid': pid, 'startedAt': started_at}
                elif request['op'] == 'prompt':
                    text = request['prompt']
                    key = request['id']
                    if not isinstance(text, str) or any(ord(c) < 32 and c not in '\n\t' for c in text):
                        raise ValueError('Invalid prompt')
                    if key in requests and requests[key] != text:
                        raise ValueError('Request id collision')
                    duplicate = key in requests
                    if not duplicate:
                        requests[key] = text
                        payload = b'\x1b[200~' + text.encode() + b'\x1b[201~\r'
                        pending += payload
                    answer = {'accepted': True, 'duplicate': duplicate}
                elif request['op'] == 'stop':
                    running = False
                    answer = {'stopping': True}
                else:
                    raise ValueError('Unsupported operation')
                connection.sendall(json.dumps(answer).encode() + b'\n')
            except (OSError, ValueError, KeyError, TypeError):
                try:
                    connection.sendall(b'{"error":"Host request failed"}\n')
                except OSError:
                    pass
            finally:
                connection.close()
finally:
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    listener.close()
    try:
        os.unlink(endpoint)
    except FileNotFoundError:
        pass
