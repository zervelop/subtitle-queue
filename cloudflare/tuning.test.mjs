import test from "node:test";
import assert from "node:assert/strict";
import {page, tuningFromHeader, validateTuning, tuningRules} from "./ui.mjs";
test("advanced controls are scoped to the signed-in upload panel",()=>{
 const guest=page({configured:true});
 const member=page({signedIn:true,canUpload:true});
 assert.doesNotMatch(guest,/Advanced engine tuning/);
 assert.match(member,/Advanced engine tuning/);
 assert.equal((member.match(/ data-tune="/g)||[]).length,Object.keys(tuningRules).length);
 assert.doesNotMatch(member,/data-tune="(?:output_dir|model_dir|output_format|device)"/);
});
test("tuning round-trips without allowing service controls",()=>{
 const settings={beam_size:6,word_timestamps:false,initial_prompt:"اللُغة العربية",clip_timestamps:"0,42.5",ff_track:2};
 assert.deepEqual(tuningFromHeader(encodeURIComponent(JSON.stringify(settings))),settings);
 assert.deepEqual(tuningFromHeader(null),{});
 for(const bad of [{threads:200},{output_dir:"elsewhere"},{beam_size:2.5},{word_timestamps:"false"},{clip_timestamps:"not a timestamp"},{initial_prompt:"hello\nbye"},{standard:true,standard_asia:true},JSON.parse('{"__proto__":{}}')]) assert.throws(()=>validateTuning(bad));
});
