#!/usr/bin/env python3
"""개발용 정적 서버 — 브라우저 캐시를 완전히 비활성화한다.
사용법: python3 serve.py [포트=8765]"""
import http.server
import socketserver
import sys

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8765


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()

    def log_message(self, fmt, *args):
        sys.stderr.write("[serve] %s\n" % (fmt % args))


class ReusableTCPServer(socketserver.TCPServer):
    allow_reuse_address = True


with ReusableTCPServer(("127.0.0.1", PORT), NoCacheHandler) as httpd:
    print(f"serving at http://localhost:{PORT} (no-cache)")
    httpd.serve_forever()
