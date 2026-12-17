const enc = new TextEncoder(), dec = new TextDecoder();
function b64(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/=/g,"").replace(/\+/g,"-").replace(/\//g,"_");
}
function unb64(s) {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) throw Error("Invalid base64");
  return Uint8Array.from(atob(s.replace(/-/g,"+").replace(/_/g,"/")),c=>c.charCodeAt(0));
}
function jsonB64(b) { return JSON.parse(dec.decode(unb64(b))); }
const rnd = () => b64(crypto.getRandomValues(new Uint8Array(32)));
const seconds = () => Math.floor(Date.now()/1000);
export const sessionName = "__Host-sq-session", loginName = "__Host-sq-login";
export function cookie(name,value,maxAge) {
  return name+"="+value+"; Max-Age="+maxAge+"; Path=/; Secure; HttpOnly; SameSite=Lax";
}
function getCookie(req,name) {
  return (req.headers.get("Cookie")||"").split(/;\s*/).find(v=>v.startsWith(name+"="))?.slice(name.length+1);
}
async function hmac(secret) {
  return crypto.subtle.importKey("raw",enc.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign","verify"]);
}
async function sign(v,secret) {
  const p=b64(enc.encode(JSON.stringify(v)));
  return p+"."+b64(await crypto.subtle.sign("HMAC",await hmac(secret),enc.encode(p)));
}
async function decode(req,name,secret) {
  try {
    const token=getCookie(req,name);
    if(!token||token.length>4096) return null;
    const p=token.split(".");
    if(p.length!==2||!(await crypto.subtle.verify("HMAC",await hmac(secret),unb64(p[1]),enc.encode(p[0])))) return null;
    const value=jsonB64(p[0]);
    return Number.isInteger(value.exp)&&value.exp>seconds()?value:null;
  } catch { return null; }
}
export function setup(env) {
  return /^https:\/\/[a-z0-9.-]+(?::\d+)?$/.test(env.SUBTITLE_QUEUE_OIDC_ISSUER||"") &&
    !!env.SUBTITLE_QUEUE_OIDC_CLIENT_ID && !!env.SUBTITLE_QUEUE_OIDC_CLIENT_SECRET &&
    (env.SUBTITLE_QUEUE_SESSION_SECRET||"").length>=32 && !!env.SUBTITLE_QUEUE_OIDC_GROUP;
}
export async function userSession(req,env) {
  if(!setup(env)) return null;
  const s=await decode(req,sessionName,env.SUBTITLE_QUEUE_SESSION_SECRET);
  return s?.type==="session" && s.iss===env.SUBTITLE_QUEUE_OIDC_ISSUER && s.aud===env.SUBTITLE_QUEUE_OIDC_CLIENT_ID && typeof s.sub==="string" && !!s.sub ? s : null;
}
function pinned(raw,issuer) {
  const parsed=new URL(raw);
  if(parsed.origin!==issuer||parsed.username||parsed.password||parsed.hash) throw Error("Unexpected OIDC endpoint");
  return parsed;
}
async function oidcJson(url,opts={}) {
  let res;
  try { res=await fetch(url,{...opts,redirect:"manual",signal:AbortSignal.timeout(10_000)}); }
  catch { throw Error("OIDC transport unavailable"); }
  if(!res.ok) throw Error("OIDC HTTP "+res.status);
  const reader=res.body?.getReader();
  if(!reader) throw Error("Missing OIDC response");
  let out="", count=0;
  const streamDecoder = new TextDecoder();
  try {
    while(true) {
      const {value,done}=await reader.read();
      if(done) break;
      count+=value.byteLength;
      if(count>131072) throw Error("OIDC response too large");
      out+=streamDecoder.decode(value,{stream:true});
    }
    return JSON.parse(out+streamDecoder.decode());
  } finally { await reader.cancel().catch(()=>{}); }
}
async function discover(env) {
  const issuer=env.SUBTITLE_QUEUE_OIDC_ISSUER;
  const m=await oidcJson(issuer+"/.well-known/openid-configuration");
  if(m.issuer!==issuer) throw Error("Invalid OIDC issuer");
  for(const field of ["authorization_endpoint","token_endpoint","jwks_uri"]) pinned(m[field],issuer);
  return m;
}
export async function makeLogin(env,origin) {
  const m=await discover(env);
  const state=rnd(), nonce=rnd(), verifier=rnd();
  const location=pinned(m.authorization_endpoint,env.SUBTITLE_QUEUE_OIDC_ISSUER);
  for(const [key,value] of Object.entries({
    client_id:env.SUBTITLE_QUEUE_OIDC_CLIENT_ID, response_type:"code",
    scope:"openid groups", redirect_uri:origin+"/auth/callback", state, nonce,
    code_challenge:b64(await crypto.subtle.digest("SHA-256",enc.encode(verifier))),code_challenge_method:"S256"
  })) location.searchParams.set(key,value);
  const login=await sign({type:"login",state,nonce,verifier,exp:seconds()+600},env.SUBTITLE_QUEUE_SESSION_SECRET);
  return new Response(null,{status:303,headers:{Location:location.href,"Set-Cookie":cookie(loginName,login,600)}});
}
export async function validateIdToken(token,keys,env,nonce) {
  if(typeof token!=="string" || token.length>16384) throw Error("Invalid ID token");
  const pieces=token.split(".");
  if(pieces.length!==3) throw Error("Invalid ID token");
  const j=jsonB64(pieces[0]), p=jsonB64(pieces[1]);
  if(j.alg!=="RS256"||typeof j.kid!=="string"||j.crit!==undefined) throw Error("Unsupported signing algorithm");
  const k=keys.keys.find(key=>key.kid===j.kid&&key.kty==="RSA"&&(!key.use||key.use==="sig")&&(!key.alg||key.alg===j.alg));
  if(!k) throw Error("Unknown signing key");
  const algorithm={name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"};
  const key=await crypto.subtle.importKey("jwk",k,algorithm,false,["verify"]);
  if(!await crypto.subtle.verify(algorithm,key,unb64(pieces[2]),enc.encode(pieces[0]+"."+pieces[1])))
    throw Error("Invalid ID token signature");
  const client=env.SUBTITLE_QUEUE_OIDC_CLIENT_ID;
  const aud=Array.isArray(p.aud)?p.aud:[p.aud];
  if(p.iss!==env.SUBTITLE_QUEUE_OIDC_ISSUER || !aud.includes(client) || ((aud.length>1||p.azp!==undefined)&&p.azp!==client)
     || !Number.isInteger(p.exp)||p.exp<=seconds()||!Number.isInteger(p.iat)||p.iat<seconds()-600||p.iat>seconds()+60
     || (p.nbf!==undefined&&(!Number.isInteger(p.nbf)||p.nbf>seconds()+30))
     || p.nonce!==nonce || typeof p.sub!=="string"||!p.sub||p.sub.length>255
     || !Array.isArray(p.groups)||!p.groups.includes(env.SUBTITLE_QUEUE_OIDC_GROUP)) throw Error("Access denied");
  return p.sub;
}
export async function finishLogin(req,env,origin) {
  const url=new URL(req.url), state=url.searchParams.get("state"), code=url.searchParams.get("code");
  const login=await decode(req,loginName,env.SUBTITLE_QUEUE_SESSION_SECRET);
  if(login?.type!=="login"||!state||login.state!==state||!code||code.length>4096||url.searchParams.has("error"))
    throw Error("Login request expired or denied");
  const m=await discover(env);
  const body=new URLSearchParams({grant_type:"authorization_code",code,redirect_uri:origin+"/auth/callback",
    code_verifier:login.verifier});
  const headers={"Content-Type":"application/x-www-form-urlencoded"};
  if((m.token_endpoint_auth_methods_supported||["client_secret_basic"]).includes("client_secret_basic")) {
    const qs=v=>new URLSearchParams({v}).toString().slice(2);
    headers.Authorization="Basic "+btoa(qs(env.SUBTITLE_QUEUE_OIDC_CLIENT_ID)+":"+qs(env.SUBTITLE_QUEUE_OIDC_CLIENT_SECRET));
  } else if(m.token_endpoint_auth_methods_supported?.includes("client_secret_post")) {
    body.set("client_id",env.SUBTITLE_QUEUE_OIDC_CLIENT_ID);
    body.set("client_secret",env.SUBTITLE_QUEUE_OIDC_CLIENT_SECRET);
  } else throw Error("Unsupported token authentication");
  const token=await oidcJson(pinned(m.token_endpoint,env.SUBTITLE_QUEUE_OIDC_ISSUER),{method:"POST",body,headers});
  const keys=await oidcJson(pinned(m.jwks_uri,env.SUBTITLE_QUEUE_OIDC_ISSUER));
  const sub=await validateIdToken(token.id_token,keys,env,login.nonce);
  const session=await sign({type:"session",sub,iss:env.SUBTITLE_QUEUE_OIDC_ISSUER,aud:env.SUBTITLE_QUEUE_OIDC_CLIENT_ID,exp:seconds()+7200},env.SUBTITLE_QUEUE_SESSION_SECRET);
  const h=new Headers({Location:origin+"/"});
  h.append("Set-Cookie",cookie(sessionName,session,7200));
  h.append("Set-Cookie",cookie(loginName,"",0));
  return new Response(null,{status:303,headers:h});
}
export function hasWorkerVerifier(env) {
  return /^[a-f0-9]{64}$/.test(env.SUBTITLE_QUEUE_WORKER_TOKEN_SHA256||"");
}
export async function workerAllowed(req,env) {
  const received=(req.headers.get("Authorization")||"").match(/^Bearer ([A-Za-z0-9_-]{32,256})$/);
  if(!hasWorkerVerifier(env)||!received) return false;
  const want=Uint8Array.from(env.SUBTITLE_QUEUE_WORKER_TOKEN_SHA256.match(/../g),x=>parseInt(x,16));
  const got=new Uint8Array(await crypto.subtle.digest("SHA-256",enc.encode(received[1])));
  let mismatch=0;
  for(let i=0;i<want.length;i++) mismatch|=want[i]^got[i];
  return mismatch===0;
}
