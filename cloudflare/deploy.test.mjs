import test from "node:test";
import assert from "node:assert/strict";
import {deploy} from "./deploy.mjs";
const env={CLOUDFLARE_ACCOUNT_ID:"a".repeat(32),CLOUDFLARE_API_TOKEN:"fake-token"};
const bindings=["PUBLIC_ORIGIN","OIDC_ISSUER","OIDC_GROUP","OIDC_CLIENT_ID",
  "OIDC_CLIENT_SECRET","SESSION_SECRET","WORKER_TOKEN_SHA256"].map((name,i)=>({
    name:"SUBTITLE_QUEUE_"+name,type:i<4?"plain_text":"secret_text",...(i<4?{text:name==="PUBLIC_ORIGIN"?"https://subtitle.example.com":"keep-this-text"}:{})
  }));
bindings.push({name:"QUEUE",type:"durable_object_namespace",namespace_id:"a-queue-do"});
test("deploy replaces only modules and inherits production configuration",async()=>{
  const calls=[];
  const mock=async (url,{method,body,headers})=>{
    assert.match(url,/\/workers\/scripts\/subtitle-queue(?:\/settings)?$/);
    assert.equal(headers.Authorization,"Bearer fake-token");
    calls.push(method);
    if(method==="PUT"){
      const metadata=JSON.parse(await body.get("metadata").text());
      assert.equal(metadata.main_module,"worker.mjs");
      assert.deepEqual(metadata.bindings,bindings.map(({name})=>({name,type:"inherit"})));
      for(const x of ["migrations","routes","workers_dev"]) assert.equal(metadata[x],undefined);
      for(const name of ["worker","auth","ui","style","queue"]) assert(body.has(name+".mjs"));
    }
    return Response.json({success:true,result:{bindings,compatibility_date:"2026-12-17"}});
  };
  await deploy(env,mock);
  assert.deepEqual(calls,["GET","PUT","GET"]);
});
test("no upload is allowed without the existing queue and auth settings",async()=>{
  const calls=[];
  await assert.rejects(deploy(env,async(_,req)=>{
    calls.push(req.method);
    return Response.json({success:true,result:{bindings:[]}});
  }),/no production HTTPS origin|missing required binding/);
  assert.deepEqual(calls,["GET"]);
});
