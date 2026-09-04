# Operations and recovery

SQLite is authoritative. The workbook is a synchronized human-readable mirror.

## State machine

`drafted → awaiting_approval → queued → running → downloaded`

Exceptional states are `failed` and `blocked`. Mark `downloaded` only after the final MP4 exists and passes validation.

The task key is stable for a product ID and variant slot. The approval digest covers batch ID, prompt hashes, image references, model, duration, ratio, resolution, and camera movement. Execution must reject a mismatched digest.

The successful prompt-validation report also carries the current prompt-contract version. Reject an older report so a batch prepared under an English-instruction contract cannot be executed after the Chinese-only rule is introduced.

## Resume

- `awaiting_approval`: submit only with the approved digest.
- `queued` or `running` with a job ID: poll the existing job; never resubmit.
- A finite local polling window ending while the provider still reports `queued` or `running`: keep the task `running`, record `poll_window_elapsed`, and resume the same job later. The default execute path has no task-level polling deadline.
- Legacy `blocked/poll_timeout` rows with a job ID: restore `running` and poll the existing job. Do not create a replacement.
- When every unfinished task already has a job ID, skip catalog and balance preflight; those checks guard new submissions and must not prevent GET-only polling or download of jobs that were already paid for.
- A timed-out create without a recoverable job ID: retry with the stored idempotency key.
- Before any new paid create, read the most recent `submission_started` event from SQLite and wait until 16 seconds have elapsed. Serialize this reservation so simultaneous workers cannot submit in the same interval.
- `downloaded` with a valid final file: skip.
- `downloaded` with a missing or invalid file: restore `running` and redownload the existing job.
- `failed`: leave untouched during normal execute.

## Retry failed

`retry-failed` is a new paid action. Require explicit user intent and the current approval digest. Increment the retry generation, clear the old job ID, create a new idempotency key, return the task to `awaiting_approval`, and execute it. Preserve the prior error in the event log.

## Workbook synchronization

Sync after every execution wave and at process exit. Product status is:

- `awaiting_approval` when any task is not approved;
- `in_progress` when any task is queued or running;
- `completed` when every task is downloaded;
- `completed_with_errors` when all tasks are terminal and at least one failed;
- `blocked` only when global credentials, access, or balance prevents progress. A slow accepted job is `in_progress`, not `blocked`.

Never delete SQLite or partial downloads automatically. A later run must be able to resume from both.

## Post-download content QA

Technical download success is not the same as acceptable content. Use ffprobe and representative contact frames at least every three seconds across the full 30 seconds. Verify the same creator is the primary human subject, their face or upper body is visible in every sampled frame, their face occupies a meaningful part of at least 70% of sampled frames, the first and last sampled frames show the face, their body or hands visibly perform Pain, Solution, and Proof, the supplied product identity stays stable, only fact-permitted props appear, the Hook-Pain-Solution-Proof-CTA sequence is visually credible, and no obvious AI defect is present.

If a technically valid MP4 fails content QA, retain it and report it as `downloaded_but_failed_qa`; do not silently call it acceptable and do not create another paid task without explicit user authorization. Transport state remains recoverable in SQLite, while the user-facing handoff records the QA finding.
