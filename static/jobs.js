"use strict";
const upload = document.querySelector("#upload");
if (upload) {
  upload.addEventListener("submit", () => {
    upload.querySelector("button").disabled = true;
    document.querySelector("#upload-progress").hidden = false;
  });
  window.addEventListener("pageshow", () => {
    upload.querySelector("button").disabled = false;
    document.querySelector("#upload-progress").hidden = true;
  });
}
const rows = Array.from(document.querySelectorAll("#jobs [data-job]"));
const labels = {queued:"Queued",working:"Transcribing",ready:"Ready",failed:"Couldn’t transcribe"};
async function poll() {
  if (!rows.some(row => ["queued","working"].includes(row.dataset.status))) return;
  try {
    const result = await fetch("/jobs/status", { credentials:"same-origin", cache:"no-store" });
    if (result.status === 401) return;
    if (result.ok) {
      const jobs = new Map((await result.json()).jobs.map(job => [job.id,job.status]));
      for (const row of rows) {
        const next = jobs.get(row.dataset.job);
        if (!next) {row.remove(); row.dataset.status="expired"; continue;}
        if (!Object.hasOwn(labels,next) || row.dataset.status === next) continue;
        row.dataset.status = next;
        row.querySelector(".job-status").textContent = labels[next];
        row.querySelector(".download").hidden = next !== "ready";
      }
    }
  } catch (_) { /* Resume polling after a temporary network error. */ }
  window.setTimeout(poll, 3500);
}
window.setTimeout(poll, 3500);
