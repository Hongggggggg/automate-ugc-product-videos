# TokTesk video API contract

Authoritative sources, checked 2026-10-26:
- <https://toktesk.com/developers>
- <https://toktesk.com/v1/openapi.json>
- <https://toktesk.com/v1/catalog>

Query the live catalog before fresh submissions; do not substitute a different model silently.

## Requests and credentials

- Base URL: `https://toktesk.com` (the canonical API origin).
- Bearer authentication using `TOKTESK_API_KEY`; optional distinct keys use `TOKTESK_API_KEY_2`, `_3`, etc. Numbering may have gaps; sort numerically. Keep keys in the workspace `.env` and never log them.
- `GET /v1/catalog` is public. Require the exact `cm-sd25-lw` entry to advertise 30 seconds, 720p, 9:16 and at least 9 images when `maxImages` is supplied. This is Seedance 2.5 stable 720p. Cap this workflow at 9 images even if another route supports more.
- `GET /v1/balance` checks each credential before new submissions. TokTesk does not document `/ready`; do not use it as a gate.
- `POST /v1/files` accepts JSON `{ "image_b64": "..." }` and returns `image_id`. Use hash-bound reviewed local snapshots and check the entire task's image set before uploading.
- `POST /v1/videos` accepts `prompt`, `model: "cm-sd25-lw"`, `duration: 30`, `ratio: "9:16"`, `resolution: "720p"`, `camera_movement: "auto"`, and uploaded `image_ids`. Prompt maximum: 6000 characters. The new API does not accept `image_url`/`image_urls` in its create schema.
- Persist a unique `Idempotency-Key` (8–128 allowed ASCII characters) before sending. Retries of the same logical request reuse the exact key, credential, body and image IDs. 202 returns `{ "id": "...", "status": "queued" }`; a matching idempotent replay can return 200. A 409 is a parameter conflict unless a recoverable existing job ID is present; never mint a fresh key to escape it.

## Concurrent generation and rate limits

Run at most **20 video lifecycles in total**, default 20, including with a single key. `--concurrency 1` opts into serial execution; valid values are 1–20. Extra keys do not multiply the global cap. Each lifecycle retains its own client and sockets, while each credential shares submission pacing, cooldown, and availability. Claim existing recovery tasks before fresh work. Unresolved jobs, including missing-credential jobs, retain one global slot each. Replenish a slot after download/validation or definite terminal failure and client shutdown. A finite poll window reserves only the unfinished task's slot rather than the whole key.

TokTesk documents 300 requests/minute and 30 creates/minute **per key**. Space create starts by at least 2100 ms and all API request starts by at least 210 ms per credential. The create coordinator updates the durable cadence immediately before the actual send, after waiting for the shared request pacer. Persist provider cooldowns and reuse them after restart. Pace retries too. This controls request frequency, independently of concurrent video generation: do not wait for a prior video to finish before creating another.

The key's console concurrency/daily quota may be lower. For `CONCURRENCY_LIMIT_REACHED`, `RATE_LIMITED`, or `DAILY_LIMIT_REACHED`, obey 429 `Retry-After` and keep the original idempotent request; report exhausted retries without silently purchasing a different task. Configure the console key for 20 concurrent tasks to use the full local cap.

## Polling, recovery and download

Poll `GET /v1/videos/{id}` every six seconds by default, at least five seconds in production. Intermediate states are `queued`/`running`; terminal states are `succeeded`/`failed` (also handle cancelled). There is no default polling deadline. `--max-poll-ms` expiration preserves the job as `running`; resume with GET only. HTTP/query/protocol errors do not establish that generation failed. Only an explicit terminal job state permits a separately requested replacement.

Fetch `GET /v1/videos/{id}/signed_url` after success when needed. Signed URLs last ten minutes; refresh expired URLs and resume downloads. Resolve relative URLs against the original provider. Download to `.part`, verify complete sizes and MP4 `ftyp`, then rename atomically. A 206 must have a matching `Content-Range` offset and interval/body length; an ignored Range (200) replaces partial bytes. Recover a 416 only if `bytes */N` exactly matches the partial file size and its MP4 header is valid. Otherwise preserve partial files and report the mismatch. Transport completion and content QA remain separate.

Keep the original provider, credential, request and idempotency key through timeouts, network loss, invalid success JSON, 5xx or a 409 without a job ID. A later rejection does not erase an earlier uncertain acceptance. Existing paid jobs skip fresh-submission catalog/balance gates. A definite 401/402/403 disables only its credential; reassign only certainly unaccepted work. Record `error.code`, `error.message`, and the `X-Request-Id` header or error-body `request_id` without leaking headers, URLs, image base64 or secrets.

## Legacy batches

New drafts use the actual TokTesk model ID. Old manifests with model `seedance2.5` are identified as vinted.cam batches and keep that origin, their original `VINTED_API_KEY` slots and old cadence for recovery. Their immutable settings and digest remain intact. New paid submissions require a freshly prepared TokTesk manifest; never migrate already uploaded IDs or paid job IDs by editing an old manifest. SQLite remains authoritative and workbook writes are serialized.
