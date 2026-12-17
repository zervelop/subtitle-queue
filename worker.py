"""Native Windows job runner for the invite-only transcription service."""
import argparse
import contextlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import wave

MAX_MEDIA = 2 * 1024**3
MAX_RESULT = 4 * 1024**2
EXTS = {".wav",".mp3",".m4a",".mp4",".mkv",".webm",".ogg",".opus",".flac",".mov",".aac",".m4v",".avi",".mpeg",".mpg"}
DEMUX = {".wav":"wav",".mp3":"mp3",".m4a":"mov",".mp4":"mov",".m4v":"mov",".mov":"mov",
         ".mkv":"matroska",".webm":"matroska",".ogg":"ogg",".opus":"ogg",".flac":"flac",
         ".aac":"aac",".avi":"avi",".mpeg":"mpeg",".mpg":"mpeg"}
CUE = re.compile(r"(?m)^\s*\d+\r?\n\d{2,}:\d{2}:\d{2},\d{3} --> \d{2,}:\d{2}:\d{2},\d{3}")

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

class Client:
    def __init__(self, url, token, allow_loopback=False):
        p = urllib.parse.urlsplit(url)
        if (not p.hostname or p.username or p.password or p.path not in ("", "/") or p.query or p.fragment
                or (p.scheme != "https" and not (allow_loopback and p.scheme == "http" and p.hostname == "127.0.0.1"))):
            raise ValueError("Worker server must be an HTTPS origin")
        if not re.fullmatch(r"[A-Za-z0-9_-]{32,256}",token):
            raise ValueError("Invalid worker token")
        self.base = url.rstrip("/")
        self.token = token
        self.opener = urllib.request.build_opener(NoRedirect())

    def req(self, path, *, method="GET", data=None, lease=None, content_type=None):
        h = {"Authorization": "Bearer " + self.token, "User-Agent": "SubtitleQueueWorker/1.0"}
        if lease:
            h["X-Job-Lease"] = lease
        if content_type:
            h["Content-Type"] = content_type
        return self.opener.open(urllib.request.Request(self.base + path, data=data, headers=h, method=method), timeout=45)

    def claim(self):
        with self.req("/worker/claim", method="POST", data=b"") as r:
            if r.status == 204:
                return None
            return json.loads(r.read(8192))

def job_fields(job):
    id_, language, model, lease = (job[k] for k in ("id","language","model","lease"))
    if not re.fullmatch(r"[a-f0-9-]{16,64}", id_) or not re.fullmatch(r"[A-Za-z0-9_-]{16,128}", lease):
        raise ValueError("Invalid job identity")
    if not re.fullmatch(r"(?:auto|[a-z]{2,3})",language) or model != "large-v3":
        raise ValueError("Invalid job settings")
    return "/worker/jobs/" + id_, language, lease

def cmd(exe, source, dest, model_dir, language):
    return [str(exe),str(source),"--model","large-v3","--model_dir",str(model_dir),
            "--language",language,"--task","transcribe","--device","cuda","--compute_type","float16",
            "--output_format","srt","--output_dir",str(dest)]

def transcribe(exe, source, dest, model_dir, language, abort, smoke=False):
    env = {k:v for k,v in os.environ.items() if not k.startswith("TRANSCRIBE_")}
    with subprocess.Popen(cmd(exe,source,dest,model_dir,language),cwd=exe.parent,
                          env=env, stdin=subprocess.DEVNULL, stdout=None if smoke else subprocess.DEVNULL,
                          stderr=None if smoke else subprocess.DEVNULL,
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0) if not smoke else 0) as proc:
        deadline = time.monotonic() + 4 * 3600
        while proc.poll() is None:
            if abort.wait(0.5) or time.monotonic() > deadline:
                proc.kill()
                raise RuntimeError("Engine cancelled")
        if proc.returncode:
            raise RuntimeError("Engine failed")
    outputs = list(dest.glob("*.srt"))
    if len(outputs) != 1 or outputs[0].stat().st_size > MAX_RESULT:
        raise RuntimeError("Expected one SRT")
    srt = outputs[0].read_bytes().decode("utf-8-sig")
    if not CUE.search(srt):
        raise RuntimeError("Engine did not return a timestamped subtitle")
    return srt.encode("utf-8")

def normalize(ffmpeg, source, dest, abort):
    """Force a local, non-playlist demuxer before passing normalized audio to XXL."""
    command = [str(ffmpeg),"-hide_banner","-loglevel","error","-nostdin",
               "-protocol_whitelist","file,pipe","-f",DEMUX[source.suffix],"-i",str(source),
               "-map","0:a:0","-vn","-sn","-dn","-t","14401","-ac","1","-ar","16000",
               "-c:a","pcm_s16le","-f","wav",str(dest)]
    with subprocess.Popen(command,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL,
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW",0)) as proc:
        deadline = time.monotonic() + 1800
        while proc.poll() is None:
            if abort.wait(0.5) or time.monotonic() > deadline:
                proc.kill()
                raise RuntimeError("Media conversion cancelled")
        if proc.returncode or not dest.exists() or dest.stat().st_size <= 44:
            raise RuntimeError("No readable audio stream")
    with wave.open(str(dest), "rb") as wav:
        if wav.getnframes() > 14400 * wav.getframerate():
            raise RuntimeError("Audio exceeds four hour limit")

def process(client, job, exe, model_dir, spool, ffmpeg):
    base, language, lease = job_fields(job)
    done, abort = threading.Event(), threading.Event()

    def heartbeats():
        last_ok = time.monotonic()
        while not done.wait(15):
            try:
                with client.req(base+"/heartbeat", method="POST", data=b"", lease=lease):
                    last_ok = time.monotonic()
            except urllib.error.HTTPError as exc:
                if exc.code in (401,403,404,409):
                    abort.set()
                    return
            except OSError:
                pass
            if time.monotonic() - last_ok > 90:
                abort.set()
                return

    thread = threading.Thread(target=heartbeats, daemon=True)
    thread.start()
    try:
        with tempfile.TemporaryDirectory(prefix="job-", dir=spool) as scratch:
            root = Path(scratch)
            out = root/"out"
            out.mkdir()
            with client.req(base+"/input", lease=lease) as r:
                ext = r.headers.get("X-Media-Extension", "").lower()
                if ext and not ext.startswith("."):
                    ext = "."+ext
                source = root/("input" + (ext if ext in EXTS else ".mp4"))
                remaining = MAX_MEDIA
                with source.open("xb") as f:
                    while not abort.is_set():
                        chunk = r.read(1024 * 1024)
                        if not chunk:
                            break
                        remaining -= len(chunk)
                        if remaining < 0:
                            raise ValueError("Media exceeds worker limit")
                        f.write(chunk)
            if abort.is_set():
                return
            wav = root/'normalized.wav'
            normalize(ffmpeg, source, wav, abort)
            srt = transcribe(exe, wav, out, model_dir, language, abort)
            if not abort.is_set():
                with client.req(base+"/complete", data=srt, method="POST", lease=lease,content_type="application/x-subrip"):
                    pass
                print("Completed transcription",flush=True)
    except urllib.error.HTTPError as exc:
        print(f"Job connection failed: HTTP {exc.code}; letting the lease expire",flush=True)
    except (TimeoutError,ConnectionError,urllib.error.URLError):
        print("Job connection interrupted; letting the lease expire",flush=True)
    except (OSError, ValueError, RuntimeError):
        print("Transcription could not complete",flush=True)
        if not abort.is_set():
            with contextlib.suppress(OSError):
                with client.req(base+"/fail", data=b"", method="POST",lease=lease):
                    pass
    finally:
        done.set()
        thread.join(timeout=2)

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--engine", required=True,type=Path)
    p.add_argument("--model-dir", required=True,type=Path)
    p.add_argument("--spool", required=True,type=Path)
    p.add_argument("--ffmpeg",type=Path)
    p.add_argument("--server")
    p.add_argument("--token-file",type=Path)
    p.add_argument("--smoke",type=Path)
    p.add_argument("--loopback-test",action="store_true")
    p.add_argument("--once",action="store_true")
    args = p.parse_args()
    exe,models,spool = (x.resolve() for x in (args.engine,args.model_dir,args.spool))
    if not exe.is_file() or not models.is_dir():
        p.error("Engine or model directory not found")
    spool.mkdir(mode=0o700,parents=True,exist_ok=True)
    if args.smoke:
        with tempfile.TemporaryDirectory(prefix="smoke-",dir=spool) as tmp:
            data = transcribe(exe,args.smoke.resolve(strict=True),Path(tmp),models,"en",threading.Event(),True)
            print(f"Validated {len(data)} bytes of SRT with CUDA requested")
        return
    if not args.server or not args.token_file or not args.ffmpeg or not args.ffmpeg.is_file():
        p.error("--server, --token-file and --ffmpeg are required outside a smoke test")
    api = Client(args.server,args.token_file.read_text(encoding="utf-8").strip(),args.loopback_test)
    while True:
        try:
            job = api.claim()
            if job is not None:
                process(api,job,exe,models,spool,args.ffmpeg.resolve())
        except (OSError,ValueError,KeyError,TypeError) as exc:
            print("Worker poll failed: " + type(exc).__name__,flush=True)
            if args.once:
                raise SystemExit(1)
        if args.once:
            return
        time.sleep(5)

if __name__ == "__main__":
    main()
