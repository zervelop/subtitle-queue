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
const queue = document.querySelector("#jobs");
const empty = document.querySelector("#jobs-empty");
const labels = {queued:"Queued",working:"Transcribing",ready:"Ready",failed:"Couldn’t transcribe"};

function jobRow(job) {
  const row = document.createElement("li");
  row.dataset.job = job.id;
  const title = document.createElement("span");
  const language = document.createElement("small");
  title.className = "job-title";
  title.textContent = job.name;
  language.textContent = job.language_label;
  title.append(" ", language);
  const status = document.createElement("span");
  status.className = "job-status";
  status.setAttribute("role", "status");
  const download = document.createElement("a");
  download.className = "download";
  download.href = "/jobs/" + encodeURIComponent(job.id) + "/download";
  download.textContent = "Download SRT ↓";
  row.append(title, status, download);
  return row;
}

async function poll() {
  try {
    const result = await fetch("/jobs/status", { credentials:"same-origin", cache:"no-store" });
    if (result.status === 401) return;
    if (result.ok) {
      const jobs = (await result.json()).jobs.filter(job =>
        /^[a-f0-9]{32}$/.test(job.id) && Object.hasOwn(labels,job.status));
      const rows = new Map(Array.from(queue.children, row => [row.dataset.job,row]));
      let position = queue.firstElementChild;
      for (const job of jobs) {
        const row = rows.get(job.id) || jobRow(job);
        rows.delete(job.id);
        if (row !== position) queue.insertBefore(row,position);
        position = row.nextElementSibling;
        if (row.dataset.status !== job.status) {
          row.dataset.status = job.status;
          row.querySelector(".job-status").textContent = labels[job.status];
          row.querySelector(".download").hidden = job.status !== "ready";
        }
      }
      for (const row of rows.values()) row.remove();
      queue.hidden = !jobs.length;
      empty.hidden = Boolean(jobs.length);
    }
  } catch (_) { /* Resume polling after a temporary network error. */ }
  window.setTimeout(poll, 3500);
}
if (queue && empty) window.setTimeout(poll, 3500);
