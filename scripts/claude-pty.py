"""Run only the requested Claude session in a PTY; never answer permission dialogs."""
import json, os, pty, select, signal, struct, sys, termios, fcntl

config = json.loads(sys.stdin.buffer.readline())
pid, terminal = pty.fork()
if pid == 0:
    os.chdir(config['cwd'])
    os.environ['TERM'] = 'xterm-256color'
    os.execvp('claude', ['claude', *config['args']])
fcntl.ioctl(terminal, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 140, 0, 0))
def stop(*_):
    try: os.kill(pid, signal.SIGTERM)
    except ProcessLookupError: pass
    sys.exit(0)
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
buffer = b''
try:
    while True:
        ready, _, _ = select.select([terminal, sys.stdin.fileno()], [], [], 1)
        if terminal in ready:
            try: output = os.read(terminal, 65536)
            except OSError: break
            if not output: break
            sys.stdout.buffer.write(output); sys.stdout.buffer.flush()
        if sys.stdin.fileno() in ready:
            chunk = os.read(sys.stdin.fileno(), 65536)
            if not chunk: break
            buffer += chunk
            while b'\n' in buffer:
                line, buffer = buffer.split(b'\n', 1)
                request = json.loads(line)
                text = request['prompt']
                if any(ord(c) < 32 and c not in '\n\t' for c in text):
                    raise ValueError('Control characters are not allowed in prompts')
                os.write(terminal, b'\x1b[200~' + text.encode() + b'\x1b[201~\r')
finally:
    stop()
