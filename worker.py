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


TUNING_RULES = json.loads(r'''{"batched":["switch"],"hallucinations_list_off":["switch"],"v3_offsets_off":["switch"],"rehot":["switch"],"unmerged":["switch"],"sentence":["switch"],"standard":["switch"],"standard_asia":["switch"],"ff_fc":["switch"],"ff_lc":["switch"],"ff_invert":["switch"],"ff_mp3":["switch"],"ff_gate":["switch"],"ff_speechnorm":["switch"],"ff_loudnorm":["switch"],"ff_lowhighpass":["switch"],"suppress_blank":["bool"],"condition_on_previous_text":["bool"],"word_timestamps":["bool"],"highlight_words":["bool"],"vad_filter":["bool"],"multilingual":["bool"],"model_preload":["bool"],"ignore_dupe_prompt":["bool"],"reprompt":["bool"],"language_detection_threshold":["number",0,1],"temperature":["number",0,1],"no_speech_threshold":["number",0,1],"vad_threshold":["number",0,1],"prompt_reset_on_temperature":["number",0,1],"temperature_increment_on_fallback":["number",0,1],"max_initial_timestamp":["number",0,30],"max_gap":["number",0,30],"patience":["number",0,10],"length_penalty":["number",0,10],"compression_ratio_threshold":["number",0,10],"repetition_penalty":["number",0.1,10],"logprob_threshold":["number",-30,0],"hallucination_silence_threshold":["number",0,120],"language_detection_segments":["int",1,10],"best_of":["int",1,10],"beam_size":["int",1,10],"no_repeat_ngram_size":["int",0,20],"max_comma":["int",0,20],"threads":["int",1,16],"diarize_threads":["int",1,16],"vad_min_speech_duration_ms":["int",0,60000],"vad_min_silence_duration_ms":["int",0,60000],"vad_speech_pad_ms":["int",0,60000],"vad_max_speech_duration_s":["int",1,120],"chunk_length":["int",1,120],"max_new_tokens":["int",1,448],"batch_size":["int",1,16],"num_speakers":["int",1,16],"min_speakers":["int",1,16],"max_speakers":["int",1,16],"max_line_width":["int",10,160],"max_line_count":["int",1,8],"ff_track":["int",1,6],"ff_fftdn":["int",0,97],"ff_tempo":["number",0.5,2],"task":["enum",["transcribe","translate"]],"compute_type":["enum",["float16","int8_float16","float32"]],"vad_method":["enum",["silero_v4_fw","silero_v5_fw","silero_v3","silero_v4","silero_v5","auditok","webrtc"]],"vad_window_size_samples":["enum",["512","1024","1536"]],"hallucination_silence_th_temp":["enum",["0.0","0.2","0.5","0.8","1.0"]],"prompt_reset_on_no_end":["enum",["0","1","2"]],"one_word":["enum",["0","1","2"]],"japanese":["enum",["blend","kanji","hiragana","katakana"]],"max_comma_cent":["enum",["20","30","40","50","60","70","80","90","100"]],"min_dist_to_end":["enum",["0","4","5","6","7","8","9","10","11","12"]],"initial_prompt":["text",300],"prefix":["text",300],"hotwords":["text",300],"prepend_punctuations":["text",40],"append_punctuations":["text",40],"suppress_tokens":["csv","-?\\d{1,5}(?:,-?\\d{1,5}){0,39}"],"clip_timestamps":["csv","\\d{1,5}(?:\\.\\d{1,3})?(?:,\\d{1,5}(?:\\.\\d{1,3})?){0,31}"]}''')

def validate_tuning(settings):
    if type(settings) is not dict or len(settings) > 80:
        raise ValueError("Invalid engine settings")
    encoded = urllib.parse.quote(json.dumps(settings, ensure_ascii=False, separators=(",", ":")), safe="~!*'()-._")
    if len(encoded) > 4096:
        raise ValueError("Engine settings too large")
    for key, value in settings.items():
        rule = TUNING_RULES.get(key)
        if rule is None:
            raise ValueError("Unsupported engine setting")
        kind, *limits = rule
        if kind == "switch":
            ok = value is True
        elif kind == "bool":
            ok = type(value) is bool
        elif kind == "enum":
            ok = type(value) is str and value in limits[0]
        elif kind == "text":
            ok = (type(value) is str and 1 <= len(value.encode("utf-16-le")) // 2 <= limits[0]
                  and not re.search(r"[\x00-\x1f\x7f]", value))
        elif kind == "csv":
            ok = type(value) is str and len(value) <= 260 and bool(re.fullmatch(limits[0], value, flags=re.ASCII))
        else:
            ok = (type(value) in (int, float) and limits[0] <= value <= limits[1]
                  and (kind != "int" or int(value) == value))
        if not ok:
            raise ValueError("Invalid engine setting")
    if settings.get("standard") and settings.get("standard_asia"):
        raise ValueError("Choose one subtitle preset")
    return settings

def tuning_args(settings):
    result = []
    for key, value in validate_tuning(settings).items():
        if key in ("ff_track", "task", "compute_type"):
            continue
        flag = "--" + key
        if TUNING_RULES[key][0] == "switch":
            result.append(flag)
        else:
            result.append(flag + "=" + str(value))
    return result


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
        if path == "/worker/claim":
            h["X-Worker-Tuning"] = "1"
        if path == "/worker/claim" or path.endswith("/heartbeat"):
            h["X-Worker-Post-Processing"] = "1"
        if lease:
            h["X-Job-Lease"] = lease
        if content_type:
            h["Content-Type"] = content_type
        return self.opener.open(urllib.request.Request(self.base + path, data=data, headers=h, method=method), timeout=45)

    def claim(self):
        with self.req("/worker/claim", method="POST", data=b"") as r:
            if r.status == 204:
                return None
            return json.loads(r.read(16384))

def job_fields(job):
    id_, language, model, lease = (job[k] for k in ("id","language","model","lease"))
    if not re.fullmatch(r"[a-f0-9-]{16,64}", id_) or not re.fullmatch(r"[A-Za-z0-9_-]{16,128}", lease):
        raise ValueError("Invalid job identity")
    if not re.fullmatch(r"(?:auto|[a-z]{2,3})",language) or model != "large-v3":
        raise ValueError("Invalid job settings")
    return "/worker/jobs/" + id_, language, lease

def cmd(exe, source, dest, model_dir, language, tuning=None):
    settings = validate_tuning({} if tuning is None else tuning)
    language_args = [] if language == "auto" else ["--language",language]
    return [str(exe),str(source),"--model","large-v3","--model_dir",str(model_dir),
            *language_args,"--task",settings.get("task","transcribe"),
            "--device","cuda","--compute_type",settings.get("compute_type","float16"),
            "--output_format","srt","--output_dir",str(dest),*tuning_args(settings)]

def transcribe(exe, source, dest, model_dir, language, abort, smoke=False, tuning=None):
    env = {k:v for k,v in os.environ.items() if not k.startswith("TRANSCRIBE_")}
    with subprocess.Popen(cmd(exe,source,dest,model_dir,language,tuning),cwd=exe.parent,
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


# Post-processing is opt-in and runs after XXL, not as engine arguments.
POST_FLAGS = {"fix_casing","add_periods","remove_non_speech","remove_repeated","merge_short","split_long","fix_short_duration"}
POST_LIMITS = {"max_chars":(16,80), "min_duration_ms":(300,4000), "gap_ms":(0,250)}
POST_STAMP = re.compile(r"(\d{2,3}):([0-5]\d):([0-5]\d),(\d{3})")
POST_TIMING = re.compile(POST_STAMP.pattern + r"[ \t]+-->[ \t]+" + POST_STAMP.pattern)
POST_SPEAKER = re.compile(r"(?m)^\s*(?:[-–—]\s|[^\W\d_][\w .'-]{0,24}:\s)")
POST_FINAL = frozenset(".!?…؟。！？։।")
POST_CLOSERS = "\"'”’»)]}」』"

def validate_post_processing(settings):
    if type(settings) is not dict or len(settings) > len(POST_FLAGS)+len(POST_LIMITS):
        raise ValueError("Invalid post-processing settings")
    for key,value in settings.items():
        if key in POST_FLAGS and value is True:
            continue
        if key in POST_LIMITS and type(value) is int and POST_LIMITS[key][0] <= value <= POST_LIMITS[key][1]:
            continue
        raise ValueError("Invalid post-processing setting")
    if (("max_chars" in settings and not (settings.get("split_long") or settings.get("merge_short")))
        or ("min_duration_ms" in settings and not settings.get("fix_short_duration"))
        or ("gap_ms" in settings and not (settings.get("split_long") or settings.get("fix_short_duration")))):
        raise ValueError("Post-processing limit without corresponding option")
    return settings

def _post_stamp(groups):
    hours,minutes,seconds,millis = map(int, groups)
    return ((hours*60+minutes)*60+seconds)*1000+millis

def _post_fmt(ms):
    sec,ms=divmod(ms,1000)
    mins,sec=divmod(sec,60)
    hours,mins=divmod(mins,60)
    return f"{hours:02}:{mins:02}:{sec:02},{ms:03}"

def _post_wrap(words,width):
    lines=[]
    for word in words:
        if lines and len(lines[-1])+1+len(word)<=width:
            lines[-1]+=" "+word
        else:
            lines.append(word)
    return lines

def post_process(data, settings, audio_ms):
    options=validate_post_processing(settings)
    if not options:
        return data
    width=options.get("max_chars",42)
    gap=options.get("gap_ms",24)
    minimum=options.get("min_duration_ms",1000)
    cues=[]
    for block in re.split(r"\n[ \t]*\n+",data.decode("utf-8-sig").replace("\r\n","\n").replace("\r","\n").strip()):
        index,timing,*lines=block.split("\n")
        match=POST_TIMING.fullmatch(timing)
        if not re.fullmatch(r"[0-9]+",index.strip()) or not match or not lines:
            raise ValueError("Unexpected SRT format")
        start,end=_post_stamp(match.groups()[:4]),_post_stamp(match.groups()[4:])
        if end<=start or (cues and start<cues[-1][0]):
            raise ValueError("Invalid SRT timing")
        cues.append((start,end,"\n".join(lines)))
    def plain(text):
        return not any(c in text for c in "<>{}") and not POST_SPEAKER.search(text)
    def closed(text):
        return text.rstrip().rstrip(POST_CLOSERS).endswith(tuple(POST_FINAL))
    filtered=[]
    prior=None
    for start,end,text in cues:
        visible=re.sub(r"<[^<>]*>", "", text).strip()
        normalized=" ".join(visible.split())
        if options.get("remove_non_speech") and re.fullmatch(r"(?:\[[^\[\]\n]+\]|\([^()\n]+\)|[♪♫]+)(?:\s+(?:\[[^\[\]\n]+\]|\([^()\n]+\)|[♪♫]+))*",visible):
            continue
        repeated=prior==text
        prior=text
        if options.get("remove_repeated") and repeated:
            continue
        if plain(text) and filtered and options.get("merge_short"):
            a,b,prev=filtered[-1]
            prev_flat=" ".join(prev.split())
            if plain(prev) and not closed(prev) and 0<=start-b<=300 and end-a<=6000 and len(prev_flat)<=width//2 and len(prev_flat)+1+len(normalized)<=width*2:
                joined=_post_wrap((prev_flat+" "+normalized).split(),width)
                if len(joined)<=2:
                    filtered[-1]=(a,end,"\n".join(joined))
                    continue
        filtered.append((start,end,text))
    # Preserve the transcript if filtering would otherwise remove every cue.
    if not filtered:
        return data
    result=[]
    for start,end,text in filtered:
        if options.get("split_long") and plain(text) and any(len(line)>width for line in text.splitlines()):
            lines=_post_wrap(text.split(),width)
            chunks=["\n".join(lines[i:i+2]) for i in range(0,len(lines),2)]
            weights=[len(chunk.replace("\n"," ")) for chunk in chunks]
            total=sum(weights)
            budget=end-start-gap*(len(chunks)-1)
            if len(chunks)==1 or budget>=500*len(chunks):
                elapsed=0
                spans=[]
                for i,(chunk,n) in enumerate(zip(chunks,weights)):
                    a=start+i*gap+budget*elapsed//total
                    elapsed+=n
                    b=start+i*gap+budget*elapsed//total
                    spans.append((a,b,chunk))
                if all(b-a>=500 for a,b,_ in spans) or len(spans)==1:
                    result.extend(spans)
                    continue
        result.append((start,end,text))
    output=[]
    last_terminal=True
    for i,(start,end,text) in enumerate(result):
        if plain(text):
            if options.get("fix_casing") and last_terminal:
                for pos,char in enumerate(text):
                    if char.isalpha():
                        text=text[:pos]+char.upper()+text[pos+1:]
                        break
            boundary=i+1==len(result) or result[i+1][0]-end>=800
            if options.get("add_periods") and boundary and not closed(text):
                base=text.rstrip().rstrip(POST_CLOSERS)
                if base and base[-1].isalnum():
                    text=base+"."+text[len(base):]
        last_terminal=closed(text)
        if options.get("fix_short_duration"):
            ceiling=min(audio_ms,result[i+1][0]-gap) if i+1<len(result) else audio_ms
            end=max(end,min(ceiling,start+minimum))
        output.append(f"{i+1}\n{_post_fmt(start)} --> {_post_fmt(end)}\n{text}")
    processed=("\n\n".join(output)+"\n").encode("utf-8")
    if len(processed)>MAX_RESULT:
        raise ValueError("Post-processed subtitles exceed the output size limit")
    return processed

def normalize(ffmpeg, source, dest, abort, track=1):
    """Force a local, non-playlist demuxer before passing normalized audio to XXL."""
    command = [str(ffmpeg),"-hide_banner","-loglevel","error","-nostdin",
               "-protocol_whitelist","file,pipe","-f",DEMUX[source.suffix],"-i",str(source),
               "-map",f"0:a:{track-1}","-vn","-sn","-dn","-t","14401","-ac","1","-ar","16000",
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
            tuning = validate_tuning(job.get("tuning", {}))
            post = validate_post_processing(job.get("postProcessing", {}))
            wav = root/'normalized.wav'
            normalize(ffmpeg, source, wav, abort, tuning.get("ff_track", 1))
            srt = transcribe(exe, wav, out, model_dir, language, abort, tuning=tuning)
            if post and not abort.is_set():
                with wave.open(str(wav), "rb") as audio:
                    duration = audio.getnframes()*1000//audio.getframerate()
                srt = post_process(srt,post,duration)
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
