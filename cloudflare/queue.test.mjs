import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";

const { Miniflare } = await import(process.env.SQ_MINIFLARE_MODULE || "miniflare");
const origin="https://subtitles.example.invalid", issuer="https://id.example.invalid";
const token="test-only-token-"+ "x".repeat(40), signingKey="test-only-session-"+ "y".repeat(40);
const modules=await Promise.all(["worker","auth","ui","style","queue"].map(async n=>({
  type:"ESModule",path:n+".mjs",contents:await readFile(new URL(n+".mjs",import.meta.url),"utf8")
})));
const makeRuntime=async(overrides={})=>{
 const mods=modules.map(m=>m.path==="queue.mjs"&&overrides.lowStorage?
  {...m,contents:m.contents.replace("384 * 1024 * 1024","8 * 1024 * 1024 + 90")} : m);
 return new Miniflare({
   modules:mods,compatibilityDate:process.env.SQ_TEST_COMPAT_DATE || "2026-12-17",
   durableObjects:{QUEUE:{className:"SubtitleQueue",useSQLite:true}},
   bindings:{SUBTITLE_QUEUE_OIDC_ISSUER:issuer,SUBTITLE_QUEUE_OIDC_CLIENT_ID:"test-client",
     SUBTITLE_QUEUE_OIDC_CLIENT_SECRET:"fake-test-secret",SUBTITLE_QUEUE_OIDC_GROUP:"subtitle-queue",
     SUBTITLE_QUEUE_SESSION_SECRET:signingKey,SUBTITLE_QUEUE_PUBLIC_ORIGIN:origin,
     SUBTITLE_QUEUE_WORKER_TOKEN_SHA256:createHash("sha256").update(token).digest("hex")}
 });
};
function session(sub) {
 const payload=Buffer.from(JSON.stringify({type:"session",sub,iss:issuer,aud:"test-client",
   exp:Math.floor(Date.now()/1000)+300})).toString("base64url");
 return "__Host-sq-session="+payload+"."+createHmac("sha256",signingKey).update(payload).digest("base64url");
}
const mediaBuffer=size=>{
 const body=Buffer.alloc(size);body.write("RIFF");body.write("WAVE",8);return body;
};
const upload=(mf,sub,size)=>mf.dispatchFetch(origin+"/jobs",{method:"POST",
 headers:{Cookie:session(sub),Origin:origin,"X-Media-Name":encodeURIComponent("Sample.wav"),
   "X-Media-Size":String(size),"X-Media-Language":"en","Content-Type":"application/octet-stream"},
 body:mediaBuffer(size)});
const jobRequest=(mf,sub,path="/jobs/status")=>mf.dispatchFetch(origin+path,{headers:{Cookie:session(sub)}});
const claim=mf=>mf.dispatchFetch(origin+"/worker/claim",{method:"POST",headers:{Authorization:"Bearer "+token}});

test("shared jobs and SRT, private source and one running lease",async()=>{
 const mf=await makeRuntime();
 try {
   const a=await upload(mf,"group-member-a",700000);
   assert.equal(a.status,201);
   const {id}=await a.json();
   const b=await jobRequest(mf,"group-member-b");
   assert.deepEqual(await b.json(),{jobs:[{id,status:"queued"}]});
   const one=await Promise.all([claim(mf),claim(mf)]);
   assert.deepEqual(one.map(r=>r.status).sort(),[200,204]);
   const leased=await one.find(r=>r.status===200).json();
   const endpoint=origin+"/worker/jobs/"+id;
   assert.equal((await mf.dispatchFetch(endpoint+"/input",{headers:{Cookie:session("group-member-b")}})).status,401);
   const headers={Authorization:"Bearer "+token,"X-Job-Lease":leased.lease};
   const source=await mf.dispatchFetch(endpoint+"/input",{headers});
   assert.equal((await source.arrayBuffer()).byteLength,700000);
   const srt="1\n00:00:00,100 --> 00:00:01,000\nA sample.\n";
   assert.equal((await mf.dispatchFetch(endpoint+"/complete",{method:"POST",headers,body:srt})).status,204);
   for(const actor of ["group-member-a","group-member-b"]) {
     const response=await jobRequest(mf,actor,"/jobs/"+id+"/download");
     assert.equal(response.status,200);
     assert.equal(await response.text(),srt);
   }
   assert.equal((await mf.dispatchFetch(origin+"/jobs/"+id+"/download")).status,401);
   assert.equal((await mf.dispatchFetch(endpoint+"/input",{headers})).status,409);
   for(let j=0;j<8;j++) assert.equal((await upload(mf,"group-member-a",1024)).status,201);
   assert.equal((await upload(mf,"group-member-b",1024)).status,429);
   assert.equal((await claim(mf)).status,200);
   assert.equal((await upload(mf,"group-member-b",1024)).status,429);
 } finally { await mf.dispose(); }
});
test("storage admits by total incl result reservations",async()=>{
 const mf=await makeRuntime({lowStorage:true});
 try{
  assert.equal((await upload(mf,"group-member-a",40)).status,201);
  assert.equal((await upload(mf,"group-member-b",50)).status,201);
  assert.equal((await upload(mf,"group-member-b",40)).status,429);
 }finally{await mf.dispose();}
});

test("tuning arrives intact only at a tuning-aware worker",async()=>{
 const mf=await makeRuntime();
 try{
  const options={beam_size:6,word_timestamps:false,ff_track:2};
  const submit=async(o)=>mf.dispatchFetch(origin+"/jobs",{method:"POST",
   headers:{Cookie:session("member"),Origin:origin,"X-Media-Name":"Sample.wav","X-Media-Size":"1024","X-Media-Language":"en",
    "X-Engine-Tuning":encodeURIComponent(JSON.stringify(o)),"Content-Type":"application/octet-stream"},body:mediaBuffer(1024)});
  assert.equal((await submit({output_dir:"elsewhere"})).status,400);
  assert.equal((await submit(options)).status,201);
  assert.equal((await claim(mf)).status,204);
  const v=await mf.dispatchFetch(origin+"/worker/claim",{method:"POST",headers:{Authorization:"Bearer "+token,"X-Worker-Tuning":"1"}});
  assert.equal(v.status,200);
  assert.deepEqual((await v.json()).tuning,options);
 }finally{await mf.dispose();}
});

test("post-processing is opt-in and requires a compatible worker",async()=>{
 const mf=await makeRuntime();
 try{
  const opts={split_long:true,max_chars:38,fix_short_duration:true,min_duration_ms:800};
  const submit=options=>mf.dispatchFetch(origin+"/jobs",{method:"POST",
    headers:{Cookie:session("member"),Origin:origin,"X-Media-Name":"Sample.wav","X-Media-Size":"1024","X-Media-Language":"en",
      "X-Post-Processing":encodeURIComponent(JSON.stringify(options)),"Content-Type":"application/octet-stream"},body:mediaBuffer(1024)});
  const postClaim=()=>mf.dispatchFetch(origin+"/worker/claim",{method:"POST",
    headers:{Authorization:"Bearer "+token,"X-Worker-Tuning":"1","X-Worker-Post-Processing":"1"}});
  const view=async()=> (await jobRequest(mf,"member","/")).text();
  assert.doesNotMatch(await view(),/data-post="split_long"/);
  assert.equal((await submit(opts)).status,503);
  assert.equal((await postClaim()).status,204);
  assert.match(await view(),/data-post="split_long"/);
  assert.equal((await submit({max_chars:38})).status,400);
  assert.equal((await submit(opts)).status,201);
  assert.equal((await claim(mf)).status,204);
  const leased=await postClaim();
  assert.equal(leased.status,200);
  assert.deepEqual((await leased.json()).postProcessing,opts);
 }finally{await mf.dispose();}
});
