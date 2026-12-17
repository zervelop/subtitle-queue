import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const modules = ["worker.mjs","auth.mjs","ui.mjs","style.mjs","queue.mjs"];
const required = new Map([
  ["QUEUE","durable_object_namespace"],
  ["SUBTITLE_QUEUE_PUBLIC_ORIGIN","plain_text"],
  ["SUBTITLE_QUEUE_OIDC_ISSUER","plain_text"],
  ["SUBTITLE_QUEUE_OIDC_GROUP","plain_text"],
  ["SUBTITLE_QUEUE_OIDC_CLIENT_ID","plain_text"],
  ["SUBTITLE_QUEUE_OIDC_CLIENT_SECRET","secret_text"],
  ["SUBTITLE_QUEUE_SESSION_SECRET","secret_text"],
  ["SUBTITLE_QUEUE_WORKER_TOKEN_SHA256","secret_text"],
]);

export async function deploy(env,send=fetch) {
  const {CLOUDFLARE_ACCOUNT_ID:account,CLOUDFLARE_API_TOKEN:token}=env;
  if(!/^[a-f0-9]{32}$/.test(account||"")||!token) throw Error("Missing Cloudflare build credentials");
  const path="https://api.cloudflare.com/client/v4/accounts/"+account+"/workers/scripts/subtitle-queue";
  const api=async (method,url,body)=>{
    const r=await send(url,{method,body,headers:{Authorization:"Bearer "+token},
      redirect:"error",signal:AbortSignal.timeout(30000)});
    if(!r.ok) throw Error("Cloudflare "+method+" failed (HTTP "+r.status+")");
    const envelope=await r.json();
    if(!envelope.success) throw Error("Cloudflare rejected "+method);
    return envelope.result;
  };
  const settings=await api("GET",path+"/settings");
  const bindings=settings.bindings||[];
  for(const [name,type] of required) {
    if(!bindings.some(item=>item.name===name&&item.type===type))
      throw Error("Existing Worker is missing required binding "+name);
  }
  const form=new FormData();
  // Only code changes here. Do not write secrets, change routes, or recreate the queue.
  form.append("metadata",new Blob([JSON.stringify({
    main_module:"worker.mjs",compatibility_date:settings.compatibility_date||"2026-12-17",
    compatibility_flags:settings.compatibility_flags||[],
    bindings:bindings.map(({name})=>({name,type:"inherit"})),
    ...(settings.observability?{observability:settings.observability}:{}),
    annotations:{"workers/message":"Deploy Subtitle Queue from main"+(/^[a-f0-9]{40}$/.test(env.GITHUB_SHA||"")?" "+env.GITHUB_SHA:"")}
  })],{type:"application/json"}));
  for(const name of modules){
    const contents=await readFile(new URL(name,import.meta.url));
    form.append(name,new Blob([contents],{type:"application/javascript+module"}),name);
  }
  await api("PUT",path,form);
  const after=await api("GET",path+"/settings");
  if(!bindings.every(({name,type,text,namespace_id})=>after.bindings?.some(b=>b.name===name&&b.type===type&&(type!=="plain_text"||b.text===text)&&(!namespace_id||b.namespace_id===namespace_id))))
    throw Error("Could not verify production bindings after deploy");
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  try{
    const {CLOUDFLARE_ACCOUNT_ID,CLOUDFLARE_API_TOKEN}=JSON.parse(process.env.SUBTITLE_QUEUE_CLOUDFLARE_DEPLOYMENT||"{}");
    await deploy({CLOUDFLARE_ACCOUNT_ID,CLOUDFLARE_API_TOKEN,GITHUB_SHA:process.env.GITHUB_SHA});
    console.log("Subtitle Queue deployed; existing runtime bindings verified.");
  }catch(e){
    console.error(e.message);
    process.exitCode=1;
  }
}
