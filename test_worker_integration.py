"""Exercise web upload -> real worker + FFmpeg (mock XXL) -> private download."""
import io
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
import wave

from test_app import Workflow, WORKER


class WorkerIntegration(unittest.TestCase):
    def test_http_with_real_worker(self):
        if not shutil.which("ffmpeg"):
            self.skipTest("FFmpeg required")
        app = Workflow("test_download_workflow")
        self.addCleanup(app.doCleanups)
        app.setUp()
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            data = io.BytesIO()
            with wave.open(data,"wb") as audio:
                audio.setnchannels(1)
                audio.setsampwidth(2)
                audio.setframerate(16000)
                audio.writeframes(bytes(16000))
            self.assertEqual(app.upload(media=data.getvalue()).status_code,303)
            jid = app.call("GET","/jobs/status",headers=app.user("alice")).json()["jobs"][0]["id"]
            engine = root/"mock-engine"
            engine.write_text("#!/usr/bin/env python3\n"+"import pathlib,sys\na=sys.argv\nassert a[a.index('--language')+1]=='ar'\nassert a[a.index('--device')+1]=='cuda'\nassert pathlib.Path(a[1]).read_bytes()[:4]==b'RIFF'\n(pathlib.Path(a[a.index('--output_dir')+1])/'normalized.srt').write_text('1\\n00:00:00,000 --> 00:00:01,000\\nHello.\\n')\n")
            engine.chmod(0o700)
            token = root/"token"
            token.write_text(WORKER)
            spool = root/"spool"
            subprocess.run([sys.executable,str(Path(__file__).with_name("worker.py")),
                            "--server",app.url.replace("http://localhost:", "http://127.0.0.1:"),
                            "--engine",str(engine),"--model-dir",td,"--spool",str(spool),
                            "--token-file",str(token),"--ffmpeg",shutil.which("ffmpeg"),
                            "--loopback-test","--once"],check=True,timeout=20)
            result = app.call("GET",f"/jobs/{jid}/download",headers=app.user("alice"))
            self.assertEqual(result.status_code,200)
            self.assertIn(b"Hello.",result.content)
            shared = app.call("GET",f"/jobs/{jid}/download",headers=app.user("bob"))
            self.assertEqual(shared.status_code,200)
            self.assertEqual(shared.content,result.content)
            self.assertEqual(app.call("GET",f"/jobs/{jid}/download").status_code,401)
            self.assertEqual(list(spool.iterdir()),[])
            self.assertEqual(list(Path(app.path,"inputs").iterdir()),[])

if __name__ == "__main__":
    unittest.main()
