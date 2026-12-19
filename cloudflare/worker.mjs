import {setup,userSession,makeLogin,finishLogin,workerAllowed,hasWorkerVerifier,sessionName,loginName,cookie} from "./auth.mjs";
import {html,page,languages,uiScript,tuningFromHeader,postProcessingFromHeader} from "./ui.mjs";
import {style} from "./style.mjs";
export {SubtitleQueue} from "./queue.mjs";

const media = /\.(mp4|m4a|mov|mkv|webm|mp3|wav|ogg|opus|flac)$/i;
const bytesMax = 80*1024*1024;
const text = (s,status=200,type="text/plain; charset=utf-8")=>new Response(s,{status,headers:{"Content-Type":type}});
const error = (message,status)=>text(html('<section class="card welcome"><h2>'+message+'</h2><a href="/">Back to Subtitle Queue</a></section>'),status,"text/html; charset=utf-8");
function hardened(res,env) {
  const h=new Headers(res.headers);
  h.set("Cache-Control","private, no-store");
  h.set("X-Content-Type-Options","nosniff");
  if(!h.has("Referrer-Policy")) h.set("Referrer-Policy","no-referrer");
  h.set("X-Robots-Tag","noindex, nofollow");
  h.set("X-Frame-Options","DENY");
  h.set("Permissions-Policy","camera=(), microphone=(), geolocation=()");
  h.set("Strict-Transport-Security","max-age=31536000");
  const issuer=setup(env)?env.SUBTITLE_QUEUE_OIDC_ISSUER:"";
  h.set("Content-Security-Policy","default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; form-action 'self' "+issuer+"; frame-ancestors 'none'; base-uri 'none'");
  return new Response(res.body,{status:res.status,headers:h});
}
async function ownerId(sub,env) {
  const msg=new TextEncoder().encode(JSON.stringify([env.SUBTITLE_QUEUE_OIDC_ISSUER,env.SUBTITLE_QUEUE_OIDC_CLIENT_ID,sub]));
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256",msg)))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=/g,"");
}
async function route(req,env) {
  const url=new URL(req.url),path=url.pathname,method=req.method;
  const origin=env.SUBTITLE_QUEUE_PUBLIC_ORIGIN||"";
  if(url.origin!==origin) return text("Not found",404);
  if(method==="GET"&&path==="/healthz") return new Response(null,{status:204});
  if(method==="GET"&&path==="/style.css") return text(style,200,"text/css; charset=utf-8");
  if(method==="GET"&&path==="/ui.js") return text(uiScript,200,"application/javascript; charset=utf-8");
  if(path.startsWith("/worker/")) {
    if(!(await workerAllowed(req,env))) return text("Unauthorized",401);
    if(!env.QUEUE) return text("Worker setup pending",503);
    return env.QUEUE.getByName("primary").fetch(req);
  }
  if(method==="POST"&&req.headers.get("Origin")!==origin) return text("Forbidden",403);
  const configured=setup(env);
  if(method==="POST"&&path==="/login") {
    if(!configured) return error("Pocket ID setup is pending",503);
    try { return await makeLogin(env,origin); }
    catch (e) {
      const checked = e instanceof Error && /^(OIDC (HTTP [0-9]{3}|transport unavailable)|Invalid OIDC issuer|Unexpected OIDC endpoint)$/.test(e.message);
      if(checked) return error("Could not contact Pocket ID ("+e.message+")",503);
      throw e;
    }
  }
  if(method==="GET"&&path==="/auth/callback") {
    if(!configured) return error("Pocket ID setup is pending",503);
    try { return await finishLogin(req,env,origin); }
    catch {
      const res=error("Sign-in was denied or expired",403);
      res.headers.append("Set-Cookie",cookie(loginName,"",0));
      return res;
    }
  }
  if(method==="POST"&&path==="/logout") return new Response(null,{status:303,headers:{Location:origin+"/","Set-Cookie":cookie(sessionName,"",0)}});
  const session=await userSession(req,env);
  const owner=session?await ownerId(session.sub,env):null;
  const queue=env.QUEUE?.getByName("primary");
  const canUpload=!!queue&&hasWorkerVerifier(env);
  if(method==="GET"&&path==="/") {
    const jobs=owner&&queue?await queue.list(owner):[];
    const res=text(page({signedIn:!!owner,configured,canUpload,jobs,postReady:!!owner&&canUpload&&await queue.postReady(owner)}),200,"text/html; charset=utf-8");
    // Keep Origin on same-origin browser form POSTs but never send a cross-origin referrer.
    res.headers.set("Referrer-Policy","same-origin");
    return res;
  }
  if(!owner) return text("Unauthorized",401);
  if(!queue) return text("Queue setup pending",503);
  if(method==="GET"&&path==="/jobs/status") {
    const rows=await queue.list(owner);
    return Response.json({jobs:rows.map(({id,status})=>({id,status}))});
  }
  const match=/^\/jobs\/([a-f0-9]{32})\/download$/.exec(path);
  if(method==="GET"&&match) return queue.download(owner,match[1]);
  if(method==="POST"&&path==="/jobs") {
    if(!canUpload) return text("Worker setup pending",503);
    const language=req.headers.get("X-Media-Language");
    const rawSize=req.headers.get("X-Media-Size")||"";
    if(!/^\d{1,10}$/.test(rawSize)) return text("Size required",411);
    const size=Number(rawSize);
    if(size<1||size>bytesMax) return text("Invalid file size",413);
    const cl=req.headers.get("Content-Length");
    if(cl&&Number(cl)!==size) return text("Mismatched file size",400);
    let name;
    try { name=decodeURIComponent(req.headers.get("X-Media-Name")||""); } catch { return text("Invalid name",400); }
    name=name.split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f]/g,"").trim().slice(-160);
    if(!languages.has(language)||!req.body) return text("Invalid upload",400);
    if(!media.test(name)) return text("Unsupported media",415);
    let tuning;
    try { tuning=tuningFromHeader(req.headers.get("X-Engine-Tuning")); }
    catch { return text("Invalid engine settings",400); }
    let postProcessing;
    try { postProcessing=postProcessingFromHeader(req.headers.get("X-Post-Processing")); }
    catch { return text("Invalid post-processing settings",400); }
    return queue.upload(owner,{name,language,size,tuning,postProcessing},req.body);
  }
  return text("Not found",404);
}
export default {
  async fetch(req,env) {
    try {return hardened(await route(req,env),env);}
    catch (e) {console.error(JSON.stringify({event:"request_failed",error:e instanceof Error?e.name:"unknown"}));return hardened(error("Subtitle Queue is temporarily unavailable",503),env);}
  }
};
