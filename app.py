import hmac
import os
import re
import secrets
import shutil
import sqlite3
import time
from contextlib import contextmanager
from datetime import timedelta
from pathlib import Path
from urllib.parse import urlsplit

import click
from authlib.integrations.flask_client import OAuth
from flask import Flask, abort, flash, redirect, render_template, request, send_file, session, url_for
from werkzeug.middleware.proxy_fix import ProxyFix

LANGUAGES = {"auto": "Detect automatically", "en": "English", "ar": "Arabic",
             "ms": "Malay", "id": "Indonesian", "fr": "French", "de": "German",
             "es": "Spanish", "tr": "Turkish", "ur": "Urdu"}
KINDS = {
    "mp4": "mp4", "m4a": "mp4", "mov": "mp4", "mkv": "ebml", "webm": "ebml",
    "mp3": "mp3", "wav": "wav", "ogg": "ogg", "opus": "ogg", "flac": "flac",
}
MODEL = "large-v3"
OUTPUT_MAX = 4 * 1024 * 1024
UPLOAD_MAX = 80 * 1024 * 1024
RETAINED_MAX = 384 * 1024 * 1024
MAX_ACTIVE_JOBS = 8
UPLOAD_SLOT_SECONDS = 20 * 60
LEASE_SECONDS = 180
ATTEMPTS = 3


def media_matches(ext, head):
    kind = KINDS.get(ext)
    if kind == "mp4":
        return head[4:8] == b"ftyp"
    if kind == "ebml":
        return head.startswith(bytes.fromhex("1a45dfa3"))
    if kind == "mp3":
        return head.startswith(b"ID3") or len(head) > 2 and head[0] == 255 and head[1] & 0xe0 == 0xe0
    if kind == "wav":
        return head[:4] in {b"RIFF", b"RF64"} and head[8:12] == b"WAVE"
    return bool(kind and head.startswith({"ogg": b"OggS", "flac": b"fLaC"}[kind]))


def create_app(overrides=None):
    os.umask(0o077)
    app = Flask(__name__)
    app.config.update(
        SECRET_KEY=os.environ.get("SUBTITLE_QUEUE_SESSION_SECRET", ""),
        WORKER_TOKEN=os.environ.get("SUBTITLE_QUEUE_WORKER_TOKEN", ""),
        OIDC_ISSUER=os.environ.get("SUBTITLE_QUEUE_OIDC_ISSUER", ""),
        OIDC_CLIENT_ID=os.environ.get("SUBTITLE_QUEUE_OIDC_CLIENT_ID", ""),
        OIDC_CLIENT_SECRET=os.environ.get("SUBTITLE_QUEUE_OIDC_CLIENT_SECRET", ""),
        GROUP=os.environ.get("SUBTITLE_QUEUE_OIDC_GROUP", "subtitle-queue"),
        ALLOWED_SUBJECTS=os.environ.get("SUBTITLE_QUEUE_OIDC_SUBJECTS", ""),
        ORIGIN=os.environ.get("SUBTITLE_QUEUE_PUBLIC_ORIGIN", ""),
        DATA=os.environ.get("SUBTITLE_QUEUE_DATA_DIR", "./instance"),
        MAX_UPLOAD=int(os.environ.get("SUBTITLE_QUEUE_MAX_UPLOAD_MIB", "80")) * 1024 * 1024,
        RETENTION_HOURS=int(os.environ.get("SUBTITLE_QUEUE_RETENTION_HOURS", "24")),
        MAX_ACTIVE_JOBS=MAX_ACTIVE_JOBS,
        MAX_RETAINED=RETAINED_MAX,
        MAX_FORM_MEMORY_SIZE=256 * 1024,
        MAX_FORM_PARTS=5,
        SESSION_COOKIE_NAME="__Host-subtitle-queue",
        SESSION_COOKIE_SECURE=True,
        SESSION_COOKIE_HTTPONLY=True,
        SESSION_COOKIE_SAMESITE="Lax",
        PERMANENT_SESSION_LIFETIME=timedelta(hours=2),
        SESSION_REFRESH_EACH_REQUEST=False,
    )
    if overrides:
        app.config.update(overrides)
    c = app.config
    c["MAX_CONTENT_LENGTH"] = c["MAX_UPLOAD"] + 128 * 1024
    origin = urlsplit(c["ORIGIN"])
    if (origin.scheme != "https" or not origin.hostname or origin.path or origin.query or
            origin.fragment or origin.username or origin.password):
        raise RuntimeError("SUBTITLE_QUEUE_PUBLIC_ORIGIN must be the exact HTTPS origin with no trailing slash")
    issuer_url = c["OIDC_ISSUER"]
    if not re.fullmatch(r"https://(?:[A-Za-z0-9-]+\.)*[A-Za-z0-9-]+(?::[0-9]{1,5})?", issuer_url):
        raise RuntimeError("SUBTITLE_QUEUE_OIDC_ISSUER must be a trusted HTTPS origin with no trailing slash")
    try:
        urlsplit(issuer_url).port
    except ValueError as err:
        raise RuntimeError("Invalid OIDC issuer port") from err
    c["TRUSTED_HOSTS"] = [origin.hostname]
    if any(len(c[key]) < 32 for key in ("SECRET_KEY", "WORKER_TOKEN")) or c["SECRET_KEY"] == c["WORKER_TOKEN"]:
        raise RuntimeError("Set distinct random SUBTITLE_QUEUE_SESSION_SECRET and SUBTITLE_QUEUE_WORKER_TOKEN (32+ characters)")
    subjects = frozenset(c["ALLOWED_SUBJECTS"].split())
    if not c["OIDC_CLIENT_ID"] or not c["OIDC_CLIENT_SECRET"] or not (c["GROUP"] or subjects):
        raise RuntimeError("Pocket ID credentials plus a group or explicit subjects are required")
    if not (1024 <= c["MAX_UPLOAD"] <= UPLOAD_MAX and 1 <= c["RETENTION_HOURS"] <= 24
            and 1 <= c["MAX_ACTIVE_JOBS"] <= MAX_ACTIVE_JOBS
            and OUTPUT_MAX <= c["MAX_RETAINED"] <= RETAINED_MAX):
        raise RuntimeError("Limits exceed the allowed upload, queue, storage, or retention bounds")
    data = Path(c["DATA"]).resolve()
    inputs, outputs = data / "inputs", data / "outputs"
    for directory in (data, inputs, outputs):
        directory.mkdir(parents=True, mode=0o700, exist_ok=True)
        if directory.stat().st_mode & 0o077:
            raise RuntimeError("Data directories must be owner-only (chmod 700)")
    if os.environ.get("SUBTITLE_QUEUE_TRUST_ONE_PROXY") == "1":
        app.wsgi_app = ProxyFix(app.wsgi_app, x_proto=1)
    dbfile = data / "queue.sqlite3"

    @contextmanager
    def database(write=False):
        db = sqlite3.connect(dbfile, timeout=15, isolation_level=None)
        db.row_factory = sqlite3.Row
        try:
            if write:
                db.execute("BEGIN IMMEDIATE")
            yield db
            if write:
                db.commit()
        except BaseException:
            if write:
                db.rollback()
            raise
        finally:
            db.close()

    with database() as db:
        db.execute("PRAGMA journal_mode=WAL")
        db.executescript("""
          CREATE TABLE IF NOT EXISTS jobs (
            id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL,
            ext TEXT NOT NULL, bytes INTEGER NOT NULL, language TEXT NOT NULL,
            status TEXT NOT NULL, created INTEGER NOT NULL, finished INTEGER,
            attempts INTEGER NOT NULL DEFAULT 0, lease TEXT, lease_end INTEGER
          );
          CREATE INDEX IF NOT EXISTS queue_order ON jobs(status,created);
          CREATE INDEX IF NOT EXISTS by_owner ON jobs(owner,created);
          CREATE UNIQUE INDEX IF NOT EXISTS one_active_lease ON jobs(status) WHERE status='working';
          CREATE TABLE IF NOT EXISTS upload_slots (
            id TEXT PRIMARY KEY, started INTEGER NOT NULL, reserved INTEGER NOT NULL
          );
        """)

    oauth = OAuth(app)
    oidc = oauth.register(
        name="pocket_id", client_id=c["OIDC_CLIENT_ID"], client_secret=c["OIDC_CLIENT_SECRET"],
        server_metadata_url=issuer_url + "/.well-known/openid-configuration",
        client_kwargs={"scope": "openid profile groups" if c["GROUP"] else "openid profile",
                       "code_challenge_method": "S256"},
    )

    @app.after_request
    def headers(response):
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()"
        response.headers["Content-Security-Policy"] = (
            "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; "
            "base-uri 'none'; frame-ancestors 'none'; form-action 'self' " + issuer_url
        )
        if request.is_secure:
            response.headers["Strict-Transport-Security"] = "max-age=31536000"
        return response

    def now():
        return int(time.time())

    def subject():
        if session.get("expires", 0) > now():
            return session.get("sub")
        return None

    def csrf_token():
        if "csrf" not in session:
            session["csrf"] = secrets.token_urlsafe(24)
        return session["csrf"]

    def check_csrf():
        expected, actual = session.get("csrf"), request.form.get("csrf", "")
        if not expected or not hmac.compare_digest(expected.encode(), actual.encode()):
            abort(403)

    def purge(db, stamp):
        expired = db.execute(
            "SELECT id,ext FROM jobs WHERE status IN ('ready','failed') AND finished <= ?",
            (stamp - c["RETENTION_HOURS"] * 3600,),
        ).fetchall()
        for job in expired:
            (inputs / (job["id"] + "." + job["ext"])).unlink(missing_ok=True)
            (outputs / (job["id"] + ".srt")).unlink(missing_ok=True)
            db.execute("DELETE FROM jobs WHERE id=?", (job["id"],))
        return len(expired)

    def recover(db, stamp):
        db.execute("""UPDATE jobs SET status='failed', finished=?, lease=NULL, lease_end=NULL
                      WHERE status IN ('queued','working') AND created <= ?
                      AND (lease_end IS NULL OR lease_end <= ?)""",
                   (stamp, stamp - c["RETENTION_HOURS"] * 3600, stamp))
        db.execute("""UPDATE jobs SET status=CASE WHEN attempts >= ? THEN 'failed' ELSE 'queued' END,
                      finished=CASE WHEN attempts >= ? THEN ? ELSE NULL END,
                      lease=NULL,lease_end=NULL WHERE status='working' AND lease_end <= ?""",
                   (ATTEMPTS, ATTEMPTS, stamp, stamp))
        # Inputs of exhausted or overdue jobs have no further consumer.
        failed_jobs = db.execute("SELECT id,ext FROM jobs WHERE status='failed'")
        for job in failed_jobs:
            remove_input(job)

    def remove_input(job):
        try:
            (inputs / (job["id"] + "." + job["ext"])).unlink(missing_ok=True)
        except OSError:
            app.logger.warning("Deferred cleanup of terminal input")

    def retained_bytes():
        # Count actual source and result files so an interrupted cleanup or orphan
        # still consumes quota. Call only under the same database lock as file writes.
        size = 0
        for directory in (inputs, outputs):
            for path in directory.iterdir():
                try:
                    if path.is_file():
                        size += path.stat().st_size
                except FileNotFoundError:
                    pass
        return size

    def reserve_upload(jid, incoming_size):
        stamp = now()
        with database(write=True) as db:
            recover(db, stamp)
            purge(db, stamp)
            db.execute("DELETE FROM upload_slots WHERE started <= ?", (stamp - UPLOAD_SLOT_SECONDS,))
            active = db.execute("SELECT COUNT(*) FROM jobs WHERE status IN ('queued','working')").fetchone()[0]
            slots = db.execute("SELECT COUNT(*), COALESCE(SUM(reserved),0) FROM upload_slots").fetchone()
            if active + slots[0] >= c["MAX_ACTIVE_JOBS"]:
                return False
            reserved = incoming_size + OUTPUT_MAX
            if retained_bytes() + active * OUTPUT_MAX + slots[1] + reserved > c["MAX_RETAINED"]:
                return False
            db.execute("INSERT INTO upload_slots VALUES (?,?,?)", (jid, stamp, reserved))
        return True

    def shared_jobs(db):
        return db.execute("""SELECT id,name,language,status FROM jobs
                             WHERE finished IS NULL OR finished > ?
                             ORDER BY created DESC,rowid DESC""",
                          (now() - c["RETENTION_HOURS"] * 3600,)).fetchall()

    @app.cli.command("purge")
    def purge_command():
        stamp = now()
        with database(write=True) as db:
            recover(db, stamp)
            count = purge(db, stamp)
            db.execute("DELETE FROM upload_slots WHERE started <= ?", (stamp - UPLOAD_SLOT_SECONDS,))
            # Reclaim crash-orphaned files after an hour, under the same lock as publication.
            ids = {row["id"] for row in db.execute("SELECT id FROM jobs")}
            orphans = 0
            for directory in (inputs, outputs):
                for entry in directory.iterdir():
                    if entry.is_file() and entry.stat().st_mtime < stamp - 3600 and entry.stem not in ids:
                        entry.unlink(missing_ok=True)
                        orphans += 1
        click.echo(f"Expired jobs: {count}; orphaned files: {orphans}")

    @app.get("/")
    def home():
        user = subject()
        jobs = []
        if user:
            with database() as db:
                jobs = shared_jobs(db)
        return render_template("home.html", user=user, jobs=jobs, languages=LANGUAGES,
                               csrf=csrf_token(), upload_mib=c["MAX_UPLOAD"] // (1024 * 1024),
                               retention=c["RETENTION_HOURS"], extensions=",".join("." + k for k in KINDS))

    @app.post("/login")
    def login():
        check_csrf()
        metadata = oidc.load_server_metadata()
        if metadata.get("issuer") != issuer_url:
            abort(502)
        return oidc.authorize_redirect(c["ORIGIN"] + url_for("callback"))

    @app.get("/auth/callback")
    def callback():
        try:
            token = oidc.authorize_access_token()
        except Exception as error:
            app.logger.warning("Pocket ID callback failed: %s", type(error).__name__)
            abort(403)
        # Authlib verifies ID token signature, nonce, issuer, expiry and audience.
        identity = token.get("userinfo")
        if not identity or identity.get("iss") != issuer_url:
            abort(403)
        sub = identity.get("sub")
        groups = identity.get("groups")
        if not isinstance(sub, str) or not sub or len(sub) > 255:
            abort(403)
        if subjects and sub not in subjects:
            abort(403)
        if c["GROUP"] and (not isinstance(groups, list) or c["GROUP"] not in groups):
            abort(403)
        session.clear()
        session.permanent = True
        session["sub"] = sub
        session["expires"] = now() + 2 * 3600
        return redirect(url_for("home"), 303)

    @app.post("/logout")
    def logout():
        check_csrf()
        session.clear()
        return redirect(url_for("home"), 303)

    @app.post("/jobs")
    def upload():
        user = subject()
        if not user:
            abort(401)
        if request.mimetype != "multipart/form-data":
            abort(400)
        length = request.content_length
        if length is not None and length > c["MAX_CONTENT_LENGTH"]:
            abort(413)
        incoming_size = min(length, c["MAX_UPLOAD"]) if length is not None else c["MAX_UPLOAD"]
        jid = secrets.token_hex(16)
        if not reserve_upload(jid, incoming_size):
            abort(429)
        published = False
        try:
            check_csrf()
            upload = request.files.get("file")
            language = request.form.get("language")
            if language not in LANGUAGES or not upload or not upload.filename:
                abort(400)
            raw = re.split(r"[/\\\\]", upload.filename)[-1]
            name = "".join(ch for ch in raw if ch.isprintable()).strip()[-160:]
            ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
            if not media_matches(ext, upload.stream.read(16)):
                abort(415)
            upload.stream.seek(0, 2)
            size = upload.stream.tell()
            upload.stream.seek(0)
            if not 0 < size <= incoming_size:
                abort(413)
            path = inputs / f"{jid}.{ext}"
            with database(write=True) as db:
                stamp = now()
                if not db.execute("SELECT 1 FROM upload_slots WHERE id=? AND started>?",
                                  (jid, stamp - UPLOAD_SLOT_SECONDS)).fetchone():
                    abort(408)
                try:
                    with path.open("xb") as target:
                        shutil.copyfileobj(upload.stream, target, 1024 * 1024)
                        target.flush()
                        os.fsync(target.fileno())
                    db.execute("""INSERT INTO jobs(id,owner,name,ext,bytes,language,status,created)
                                  VALUES (?,?,?,?,?,?,'queued',?)""",
                               (jid, user, name, ext, size, language, stamp))
                    db.execute("DELETE FROM upload_slots WHERE id=?", (jid,))
                except BaseException:
                    path.unlink(missing_ok=True)
                    raise
            published = True
        finally:
            if not published:
                with database(write=True) as db:
                    db.execute("DELETE FROM upload_slots WHERE id=?", (jid,))
        flash("Upload received. Your transcription is in the queue.")
        return redirect(url_for("home"), 303)

    @app.get("/jobs/status")
    def status():
        user = subject()
        if not user:
            abort(401)
        with database() as db:
            rows = shared_jobs(db)
        return {"jobs": [{**dict(row), "language_label": LANGUAGES.get(row["language"], row["language"])}
                         for row in rows]}

    @app.get("/jobs/<jid>/download")
    def download(jid):
        user = subject()
        if not user:
            abort(401)
        if not re.fullmatch(r"[a-f0-9]{32}", jid):
            abort(404)
        with database() as db:
            row = db.execute("SELECT name,finished FROM jobs WHERE id=? AND status='ready'",
                             (jid,)).fetchone()
        if not row or row["finished"] <= now() - c["RETENTION_HOURS"] * 3600:
            abort(404)
        path = outputs / (jid + ".srt")
        if not path.is_file():
            abort(404)
        name = row["name"].rsplit(".", 1)[0].strip() or "transcript"
        try:
            return send_file(path, as_attachment=True, download_name=name + ".srt",
                             mimetype="application/x-subrip", conditional=False, etag=False)
        except FileNotFoundError:
            abort(404)

    @app.get("/healthz")
    def health():
        return "", 204

    @app.before_request
    def worker_auth():
        # Match path as well as route, so unknown worker paths do not expose route details.
        if request.path.startswith("/worker/"):
            given = request.headers.get("Authorization", "").encode()
            expected = ("Bearer " + c["WORKER_TOKEN"]).encode()
            if not hmac.compare_digest(given, expected):
                abort(401)

    def leased(db, jid, stamp):
        if not re.fullmatch(r"[a-f0-9]{32}", jid):
            abort(404)
        row = db.execute("SELECT * FROM jobs WHERE id=?", (jid,)).fetchone()
        lease = request.headers.get("X-Job-Lease", "")
        if not row:
            abort(404)
        if row["status"] != "working" or row["lease_end"] <= stamp or not hmac.compare_digest(
                lease.encode(), row["lease"].encode()):
            abort(409)
        return row

    @app.post("/worker/claim")
    def claim():
        stamp = now()
        with database(write=True) as db:
            recover(db, stamp)
            purge(db, stamp)
            if db.execute("SELECT 1 FROM jobs WHERE status='working' LIMIT 1").fetchone():
                return "", 204
            row = db.execute("SELECT * FROM jobs WHERE status='queued' ORDER BY created,rowid LIMIT 1").fetchone()
            if not row:
                return "", 204
            lease = secrets.token_urlsafe(32)
            db.execute("""UPDATE jobs SET status='working',lease=?,lease_end=?,attempts=attempts+1
                          WHERE id=?""", (lease, stamp + LEASE_SECONDS, row["id"]))
        return dict(id=row["id"], language=row["language"], model=MODEL, lease=lease)

    @app.post("/worker/jobs/<jid>/heartbeat")
    def heartbeat(jid):
        stamp = now()
        with database(write=True) as db:
            row = leased(db, jid, stamp)
            if row["created"] <= stamp - c["RETENTION_HOURS"] * 3600:
                abort(409)
            db.execute("UPDATE jobs SET lease_end=? WHERE id=?", (stamp + LEASE_SECONDS, jid))
        return "", 204

    @app.get("/worker/jobs/<jid>/input")
    def source(jid):
        with database() as db:
            row = leased(db, jid, now())
        ext = row["ext"]
        file = inputs / (jid + "." + ext)
        try:
            response = send_file(file, as_attachment=True, download_name="media." + ext,
                                 mimetype="application/octet-stream", conditional=False, etag=False)
        except FileNotFoundError:
            abort(404)
        response.headers["X-Media-Extension"] = ext
        return response

    @app.post("/worker/jobs/<jid>/complete")
    def complete(jid):
        with database() as db:
            leased(db, jid, now())
        srt = request.stream.read(OUTPUT_MAX + 1)
        if len(srt) > OUTPUT_MAX:
            abort(413)
        try:
            srt_text = srt.decode("utf-8-sig")
        except UnicodeDecodeError:
            abort(422)
        if "\x00" in srt_text or not re.search(
            r"(?m)^\d{2,}:\d{2}:\d{2},\d{3} --> \d{2,}:\d{2}:\d{2},\d{3}", srt_text
        ):
            abort(422)
        path = outputs / (jid + ".srt")
        with database(write=True) as db:
            stamp = now()
            row = leased(db, jid, stamp)
            pending = path.with_suffix(".part")
            try:
                with pending.open("wb") as target:
                    target.write(srt)
                    target.flush()
                    os.fsync(target.fileno())
                pending.replace(path)
                db.execute("UPDATE jobs SET status='ready',finished=?,lease=NULL,lease_end=NULL WHERE id=?",
                           (stamp, jid))
            finally:
                pending.unlink(missing_ok=True)
        # Keep the existing recoverable ordering: commit the result first. A tiny
        # window where both files exist is conservatively counted against quota.
        remove_input(row)
        return "", 204

    @app.post("/worker/jobs/<jid>/fail")
    def fail(jid):
        with database(write=True) as db:
            stamp = now()
            row = leased(db, jid, stamp)
            db.execute("UPDATE jobs SET status='failed',finished=?,lease=NULL,lease_end=NULL WHERE id=?",
                       (stamp, jid))
        remove_input(row)
        return "", 204

    @app.errorhandler(400)
    @app.errorhandler(401)
    @app.errorhandler(403)
    @app.errorhandler(404)
    @app.errorhandler(408)
    @app.errorhandler(409)
    @app.errorhandler(413)
    @app.errorhandler(415)
    @app.errorhandler(422)
    @app.errorhandler(429)
    @app.errorhandler(502)
    def error_page(error):
        if request.path.startswith("/worker/") or request.path.endswith("/status"):
            return "", error.code
        messages = {
            400: "Check the file and language, then try again.",
            401: "Sign in again to continue.",
            403: "This account or request isn’t allowed.",
            404: "This file doesn’t exist or has expired.",
            408: "The upload took too long. Try again with a smaller file.",
            409: "This job is no longer available.",
            413: "That file is bigger than the upload limit.",
            415: "Choose a supported audio or video file.",
            422: "The file couldn’t be accepted.",
            429: "The shared queue or storage is full. Wait for a job to finish or expire.",
            502: "The login provider couldn’t be verified.",
        }
        return render_template("error.html", message=messages[error.code]), error.code

    return app
