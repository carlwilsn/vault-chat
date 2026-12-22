"""Inside a note's sandbox there is no network but this: 127.0.0.1:3128, handed byte for byte to the server's proxy over a
unix socket, which reaches public addresses only (server/livenote/runner.ts egress)."""
import os, socket, threading


def _pipe(a, b):
    try:
        while d := a.recv(65536):
            b.sendall(d)
    except OSError:
        pass
    finally:
        for s in (a, b):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


def start(path):
    srv = socket.create_server(("127.0.0.1", 3128))

    def serve():
        while True:
            c, _ = srv.accept()
            u = socket.socket(socket.AF_UNIX)
            try:
                u.connect(path)
            except OSError:
                c.close()
                continue
            threading.Thread(target=_pipe, args=(c, u), daemon=True).start()
            threading.Thread(target=_pipe, args=(u, c), daemon=True).start()

    threading.Thread(target=serve, daemon=True).start()
    for k in ("http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY"):
        os.environ[k] = "http://127.0.0.1:3128"
