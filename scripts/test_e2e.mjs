#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { promisify } from "node:util";
import { parseArgs, readJson } from "./lib/common.mjs";
import { isValidMp4 } from "./lib/api.mjs";
import { listTasks, openState, updateTask } from "./lib/state.mjs";
import { loadArtifactTool } from "./lib/workbook.mjs";
import { PROMPT_CONTRACT_VERSION, REQUIRED_PRODUCTION_LOCK_ZH, REQUIRED_USER_TEMPLATE_ZH } from "./lib/prompts.mjs";

const execFileAsync = promisify(execFile);
const workflow = path.join(path.dirname(fileURLToPath(import.meta.url)), "workflow.mjs");
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(144, 3)]);

function cli(args) {
  return execFileAsync(process.execPath, [workflow, ...args], { encoding: "utf8", maxBuffer: 30 * 1024 * 1024 });
}

function lastJson(stdout) {
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}

function send(response, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(status, { "content-type": "application/json", "content-length": body.length });
  response.end(body);
}

function promptFor(dialogue) {
  const words = String(dialogue).trim().split(/\s+/);
  const sizes = [18, 20, 25, 24];
  const parts = [];
  let cursor = 0;
  for (const size of sizes) {
    parts.push(words.slice(cursor, cursor + size).join(" "));
    cursor += size;
  }
  parts.push(words.slice(cursor).join(" "));
  const [hook, pain, solution, proof, cta] = parts;
  return [
    REQUIRED_USER_TEMPLATE_ZH,
    "人物设定：24—29岁美国年轻女性居家使用者，松散低马尾，保留真实皮肤纹理和轻微毛孔，身穿普通灰色卫衣与黑色长裤。语速偏快、声音轻松且略兴奋，像临时叫朋友来看实际使用；换气、表情、眨眼和手势自然。",
    "产品与场景：表格中的桌面托盘保持参考图所示颜色、材质、结构与外形。场景为真实美式家庭办公室，桌面有纸张和日常杂物等生活痕迹，普通窗光随走动变化，收录房间环境音、脚步和物品落入托盘的声音，不使用白底或影棚陈设。",
    "脚本结构与执行（Hook - Pain - Solution - Proof - CTA）：",
    "0—5秒（Hook）",
    "真人出镜：",
    "镜头与动作：朋友手持镜头靠近，同一创作者从第一帧露脸，抬起托盘直接对镜口播，视线在镜头与产品间自然移动。",
    "英文台词：“" + hook + "”",
    "5—11秒（Pain）",
    "创作者实操：",
    "镜头与动作：创作者上半身与脸保持在画面中，亲手指出桌面物品散放的状态，表情真实而略显无奈。",
    "英文台词：“" + pain + "”",
    "11—18秒（Solution）",
    "创作者实操：",
    "镜头与动作：创作者的脸和上半身继续可见，双手亲自把桌面物品放进托盘，以连续手持中景展示使用动作。",
    "英文台词：“" + solution + "”",
    "18—25秒（Proof）",
    "创作者实操：",
    "镜头与动作：同一创作者上半身保持在画面中，用手指出物品被集中在托盘中的可见状态，以个人观察证明，不做商业化蒙太奇。",
    "英文台词：“" + proof + "”",
    "25—30秒（CTA）",
    "真人出镜：",
    "镜头与动作：创作者拿着托盘重新稳定对镜，脸在最后一帧仍清楚可见，以低压力口吻收尾并自然结束录制。",
    "英文台词：“" + cta + "”",
    REQUIRED_PRODUCTION_LOCK_ZH,
  ].join("\n");
}

async function main() {
  const { options } = parseArgs(["test", ...process.argv.slice(2)]);
  const nodeModules = path.resolve(String(options["node-modules"]));
  const python = path.resolve(String(options.python));
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ugc-skill-e2e-"));
  let server;
  try {
    const { SpreadsheetFile, Workbook } = loadArtifactTool(nodeModules);
    const workbook = Workbook.create();
    const sheet = workbook.worksheets.add("Products");
    sheet.getRange("A1:F2").values = [
      ["product_id", "product_name", "product_images", "product_info", "selling_points", "video_count"],
      ["DEMO", "Desk Tray", "https://example.test/tray.webp", "A small tray intended for desk items.", "Keeps desk items together", 3],
    ];
    const input = path.join(tmp, "input.xlsx");
    await (await SpreadsheetFile.exportXlsx(workbook)).save(input);

    const prepareArgs = ["prepare", "--input", input, "--node-modules", nodeModules, "--python", python, "--skip-key-check", "--output-root", path.join(tmp, "batch")];
    const draftSummary = lastJson((await cli(prepareArgs)).stdout);
    assert.equal(draftSummary.stage, "draft");
    const draft = await readJson(draftSummary.draft);
    assert.equal(draft.task_slots.length, 3);
    const words = ["bright", "calm", "tidy"];
    const tasks = draft.task_slots.map((slot, index) => {
      const dialogue = Array.from({ length: 105 }, () => words[index]).join(" ");
      const assigned = slot.diversity_assignment;
      const signature = [assigned.persona, assigned.room, assigned.hook, assigned.demo, assigned.proof, assigned.cta].join("|");
      const prompt = promptFor(dialogue);
      return { task_key: slot.task_key, creative_signature: signature, claim_ids: ["C01"], dialogue_en: dialogue, prompt_en: prompt };
    });
    const promptFile = path.join(tmp, "prompts.json");
    await fs.writeFile(promptFile, `${JSON.stringify({ schema_version: "1.0", batch_id: draft.batch_id, tasks }, null, 2)}\n`, "utf8");
    const validation = lastJson((await cli(["validate-prompts", "--draft", draftSummary.draft, "--prompts", promptFile])).stdout);
    assert.equal(validation.ok, true);
    const validationReport = await readJson(validation.validation_report);
    assert.equal(validationReport.ok, true);
    assert.equal(validationReport.errors.length, 0);
    const finalized = lastJson((await cli(["prepare", "--input", input, "--draft", draftSummary.draft, "--prompts", promptFile, "--node-modules", nodeModules, "--python", python, "--skip-key-check"])).stdout);
    const manifest = await readJson(finalized.manifest);
    assert.equal(manifest.prompt_validation.ok, true);
    assert.equal(manifest.prompt_validation.prompt_contract_version, PROMPT_CONTRACT_VERSION);

    const state = openState(manifest.state_db);
    const initialRows = listTasks(state, manifest.batch_id);
    updateTask(state, initialRows[0].task_key, { status: "blocked", job_id: "job-resumed", error_code: "poll_timeout", error_message: "legacy 30-minute timeout" }, "simulated_legacy_poll_timeout");
    state.close();

    const calls = { create: 0, download: 0, signedUrl: 0, preflight: 0, keys: [], createTimes: [] };
    let allowResumedJobToComplete = false;
    server = http.createServer(async (request, response) => {
      const url = new URL(request.url, "http://127.0.0.1");
      if (url.pathname === "/ready") {
        calls.preflight += 1;
        return send(response, 200, { ready: true });
      }
      if (url.pathname === "/v1/catalog") return send(response, 200, { models: [{ id: "seedance2.5", durations: [30], ratios: ["9:16"], resolutions: ["720p"] }] });
      if (url.pathname === "/v1/balance") return send(response, 200, { balance: 50 });
      if (url.pathname === "/v1/videos" && request.method === "POST") {
        calls.create += 1;
        calls.keys.push(request.headers["idempotency-key"]);
        calls.createTimes.push(Date.now());
        return send(response, 202, { id: `job-created-${calls.create}`, status: "queued" });
      }
      if (url.pathname === "/v1/videos/job-resumed/signed_url") {
        calls.signedUrl += 1;
        return send(response, 200, { url: "/media/job-resumed.mp4" });
      }
      const job = url.pathname.match(/^\/v1\/videos\/(.+)$/)?.[1];
      if (job) {
        if (job === "job-resumed" && !allowResumedJobToComplete) return send(response, 200, { id: job, status: "running" });
        return send(response, 200, job === "job-resumed" ? { id: job, status: "completed" } : { id: job, status: "completed", signed_url: `/media/${job}.mp4` });
      }
      if (/^\/media\/.+\.mp4$/.test(url.pathname)) {
        calls.download += 1;
        response.writeHead(200, { "content-type": "video/mp4", "content-length": mp4.length });
        return response.end(mp4);
      }
      send(response, 404, { error: "not found" });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const executeArgs = ["execute", "--manifest", finalized.manifest, "--approve", finalized.approval_digest, "--node-modules", nodeModules, "--skip-key-check", "--base-url", baseUrl, "--poll-ms", "1", "--max-poll-ms", "15", "--max-retries", "0"];
    const firstRun = lastJson((await cli(executeArgs)).stdout);
    assert.equal(firstRun.stage, "in_progress");
    assert.deepEqual(firstRun.counts, { downloaded: 2, running: 1 });
    assert.equal(calls.preflight, 1);
    assert.equal(calls.create, 2, "the recovered queued task must not be submitted again");
    const submissionIntervalMs = calls.createTimes[1] - calls.createTimes[0];
    assert(submissionIntervalMs > 15_000, "new video submissions must be more than 15 seconds apart");
    assert.equal(calls.download, 2);
    assert.equal(calls.signedUrl, 0);
    allowResumedJobToComplete = true;
    const secondRun = lastJson((await cli(executeArgs)).stdout);
    assert.equal(secondRun.stage, "completed");
    assert.equal(calls.preflight, 1, "GET-only resume must not rerun paid-submission preflight");
    assert.equal(calls.create, 2, "a completed rerun must not create paid jobs");
    assert.equal(calls.download, 3, "a completed rerun must not redownload valid MP4s");
    assert.equal(calls.signedUrl, 1, "a completed task without an inline URL must use the signed-url endpoint");
    for (const task of manifest.tasks) assert.equal(await isValidMp4(task.output_file), true);
    const thirdRun = lastJson((await cli(executeArgs)).stdout);
    assert.equal(thirdRun.stage, "completed");
    assert.equal(calls.create, 2, "a completed rerun must not create paid jobs");
    assert.equal(calls.download, 3, "a completed rerun must not redownload valid MP4s");
    process.stdout.write(`${JSON.stringify({ ok: true, submission_interval_ms: submissionIntervalMs, tests: ["prepare-draft", "validate-all-prompts", "Chinese-prompt-contract", "whole-batch-digest", "legacy-poll-timeout-resume", "finite-poll-window-stays-running", "GET-only-resume-skips-submission-preflight", "new-submissions-over-15-seconds-apart", "signed-url-endpoint", "exact-N-downloads", "rerun-no-new-charge", "rerun-no-redownload"] })}\n`);
  } finally {
    if (server) {
      server.close();
      await once(server, "close");
    }
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
