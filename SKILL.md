---
name: automate-ugc-product-videos
description: Turn an XLSX product table into reviewed, differentiated 30-second U.S. TikTok UGC prompts written in Chinese with exact American-English spoken dialogue, then submit approved Seedance 2.5 jobs through vinted.cam, resume safely, download MP4s, and write progress back to the workbook. Use for spreadsheet-driven batch AI product-video production. Do not submit paid jobs before explicit batch approval.
---

# Automate UGC Product Videos

Run a two-stage workflow: prepare and validate every prompt first; execute paid video jobs only after the user explicitly approves the unchanged batch in chat. Every requested variant must remain a creator-led UGC video; never substitute a product commercial, catalog montage, faceless showcase, or voiceover-only video.

## Required runtime

1. Call `load_workspace_dependencies` and use its Node.js, Python, and Node package paths. Do not guess global runtimes or install packages.
2. Before preparing a real batch, ensure `<workspace>/.env` exists. If it is missing, create it automatically from [assets/env.example](assets/env.example), stop, and tell the user exactly where it was created and to replace `sk-replace-locally` with `VINTED_API_KEY=sk-...`. Never ask them to paste the key into chat and never print it. Continue only on a later turn after the user confirms the local file was updated.
3. Read [references/input-schema.md](references/input-schema.md) before ingesting a workbook and [references/prompt-contract.md](references/prompt-contract.md) before authoring prompts.
4. Read [references/vinted-api.md](references/vinted-api.md) before execution and [references/operations.md](references/operations.md) for resume, retry, or failure handling.
5. If the user needs a blank input workbook, provide [assets/product-video-input-template.xlsx](assets/product-video-input-template.xlsx).

## Stage 1: prepare and review

When creating or completing a workbook, store product images as relative local paths or a JSON array of relative paths in the image cell; do not embed generated images. Enforce at most 9 images per product. For a synthetic test product, create at least 3 visually consistent white-background product angles.

1. Run `prepare` without a prompt file. Pass the absolute input workbook, Node packages, Python runtime, and env file. It produces `batch.draft.json` and prints a compact JSON summary.
2. Use the draft's products, claim IDs, task slots, and fact-filtered diversity dimensions to author one task object per slot. Except for the exact spoken dialogue, write every scene instruction, label, constraint, and production direction in Chinese. Read and copy both the mandatory Chinese user template and the Chinese production lock from [references/prompt-contract.md](references/prompt-contract.md) verbatim into every `prompt_en`; English production prose is forbidden. Every prompt must first define a specific U.S. creator and a fact-related lived-in home setting, then provide the exact five time blocks 0—5, 5—11, 11—18, 18—25, and 25—30 seconds. Each time block must include a concrete camera/action plan and its own exact English spoken line; `dialogue_en` is the ordered concatenation of those five lines. Require `真人出镜：` in Hook and CTA and `创作者实操：` in Pain, Solution, and Proof. Keep the same creator as the primary human subject, with their face visible in every shot, including the first and last frame, and occupying a meaningful part of the composition for at least 70% of runtime. Every middle stage must explicitly keep the creator's face or upper body visible in-frame. Limit the video to at most two natural jump cuts. White-background references define product identity only and must not become the generated setting. Explicitly prohibit product-only or prop-only shots, product beauty-shot sequences, commercial before/after montages, voiceover-only montages, and unrelated or unsupplied props. Save exactly this shape as UTF-8 JSON:

```json
{
  "schema_version": "1.0",
  "batch_id": "copied from the draft",
  "tasks": [
    {
      "task_key": "copied from the slot",
      "creative_signature": "persona|room|hook|demo|proof|cta",
      "claim_ids": ["C01"],
      "dialogue_en": "100 to 115 spoken English words",
      "prompt_en": "中文制作提示词，末尾含逐字英文口播"
    }
  ]
}
```

3. Immediately after authoring the complete prompt batch, run `validate-prompts`. It saves `prompt-validation.json`. Inspect every returned error; revise the affected prompt and rerun until the report has `ok: true` and zero errors. The validator checks every task independently, regardless of product video count, including the exact Chinese user template, exact Chinese production lock, specific creator profile, product-and-scene description, all five timed camera/action blocks, per-stage English lines and their exact concatenation into `dialogue_en`, absence of English instruction prose outside those lines, all five UGC stage anchors, eye behavior, technical locks, claims, fact-gated actions and props, and inter-variant differences.
4. Only after successful validation, rerun `prepare` with `--draft` and `--prompts`. It validates again, records the successful report in the manifest, initializes SQLite, creates a backup, writes the product progress columns and `AI视频任务` sheet, and returns the immutable approval digest. Paid execution rejects manifests without a recorded successful prompt validation.
5. Summarize product count, task count, invalid rows, validation report, approval digest, and representative prompts. Ask for one explicit whole-batch approval. Do not call `/v1/videos` in this stage.

## Stage 2: execute

1. After explicit approval, run `execute --approve <approval_digest>`. The digest must match the finalized manifest and its prompt validation must be successful; if either changed or is missing, return to prompt validation and review.
2. Keep the command running while it emits progress. By default, accepted jobs are polled every four seconds until the provider returns a terminal state; there is no 30-minute task deadline. If an operator explicitly sets `--max-poll-ms`, reaching that finite local window must leave the task `running` with its original `job_id`, never `blocked`. Rerun the same `execute` command with the same approval digest to resume GET-only polling; legacy `blocked/poll_timeout` rows that already have a job ID must be restored and polled without a new POST. A GET-only resume skips catalog and balance preflight because those checks protect new paid submissions, not already-paid jobs. New paid `POST /v1/videos` submissions are serialized and their start times must be more than 15 seconds apart; the implementation uses a persisted 16-second minimum, including after process restart. Idempotent transport retries for the same logical task reuse the same key and are not new video submissions. At most two already-submitted jobs may be processed concurrently; reduce future waves to one after rate limiting, sync the workbook after each wave, and resume from SQLite.
3. Report downloaded, failed, blocked, and still-running counts plus the local output directory. After download, use ffprobe plus representative contact frames to verify duration, dimensions, frame rate, audio, decode integrity, creator visibility, product fidelity, prop fidelity, and absence of obvious AI defects. Report transport completion separately from content QA. Keep any downloaded file that fails content QA, label it clearly in the handoff, and never create an extra paid replacement without explicit user authorization.
4. Run `retry-failed --approve <approval_digest>` only after the user explicitly asks to retry failed items; this creates new paid jobs with new idempotency keys.

## Command pattern

```powershell
& '<node>' '<skill>/scripts/workflow.mjs' prepare --input '<book.xlsx>' --node-modules '<node_modules>' --python '<python>' --env-file '<workspace>/.env'
& '<node>' '<skill>/scripts/workflow.mjs' validate-prompts --draft '<batch.draft.json>' --prompts '<prompt-batch.json>'
& '<node>' '<skill>/scripts/workflow.mjs' prepare --input '<book.xlsx>' --draft '<batch.draft.json>' --prompts '<prompt-batch.json>' --node-modules '<node_modules>' --python '<python>' --env-file '<workspace>/.env'
& '<node>' '<skill>/scripts/workflow.mjs' execute --manifest '<batch.manifest.json>' --approve '<digest>' --node-modules '<node_modules>' --env-file '<workspace>/.env'
```

Use absolute paths. Never log request headers, `.env` contents, signed URLs, or image base64. Treat SQLite as the source of truth and the workbook as its human-readable mirror.
