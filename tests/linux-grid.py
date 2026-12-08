"""Run the debug Deck on a Linux desktop against an isolated HTTP fixture."""
import http.server
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading


class Game(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.end_headers()
        self.wfile.write(b"<title>Deck fixture</title><script>window.ticks=0;setInterval(()=>ticks++,100)</script>")


with tempfile.TemporaryDirectory(prefix="deck-grid-") as data, http.server.ThreadingHTTPServer(("127.0.0.1", 0), Game) as server:
    threading.Thread(target=server.serve_forever, daemon=True).start()
    for phase in sys.argv[2:] or ("seed", "layouts", "restore", "purge"):
        env = dict(os.environ, DECK_DATA_DIR=data, DECK_SELFTEST=phase, DECK_TEST_PORT=str(server.server_port))
        subprocess.run([Path(sys.argv[1]).resolve()], env=env, timeout=90, check=True)
