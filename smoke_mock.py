import http.server
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import wave

TOKEN = "t"*48
LEASE = "r"*32
JOB_ID = "a"*32
result = {}
class Mock(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        assert self.headers.get("Authorization") == "Bearer "+TOKEN
        if self.path == "/worker/claim":
            import json
            b = json.dumps(dict(id=JOB_ID,language="en",model="large-v3",lease=LEASE)).encode()
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b)
        else:
            assert self.headers.get("X-Job-Lease") == LEASE
            result[self.path.rsplit("/",1)[1]] = self.rfile.read(int(self.headers.get("Content-Length",0)))
            self.send_response(204)
            self.end_headers()
    def do_GET(self):
        assert self.path == f"/worker/jobs/{JOB_ID}/input"
        assert self.headers.get("X-Job-Lease") == LEASE
        self.send_response(200)
        self.send_header("X-Media-Extension","wav")
        self.end_headers()
        self.wfile.write(media)

with tempfile.TemporaryDirectory() as td, http.server.ThreadingHTTPServer(("127.0.0.1",0),Mock) as api:
    root=Path(td)
    f=root/"sample.wav"
    with wave.open(str(f),"wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000); w.writeframes(bytes(16000))
    media=f.read_bytes()
    key=root/"token"; key.write_text(TOKEN)
    engine=root/"mock-engine"
    engine.write_text("#!/usr/bin/env python3\n"+"import pathlib,sys\na=sys.argv\nassert a[a.index('--device')+1]=='cuda'\nassert pathlib.Path(a[1]).read_bytes()[:4]==b'RIFF'\nd=pathlib.Path(a[a.index('--output_dir')+1]); (d/'normalized.srt').write_text('1\\n00:00:00,000 --> 00:00:01,000\\nHello.\\n')\n")
    engine.chmod(0o700)
    threading.Thread(target=api.serve_forever,daemon=True).start()
    subprocess.run([sys.executable, "worker.py", "--engine", str(engine), "--model-dir",td,
                    "--spool",str(root/"spool"),"--server",f"http://127.0.0.1:{api.server_port}",
                    "--token-file",str(key),"--ffmpeg",shutil.which("ffmpeg"),"--loopback-test","--once"],check=True)
    assert b"Hello." in result["complete"]
    assert not list((root/"spool").iterdir())
    print("PASS: claim, lease, WAV normalization, CUDA argument, SRT and file cleanup")
