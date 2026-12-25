#!/usr/bin/env python3
"""no-cache 静态服务器（开发用）：根治浏览器缓存旧模块问题"""
import http.server, socketserver, os, sys

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8874
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)))

class NoCache(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)
    def end_headers(self):
        self.send_header('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
        self.send_header('Pragma', 'no-cache')
        super().end_headers()

with socketserver.ThreadingTCPServer(('127.0.0.1', PORT), NoCache) as httpd:
    print(f'serving {ROOT} at http://127.0.0.1:{PORT} (no-cache)')
    httpd.serve_forever()
