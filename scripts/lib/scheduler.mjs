import { sleep } from "./common.mjs";

export const MAX_VIDEO_CONCURRENCY = 20;

export function videoConcurrency(value = MAX_VIDEO_CONCURRENCY) {
  const count = Number(value);
  if (typeof value === "boolean" || value === null || !Number.isInteger(count) || count < 1 || count > MAX_VIDEO_CONCURRENCY) {
    throw new Error(`--concurrency must be an integer from 1 to ${MAX_VIDEO_CONCURRENCY}`);
  }
  return count;
}

// Credentials are shared by task clients. Unresolved paid tasks reserve one
// global slot each, while other slots may continue using the same credential.
export async function runCredentialWorkerPool(rows, workers, {
  process,
  onSettled = () => ({}),
  canClaim = () => true,
  concurrency = MAX_VIDEO_CONCURRENCY,
} = {}) {
  const limit = videoConcurrency(concurrency);
  const workerIds = new Set(workers.map((worker) => worker.credentialId));
  const fresh = rows.filter((row) => !row.credential_id);
  const pinned = new Map(workers.map((worker) => [
    worker.credentialId,
    rows.filter((row) => row.credential_id === worker.credentialId),
  ]));
  const missingCredential = rows.filter((row) => row.credential_id && !workerIds.has(row.credential_id));
  const inFlight = new Set();
  const activeCounts = new Map(workers.map((worker) => [worker.credentialId, 0]));
  let reserved = missingCredential.length;
  let cursor = 0;
  let unexpected = null;

  const claim = () => {
    // Existing work, including work on unavailable keys, gets priority over
    // fresh submissions so restarting cannot exceed the generation cap.
    const hasPinned = workers.some((worker) => !worker.disabled && pinned.get(worker.credentialId).length);
    const eligible = [];
    for (let offset = 0; offset < workers.length; offset += 1) {
      const index = (cursor + offset) % workers.length;
      const worker = workers[index];
      if (worker.disabled) continue;
      const ownQueue = pinned.get(worker.credentialId);
      if (ownQueue.length || (!hasPinned && fresh.length && canClaim(worker, fresh[0]))) eligible.push({ worker, index });
    }
    eligible.sort((left, right) => activeCounts.get(left.worker.credentialId) - activeCounts.get(right.worker.credentialId));
    const next = eligible[0];
    if (!next) return null;
    cursor = (next.index + 1) % workers.length;
    return { worker: next.worker, row: pinned.get(next.worker.credentialId).shift() || fresh.shift() };
  };

  const run = async (worker, row) => {
    let outcome;
    try { outcome = { status: "fulfilled", value: await process(worker, row) }; }
    catch (reason) { outcome = { status: "rejected", reason }; }
    try {
      const directive = (await onSettled(worker, row, outcome)) || {};
      if (directive.requeueSameWorker) pinned.get(worker.credentialId).unshift(directive.row || row);
      if (directive.requeueFresh) fresh.push(directive.row || row);
      if (directive.disableWorker) worker.disabled = true;
      if (directive.reserveWorker) {
        reserved += 1;
        worker.reservedCount = (worker.reservedCount || 0) + 1;
      }
      if (outcome.status === "rejected" && !directive.handledError) unexpected ||= outcome.reason;
    } catch (error) { unexpected ||= error; }
  };

  while (true) {
    const occupied = () => inFlight.size + reserved + workers
      .filter((worker) => worker.disabled).reduce((count, worker) => count + pinned.get(worker.credentialId).length, 0);
    while (!unexpected && occupied() < limit) {
      const next = claim();
      if (!next) break;
      const id = next.worker.credentialId;
      activeCounts.set(id, activeCounts.get(id) + 1);
      const pending = run(next.worker, next.row).finally(() => {
        inFlight.delete(pending);
        activeCounts.set(id, activeCounts.get(id) - 1);
      });
      inFlight.add(pending);
    }
    if (!inFlight.size) break;
    await Promise.race(inFlight);
  }
  if (unexpected) throw unexpected;
  return {
    unclaimed: [
      ...missingCredential,
      ...workers.flatMap((worker) => pinned.get(worker.credentialId)),
      ...fresh,
    ],
  };
}

// Share one gate per credential, covering polling, uploads and all API retries.
// A 210 ms interval keeps request starts below 300/minute per key.
export function createRequestPacer(intervalMs = 210) {
  let tail = Promise.resolve();
  let lastStart = 0;
  return () => {
    const next = tail.then(async () => {
      const delay = lastStart + intervalMs - Date.now();
      if (delay > 0) await sleep(delay);
      lastStart = Date.now();
    });
    tail = next.catch(() => {});
    return next;
  };
}

// Optional shared limits for ancillary work such as workbook helpers.
export function createRequestLimiter(getLimit) {
  const queue = [];
  let active = 0;
  const drain = () => {
    while (queue.length && active < getLimit()) {
      const { operation, resolve, reject } = queue.shift();
      active += 1;
      Promise.resolve().then(operation).then(resolve, reject).finally(() => {
        active -= 1;
        drain();
      });
    }
  };
  return (operation) => new Promise((resolve, reject) => {
    queue.push({ operation, resolve, reject });
    drain();
  });
}
