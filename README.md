# Subtitle Queue

Invite-only audio and video transcription. The public HTTPS app only queues jobs; a native Windows worker connects out, runs Faster-Whisper-XXL, and returns an SRT. Nothing opens an inbound listener on the Windows host.

The hosted Workers implementation and Pocket ID setup are in [cloudflare/README.md](cloudflare/README.md).

## Run the original Flask web app

Use Python 3.11 or newer. Install dependencies in an isolated venv:

    python3 -m venv .venv
    .venv/bin/pip install -r requirements.txt

Put the following variables in a service environment file writable only by its owner (do not commit it):

    SUBTITLE_QUEUE_PUBLIC_ORIGIN=https://YOUR-TRANSCRIPTION-HOST
    SUBTITLE_QUEUE_DATA_DIR=/absolute/private/queue/path
    SUBTITLE_QUEUE_SESSION_SECRET=<one random secret, minimum 32 characters>
    SUBTITLE_QUEUE_WORKER_TOKEN=<a different random secret, shared only with the Windows worker>
    SUBTITLE_QUEUE_OIDC_ISSUER=https://id.example.invalid
    SUBTITLE_QUEUE_OIDC_CLIENT_ID=<Pocket ID confidential client ID>
    SUBTITLE_QUEUE_OIDC_CLIENT_SECRET=<Pocket ID client secret>
    SUBTITLE_QUEUE_OIDC_GROUP=subtitle-queue
    SUBTITLE_QUEUE_MAX_UPLOAD_MIB=80
    SUBTITLE_QUEUE_RETENTION_HOURS=24

Create the data directory mode 0700 and generate secrets with `openssl rand -hex 32` or a comparable secure generator. Replace the example OIDC issuer with the exact origin of your Pocket ID instance. Set the OIDC callback to `https://YOUR-TRANSCRIPTION-HOST/auth/callback`. Require the same dedicated group in Pocket ID's client access settings. The app checks the signed ID token's group itself too. Optional whitespace-separated `SUBTITLE_QUEUE_OIDC_SUBJECTS` imposes an additional immutable subject allowlist; leaving the group blank is allowed only with explicit subjects. Do not use personal email addresses as subject IDs. All authorized invitees share the same job list and can download any finished SRT. The original audio or video is available only to the authenticated worker; uploader IDs are internal and are not exposed to invitees. Local sessions expire after two hours; changing Pocket ID membership cuts off new logins, but a current session can last until its two-hour expiry (rotate the session secret to sign out everyone immediately if necessary).

Run the web service behind an HTTPS reverse proxy, on loopback only, as an unprivileged dedicated account:

    .venv/bin/waitress-serve --listen=127.0.0.1:8092 --threads=6 --call app:create_app

If the proxy connects from localhost and sets X-Forwarded-Proto, configure exactly that proxy as trusted (e.g. Waitress `--trusted-proxy=127.0.0.1 --trusted-proxy-headers=x-forwarded-proto`). Do not trust forwarded headers directly from users. Require HTTPS at the proxy, apply request timeouts/rate limits and match proxy upload limits to the chosen app limit plus multipart overhead. Proxy upload caps may be lower than the app; test the configured cap end-to-end. Keep the private queue on persistent local storage, not public bucket access or a network SQLite mount. This is intended for a handful of users, not large uploads or concurrent GPU jobs.

Schedule the following hourly using the same private environment and service account (the worker claim endpoint also purges routinely):

    .venv/bin/flask --app 'app:create_app()' purge

Upload media is removed promptly after a worker finishes. Outputs and terminal job metadata expire; overdue queued jobs fail, and abandoned jobs can be retried up to three times. Across all invitees, there are at most eight simultaneous uploading, queued, or working jobs and a 384 MiB aggregate media/result budget, including a 4 MiB SRT allowance reserved per active job. Uploads are capped at 80 MiB per file, results expire by default after 24 hours, and only one worker lease can be active at a time. Use a dedicated disk quota and rate limit for sustained uploads. The reverse proxy or WSGI server may spool HTTP requests before they reach the Flask queue, so apply its body size and concurrency limits separately. Only fixed upload formats are accepted, and magic checks are not a full media validator. Worker should run least-privileged and pass local-only protocols to media decoders. Do not send confidential filenames or file contents to request logging. Neither the web app nor the worker emails anything.

## Worker API (all requests need the bearer token)

* `POST /worker/claim` returns 204 or JSON with `id`, `model`, `language`, and `lease`.
* Add `X-Job-Lease` to all further requests for that job.
* `GET /worker/jobs/{id}/input` streams original media; `X-Media-Extension` is the bare safe extension. Treat the response as untrusted media.
* `POST /worker/jobs/{id}/heartbeat` every 30–60 seconds extends the 180-second lease; 204 means success.
* `POST /worker/jobs/{id}/complete` accepts raw UTF-8 SRT (up to 4 MiB) and returns 204.
* `POST /worker/jobs/{id}/fail` accepts an empty body and marks a generic failure; returns 204.
* 409 means the lease is no longer current. Stop that job and discard any local results. The server never accepts a stale result. Retrying a network failure must not cause concurrent jobs locally.
* Only one lease is active at a time. Do not forward bearer credentials across redirects.

## Test

    .venv/bin/python -m unittest -v test_app

These tests use real loopback HTTP and a temporary queue. They mock the Pocket ID token response only for the membership gate and do not require or modify the live IdP. To include the worker round trip (uses real FFmpeg and a mock transcription executable), run `.venv/bin/python -m unittest -v test_app test_worker_integration.WorkerIntegration`.


## Staged deployment

`deploy/` contains systemd and reverse-proxy examples, not applied settings.
`subtitles.example.invalid` is a proposed hostname, not a live site. Provision only on
an approved HTTPS host that can hold the private queue. Create the dedicated
standard service account and install source/dependencies at `/opt/subtitle-queue`.
The environment file must be owner/root-only. Configure the exact matching
Pocket ID callback, restrict the app to the dedicated group, and test a member
and a nonmember through the live login before opening uploads to invitees.
Test an authenticated upload through the public proxy, the real Windows GPU
worker, cross-invitee download, rejection without login, and expiry before inviting anyone. No inbound route to the Windows host is needed. See [worker setup](WORKER.md).
