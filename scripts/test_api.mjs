#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { ApiError, completedVideoUrl, downloadVideo, isValidMp4, VintedClient } from "./lib/api.mjs";

const mp4 = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from("ftyp"), Buffer.from("isom"),
  Buffer.from([0x00, 0x00, 0x02, 0x00]), Buffer.from("isomiso2mp41"), Buffer.alloc(128, 7),
]);

async function requestBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function send(response, status, value, headers = {}) {
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(status, { "content-type": "application/json", "content-length": body.length, ...headers });
  response.end(body);
}

async function main() {
  const calls = { transient: [], throttle: 0, conflictWait: 0, gateway: 0, ranges: [], uploads: 0, bodies: [] };
  const polls = new Map();
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname === "/ready") return send(response, 200, { ready: true });
    if (url.pathname === "/v1/catalog") return send(response, 200, { models: [{ id: "seedance2.5", durations: [30], ratios: ["9:16"], resolutions: ["720p"] }] });
    if (url.pathname === "/v1/balance") {
      if (request.headers.authorization === "Bearer sk-zero") return send(response, 402, { code: "insufficient_balance", message: "No credits" });
      return send(response, 200, { balance: 10 });
    }
    if (url.pathname === "/v1/files") {
      calls.uploads += 1;
      return send(response, 201, { image_id: "img-1" });
    }
    if (url.pathname === "/v1/videos" && request.method === "POST") {
      const body = await requestBody(request);
      calls.bodies.push(body);
      const key = request.headers["idempotency-key"];
      if (body.prompt === "transient") {
        calls.transient.push(key);
        if (calls.transient.length === 1) return send(response, 502, { code: "upstream" });
        return send(response, 202, { id: "job-transient", status: "queued" });
      }
      if (body.prompt === "conflict") return send(response, 409, { existing_id: "job-existing", status: "queued" });
      if (body.prompt === "conflict-wait") {
        calls.conflictWait += 1;
        if (calls.conflictWait === 1) return send(response, 409, { code: "still_finalizing", retry_after: 0 });
        return send(response, 202, { id: "job-after-conflict", status: "queued" });
      }
      if (body.prompt === "throttle") {
        calls.throttle += 1;
        if (calls.throttle === 1) return send(response, 429, { code: "rate_limited" }, { "retry-after": "0" });
        return send(response, 202, { id: "job-throttle", status: "queued" });
      }
      if (body.prompt === "gateway") {
        calls.gateway += 1;
        return send(response, 504, { code: "gateway_timeout" });
      }
      if (body.prompt === "too-large") return send(response, 413, { code: "payload_too_large", message: "Too large" });
      return send(response, 202, { id: "job-ok", status: "queued" });
    }
    const jobMatch = url.pathname.match(/^\/v1\/videos\/(.+)$/);
    if (jobMatch) {
      const id = decodeURIComponent(jobMatch[1]);
      if (id === "job-fail") return send(response, 200, { id, status: "failed", error: { code: "generation_failed", message: "mock terminal failure" } });
      if (id === "job-long") return send(response, 200, { id, status: "running" });
      const count = (polls.get(id) || 0) + 1;
      polls.set(id, count);
      return count === 1 ? send(response, 200, { id, status: "running" }) : send(response, 200, { id, status: "completed", signed_url: "/media/video.mp4" });
    }
    if (url.pathname === "/media/video.mp4") {
      const range = request.headers.range;
      calls.ranges.push(range || "");
      if (range) {
        const start = Number(range.match(/bytes=(\d+)-/)?.[1] || 0);
        const chunk = mp4.subarray(start);
        response.writeHead(206, { "content-type": "video/mp4", "content-length": chunk.length, "content-range": `bytes ${start}-${mp4.length - 1}/${mp4.length}` });
        return response.end(chunk);
      }
      response.writeHead(200, { "content-type": "video/mp4", "content-length": mp4.length });
      return response.end(mp4);
    }
    send(response, 404, { error: "not found" });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ugc-skill-api-"));
  try {
    const client = new VintedClient({ apiKey: "sk-test", baseUrl, pollMs: 5, maxPollMs: 1000, timeoutMs: 1000, maxRetries: 2 });
    await client.preflight();
    const uploadFile = path.join(tmp, "image.png");
    await fs.writeFile(uploadFile, Buffer.from("mock-image"));
    assert.equal((await client.uploadImage(uploadFile)).imageId, "img-1");
    assert.equal(calls.uploads, 1);
    const transientTask = { prompt_en: "transient", idempotency_key: "stable-key" };
    const transient = await client.createVideo(transientTask, { image_ids: ["img-1"], image_urls: [] });
    assert.equal(transient.id, "job-transient");
    assert.deepEqual(calls.transient, ["stable-key", "stable-key"]);
    assert.equal(calls.bodies[0].model, "seedance2.5");
    assert.equal(calls.bodies[0].duration, 30);
    assert.equal(calls.bodies[0].ratio, "9:16");
    assert.equal(calls.bodies[0].resolution, "720p");
    assert.equal(calls.bodies[0].camera_movement, "auto");
    const conflict = await client.createVideo({ prompt_en: "conflict", idempotency_key: "conflict-key" }, { image_ids: [], image_urls: ["https://example.test/a.png"] });
    assert.equal(conflict.id, "job-existing");
    assert.equal(conflict.duplicate, true);
    const conflictWait = await client.createVideo({ prompt_en: "conflict-wait", idempotency_key: "conflict-wait-key" }, { image_ids: [], image_urls: [] });
    assert.equal(conflictWait.id, "job-after-conflict");
    assert.equal(calls.conflictWait, 2);
    await client.createVideo({ prompt_en: "throttle", idempotency_key: "rate-key" }, { image_ids: [], image_urls: [] });
    assert.equal(client.rateLimited, true);
    const completed = await client.pollVideo("job-ok");
    assert.equal(completedVideoUrl(completed), "/media/video.mp4");
    await assert.rejects(() => client.pollVideo("job-fail"), (error) => error instanceof ApiError && error.code === "generation_failed");
    const unlimited = new VintedClient({ apiKey: "sk-test", baseUrl, pollMs: 1, timeoutMs: 1000, maxRetries: 0 });
    assert.equal(unlimited.maxPollMs, 0, "polling must have no task-level deadline by default");
    const windowed = new VintedClient({ apiKey: "sk-test", baseUrl, pollMs: 5, maxPollMs: 15, timeoutMs: 1000, maxRetries: 0 });
    await assert.rejects(
      () => windowed.pollVideo("job-long"),
      (error) => error instanceof ApiError && error.code === "poll_window_elapsed" && /remains submitted/.test(error.message),
    );

    const output = path.join(tmp, "video.mp4");
    await fs.writeFile(`${output}.part`, mp4.subarray(0, 12));
    await downloadVideo(client, "/media/video.mp4", output);
    assert.equal(await isValidMp4(output), true);
    assert(calls.ranges.includes("bytes=12-"));
    const before = calls.ranges.length;
    const reused = await downloadVideo(client, "/media/video.mp4", output);
    assert.equal(reused.reused, true);
    assert.equal(calls.ranges.length, before);

    await assert.rejects(
      () => client.createVideo({ prompt_en: "gateway", idempotency_key: "gateway-key" }, { image_ids: [], image_urls: [] }),
      (error) => error instanceof ApiError && error.status === 504,
    );
    assert.equal(calls.gateway, 3);
    await assert.rejects(
      () => client.createVideo({ prompt_en: "too-large", idempotency_key: "large-key" }, { image_ids: [], image_urls: [] }),
      (error) => error instanceof ApiError && error.status === 413,
    );
    const zero = new VintedClient({ apiKey: "sk-zero", baseUrl, pollMs: 1, maxRetries: 0 });
    await assert.rejects(() => zero.preflight(), (error) => error instanceof ApiError && error.status === 402 && error.fatal);
    process.stdout.write(`${JSON.stringify({ ok: true, tests: ["catalog-and-balance-preflight", "local-image-upload", "fixed-seedance-request", "202", "poll-success", "poll-422-failure", "poll-unlimited-by-default", "finite-poll-window-is-resumable", "idempotent-502-retry", "409-existing-id-recovery", "409-wait-and-retry", "429-backoff", "402-stop", "413-current-task-failure", "504-retry-limit", "relative-signed-url", "range-resume", "repeat-download-skip"] })}\n`);
  } finally {
    server.close();
    await once(server, "close");
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
