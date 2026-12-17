# Cloudflare Workers deployment

The Workers implementation is separate from the original Flask deployment.
It uses a SQLite Durable Object named SubtitleQueue as its queue and private
temporary storage. It needs no R2, D1, custom domain or inbound connection to
the Windows machine. The browser upload limit is 80 MiB, with a 384 MiB
aggregate storage cap and 24-hour retention. Up to eight uploads or jobs can
be pending, including the one active transcription. Each pending job reserves
its media size plus up to 4 MiB of SRT output. Once finished, source media is
removed; SRTs count only for their actual size. Up to 100 records are retained.
All signed-in group members share the queue, filenames and finished SRTs.
Original media is available only to the authenticated Windows worker.

## First deployment

Upload worker.mjs as the main JavaScript ES module; also include auth.mjs,
ui.mjs, style.mjs and queue.mjs. In the Cloudflare Workers multipart upload
metadata, set the QUEUE binding type to durable_object_namespace with class
name SubtitleQueue. For the first deployment only, use migration
{"new_tag":"v1","new_sqlite_classes":["SubtitleQueue"]}. Do not rerun this
migration or replace the namespace when deploying code updates. Enable the
worker's own workers.dev route. Disable preview URLs unless needed.

Set the following Worker runtime text variables:

- SUBTITLE_QUEUE_PUBLIC_ORIGIN: the precise workers.dev origin without a slash.
- SUBTITLE_QUEUE_OIDC_ISSUER: your Pocket ID HTTPS issuer, without a slash.
- SUBTITLE_QUEUE_OIDC_GROUP: exact allowed Pocket ID group name.
- SUBTITLE_QUEUE_OIDC_CLIENT_ID: the ID of the new confidential client.

Create a Pocket ID confidential client with /auth/callback appended to the
exact public worker origin, PKCE enabled, RS256 signing and only the chosen
group allowed. Leave the Groups scope checked at consent. Then save its
secret as SUBTITLE_QUEUE_OIDC_CLIENT_SECRET in the Worker's runtime secrets.
In the dashboard this is Workers & Pages > Worker > Settings > Variables and
Secrets. Deploy the new configuration. The app refuses to authenticate users
until configuration is complete and checks group membership in the signed
ID token as well as Pocket ID's client access policy.

Generate a separate random session secret (at least 32 characters), save it as
SUBTITLE_QUEUE_SESSION_SECRET, and keep it outside Git. Generate a random
base64url bearer token (at least 32 characters) on the Windows host, store it
in the worker's private token file, and store only its lowercase SHA-256 hex
digest in the Cloudflare secret SUBTITLE_QUEUE_WORKER_TOKEN_SHA256. The raw token
never belongs in Cloudflare, Git, or the command line. Use the existing
worker.py and WORKER.md; its HTTPS server is the workers.dev origin.

The browser has no upload access without a valid Pocket ID session. Verify
one permitted and one denied account, then upload non-sensitive test audio,
check the worker processes it with CUDA and download the owner's SRT. Check
that another permitted group member can see and download the same SRT, and a signed-out account cannot. Configure a dedicated
standard Windows account before running unattended; do not introduce it as
an administrator. Rotating the client, group or session configuration should
be followed by session-key rotation when already signed-in guests need to be
signed out immediately.

Run node --test auth.test.mjs to test PKCE, nonce, audience, signed group
claims and worker bearer verification without live credentials. Run
`node --test queue.test.mjs` with Miniflare installed to verify the shared queue,
storage reservations and worker leases against a local Workers runtime.

## Automatic production deployments

GitHub Actions deploys each push to `main` after syntax and authentication tests.
The workflow uses the encrypted `SUBTITLE_QUEUE_CLOUDFLARE_DEPLOYMENT` repository
secret, containing a JSON object with `CLOUDFLARE_ACCOUNT_ID` and
`CLOUDFLARE_API_TOKEN`. Use a token with **Individual Workers Editor** scoped to
`subtitle-queue` only; no zone routes permission is needed. Keep the token and
all runtime settings out of Git. The deploy script requires the existing Worker,
inherits its production bindings, and does not touch Custom Domains or the
Durable Object schema. Preview branches do not deploy.
