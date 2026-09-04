#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs, printJson, readJson, requireOption, requireVintedKey, writeJsonAtomic, errorMessage, nowIso, sanitizeSegment, sha256, sleep } from "./lib/common.mjs";
import { assertWorkbookUnlocked, buildDraft, createBackup, syncWorkbook } from "./lib/workbook.mjs";
import { calculateApprovalDigest, PROMPT_CONTRACT_VERSION, validatePromptBatch } from "./lib/prompts.mjs";
import { addEvent, getTask, getUpload, initializeTasks, latestEventTime, listTasks, openState, resetFailedTasks, saveUpload, statusCounts, updateTask } from "./lib/state.mjs";
import { ApiError, completedVideoUrl, downloadVideo, isValidMp4, sourceHash, VintedClient } from "./lib/api.mjs";

export const MIN_NEW_VIDEO_SUBMISSION_INTERVAL_MS = 16_000;

function createSubmissionCoordinator(db, client) {
  let queue = Promise.resolve();
  let fatalError = null;
  return (task, inputs) => {
    const scheduled = queue.then(async () => {
      if (fatalError) throw fatalError;
      const latest = latestEventTime(db, "submission_started");
      const latestMs = latest ? Date.parse(latest) : Number.NaN;
      if (Number.isFinite(latestMs)) {
        const remaining = MIN_NEW_VIDEO_SUBMISSION_INTERVAL_MS - (Date.now() - latestMs);
        if (remaining > 0) await sleep(remaining);
      }
      const queuedTask = updateTask(db, task.task_key, { status: "queued", attempts: task.attempts + 1, error_code: null, error_message: null }, "submission_started");
      try {
        const created = await client.createVideo(queuedTask, inputs);
        return { task: queuedTask, created };
      } catch (error) {
        if (error?.fatal) fatalError = error;
        throw error;
      }
    });
    queue = scheduled.then(() => undefined, () => undefined);
    return scheduled;
  };
}

function help() {
  return `Usage:
  workflow.mjs prepare --input products.xlsx --node-modules PATH --python PATH [--prompts prompts.json] [--env-file .env]
  workflow.mjs validate-prompts --draft batch.draft.json --prompts prompts.json
  workflow.mjs execute --manifest batch.manifest.json --approve DIGEST --node-modules PATH [--env-file .env]
  workflow.mjs status --manifest batch.manifest.json --node-modules PATH
  workflow.mjs retry-failed --manifest batch.manifest.json --approve DIGEST --node-modules PATH [--env-file .env]
`;
}

function optionPath(options, name, fallback = null) {
  const value = options[name] === true ? null : options[name];
  return value ? path.resolve(String(value)) : fallback;
}

function envPath(options) {
  return optionPath(options, "env-file", path.resolve(".env"));
}

async function ensureKey(options) {
  if (options["skip-key-check"]) return "sk-test-only";
  return requireVintedKey(envPath(options));
}

async function savePromptFiles(manifest) {
  for (const task of manifest.tasks) {
    const productDir = path.dirname(task.output_file);
    await fs.mkdir(productDir, { recursive: true });
    await fs.writeFile(path.join(productDir, `video-${String(task.variant_no).padStart(2, "0")}.prompt.txt`), `${task.prompt_en}\n`, "utf8");
  }
}

async function validateAndRecordPrompts(draft, promptBatch, promptsPath) {
  const errors = validatePromptBatch(draft, promptBatch);
  const report = {
    schema_version: "1.0",
    prompt_contract_version: PROMPT_CONTRACT_VERSION,
    batch_id: draft.batch_id,
    checked_at: nowIso(),
    prompt_file: path.resolve(promptsPath),
    prompt_batch_sha256: sha256(JSON.stringify(promptBatch)),
    task_count: promptBatch.tasks?.length || 0,
    ok: errors.length === 0,
    errors,
  };
  const reportPath = path.join(draft.batch_dir, "prompt-validation.json");
  await writeJsonAtomic(reportPath, report);
  return { errors, report, reportPath };
}

async function commandPrepare(options) {
  const input = requireOption(options, "input");
  const nodeModules = requireOption(options, "node-modules");
  const python = optionPath(options, "python");
  await ensureKey(options);
  const promptsPath = optionPath(options, "prompts");
  let draft;
  let draftPath = optionPath(options, "draft");
  if (draftPath) draft = await readJson(draftPath);
  else {
    const result = await buildDraft({ input, nodeModules, python, outputRoot: optionPath(options, "output-root") });
    draft = result.draft;
    draftPath = result.draftPath;
  }
  if (!promptsPath) {
    printJson({
      ok: true,
      stage: "draft",
      batch_id: draft.batch_id,
      draft: draftPath,
      products: draft.products.length,
      videos: draft.task_slots.length,
      invalid_rows: draft.invalid_rows,
      next: "Generate one prompt object for every task_slot using references/prompt-contract.md, save the batch JSON, then rerun prepare with --draft and --prompts.",
    });
    return;
  }
  const promptBatch = await readJson(promptsPath);
  const { errors, report: validationReport, reportPath: validationReportPath } = await validateAndRecordPrompts(draft, promptBatch, promptsPath);
  if (errors.length) {
    printJson({ ok: false, stage: "prompt_validation_failed", batch_id: draft.batch_id, validation_report: validationReportPath, errors });
    process.exitCode = 2;
    return;
  }
  const products = new Map(draft.products.map((product) => [product.product_id, product]));
  const authored = new Map(promptBatch.tasks.map((task) => [task.task_key, task]));
  const tasks = draft.task_slots.map((slot) => {
    const product = products.get(slot.product_id);
    const prompt = authored.get(slot.task_key);
    const productDir = path.join(draft.batch_dir, sanitizeSegment(product.product_id));
    return {
      ...slot,
      product_name: product.product_name,
      product_info: product.product_info,
      claims: product.claims,
      images: product.images,
      creative_signature: prompt.creative_signature,
      claim_ids: prompt.claim_ids,
      dialogue_en: prompt.dialogue_en,
      prompt_en: prompt.prompt_en,
      output_file: path.join(productDir, `video-${String(slot.variant_no).padStart(2, "0")}.mp4`),
    };
  });
  const manifest = {
    schema_version: "1.0",
    stage: "awaiting_approval",
    batch_id: draft.batch_id,
    created_at: draft.created_at,
    prepared_at: nowIso(),
    input_workbook: draft.input_workbook,
    product_sheet: draft.product_sheet,
    header_row: draft.header_row,
    field_columns: draft.field_columns,
    batch_dir: draft.batch_dir,
    settings: draft.settings,
    products: draft.products,
    invalid_rows: draft.invalid_rows,
    tasks,
    state_db: path.join(draft.batch_dir, "batch-state.sqlite"),
    prompt_validation: {
      ok: true,
      prompt_contract_version: validationReport.prompt_contract_version,
      checked_at: validationReport.checked_at,
      prompt_batch_sha256: validationReport.prompt_batch_sha256,
      report_file: validationReportPath,
    },
  };
  manifest.approval_digest = calculateApprovalDigest(manifest);
  const manifestPath = path.join(draft.batch_dir, "batch.manifest.json");
  const db = openState(manifest.state_db);
  try {
    initializeTasks(db, manifest);
    const prior = await readJson(manifestPath).catch(() => null);
    let priorBackupUsable = false;
    if (prior?.batch_id === manifest.batch_id && prior?.approval_digest === manifest.approval_digest && prior?.backup_file) {
      priorBackupUsable = await fs.access(prior.backup_file).then(() => true).catch(() => false);
    }
    if (priorBackupUsable) {
      manifest.backup_file = prior.backup_file;
    } else {
      await assertWorkbookUnlocked(manifest.input_workbook);
      manifest.backup_file = await createBackup(manifest.input_workbook);
    }
    await savePromptFiles(manifest);
    await writeJsonAtomic(manifestPath, manifest);
    addEvent(db, null, "batch_prepared", { batch_id: manifest.batch_id, approval_digest: manifest.approval_digest });
    await syncWorkbook({ manifest, stateRows: listTasks(db, manifest.batch_id), nodeModules, verify: true, createInitialBackup: false });
  } finally {
    db.close();
  }
  printJson({
    ok: true,
    stage: manifest.stage,
    batch_id: manifest.batch_id,
    manifest: manifestPath,
    approval_digest: manifest.approval_digest,
    products: manifest.products.length,
    videos: manifest.tasks.length,
    invalid_rows: manifest.invalid_rows,
    prompt_validation: manifest.prompt_validation,
    samples: manifest.tasks.slice(0, 3).map((task) => ({ task_key: task.task_key, creative_signature: task.creative_signature, prompt: task.prompt_en })),
    next: "Show this summary and representative prompts to the user. Execute only after the user explicitly approves the entire unchanged batch in chat.",
  });
}

async function commandValidatePrompts(options) {
  const draft = await readJson(requireOption(options, "draft"));
  const promptsPath = requireOption(options, "prompts");
  const prompts = await readJson(promptsPath);
  const { errors, reportPath } = await validateAndRecordPrompts(draft, prompts, promptsPath);
  printJson({ ok: errors.length === 0, batch_id: draft.batch_id, task_count: prompts.tasks?.length || 0, validation_report: reportPath, errors });
  if (errors.length) process.exitCode = 2;
}

async function assertApproval(manifest, options) {
  if (manifest.prompt_validation?.ok !== true || !manifest.prompt_validation.report_file) {
    throw new Error("Paid execution requires a recorded successful prompt validation report. Regenerate and validate prompts before execution.");
  }
  const report = await readJson(manifest.prompt_validation.report_file).catch(() => null);
  if (!report?.ok || report.batch_id !== manifest.batch_id || report.prompt_batch_sha256 !== manifest.prompt_validation.prompt_batch_sha256) {
    throw new Error("Prompt validation report is missing, failed, or does not match this batch. Regenerate and validate prompts before execution.");
  }
  if (manifest.prompt_validation.prompt_contract_version !== PROMPT_CONTRACT_VERSION || report.prompt_contract_version !== PROMPT_CONTRACT_VERSION) {
    throw new Error("Prompt validation contract is outdated. Regenerate all prompts in Chinese and validate the batch again before execution.");
  }
  const supplied = options.approve === true ? "" : String(options.approve || "");
  const current = calculateApprovalDigest(manifest);
  if (current !== manifest.approval_digest) throw new Error("Batch summary changed after preparation. Run prepare and obtain fresh approval.");
  if (!supplied || supplied !== current) throw new Error(`Paid execution requires the exact approved batch digest via --approve. Expected digest: ${current}`);
}

async function imageInputsForTask(db, client, task) {
  const images = JSON.parse(task.images_json || "[]");
  const imageIds = [];
  const imageUrls = [];
  for (const image of images) {
    if (image.type === "url") {
      imageUrls.push(image.value);
      continue;
    }
    const currentHash = sha256(await fs.readFile(image.value));
    if (image.sha256 && currentHash !== image.sha256) throw new ApiError(`Approved local image changed after preparation: ${path.basename(image.value)}`, { code: "approval_image_changed", fatal: true });
    const hash = sourceHash(image);
    const cached = getUpload(db, hash);
    const valid = cached && (!cached.expires_at || !Number.isFinite(Date.parse(cached.expires_at)) || Date.parse(cached.expires_at) > Date.now() + 60_000);
    if (valid) {
      imageIds.push(cached.image_id);
      continue;
    }
    const uploaded = await client.uploadImage(image.value);
    saveUpload(db, hash, uploaded.imageId, uploaded.expiresAt);
    imageIds.push(uploaded.imageId);
  }
  if (imageIds.length + imageUrls.length > 9) throw new ApiError("Task contains more than 9 image references", { status: 422, code: "too_many_images" });
  return { image_ids: imageIds, image_urls: imageUrls };
}

async function downloadExistingJob(client, jobId, initialResult, destination) {
  let result = initialResult;
  for (let attempt = 0; attempt <= 5; attempt += 1) {
    try {
      let signedUrl = completedVideoUrl(result);
      if (!signedUrl) signedUrl = completedVideoUrl(await client.getSignedUrl(jobId));
      return await downloadVideo(client, signedUrl, destination);
    } catch (error) {
      const transient = error instanceof ApiError && (error.status >= 500 || ["signed_url_expired", "download_timeout", "download_error", "download_size_mismatch"].includes(error.code));
      if (!transient) throw error;
      if (attempt === 5) throw new ApiError(`Download retries exhausted: ${errorMessage(error)}`, { status: error.status, code: "download_retries_exhausted", requestId: error.requestId });
      await sleep(Math.min(15_000, 1000 * (2 ** attempt)));
      const latest = await client.getVideo(jobId);
      const value = latest?.data && typeof latest.data === "object" ? latest.data : latest;
      const status = String(value?.status || "").toLowerCase();
      result = ["completed", "succeeded", "success", "done"].includes(status) ? value : await client.pollVideo(jobId);
    }
  }
}

async function processTask(db, client, taskKey, submitNewVideo = null) {
  let task = getTask(db, taskKey);
  let jobId = task.job_id;
  try {
    if (task.status === "downloaded" && await isValidMp4(task.output_file)) return { task_key: taskKey, status: "downloaded", reused: true };
    if (task.status === "downloaded") task = updateTask(db, taskKey, { status: task.job_id ? "running" : "failed", error_code: "missing_output", error_message: "Downloaded marker existed but the local MP4 was missing or invalid" });
    if (task.status === "failed") return { task_key: taskKey, status: "failed", skipped: true };
    if (!jobId) {
      const inputs = await imageInputsForTask(db, client, task);
      let created;
      if (submitNewVideo) {
        const submission = await submitNewVideo(task, inputs);
        task = submission.task;
        created = submission.created;
      } else {
        task = updateTask(db, taskKey, { status: "queued", attempts: task.attempts + 1, error_code: null, error_message: null }, "submission_started");
        created = await client.createVideo(task, inputs);
      }
      jobId = created.id;
      task = updateTask(db, taskKey, { status: "queued", job_id: jobId }, created.duplicate ? "submission_recovered_from_409" : "submission_accepted");
    }
    updateTask(db, taskKey, { status: "running", error_code: null, error_message: null }, "polling_started");
    const completed = await client.pollVideo(jobId);
    await downloadExistingJob(client, jobId, completed, task.output_file);
    updateTask(db, taskKey, { status: "downloaded", error_code: null, error_message: null }, "download_completed");
    return { task_key: taskKey, status: "downloaded", file: task.output_file };
  } catch (error) {
    const apiError = error instanceof ApiError ? error : new ApiError(errorMessage(error), { code: "local_error" });
    const resumable = Boolean(jobId) && !apiError.fatal && (
      apiError.status === 409
      || apiError.status === 429
      || apiError.status >= 500
      || ["poll_window_elapsed", "poll_timeout", "signed_url_expired", "download_timeout", "download_error", "download_size_mismatch", "download_retries_exhausted", "network_error", "timeout"].includes(apiError.code)
    );
    const nextStatus = apiError.fatal ? "blocked" : (resumable ? "running" : "failed");
    const eventType = apiError.fatal ? "task_blocked" : (resumable ? "task_waiting_to_resume" : "task_failed");
    const safeMessage = `${errorMessage(apiError)}${apiError.requestId ? ` [request_id=${apiError.requestId}]` : ""}`;
    updateTask(db, taskKey, { status: nextStatus, error_code: apiError.code, error_message: safeMessage }, eventType);
    if (apiError.fatal) throw apiError;
    return { task_key: taskKey, status: nextStatus, error: errorMessage(apiError) };
  }
}

async function synchronize(manifest, db, nodeModules, verify = false) {
  await syncWorkbook({ manifest, stateRows: listTasks(db, manifest.batch_id), nodeModules, verify });
}

async function executeBatch(manifestPath, manifest, options, { retryFailed = false } = {}) {
  await assertApproval(manifest, options);
  const nodeModules = requireOption(options, "node-modules");
  const key = await ensureKey(options);
  const client = new VintedClient({
    apiKey: key,
    baseUrl: options["base-url"] === true ? undefined : options["base-url"],
    pollMs: Number(options["poll-ms"] || 4000),
    maxPollMs: options["max-poll-ms"] === undefined ? 0 : Number(options["max-poll-ms"]),
    timeoutMs: Number(options["timeout-ms"] || 60_000),
    maxRetries: Number(options["max-retries"] || 5),
  });
  const db = openState(manifest.state_db);
  try {
    initializeTasks(db, manifest);
    if (retryFailed) {
      const count = resetFailedTasks(db, manifest.batch_id);
      addEvent(db, null, "retry_failed_requested", { count });
    }
    const needsNewSubmission = listTasks(db, manifest.batch_id).some(
      (row) => !row.job_id && ["awaiting_approval", "queued", "running"].includes(row.status),
    );
    if (!options["skip-preflight"] && needsNewSubmission) {
      try {
        await client.preflight();
      } catch (error) {
        if (!(error instanceof ApiError) || !error.fatal) throw error;
        for (const row of listTasks(db, manifest.batch_id)) {
          if (row.status !== "downloaded" && row.status !== "failed") updateTask(db, row.task_key, { status: "blocked", error_code: error.code, error_message: `Preflight stopped execution: ${errorMessage(error)}` }, "preflight_blocked");
        }
        manifest.stage = "blocked";
        manifest.updated_at = nowIso();
        await writeJsonAtomic(manifestPath, manifest);
        await synchronize(manifest, db, nodeModules, true);
        printJson({ ok: false, batch_id: manifest.batch_id, stage: "blocked", counts: statusCounts(listTasks(db, manifest.batch_id)), fatal_error: errorMessage(error) });
        process.exitCode = 3;
        return;
      }
    }
    let concurrency = Math.max(1, Math.min(2, Number(options.concurrency || 2)));
    const submitNewVideo = createSubmissionCoordinator(db, client);
    let fatal = null;
    const attempted = new Set();
    while (!fatal) {
      const rows = listTasks(db, manifest.batch_id);
      const eligible = rows.filter((row) => !attempted.has(row.task_key) && (
        ["awaiting_approval", "queued", "running"].includes(row.status)
        || (row.status === "blocked" && Boolean(row.job_id))
      ));
      if (!eligible.length) break;
      const wave = eligible.slice(0, concurrency);
      for (const row of wave) attempted.add(row.task_key);
      const outcomes = await Promise.allSettled(wave.map((row) => processTask(db, client, row.task_key, submitNewVideo)));
      for (const outcome of outcomes) {
        if (outcome.status === "rejected" && outcome.reason?.fatal) fatal = outcome.reason;
      }
      if (client.rateLimited) concurrency = 1;
      await synchronize(manifest, db, nodeModules, false);
    }
    if (fatal) {
      for (const row of listTasks(db, manifest.batch_id)) {
        if (["awaiting_approval", "queued", "running"].includes(row.status)) updateTask(db, row.task_key, { status: "blocked", error_code: fatal.code, error_message: `New submissions stopped: ${errorMessage(fatal)}` }, "batch_submission_stopped");
      }
    }
    const rows = listTasks(db, manifest.batch_id);
    const counts = statusCounts(rows);
    const hasActiveTasks = rows.some((row) => ["queued", "running"].includes(row.status));
    manifest.stage = rows.every((row) => row.status === "downloaded")
      ? "completed"
      : (fatal ? "blocked" : (hasActiveTasks ? "in_progress" : "executed_with_errors"));
    manifest.updated_at = nowIso();
    await writeJsonAtomic(manifestPath, manifest);
    await synchronize(manifest, db, nodeModules, true);
    printJson({ ok: !fatal && !counts.failed && !counts.blocked, batch_id: manifest.batch_id, stage: manifest.stage, counts, rate_limited: client.rateLimited, fatal_error: fatal ? errorMessage(fatal) : null });
    if (fatal) process.exitCode = 3;
    else if (counts.failed || counts.blocked) process.exitCode = 4;
  } finally {
    db.close();
  }
}

async function commandExecute(options, retryFailed = false) {
  const manifestPath = requireOption(options, "manifest");
  const manifest = await readJson(manifestPath);
  await executeBatch(manifestPath, manifest, options, { retryFailed });
}

async function commandStatus(options) {
  const manifestPath = requireOption(options, "manifest");
  const manifest = await readJson(manifestPath);
  const nodeModules = requireOption(options, "node-modules");
  const db = openState(manifest.state_db);
  try {
    initializeTasks(db, manifest);
    const rows = listTasks(db, manifest.batch_id);
    await synchronize(manifest, db, nodeModules, false);
    printJson({ ok: true, batch_id: manifest.batch_id, stage: manifest.stage, approval_digest: manifest.approval_digest, counts: statusCounts(rows), tasks: rows.map((row) => ({ task_key: row.task_key, status: row.status, job_id: row.job_id, output_file: row.output_file, error: row.error_message })) });
  } finally {
    db.close();
  }
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  if (!command || ["help", "--help", "-h"].includes(command)) {
    process.stdout.write(help());
    return;
  }
  if (command === "prepare") return commandPrepare(options);
  if (command === "validate-prompts") return commandValidatePrompts(options);
  if (command === "execute") return commandExecute(options, false);
  if (command === "status") return commandStatus(options);
  if (command === "retry-failed") return commandExecute(options, true);
  throw new Error(`Unknown command: ${command}\n${help()}`);
}

main().catch((error) => {
  printJson({ ok: false, error: errorMessage(error), code: error?.code || "workflow_error" });
  process.exitCode = process.exitCode || 1;
});
