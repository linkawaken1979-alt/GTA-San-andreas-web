import http.server, socketserver, mimetypes, os, urllib.request

PORT = 8000
mimetypes.add_type("application/javascript", ".mjs")
mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("application/octet-stream", ".bin")

class ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True

class GameHTTPHandler(http.server.SimpleHTTPRequestHandler):
    def translate_path(self, path):
        clean = path.split("?", 1)[0].split("#", 1)[0]
        if clean == "/" and not os.path.exists(super().translate_path("/")) and os.path.exists(super().translate_path("/SAWeb.html")):
            return super().translate_path("/SAWeb.html")
        primary = super().translate_path(path)
        if os.path.exists(primary):
            return primary
        if clean.startswith("/src/"):
            alt = super().translate_path("/recomp/web" + clean)
            if os.path.exists(alt):
                return alt
        if clean.startswith("/recomp/") and not clean.startswith("/recomp/web/"):
            alt = super().translate_path("/recomp/web/" + clean[len("/recomp/"):])
            if os.path.exists(alt):
                return alt
        alt_web = super().translate_path("/recomp/web" + clean)
        if os.path.exists(alt_web):
            return alt_web
        return primary

    def do_GET(self):
        clean = self.path.split("?", 1)[0].split("#", 1)[0]
        if clean == "/favicon.ico" and not os.path.exists(super().translate_path("/favicon.ico")):
            self.send_response(204)
            self.end_headers()
            return
        target = self.translate_path(self.path)
        if not os.path.exists(target) and clean.startswith("/pack/r/") and clean.endswith(".bin"):
            try:
                os.makedirs(os.path.dirname(target), exist_ok=True)
                req = urllib.request.Request(
                    "https://san.quenq.com" + clean,
                    headers={"User-Agent": "Mozilla/5.0", "Referer": "https://san.quenq.com/"}
                )
                data = urllib.request.urlopen(req, timeout=15).read()
                if data:
                    with open(target, "wb") as f:
                        f.write(data)
            except Exception as e:
                print(f"Failed fetching {clean}: {e}")
        super().do_GET()

    def do_POST(self):
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Access-Control-Allow-Origin", "*")
        super().end_headers()

    def log_message(self, format, *args):
        msg = format % args
        if "WinError 10053" not in msg:
            super().log_message(format, *args)

with ThreadingHTTPServer(("", PORT), GameHTTPHandler) as httpd:
    print(f"Serving at http://localhost:{PORT}")
    httpd.serve_forever()
