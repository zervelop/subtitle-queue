import {validateTuning,validatePostProcessing} from "./ui.mjs";
import { DurableObject } from "cloudflare:workers";

export const MAX_UPLOAD = 80 * 1024 * 1024;
const MAX_SRT = 4 * 1024 * 1024;
const MAX_TOTAL = 384 * 1024 * 1024;
const MAX_JOBS = 100; // Includes retained results and failure metadata.
const MAX_PENDING = 8; // Includes uploads in flight and the running job.
const CHUNK = 512 * 1024;
const LEASE = 180_000;
const RETENTION = 24 * 3600_000;
const UPLOAD_TIMEOUT = 20 * 60_000;
const ALARM_INTERVAL = 15 * 60_000;
const ATTEMPTS = 3;
const MODEL = "large-v3";

const ENCODER = new TextEncoder();
const EXT = Object.freeze({mp4:"mp4",m4a:"mp4",mov:"mp4",mkv:"ebml",webm:"ebml",
  mp3:"mp3",wav:"wav",ogg:"ogg",opus:"ogg",flac:"flac"});
const LANG = new Set(["auto","en","ar","ms","id","fr","de","es","tr","ur","ja","ko","zh",
  "ru","pt","it","hi","fa","vi","nl","pl","uk","th","sv","da","fi","no","he","el","cs"]);
const SAFE_ID = /^[a-f0-9]{32}$/;
const OWNER = /^[A-Za-z0-9_.:-]{8,128}$/;
const noCache = {"Cache-Control":"private, no-store", "X-Content-Type-Options":"nosniff"};
const empty = status => new Response(null,{status,headers:noCache});
const json = (data,status=200) => Response.json(data,{status,headers:noCache});

class Reject extends Error {
  constructor(status) {super("Rejected");this.status=status;}
}

function opaque() { return crypto.randomUUID().replaceAll("-", ""); }

function equals(left,right) {
  if (typeof left!=="string" || typeof right!=="string" || left.length!==right.length) return false;
  const a=ENCODER.encode(left),b=ENCODER.encode(right);
  if (a.length!==b.length) return false;
  if (typeof crypto.subtle.timingSafeEqual==="function") return crypto.subtle.timingSafeEqual(a,b);
  let diff=0;
  for(let i=0;i<a.length;i++) diff |= a[i]^b[i];
  return diff===0;
}

function cleanName(value) {
  if (typeof value !=="string") return "";
  return value.toWellFormed().split(/[\/\\]/).pop()
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,"")
    .trim().slice(-160).toWellFormed();
}

function extFor(name) {
  return name.includes(".")?name.split(".").pop().toLowerCase():"";
}

function mimeMatches(ext,b) {
  const starts = (s,at=0) => b.length >= at+s.length &&
    [...s].every((c,i)=>b[at+i]===c.charCodeAt(0));
  switch(EXT[ext]) {
    case "mp4": return starts("ftyp",4);
    case "ebml": return b[0]===0x1a&&b[1]===0x45&&b[2]===0xdf&&b[3]===0xa3;
    case "mp3": return starts("ID3")||(b.length>2&&b[0]===0xff&&(b[1]&0xe0)===0xe0);
    case "wav": return (starts("RIFF")||starts("RF64"))&&starts("WAVE",8);
    case "ogg": return starts("OggS");
    case "flac": return starts("fLaC");
    default:return false;
  }
}

function fileDisposition(name) {
  return "attachment; filename=\"subtitle.srt\"; filename*=UTF-8''"+
    encodeURIComponent(name).replace(/['()*]/g,c=>"%"+c.charCodeAt(0).toString(16).toUpperCase());
}

async function readBounded(stream,limit) {
  if (!stream) throw new Reject(422);
  const reader=stream.getReader();
  let length=0, done=false;
  const chunks=[];
  try {
    while(true) {
      const part=await reader.read();
      if (part.done) { done=true; break; }
      length+=part.value.byteLength;
      if (length>limit) throw new Reject(413);
      chunks.push(part.value);
    }
  } finally {
    if(!done) { try {await reader.cancel();} catch {} }
    reader.releaseLock();
  }
  const output=new Uint8Array(length);
  let offset=0;
  for(const chunk of chunks){ output.set(chunk,offset); offset+=chunk.byteLength; }
  return output;
}

export class SubtitleQueue extends DurableObject {
  #sql;
  #storage;
  #postSeen = 0;
  async postReady(owner) {
    return typeof owner==="string" && OWNER.test(owner) && Date.now()-this.#postSeen<90_000;
  }
  constructor(ctx,env) {
    super(ctx,env);
    this.#storage=ctx.storage;
    this.#sql=ctx.storage.sql;
    ctx.blockConcurrencyWhile(async()=>{
      this.#sql.exec(`
        CREATE TABLE IF NOT EXISTS jobs (
          id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL,
          ext TEXT NOT NULL, language TEXT NOT NULL, status TEXT NOT NULL,
          created INTEGER NOT NULL, finished INTEGER,
          bytes INTEGER NOT NULL DEFAULT 0, reserved INTEGER NOT NULL,
          parts INTEGER NOT NULL DEFAULT 0, result_bytes INTEGER NOT NULL DEFAULT 0,
          result_parts INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
          lease TEXT, lease_end INTEGER
        );
        CREATE INDEX IF NOT EXISTS jobs_owner ON jobs(owner,created);
        CREATE INDEX IF NOT EXISTS jobs_ready ON jobs(status,created);
        CREATE UNIQUE INDEX IF NOT EXISTS one_active_lease ON jobs(status) WHERE status='working';
        CREATE TABLE IF NOT EXISTS blobs (
          id TEXT NOT NULL, kind TEXT NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL,
          PRIMARY KEY(id,kind,seq)
        ) WITHOUT ROWID;
      `);
      const columns=this.#sql.exec("PRAGMA table_info(jobs)").toArray();
      if(!columns.some(column=>column.name==="tuning")) this.#sql.exec("ALTER TABLE jobs ADD COLUMN tuning TEXT NOT NULL DEFAULT '{}'");
      if(!columns.some(column=>column.name==="post_processing")) this.#sql.exec("ALTER TABLE jobs ADD COLUMN post_processing TEXT NOT NULL DEFAULT '{}'");
    });
  }

  #one(sql,...args) {return this.#sql.exec(sql,...args).toArray()[0];}
  #transaction(fn) {return this.#storage.transactionSync(fn);}
  #delete(id) {
    this.#sql.exec("DELETE FROM blobs WHERE id=?",id);
    this.#sql.exec("DELETE FROM jobs WHERE id=?",id);
  }
  #fail(id,now) {
    this.#sql.exec("DELETE FROM blobs WHERE id=?",id);
    this.#sql.exec("UPDATE jobs SET status='failed',finished=?,reserved=0,parts=0,bytes=0,lease=NULL,lease_end=NULL WHERE id=?",now,id);
  }

  #sweep(now) {
    // Called inside a transaction. Partial uploads are never visible or claimable.
    const stale=this.#sql.exec(`SELECT id,status,created,attempts FROM jobs WHERE
      (status='uploading' AND created<=?) OR
      (status IN ('ready','failed') AND finished<=?) OR
      (status='queued' AND created<=?) OR
      (status='working' AND lease_end<=?)`,
      now-UPLOAD_TIMEOUT,now-RETENTION,now-RETENTION,now).toArray();
    for(const job of stale) {
      if(["uploading","ready","failed"].includes(job.status)) this.#delete(job.id);
      else if(job.status==="working"&&job.created>now-RETENTION&&job.attempts<ATTEMPTS) {
        this.#sql.exec("UPDATE jobs SET status='queued',lease=NULL,lease_end=NULL WHERE id=?",job.id);
      } else this.#fail(job.id,now);
    }
  }

  async #schedule() {
    if ((await this.#storage.getAlarm())===null) await this.#storage.setAlarm(Date.now()+ALARM_INTERVAL);
  }

  async alarm() {
    const left=this.#transaction(()=>{
      this.#sweep(Date.now());
      return Boolean(this.#one("SELECT 1 FROM jobs LIMIT 1"));
    });
    if(left) await this.#storage.setAlarm(Date.now()+ALARM_INTERVAL);
  }

  async list(owner) {
    if(typeof owner!=="string"||!OWNER.test(owner)) return [];
    const since=Date.now()-RETENTION;
    return this.#sql.exec(`SELECT id,name,language,status,created,finished FROM jobs
      WHERE status<>'uploading' AND (finished IS NULL OR finished>?)
      ORDER BY created DESC,id DESC`,since).toArray();
  }

  async upload(owner,options,body) {
    if(typeof owner!=="string"||!OWNER.test(owner)) return empty(403);
    const name=cleanName(options?.name),ext=extFor(name),language=options?.language??"auto";
    const size=options?.size;
    if(!body || !name || !Object.hasOwn(EXT,ext)) return empty(415);
    if(!LANG.has(language)) return empty(400);
    let tuning,post;
    try {
      tuning=JSON.stringify(validateTuning(options?.tuning??{}));
      post=JSON.stringify(validatePostProcessing(options?.postProcessing??{}));
    } catch { return empty(400); }
    if(post!=="{}" && !(await this.postReady(owner))) return empty(503);
    if(size!==undefined&&size!==null&&(!Number.isSafeInteger(size)||size<=0)) return empty(400);
    if(size>MAX_UPLOAD) return empty(413);
    const cap=size??MAX_UPLOAD,id=opaque(),now=Date.now();
    const reserved=this.#transaction(()=>{
      this.#sweep(now);
      const usage=this.#one("SELECT COUNT(*) AS jobs,COALESCE(SUM(reserved),0) AS bytes FROM jobs");
      const pending=this.#one(`SELECT COUNT(*) AS jobs FROM jobs
        WHERE status IN ('uploading','queued','working')`).jobs;
      if(usage.jobs>=MAX_JOBS||pending>=MAX_PENDING||usage.bytes+cap+MAX_SRT>MAX_TOTAL) return false;
      this.#sql.exec(`INSERT INTO jobs(id,owner,name,ext,language,status,created,reserved,tuning,post_processing)
        VALUES (?,?,?,?,?,'uploading',?,?,?,?)`,id,owner,name,ext,language,now,cap+MAX_SRT,tuning,post);
      return true;
    });
    if(!reserved) return empty(429);
    let reader=null,done=false,bytes=0,parts=0,buffer=new Uint8Array(CHUNK),at=0;
    try {
      await this.#schedule();
      reader=body.getReader();
      const flush=()=>{
        if(parts===0&&!mimeMatches(ext,buffer.subarray(0,at))) throw new Reject(415);
        // An upload abandoned or cancelled by its scheduled expiry cannot resurrect.
        if(!this.#one("SELECT 1 FROM jobs WHERE id=? AND status='uploading' AND created>?",
                      id,Date.now()-UPLOAD_TIMEOUT)) throw new Reject(408);
        this.#sql.exec("INSERT INTO blobs VALUES (?,'input',?,?)",id,parts++,buffer.slice(0,at).buffer);
        at=0;
      };
      while(true) {
        const next=await reader.read();
        if(next.done) {done=true;break;}
        const chunk=next.value;
        bytes+=chunk.byteLength;
        if(bytes>cap) throw new Reject(413);
        let offset=0;
        while(offset<chunk.length) {
          const count=Math.min(CHUNK-at,chunk.length-offset);
          buffer.set(chunk.subarray(offset,offset+count),at);
          at+=count;
          offset+=count;
          if(at===CHUNK) flush();
        }
      }
      if(!bytes) throw new Reject(415);
      if(size!==null&&size!==undefined&&size!==bytes) throw new Reject(400);
      if(at) flush();
      this.#transaction(()=>{
        if(!this.#one("SELECT 1 FROM jobs WHERE id=? AND status='uploading' AND created>?",
                      id,Date.now()-UPLOAD_TIMEOUT)) throw new Reject(408);
        this.#sql.exec("UPDATE jobs SET status='queued',bytes=?,parts=?,reserved=? WHERE id=?",
          bytes,parts,bytes+MAX_SRT,id);
      });
      return json({id,status:"queued"},201);
    } catch (error) {
      this.#transaction(()=>{this.#delete(id);});
      return empty(error instanceof Reject?error.status:500);
    } finally {
      if(reader){
        if(!done){try{await reader.cancel();}catch{}}
        reader.releaseLock();
      }
    }
  }

  #stream(id,kind,parts) {
    let seq=0;
    return new ReadableStream({
      pull:controller=>{
        if(seq>=parts){controller.close();return;}
        const item=this.#one("SELECT data FROM blobs WHERE id=? AND kind=? AND seq=?",id,kind,seq++);
        if(!item){controller.error(new Error("Expired"));return;}
        controller.enqueue(new Uint8Array(item.data));
      },
    });
  }

  async download(owner,id) {
    if(typeof owner!=="string"||!OWNER.test(owner)||typeof id!=="string"||!SAFE_ID.test(id)) return empty(404);
    const job=this.#one(`SELECT name,result_parts FROM jobs
      WHERE id=? AND status='ready' AND finished>?`,id,Date.now()-RETENTION);
    if(!job) return empty(404);
    const filename=(job.name.replace(/\.[^.]*$/,"")||"subtitle")+".srt";
    return new Response(this.#stream(id,"result",job.result_parts),{headers:{...noCache,
      "Content-Type":"application/x-subrip","Content-Disposition":fileDisposition(filename)}});
  }

  #lease(id,lease,now) {
    const job=this.#one("SELECT * FROM jobs WHERE id=?",id);
    if(!job) throw new Reject(404);
    if(job.status!=="working"||job.lease_end<=now||!equals(job.lease,lease)) throw new Reject(409);
    return job;
  }

  async fetch(request) {
    const path=new URL(request.url).pathname;
    if(!path.startsWith("/worker/")) return empty(404);
    const verifier=this.env.SUBTITLE_QUEUE_WORKER_TOKEN_SHA256;
    if(typeof verifier!=="string"||!/^([0-9a-f]{64})$/i.test(verifier)) return empty(503);
    const auth=request.headers.get("Authorization");
    if(!auth?.startsWith("Bearer ")||auth.length<39||auth.length>519) return empty(401);
    const hash=await crypto.subtle.digest("SHA-256",ENCODER.encode(auth.slice(7)));
    const digest=Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,"0")).join("");
    if(!equals(verifier.toLowerCase(),digest)) return empty(401);
    const supportsPost=request.headers.get("X-Worker-Post-Processing")==="1";
    if(path==="/worker/claim"&&request.method==="POST") {
      const now=Date.now();
      if(supportsPost) this.#postSeen=now;
      return this.#transaction(()=>{
        this.#sweep(now);
        if(this.#one("SELECT 1 FROM jobs WHERE status='working'")) return empty(204);
        const job=this.#one("SELECT id,language,tuning,post_processing FROM jobs WHERE status='queued' ORDER BY created,rowid LIMIT 1");
        if(!job || (job.tuning!=="{}" && request.headers.get("X-Worker-Tuning")!=="1") || (job.post_processing!=="{}" && !supportsPost)) return empty(204);
        const lease=opaque()+opaque();
        this.#sql.exec(`UPDATE jobs SET status='working', attempts=attempts+1, lease=?, lease_end=?
          WHERE id=?`,lease,now+LEASE,job.id);
        return json({id:job.id,language:job.language,tuning:JSON.parse(job.tuning),...(supportsPost?{postProcessing:JSON.parse(job.post_processing)}:{}),model:MODEL,lease});
      });
    }
    const match=/^\/worker\/jobs\/([a-f0-9]{32})\/(input|complete|fail|heartbeat)$/.exec(path);
    if(!match) return empty(404);
    const [,id,action]=match;
    if(request.method!==(action==="input"?"GET":"POST")) return empty(405);
    const lease=request.headers.get("X-Job-Lease");
    try {
      if(action==="input") {
        const job=this.#lease(id,lease,Date.now());
        return new Response(this.#stream(id,"input",job.parts),{headers:{...noCache,
          "X-Media-Extension":job.ext,"Content-Disposition":'attachment; filename="media.'+job.ext+'"',
          "Content-Type":"application/octet-stream"}});
      }
      if(action==="heartbeat"||action==="fail") {
        this.#transaction(()=>{
          const now=Date.now(),job=this.#lease(id,lease,now);
          if(action==="fail") this.#fail(id,now);
          else {
            if(job.created<=now-RETENTION) throw new Reject(409);
            if(supportsPost) this.#postSeen=now;
            this.#sql.exec("UPDATE jobs SET lease_end=? WHERE id=?",Math.min(now+LEASE,job.created+RETENTION),id);
          }
        });
        return empty(204);
      }
      this.#lease(id,lease,Date.now());
      const declared=request.headers.get("Content-Length");
      if(declared!==null&&Number(declared)>MAX_SRT) return empty(413);
      const result=await readBounded(request.body,MAX_SRT);
      let decoded;
      try{decoded=new TextDecoder("utf-8",{fatal:true}).decode(result);}
      catch{throw new Reject(422);}
      if(decoded.includes("\x00")||
         !/^\d{2,}:\d{2}:\d{2},\d{3} --> \d{2,}:\d{2}:\d{2},\d{3}/m.test(decoded)) throw new Reject(422);
      this.#transaction(()=>{
        const now=Date.now();
        this.#lease(id,lease,now);
        let parts=0;
        for(let at=0;at<result.byteLength;at+=CHUNK)
          this.#sql.exec("INSERT INTO blobs VALUES (?,'result',?,?)",id,parts++,result.slice(at,at+CHUNK).buffer);
        this.#sql.exec("DELETE FROM blobs WHERE id=? AND kind='input'",id);
        this.#sql.exec(`UPDATE jobs SET status='ready',finished=?,reserved=?,result_bytes=?,result_parts=?,
          bytes=0,parts=0,lease=NULL,lease_end=NULL WHERE id=?`,now,result.byteLength,result.byteLength,parts,id);
      });
      return empty(204);
    } catch(error){return empty(error instanceof Reject?error.status:500);}
  }
}

export {SubtitleQueue as Queue};
