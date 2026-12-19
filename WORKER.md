# Native Windows worker
- On Windows, use 64-bit Python 3.10+, an up-to-date locally trusted FFmpeg, the existing Purfview Faster Whisper XXL executable and its locally installed large-v3 model. No WSL or Subtitle Edit GUI is required.
- First run `Test-WindowsXxl.ps1 -Engine "<existing faster-whisper-xxl.exe>" -ModelDir "<existing model cache>"` from Windows PowerShell 5.1. It calls the real executable with CUDA explicitly requested and validates SRT output using a local synthetic sample. While running it, observe GPU utilization under nvidia-smi to verify GPU activity. Never change Windows Application Control to make it pass.
- For production, give the worker a dedicated standard Windows account with read-only access to engine, FFmpeg, and model, no access to personal directories, and private write access under its own spool directory. Run in the foreground for the first end-to-end test. Only enable automatic startup once it passes. Do not store bearer secrets in arguments, source, or process logs. Keep the token file readable by the worker account and administrators only.
- Start with: `python worker.py --engine "<exe>" --model-dir "<model cache>" --ffmpeg "<ffmpeg.exe>" --spool "<worker-private folder>" --server "https://<web app>" --token-file "<private token file>"`. The web app and worker must have the same credential. Only an explicit loopback test self-hosted on 127.0.0.1 may use HTTP.
- Worker claims one job, streams media to a randomly named private work folder, and normalizes explicitly supported audio/video formats with FFmpeg before invoking XXL. Neither an uploader-supplied file name nor arbitrary CLI flags reach the engine. No playlists are accepted and network protocols are disabled in FFmpeg. Limit the service to trusted invited users; patched media tools and account isolation still matter.
- Configure a scheduled purge of abandoned folders under the dedicated spool directory after crashes, taking care not to touch the active job. Normal job exit removes its scratch folder automatically. Do not back up temporary media. The public reverse proxy must use TLS and enforce an upload cap; the worker does not open an inbound port.
- `python smoke_mock.py` is a local Linux development test of HTTP, FFmpeg normalization and SRT handling with a mock executable. It does not validate Windows drivers or real GPU execution.

## Optional SRT post-processing

The Cloudflare upload form shows **Post-processing** after a compatible authenticated
worker has checked in. All switches default to off. This is an SRT cleanup pass,
not more XXL arguments. It can merge short plain-text cues, wrap/split long ones,
extend short cues without extending into the next cue, capitalize sentence starts,
add periods at sufficiently long pauses, and remove bracketed sound-only or exact
consecutive duplicate cues. Optional width, duration and gap limits apply only
to their respective switches. Splits divide the original interval approximately by
text length and avoid very short fragments; explicit speaker markers and inline
formatting are not reformatted. If filters would remove everything, the original
SRT is kept.

These controls are inspired by Subtitle Edit, not a port of its speech-to-text
post-processor. Waveform/word alignment, saved replacement and error-fixing
profiles, underline-to-color conversion and the desktop quality report are not
implemented. Updating the Cloudflare deployment alone does not enable these
settings. Update and restart the Windows worker during an idle window. Do not
roll it back while jobs with post-processing are queued.
