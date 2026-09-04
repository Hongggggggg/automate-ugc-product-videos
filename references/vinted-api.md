# vinted.cam video API contract

Source of truth: <https://vinted.cam/developers>. Query `GET /v1/catalog` at runtime before submitting because live catalog constraints outrank this reference.

## Fixed request

- Base URL: `https://vinted.cam`
- Authentication: `Authorization: Bearer <VINTED_API_KEY>`
- Create: `POST /v1/videos`; HTTP 202 is success and returns `{"id","status":"queued"}`.
- Model: `seedance2.5`
- Duration: `30`
- Ratio: `9:16`
- Resolution: `720p`
- Camera movement: `auto`
- Prompt: 1–6000 characters
- Workflow reference maximum: 9 images

Every create request must have a persisted unique `Idempotency-Key`. A network retry for the same logical task must reuse it.

## Submission cadence

Serialize new paid video submissions. The start time of each new `POST /v1/videos` must be more than 15 seconds after the preceding new-video submission; the implementation enforces 16 seconds and derives the last submission time from SQLite so a restart cannot bypass the interval. Retries for the same logical task reuse the same idempotency key and are transport retries, not new-video submissions. Up to two already-submitted jobs may still be polled and downloaded concurrently.

## Images

Upload local and extracted images with `POST /v1/files` JSON `{"image_b64":"..."}` and retain the returned `image_id` until its `expires_at`. Public images may be sent in `image_urls`. `image_ids` and public URLs may be mixed and count toward the same limit.

## Poll and download

Poll `GET /v1/videos/{job_id}` every four seconds. Intermediate states are `queued` and `running`; terminal states are `succeeded` and `failed`. By default, keep polling an accepted job until the provider returns a terminal state. A caller may set a finite polling window for operational reasons, but expiration of that window is non-terminal: keep the task `running`, preserve its `job_id`, and resume with GET requests only. Never convert a polling-window expiration into `blocked` or submit another paid job.

For a successful task, obtain `GET /v1/videos/{job_id}/signed_url`. Its `url` may be site-relative; resolve it against the API base. Download to `.part`, use HTTP Range when resuming, validate the complete byte count when known and an MP4 `ftyp` header, then atomically rename to the final `.mp4`.

## Errors

- 401/403: stop the batch; credentials or access require user action.
- 402: stop new submissions, preserve state, and report insufficient balance.
- 409: wait and retry the same idempotent request; a file may not be ready yet.
- 413/422: fail only the affected task.
- 429: obey `Retry-After` or JSON `retry_after`; reduce future processing waves to one.
- 5xx and network errors: retry at most five times with bounded backoff.
- 502/504 during download: refresh the signed URL and resume, at most five attempts.

Never log headers, keys, base64 bodies, or signed URLs. Include provider `request_id` in sanitized error records when available.
