import test from "node:test";
import assert from "node:assert/strict";
import {setup,userSession,makeLogin,finishLogin,workerAllowed} from "./auth.mjs";

const env={SUBTITLE_QUEUE_OIDC_ISSUER:"https://id.example.invalid",SUBTITLE_QUEUE_OIDC_CLIENT_ID:"fake-client",SUBTITLE_QUEUE_OIDC_CLIENT_SECRET:"fake-password",SUBTITLE_QUEUE_OIDC_GROUP:"subtitle-queue",SUBTITLE_QUEUE_SESSION_SECRET:"b".repeat(48)};
const makeRequest=(url,cookie)=>new Request(url,{headers:{Cookie:cookie}});
const origin="https://app.example.invalid";
const issuer=env.SUBTITLE_QUEUE_OIDC_ISSUER;
const keypair=await crypto.subtle.generateKey({name:"RSASSA-PKCS1-v1_5", modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:"SHA-256"},true,["sign","verify"]);
const jwk={...await crypto.subtle.exportKey("jwk",keypair.publicKey),kid:"test-key",use:"sig",alg:"RS256"};
async function token(nonce,changes={}) {
 const now=Math.floor(Date.now()/1000);
 const head=Buffer.from(JSON.stringify({kid:jwk.kid,alg:"RS256"})).toString("base64url");
 const body=Buffer.from(JSON.stringify({aud:env.SUBTITLE_QUEUE_OIDC_CLIENT_ID,iss:issuer,iat:now,exp:now+120,nonce,sub:"user1",groups:["subtitle-queue"],...changes})).toString("base64url");
 const signature=await crypto.subtle.sign("RSASSA-PKCS1-v1_5",keypair.privateKey,Buffer.from(head+"."+body));
 return `${head}.${body}.${Buffer.from(signature).toString("base64url")}`;
}
test("PKCE callback verifies signed Pocket ID identity, nonce and group",async(t)=>{
 let providedToken, expectedVerifier, loginUrl;
 const saved=globalThis.fetch;
 t.after(()=>{globalThis.fetch=saved});
 globalThis.fetch=async(url,opts={})=>{
   const p=new URL(url);
   assert.equal(p.origin,issuer);
   if(p.pathname==="/.well-known/openid-configuration")return Response.json({issuer,authorization_endpoint:issuer+"/authorize",token_endpoint:issuer+"/token",jwks_uri:issuer+"/jwks"});
   if(p.pathname==="/jwks")return Response.json({keys:[jwk]});
   if(p.pathname==="/token"){
      assert.equal(opts.body.get("redirect_uri"),origin+"/auth/callback");
      expectedVerifier=Buffer.from(await crypto.subtle.digest("SHA-256",Buffer.from(opts.body.get("code_verifier")))).toString("base64url");
      assert.equal(loginUrl.searchParams.get("code_challenge"),expectedVerifier);
      return Response.json({id_token:providedToken});
   }
   throw Error("Unexpected endpoint");
 };
 const start=await makeLogin(env,origin);
 loginUrl=new URL(start.headers.get("Location"));
 const nonce=loginUrl.searchParams.get("nonce");
 assert.equal(loginUrl.searchParams.get("code_challenge_method"),"S256");
 const loginCookie=start.headers.get("Set-Cookie").split(";")[0];
 const callback=origin+"/auth/callback?code=example&state="+loginUrl.searchParams.get("state");
 await assert.rejects(finishLogin(makeRequest(callback+"bad",loginCookie),env,origin));
 providedToken=await token("wrong nonce");
 await assert.rejects(finishLogin(makeRequest(callback,loginCookie),env,origin));
 providedToken=await token(nonce,{groups:["someone-else"]});
 await assert.rejects(finishLogin(makeRequest(callback,loginCookie),env,origin));
 providedToken=await token(nonce,{aud:"wrong-app"});
 await assert.rejects(finishLogin(makeRequest(callback,loginCookie),env,origin));
 providedToken=await token(nonce);
 const ok=await finishLogin(makeRequest(callback,loginCookie),env,origin);
 assert.equal(ok.status,303);
 const session=ok.headers.getSetCookie().find(s=>s.startsWith("__Host-sq-session")).split(";")[0];
 assert.equal((await userSession(makeRequest(origin+"/",session),env)).sub,"user1");
 assert.equal(await userSession(makeRequest(origin+"/",session+"x"),env),null);
 assert.equal(await userSession(makeRequest(origin+"/",session),{...env,SUBTITLE_QUEUE_OIDC_CLIENT_ID:"other"}),null);
});
test("worker auth and missing Pocket ID configuration fail closed",async()=>{
 assert.equal(setup({...env,SUBTITLE_QUEUE_OIDC_CLIENT_SECRET:""}),false);
 const token="w".repeat(48);
 const hex=Buffer.from(await crypto.subtle.digest("SHA-256",Buffer.from(token))).toString("hex");
 const e={SUBTITLE_QUEUE_WORKER_TOKEN_SHA256:hex};
 const req=(v)=>new Request(origin+"/worker/claim",{headers:{Authorization:"Bearer "+v}});
 assert.equal(await workerAllowed(req(token),e),true);
 assert.equal(await workerAllowed(req(token+"x"),e),false);
 assert.equal(await workerAllowed(req(token),{}),false);
});
