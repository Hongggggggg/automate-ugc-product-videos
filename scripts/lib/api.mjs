import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { errorMessage, replaceFile, sha256, sleep } from "./common.mjs";

export class ApiError extends Error {
  constructor(message, { status = 0, code = "api_error", payload = null, requestId = null, fatal = false } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.payload = payload;
    this.requestId = requestId;
    this.fatal = fatal;
  }
}

function retryDelay(response, attempt, payload = null) {
  const payloadDelay = Number(payload?.retry_after ?? payload?.error?.retry_after);
  if (Number.isFinite(payloadDelay)) return Math.max(0, payloadDelay * 1000);
  const header = response?.headers?.get("retry-after");
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  return Math.min(30_000, 1000 * (2 ** attempt)) + Math.floor(Math.random() * 250);
}

function errorFrom(response, payload, raw) {
  const status = response.status;
  const body = payload && typeof payload === "object" ? payload : {};
  const message = body.message || body.error?.message || body.error || raw || `HTTP ${status}`;
  const code = body.code || body.error?.code || `http_${status}`;
  return new ApiError(String(message), {
    status,
    code: String(code),
    payload,
    requestId: response.headers.get("x-request-id"),
    fatal: [401, 402, 403].includes(status),
  });
}

export class VintedClient {
  constructor({ apiKey, baseUrl = "https://vinted.cam", pollMs = 4000, maxPollMs = 0, timeoutMs = 60_000, maxRetries = 5 } = {}) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.pollMs = pollMs;
    const numericMaxPollMs = Number(maxPollMs);
    this.maxPollMs = Number.isFinite(numericMaxPollMs) && numericMaxPollMs > 0 ? numericMaxPollMs : 0;
    this.timeoutMs = timeoutMs;
    this.maxRetries = maxRetries;
    this.rateLimited = false;
  }

  url(value) {
    return new URL(value, `${this.baseUrl}/`).toString();
  }

  async requestJson(endpoint, { method = "GET", body, headers = {}, auth = true, accepted = [200], retry = true } = {}) {
    let lastError;
    for (let attempt = 0; attempt <= (retry ? this.maxRetries : 0); attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      let response;
      try {
        response = await fetch(this.url(endpoint), {
          method,
          headers: {
            accept: "application/json",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
            ...(auth ? { authorization: `Bearer ${this.apiKey}` } : {}),
            ...headers,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
        const raw = await response.text();
        let payload = null;
        if (raw) {
          try { payload = JSON.parse(raw); } catch { payload = raw; }
        }
        if (accepted.includes(response.status)) return { payload, response };
        const apiError = errorFrom(response, payload, raw);
        lastError = apiError;
        const retryable = response.status === 429 || response.status >= 500;
        if (response.status === 429) this.rateLimited = true;
        if (!retryable || attempt === this.maxRetries) throw apiError;
        await sleep(retryDelay(response, attempt, payload));
      } catch (error) {
        const normalized = error instanceof ApiError ? error : new ApiError(errorMessage(error), { code: error?.name === "AbortError" ? "timeout" : "network_error" });
        lastError = normalized;
        if (normalized.status || attempt === this.maxRetries) throw normalized;
        await sleep(Math.min(30_000, 1000 * (2 ** attempt)));
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError;
  }

  async preflight() {
    await this.requestJson("/ready", { auth: false, accepted: [200] });
    const catalog = (await this.requestJson("/v1/catalog", { auth: false, accepted: [200] })).payload;
    const catalogText = JSON.stringify(catalog).toLowerCase();
    for (const required of ["seedance2.5", "30", "9:16", "720p"]) {
      if (!catalogText.includes(required.toLowerCase())) throw new ApiError(`Catalog does not advertise required capability: ${required}`, { code: "catalog_mismatch", fatal: true });
    }
    const balance = (await this.requestJson("/v1/balance", { accepted: [200] })).payload;
    const numeric = Number(balance?.balance ?? balance?.credits ?? balance?.data?.balance);
    if (Number.isFinite(numeric) && numeric <= 0) throw new ApiError("Vinted balance is empty", { status: 402, code: "insufficient_balance", fatal: true });
    return { catalog, balance };
  }

  async uploadImage(file) {
    const imageB64 = (await fsp.readFile(file)).toString("base64");
    const { payload } = await this.requestJson("/v1/files", { method: "POST", body: { image_b64: imageB64 }, accepted: [200, 201] });
    const imageId = payload?.image_id || payload?.id || payload?.data?.image_id;
    if (!imageId) throw new ApiError("Upload response did not contain image_id", { code: "invalid_upload_response" });
    return { imageId, expiresAt: payload?.expires_at || payload?.data?.expires_at || null };
  }

  async createVideo(task, imageInputs) {
    const body = {
      prompt: task.prompt_en,
      model: "seedance2.5",
      duration: 30,
      ratio: "9:16",
      resolution: "720p",
      camera_movement: "auto",
      ...(imageInputs.image_ids.length ? { image_ids: imageInputs.image_ids } : {}),
      ...(imageInputs.image_urls.length === 1 ? { image_url: imageInputs.image_urls[0] } : {}),
      ...(imageInputs.image_urls.length > 1 ? { image_urls: imageInputs.image_urls } : {}),
    };
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      const { payload, response } = await this.requestJson("/v1/videos", { method: "POST", body, headers: { "Idempotency-Key": task.idempotency_key }, accepted: [200, 201, 202, 409] });
      const id = payload?.id || payload?.job_id || payload?.data?.id || payload?.existing_id;
      if (id) return { id: String(id), status: payload?.status || "queued", duplicate: response.status === 409 };
      if (response.status !== 409 || attempt === this.maxRetries) throw new ApiError(`Video creation returned ${response.status} without a task id`, { status: response.status, code: "invalid_create_response", payload });
      await sleep(retryDelay(response, attempt, payload));
    }
    throw new ApiError("Video creation exhausted idempotent conflict retries", { status: 409, code: "conflict_retry_exhausted" });
  }

  async getVideo(jobId) {
    return (await this.requestJson(`/v1/videos/${encodeURIComponent(jobId)}`, { accepted: [200] })).payload;
  }

  async getSignedUrl(jobId) {
    return (await this.requestJson(`/v1/videos/${encodeURIComponent(jobId)}/signed_url`, { accepted: [200] })).payload;
  }

  async pollVideo(jobId) {
    const started = Date.now();
    while (true) {
      if (this.maxPollMs > 0 && Date.now() - started > this.maxPollMs) {
        throw new ApiError(
          `Video task ${jobId} is still pending after the configured polling window; the existing job remains submitted and can be resumed`,
          { code: "poll_window_elapsed" },
        );
      }
      const payload = await this.getVideo(jobId);
      const value = payload?.data && typeof payload.data === "object" ? payload.data : payload;
      const status = String(value?.status || "").toLowerCase();
      if (["completed", "succeeded", "success", "done"].includes(status)) return value;
      if (["failed", "canceled", "cancelled", "error"].includes(status)) {
        throw new ApiError(value?.error?.message || value?.error || `Video task ended with ${status}`, { status: 422, code: value?.error?.code || status, payload: value });
      }
      await sleep(this.pollMs);
    }
  }
}

export function completedVideoUrl(payload) {
  return payload?.signed_url || payload?.download_url || payload?.video_url || payload?.url || payload?.data?.signed_url || payload?.data?.url || payload?.output?.signed_url || payload?.output?.url || payload?.result?.signed_url || null;
}

export async function isValidMp4(file) {
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile() || stat.size < 12) return false;
    const handle = await fsp.open(file, "r");
    try {
      const buffer = Buffer.alloc(64);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return bytesRead >= 12 && buffer.subarray(4, 8).toString("ascii") === "ftyp";
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

export async function downloadVideo(client, signedUrl, destination) {
  if (!signedUrl) throw new ApiError("Completed task has no signed_url", { code: "missing_signed_url" });
  if (await isValidMp4(destination)) return { file: destination, reused: true };
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  const part = `${destination}.part`;
  const existing = (await fsp.stat(part).catch(() => null))?.size || 0;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), client.timeoutMs);
  try {
    const response = await fetch(client.url(signedUrl), {
      headers: existing ? { range: `bytes=${existing}-` } : {},
      signal: controller.signal,
    });
    if (![200, 206].includes(response.status) || !response.body) {
      throw new ApiError(`Download failed with HTTP ${response.status}`, { status: response.status, code: [401, 403, 404].includes(response.status) ? "signed_url_expired" : "download_failed" });
    }
    const append = existing > 0 && response.status === 206;
    if (!append) await fsp.writeFile(part, new Uint8Array());
    await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(part, { flags: append ? "a" : "w" }));
    const stat = await fsp.stat(part);
    const contentRange = response.headers.get("content-range")?.match(/\/(\d+)$/);
    const expected = contentRange ? Number(contentRange[1]) : Number(response.headers.get("content-length")) + (append ? existing : 0);
    if (Number.isFinite(expected) && expected > 0 && stat.size !== expected) throw new ApiError(`Download size mismatch: received ${stat.size}, expected ${expected}`, { code: "download_size_mismatch" });
    if (!(await isValidMp4(part))) throw new ApiError("Downloaded file failed MP4 header validation", { code: "invalid_mp4" });
    await replaceFile(part, destination);
    return { file: destination, reused: false };
  } catch (error) {
    throw error instanceof ApiError ? error : new ApiError(errorMessage(error), { code: error?.name === "AbortError" ? "download_timeout" : "download_error" });
  } finally {
    clearTimeout(timer);
  }
}

export function sourceHash(image) {
  return image.sha256 || sha256(`${image.type}:${image.value}`);
}
