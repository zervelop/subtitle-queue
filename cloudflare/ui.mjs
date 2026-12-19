export const tuningRules = {"batched":["switch"],"hallucinations_list_off":["switch"],"v3_offsets_off":["switch"],"rehot":["switch"],"unmerged":["switch"],"sentence":["switch"],"standard":["switch"],"standard_asia":["switch"],"ff_fc":["switch"],"ff_lc":["switch"],"ff_invert":["switch"],"ff_mp3":["switch"],"ff_gate":["switch"],"ff_speechnorm":["switch"],"ff_loudnorm":["switch"],"ff_lowhighpass":["switch"],"suppress_blank":["bool"],"condition_on_previous_text":["bool"],"word_timestamps":["bool"],"highlight_words":["bool"],"vad_filter":["bool"],"multilingual":["bool"],"model_preload":["bool"],"ignore_dupe_prompt":["bool"],"reprompt":["bool"],"language_detection_threshold":["number",0,1],"temperature":["number",0,1],"no_speech_threshold":["number",0,1],"vad_threshold":["number",0,1],"prompt_reset_on_temperature":["number",0,1],"temperature_increment_on_fallback":["number",0,1],"max_initial_timestamp":["number",0,30],"max_gap":["number",0,30],"patience":["number",0,10],"length_penalty":["number",0,10],"compression_ratio_threshold":["number",0,10],"repetition_penalty":["number",0.1,10],"logprob_threshold":["number",-30,0],"hallucination_silence_threshold":["number",0,120],"language_detection_segments":["int",1,10],"best_of":["int",1,10],"beam_size":["int",1,10],"no_repeat_ngram_size":["int",0,20],"max_comma":["int",0,20],"threads":["int",1,16],"diarize_threads":["int",1,16],"vad_min_speech_duration_ms":["int",0,60000],"vad_min_silence_duration_ms":["int",0,60000],"vad_speech_pad_ms":["int",0,60000],"vad_max_speech_duration_s":["int",1,120],"chunk_length":["int",1,120],"max_new_tokens":["int",1,448],"batch_size":["int",1,16],"num_speakers":["int",1,16],"min_speakers":["int",1,16],"max_speakers":["int",1,16],"max_line_width":["int",10,160],"max_line_count":["int",1,8],"ff_track":["int",1,6],"ff_fftdn":["int",0,97],"ff_tempo":["number",0.5,2],"task":["enum",["transcribe","translate"]],"compute_type":["enum",["float16","int8_float16","float32"]],"vad_method":["enum",["silero_v4_fw","silero_v5_fw","silero_v3","silero_v4","silero_v5","auditok","webrtc"]],"vad_window_size_samples":["enum",["512","1024","1536"]],"hallucination_silence_th_temp":["enum",["0.0","0.2","0.5","0.8","1.0"]],"prompt_reset_on_no_end":["enum",["0","1","2"]],"one_word":["enum",["0","1","2"]],"japanese":["enum",["blend","kanji","hiragana","katakana"]],"max_comma_cent":["enum",["20","30","40","50","60","70","80","90","100"]],"min_dist_to_end":["enum",["0","4","5","6","7","8","9","10","11","12"]],"initial_prompt":["text",300],"prefix":["text",300],"hotwords":["text",300],"prepend_punctuations":["text",40],"append_punctuations":["text",40],"suppress_tokens":["csv","-?\\d{1,5}(?:,-?\\d{1,5}){0,39}"],"clip_timestamps":["csv","\\d{1,5}(?:\\.\\d{1,3})?(?:,\\d{1,5}(?:\\.\\d{1,3})?){0,31}"]};
export const tuningGroups = {"Model and compute":["batched","model_preload","threads","diarize_threads","batch_size","compute_type"],"Language and decoding":["hallucinations_list_off","v3_offsets_off","rehot","suppress_blank","condition_on_previous_text","multilingual","ignore_dupe_prompt","reprompt","language_detection_threshold","temperature","no_speech_threshold","prompt_reset_on_temperature","temperature_increment_on_fallback","max_initial_timestamp","patience","length_penalty","compression_ratio_threshold","repetition_penalty","logprob_threshold","hallucination_silence_threshold","language_detection_segments","best_of","beam_size","no_repeat_ngram_size","chunk_length","max_new_tokens","task","hallucination_silence_th_temp","prompt_reset_on_no_end","initial_prompt","prefix","hotwords","suppress_tokens","clip_timestamps"],"Subtitle formatting":["unmerged","sentence","standard","standard_asia","word_timestamps","highlight_words","max_gap","max_comma","max_line_width","max_line_count","one_word","japanese","max_comma_cent","min_dist_to_end","prepend_punctuations","append_punctuations"],"Audio processing":["ff_fc","ff_lc","ff_invert","ff_mp3","ff_gate","ff_speechnorm","ff_loudnorm","ff_lowhighpass","ff_track","ff_fftdn","ff_tempo"],"Speech detection":["vad_filter","vad_threshold","vad_min_speech_duration_ms","vad_min_silence_duration_ms","vad_speech_pad_ms","vad_max_speech_duration_s","vad_method","vad_window_size_samples"],"Speaker detection":["num_speakers","min_speakers","max_speakers"]};
export function validateTuning(value) {
 if(!value || Array.isArray(value) || Object.getPrototypeOf(value)!==Object.prototype) throw Error("Invalid engine settings");
 const entries=Object.entries(value);
 if(entries.length>80 || encodeURIComponent(JSON.stringify(value)).length>4096) throw Error("Engine settings too large");
 const clean={};
 for(const [k,v] of entries) {
  if(!Object.hasOwn(tuningRules,k)) throw Error("Unsupported engine setting");
  const [type,a,b]=tuningRules[k];
  const ok=type==="switch" ? v===true :
    type==="bool" ? typeof v==="boolean" :
    type==="enum" ? a.includes(v) :
    type==="text" ? typeof v==="string" && v.length>=1 && v.length<=a && !/[\x00-\x1f\x7f]/.test(v) :
    type==="csv" ? typeof v==="string" && v.length<=260 && new RegExp("^(?:"+a+")$").test(v) && !/[\r\n]/.test(v) :
    typeof v==="number" && Number.isFinite(v) && v>=a && v<=b && (type!=="int" || Number.isInteger(v));
  if(!ok) throw Error("Invalid engine setting");
  clean[k]=v;
 }
 if(clean.standard&&clean.standard_asia) throw Error("Choose one subtitle preset");
 return clean;
}
export function tuningFromHeader(raw) {
 if(raw===null) return {};
 if(!raw || raw.length>4096) throw Error("Invalid engine settings header");
 return validateTuning(JSON.parse(decodeURIComponent(raw)));
}
const label = {auto:"Detect automatically",en:"English",ar:"Arabic",ms:"Malay",id:"Indonesian",fr:"French",de:"German",es:"Spanish",tr:"Turkish",ur:"Urdu"};
export const languages = new Set(Object.keys(label));
const show = {queued:"Queued",working:"Transcribing",ready:"Ready",failed:"Couldn’t transcribe",uploading:"Receiving"};
const escape = x=>String(x??"").replace(/[&<>"']/g,k=>({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[k]));
export function html(inner, signedIn=false) {
 const header = signedIn ? '<header class="bar"><div class="shell bar-inner"><a class="brand" href="/"><span class="mark" aria-hidden="true">[•••]</span> Subtitle Queue</a><form action="/logout" method="post"><button class="quiet" type="submit">Sign out</button></form></div></header>' : '';
 return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><title>Subtitle Queue</title><link rel="stylesheet" href="/style.css"><script defer src="/ui.js"></script></head><body class="'+(signedIn?'app':'signin')+'">'+header+'<main class="shell app-main" aria-label="Subtitle Queue">'+inner+'</main></body></html>';
}
function tuningPanel() {
 const groups=Object.entries(tuningGroups).map(([title,keys])=>'<details class="tuning-group"><summary>'+escape(title)+'</summary><div class="tuning-fields">'+keys.map(key=>{
   const [kind,a,b]=tuningRules[key];
   const id='tune-'+key, data=' id="'+id+'" data-tune="'+key+'" data-kind="'+kind+'"';
   const caption='<label for="'+id+'">'+key.replaceAll('_',' ')+' <code>--'+key+'</code></label>';
   let control;
   if(kind==='switch'||kind==='bool'||kind==='enum') {
      const vals=kind==='switch'?['On']:kind==='bool'?['True','False']:a;
      control='<select'+data+'><option value="">Engine default</option>'+vals.map(v=>'<option>'+escape(v)+'</option>').join('')+'</select>';
   } else if(kind==='number'||kind==='int'){
      control='<input'+data+' type="number" min="'+a+'" max="'+b+'" step="'+(kind==="int"?"1":"any")+'" placeholder="Engine default">';
   } else {
      control='<input'+data+' type="text" maxlength="'+(kind==="text"?a:260)+'" placeholder="Engine default">';
   }
   return '<div class="tuning-field">'+caption+control+'</div>';
 }).join('')+'</div></details>').join('');
 return '<details class="advanced"><summary>Advanced engine tuning</summary><small>Leave a setting blank to keep the default for this queue.</small>'+groups+'</details>';
}

const postFlags={
 merge_short:"Merge short cues", split_long:"Split long lines", fix_short_duration:"Extend short cues",
 fix_casing:"Capitalize sentence starts", add_periods:"Add periods before long pauses",
 remove_non_speech:"Remove bracketed sound cues", remove_repeated:"Remove consecutive duplicate cues"
};
const postLimits={
 max_chars:["Characters per line",16,80,42,["merge_short","split_long"]],
 min_duration_ms:["Minimum cue duration (ms)",300,4000,1000,["fix_short_duration"]],
 gap_ms:["Gap between cues (ms)",0,250,24,["split_long","fix_short_duration"]]
};
export function validatePostProcessing(value) {
 if(!value || Object.getPrototypeOf(value)!==Object.prototype) throw Error("Invalid post-processing settings");
 const clean={};
 for(const [key,val] of Object.entries(value)){
  if(Object.hasOwn(postFlags,key)&&val===true) clean[key]=true;
  else if(Object.hasOwn(postLimits,key)){
   const [,min,max,,needs]=postLimits[key];
   if(!Number.isInteger(val)||val<min||val>max||!needs.some(k=>Object.hasOwn(value,k)&&value[k]===true)) throw Error("Invalid post-processing limit");
   clean[key]=val;
  } else throw Error("Invalid post-processing option");
 }
 return clean;
}
export function postProcessingFromHeader(raw) {
 if(raw===null) return {};
 if(!raw||raw.length>1024) throw Error("Invalid post-processing header");
 return validatePostProcessing(JSON.parse(decodeURIComponent(raw)));
}
function postPanel(){
 const flags=Object.entries(postFlags).map(([key,label])=>'<label class="post-check"><input type="checkbox" data-post="'+key+'"> '+label+'</label>').join('');
 const limits=Object.entries(postLimits).map(([key,[label,min,max,hint,needs]])=>
  '<div class="tuning-field"><label for="post-'+key+'">'+label+'</label><input id="post-'+key+'" type="number" data-post="'+key+
  '" data-needs="'+needs.join(' ')+'" min="'+min+'" max="'+max+'" step="1" placeholder="'+hint+'" disabled></div>').join('');
 return '<details class="advanced"><summary>Post-processing</summary><small>Optional cleanup after transcription. Leave all unchecked for the original engine output.</small><div class="tuning-fields">'+flags+limits+'</div></details>';
}

export function page({signedIn,configured,canUpload,postReady=false,jobs=[]}) {
 if(!signedIn) return html(configured
   ? '<form class="card login-card" action="/login" method="post"><button type="submit">Login</button></form>'
   : '<section class="card welcome" role="status"><p>Login is temporarily unavailable.</p></section>');
 return html('<div class="workspace"><section class="card" aria-labelledby="upload-heading"><h2 id="upload-heading">New transcription</h2>'+
 (canUpload?'<form id="upload"><div class="file-field"><label for="file">Audio or video file</label><input id="file" type="file" accept=".mp4,.m4a,.mov,.mkv,.webm,.mp3,.wav,.ogg,.opus,.flac" required><small>Up to 80 MiB per file. Everyone with access can see the filename and download the finished SRT.</small></div><div class="language-field"><label for="language">Spoken language</label><select id="language">'+Object.entries(label).map(([v,k])=>'<option value="'+v+'">'+k+'</option>').join('')+
 '</select></div>'+tuningPanel()+(postReady?postPanel():'')+'<button type="submit">Add to queue</button><p id="upload-progress" class="upload-progress" role="status" hidden></p></form>':'<p>Uploads are paused until the Windows worker is configured.</p>')+
 '</section><section class="card results" aria-labelledby="queue-heading"><h2 id="queue-heading">Shared queue</h2><p class="queue-note">One job at a time. Results expire after 24 hours.</p>'+
 (jobs.length?'<ul id="jobs" class="jobs">'+jobs.map(j=>'<li data-job="'+escape(j.id)+'" data-status="'+escape(j.status)+'"><span class="job-title">'+escape(j.name)+' <small>'+escape(label[j.language])+'</small></span><span class="job-status" role="status">'+escape(show[j.status]||"Pending")+'</span><a class="download" href="/jobs/'+encodeURIComponent(j.id)+'/download"'+(j.status==="ready"?'':' hidden')+'>Download SRT ↓</a></li>').join('')+'</ul>':'<div class="empty"><p>No transcriptions yet.</p></div>')+
 '</section></div>',true);
}
export const uiScript = `
const form=document.querySelector('#upload');
if(form){
 const postSwitches=[...form.querySelectorAll('[data-post][type="checkbox"]')];
 const syncPost=()=>{
  const active=new Set(postSwitches.filter(field=>field.checked).map(field=>field.dataset.post));
  for(const field of form.querySelectorAll('[data-needs]'))field.disabled=!field.dataset.needs.split(' ').some(key=>active.has(key));
 };
 form.addEventListener('change',syncPost);
 syncPost();
 form.addEventListener('submit',ev=>{
 ev.preventDefault();
 const file=document.querySelector('#file').files[0];
 const button=form.querySelector('button'), status=document.querySelector('#upload-progress');
 if(!file)return;
 status.hidden=false;
 if(file.size>80*1024**2){status.textContent='This file is over the 80 MiB limit.';return}
 button.disabled=true;
 status.textContent='Uploading…';
 const x=new XMLHttpRequest();x.open('POST','/jobs');x.timeout=300000;
 x.setRequestHeader('Content-Type','application/octet-stream');
 x.setRequestHeader('X-Media-Name',encodeURIComponent(file.name));
 x.setRequestHeader('X-Media-Language',document.querySelector('#language').value);
 x.setRequestHeader('X-Media-Size',String(file.size));
 const tuning={};
 for(const field of form.querySelectorAll('[data-tune]')){
   if(field.value==='')continue;
   const kind=field.dataset.kind;
   tuning[field.dataset.tune]=kind==='switch'?true:kind==='bool'?field.value==='True':kind==='number'||kind==='int'?Number(field.value):field.value;
 }
 const encoded=encodeURIComponent(JSON.stringify(tuning));
 if(encoded.length>4096){button.disabled=false;status.textContent='Engine settings are too long.';return}
 if(Object.keys(tuning).length)x.setRequestHeader('X-Engine-Tuning',encoded);
 const post={};
 for(const field of form.querySelectorAll('[data-post]:not(:disabled)')){
  if(field.type==='checkbox' ? field.checked : field.value!=='')
   post[field.dataset.post]=field.type==='checkbox'?true:Number(field.value);
 }
 if(Object.keys(post).length)x.setRequestHeader('X-Post-Processing',encodeURIComponent(JSON.stringify(post)));
 x.upload.onprogress=e=>{if(e.lengthComputable)status.textContent='Uploading '+Math.floor(100*e.loaded/e.total)+'%…'};
 x.onload=()=>{
   if(x.status===201){location.reload();return}
   button.disabled=false;
   status.textContent=({400:'Check the upload and advanced settings.',401:'Sign in again to upload.',403:'Refresh the page and try again.',413:'This file is over the limit.',415:'Unsupported audio or video format.',429:'The shared queue or temporary storage is full. Try again after a job finishes.',503:'The worker is not ready for these settings. Refresh and try again.'})[x.status]||'Upload did not finish. Try again.';
 };
 x.onerror=x.ontimeout=()=>{button.disabled=false;status.textContent='Upload interrupted. Try again.'};
 x.send(file);
})}
const statuses={queued:'Queued',working:'Transcribing',ready:'Ready',failed:'Couldn’t transcribe',uploading:'Receiving'};
async function refresh(){
 if(document.hidden||!document.querySelector('form[action="/logout"]'))return;
 try {
   const r=await fetch('/jobs/status',{cache:'no-store'});
   if(!r.ok)return;
   const data=await r.json();const byId=new Map(data.jobs.map(j=>[j.id,j.status]));
   const nodes=[...document.querySelectorAll('[data-job]')];
   const localIds=new Set(nodes.map(node=>node.dataset.job));
   const selectedFile=document.querySelector('#file')?.files?.length;
   if(!selectedFile && (nodes.length!==byId.size || data.jobs.some(j=>!localIds.has(j.id)))){
     location.reload();
     return;
   }
   for(const node of nodes){
    const next=byId.get(node.dataset.job);
    if(!next||next===node.dataset.status)continue;
    node.dataset.status=next;
    node.querySelector('.job-status').textContent=statuses[next]||'Pending';
    node.querySelector('.download').hidden=next!=='ready';
   }
 }catch{}
}
setInterval(refresh,10000);
`;
