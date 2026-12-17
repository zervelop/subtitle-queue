import sqlite3
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

import requests
from werkzeug.serving import make_server

from app import create_app

WORKER = "w" * 40
WAV = b"RIFF" + (36).to_bytes(4, "little") + b"WAVEfmt "
SRT = b"1\n00:00:00,100 --> 00:00:01,000\nHello, world.\n"


class Workflow(unittest.TestCase):
    def setUp(self):
        data = tempfile.TemporaryDirectory()
        self.addCleanup(data.cleanup)
        self.path = data.name
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "s" * 40, "WORKER_TOKEN": WORKER,
            "ORIGIN": "https://127.0.0.1", "OIDC_CLIENT_ID": "mock-client",
            "OIDC_CLIENT_SECRET": "mock-client-secret", "OIDC_ISSUER": "https://id.example.invalid", "GROUP": "subtitle-queue",
            "DATA": data.name, "MAX_UPLOAD": 1024 * 1024,
        })
        server = make_server("127.0.0.1", 0, self.app, threaded=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join, 3)
        self.addCleanup(server.shutdown)
        self.url = f"http://127.0.0.1:{server.server_port}"

    def call(self, method, path, **kwargs):
        return requests.request(method, self.url + path, timeout=5, allow_redirects=False, **kwargs)

    def user(self, name):
        # Inject a session *only here*, not through a production route.
        token = self.app.session_interface.get_signing_serializer(self.app).dumps(
            {"sub": name, "csrf": "csrf", "expires": int(time.time())+600}
        )
        return {"Cookie":"__Host-subtitle-queue=" + token}

    def upload(self, name="alice", media=WAV, filename="Recording.wav", csrf="csrf", language="ar"):
        return self.call("POST","/jobs",headers=self.user(name),
                         data={"csrf":csrf,"language":language}, files={"file":(filename,media)})

    def worker(self, method, path, lease=None, **kwargs):
        headers = {"Authorization":"Bearer " + WORKER}
        if lease is not None:
            headers["X-Job-Lease"] = lease
        return self.call(method,"/worker/" + path,headers=headers,**kwargs)

    def workflow(self):
        self.assertEqual(self.upload().status_code,303)
        job = self.worker("POST","claim").json()
        self.assertEqual(job["language"],"ar")
        self.assertEqual(job["model"],"large-v3")
        self.assertRegex(job["id"],r"^[0-9a-f]{32}$")
        return job["id"],job["lease"]

    def test_download_workflow(self):
        upload_bytes = WAV + b"x" * 150_000
        self.assertEqual(self.upload(media=upload_bytes).status_code,303)
        job = self.worker("POST","claim").json()
        prefix = "jobs/" + job["id"] + "/"
        lease = job["lease"]
        self.assertEqual(self.worker("POST","claim").status_code,204)
        self.assertEqual(self.worker("POST",prefix+"heartbeat",lease).status_code,204)
        self.assertEqual(self.call("GET","/worker/"+prefix+"input",headers=self.user("bob")).status_code,401)
        self.assertEqual(self.call("GET","/"+prefix+"input",headers=self.user("bob")).status_code,404)
        self.assertEqual(self.call("GET","/jobs/status").status_code,401)
        self.assertIn("Recording.wav",self.call("GET","/",headers=self.user("bob")).text)
        self.assertNotIn("Recording.wav",self.call("GET","/").text)
        for viewer in ("alice", "bob"):
            jobs = self.call("GET","/jobs/status",headers=self.user(viewer)).json()["jobs"]
            self.assertEqual([row["id"] for row in jobs],[job["id"]])
            self.assertEqual(jobs[0]["status"],"working")
            self.assertNotIn("owner",jobs[0])

        response = self.worker("GET",prefix+"input",lease)
        self.assertEqual(response.headers["X-Media-Extension"],"wav")
        self.assertEqual(response.content,upload_bytes)
        self.assertEqual(self.worker("POST",prefix+"complete",lease,data=b"not srt").status_code,422)
        self.assertEqual(self.worker("POST",prefix+"complete",lease,data=SRT).status_code,204)
        final = self.call("GET","/"+prefix+"download",headers=self.user("alice"))
        self.assertEqual(final.content,SRT)
        self.assertIn("attachment",final.headers["Content-Disposition"])
        self.assertEqual(final.headers["Cache-Control"],"no-store")
        self.assertEqual(self.call("GET","/"+prefix+"download",headers=self.user("bob")).content,SRT)
        self.assertEqual(self.call("GET","/"+prefix+"download").status_code,401)
        with sqlite3.connect(self.path + "/queue.sqlite3") as db:
            db.execute("UPDATE jobs SET finished=0")
        self.assertEqual(self.call("GET","/"+prefix+"download",headers=self.user("bob")).status_code,404)
        self.assertEqual(self.call("GET","/jobs/status",headers=self.user("bob")).json(),{"jobs":[]})

    def test_denials_limits_and_queue(self):
        self.assertEqual(self.call("GET","/healthz").status_code,204)
        self.assertEqual(self.call("POST","/worker/claim").status_code,401)
        self.assertEqual(self.call("POST","/jobs").status_code,401)
        self.assertEqual(self.upload(csrf="forged").status_code,403)
        self.assertEqual(self.upload(language="--unsafe").status_code,400)
        self.assertEqual(self.upload(media=b"MZ"+WAV).status_code,415)
        self.assertEqual(self.upload(filename="payload.exe").status_code,415)
        self.assertEqual(self.upload(media=WAV+b"x"*(1024*1024)).status_code,413)
        for _ in range(8):
            self.assertEqual(self.upload().status_code,303)
        self.assertEqual(self.upload(name="bob").status_code,429)

    def test_competing_uploads_share_global_slot_limit(self):
        self.app.config["MAX_ACTIVE_JOBS"] = 1
        with ThreadPoolExecutor(max_workers=2) as pool:
            jobs = [pool.submit(self.upload,name=name) for name in ("alice","bob")]
            outcomes = sorted(job.result().status_code for job in jobs)
        self.assertEqual(outcomes,[303,429])
        with sqlite3.connect(self.path + "/queue.sqlite3") as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM upload_slots").fetchone()[0],0)

    def test_retained_result_and_active_reservations_count_toward_one_limit(self):
        # Account for existing SRT plus the new file and a 4 MiB SRT allowance.
        self.app.config["MAX_RETAINED"] = (4 * 1024 * 1024) + 32_768
        media = WAV + bytes(20_000)
        jid, lease = self.workflow()
        srt = SRT + b"x" * 16_384
        self.assertEqual(self.worker("POST",f"jobs/{jid}/complete",lease,data=srt).status_code,204)
        self.assertEqual(self.upload(name="bob",media=media).status_code,429)
        with sqlite3.connect(self.path + "/queue.sqlite3") as db:
            db.execute("UPDATE jobs SET finished=0")
        self.assertEqual(self.upload(name="bob",media=media).status_code,303)
        self.assertEqual(self.upload(media=WAV).status_code,429)
        with sqlite3.connect(self.path + "/queue.sqlite3") as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM upload_slots").fetchone()[0],0)

    def test_leases_retry_and_cleanup(self):
        jid,old = self.workflow()
        prefix = "jobs/" + jid + "/"
        with sqlite3.connect(self.path + "/queue.sqlite3") as db:
            db.execute("UPDATE jobs SET lease_end=0")
        self.assertEqual(self.worker("GET",prefix+"input",old).status_code,409)
        new = self.worker("POST","claim").json()
        self.assertEqual(new["id"],jid)
        self.assertNotEqual(new["lease"],old)
        self.assertEqual(self.worker("POST",prefix+"complete",old,data=SRT).status_code,409)
        self.assertEqual(self.worker("POST",prefix+"fail",new["lease"]).status_code,204)
        jobs = self.call("GET","/jobs/status",headers=self.user("bob")).json()["jobs"]
        self.assertEqual([(j["id"],j["status"]) for j in jobs],[(jid,"failed")])
        with sqlite3.connect(self.path + "/queue.sqlite3") as db:
            db.execute("UPDATE jobs SET finished=0")
        self.assertEqual(self.worker("POST","claim").status_code,204)
        self.assertEqual(self.call("GET","/jobs/status",headers=self.user("alice")).json(),{"jobs":[]})

    def test_oidc_member_gate_and_browser_ui(self):
        from authlib.integrations.flask_client.apps import FlaskOAuth2App
        base = {"iss":"https://id.example.invalid","sub":"example-user"}
        with patch.object(FlaskOAuth2App, "authorize_access_token", return_value={"userinfo": base}):
            self.assertEqual(self.call("GET","/auth/callback").status_code,403)
        with patch.object(FlaskOAuth2App, "authorize_access_token",
                          return_value={"userinfo": {**base, "groups":["subtitle-queue"]}}):
            response = self.call("GET","/auth/callback")
            self.assertEqual(response.status_code,303)
            cookie = response.headers["Set-Cookie"]
            self.assertIn("Secure",cookie)
            self.assertIn("HttpOnly",cookie)
            self.assertIn("SameSite=Lax",cookie)
        page = self.call("GET","/",headers=self.user("alice"))
        self.assertIn("New transcription",page.text)
        self.assertIn("No transcriptions yet",page.text)
        self.assertIn("frame-ancestors 'none'",page.headers["Content-Security-Policy"])
        login = self.call("GET","/")
        self.assertIn("Sign in with Pocket ID",login.text)
        self.assertNotIn("New transcription",login.text)
        self.assertEqual(self.call("GET","/static/style.css").status_code,200)


if __name__ == "__main__":
    unittest.main()
