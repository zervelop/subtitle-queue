const label = {auto:"Detect automatically",en:"English",ar:"Arabic",ms:"Malay",id:"Indonesian",fr:"French",de:"German",es:"Spanish",tr:"Turkish",ur:"Urdu"};
export const languages = new Set(Object.keys(label));
const show = {queued:"Queued",working:"Transcribing",ready:"Ready",failed:"Couldn’t transcribe",uploading:"Receiving"};
const escape = x=>String(x??"").replace(/[&<>"']/g,k=>({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[k]));
export function html(inner, signedIn=false) {
 return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><title>Subtitle Queue</title><link rel="stylesheet" href="/style.css"><script defer src="/ui.js"></script></head><body><header class="bar"><div class="shell bar-inner"><a class="brand" href="/"><span class="mark" aria-hidden="true">[•••]</span> Subtitle Queue</a>'+
   (signedIn?'<form action="/logout" method="post"><button class="quiet" type="submit">Sign out</button></form>':'<span class="tag">INVITE ONLY</span>')+
   '</div></header><main class="shell"><section class="intro"><div class="eyebrow"><span class="light"></span> PRIVATE TRANSCRIPTION</div><h1>From audio<br>to subtitles<span>.</span></h1><p>Upload a recording or video. Get an SRT file you can open in Subtitle Edit or your favourite video player.</p></section>'+inner+
   '</main><footer class="shell footer">Subtitle Queue <span>Results expire after 24 hours.</span></footer></body></html>';
}
export function page({signedIn,configured,canUpload,jobs=[]}) {
 if(!signedIn) return html('<section class="card welcome"><h2>Enter Subtitle Queue</h2><p>'+
   (configured?'Use your Pocket ID passkey to sign in.':'Pocket ID setup is pending. Uploads and downloads are locked.')+
   '</p>'+(configured?'<form action="/login" method="post"><button type="submit">Sign in with Pocket ID ↗</button></form>':'')+'</section>');
 return html('<div class="workspace"><section class="card"><div class="section-label">01 / UPLOAD</div><h2>New transcription</h2>'+
 (canUpload?'<form id="upload"><div class="file-field"><label for="file">Audio or video file</label><input id="file" type="file" accept=".mp4,.m4a,.mov,.mkv,.webm,.mp3,.wav,.ogg,.opus,.flac" required><small>Up to 80 MiB per file. Everyone with access can see the filename and download the finished SRT.</small></div><div class="language-field"><label for="language">Spoken language</label><select id="language">'+Object.entries(label).map(([v,k])=>'<option value="'+v+'">'+k+'</option>').join('')+
 '</select></div><button type="submit">Start transcription ↗</button><p id="upload-progress" class="upload-progress" role="status" hidden></p></form>':'<p>Uploads are paused until the Windows worker is configured.</p>')+
 '</section><section class="card results"><div class="section-label">02 / DOWNLOAD</div><h2>Shared transcriptions</h2>'+
 (jobs.length?'<ul id="jobs" class="jobs">'+jobs.map(j=>'<li data-job="'+escape(j.id)+'" data-status="'+escape(j.status)+'"><span class="job-title">'+escape(j.name)+' <small>'+escape(label[j.language])+'</small></span><span class="job-status" role="status">'+escape(show[j.status]||"Pending")+'</span><a class="download" href="/jobs/'+encodeURIComponent(j.id)+'/download"'+(j.status==="ready"?'':' hidden')+'>Download SRT ↓</a></li>').join('')+'</ul>':'<div class="empty"><span aria-hidden="true">[ ··· ]</span><p>No transcriptions yet. Jobs run one at a time.</p></div>')+
 '</section></div>',true);
}
export const uiScript = `
const form=document.querySelector('#upload');
if(form){form.addEventListener('submit',ev=>{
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
 x.upload.onprogress=e=>{if(e.lengthComputable)status.textContent='Uploading '+Math.floor(100*e.loaded/e.total)+'%…'};
 x.onload=()=>{
   if(x.status===201){location.reload();return}
   button.disabled=false;
   status.textContent=({401:'Sign in again to upload.',403:'Refresh the page and try again.',413:'This file is over the limit.',415:'Unsupported audio or video format.',429:'The shared queue or temporary storage is full. Try again after a job finishes.',503:'Uploads are paused right now.'})[x.status]||'Upload did not finish. Try again.';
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
