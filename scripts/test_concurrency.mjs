import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { runCredentialWorkerPool, videoConcurrency } from "./lib/scheduler.mjs";

const worker = (n) => ({ credentialId: `credential-${n}`, slot: `key-${n}` });
const rows = (count) => Array.from({ length: count }, (_, index) => ({ task_key: String(index) }));
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };

assert.equal(videoConcurrency(), 20);
for (const invalid of [0, -1, 21, 1.5, "bad", true, null]) assert.throws(() => videoConcurrency(invalid), /concurrency/);

// One credential fills all 20 slots before any job finishes. A free slot is
// replenished immediately, while all other jobs remain pending.
for (const keyCount of [1, 25]) {
  const gates = Array.from({ length: 45 }, deferred);
  const started = [];
  let active = 0;
  let peak = 0;
  const run = runCredentialWorkerPool(rows(45), Array.from({ length: keyCount }, (_, n) => worker(n)), {
    process: async (_worker, row) => {
      started.push(Number(row.task_key));
      peak = Math.max(peak, ++active);
      try { await gates[Number(row.task_key)].promise; } finally { active -= 1; }
    },
  });
  await nextTurn();
  assert.equal(started.length, 20);
  assert.equal(active, 20);
  gates[7].resolve();
  await nextTurn();
  assert.equal(started.length, 21);
  assert.equal(active, 20);
  for (const gate of gates) gate.resolve();
  assert.deepEqual(await run, { unclaimed: [] });
  assert.equal(new Set(started).size, 45, "each task is claimed once");
  assert.equal(peak, 20, "the cap is global, independent of credential count");
}

// An unresolved job reserves only its own slot, so the same key can continue
// processing all remaining work using another available slot.
{
  const started = [];
  const result = await runCredentialWorkerPool(rows(5), [worker(1)], {
    concurrency: 2,
    process: async (_worker, row) => { started.push(row.task_key); },
    onSettled: (_worker, row) => row.task_key === "0" ? { reserveWorker: true } : {},
  });
  assert.equal(started.length, 5);
  assert.deepEqual(result.unclaimed, []);
}

// Missing credentials occupy capacity without stopping healthy keys. All paid
// recovery jobs count even before they can be polled again.
{
  const gates = Array.from({ length: 25 }, deferred);
  let started = 0;
  const lost = { task_key: "lost", credential_id: "missing" };
  const run = runCredentialWorkerPool([lost, ...rows(25)], [worker(1)], {
    process: async (_worker, row) => { started += 1; await gates[Number(row.task_key)].promise; },
  });
  await nextTurn();
  assert.equal(started, 19);
  for (const gate of gates) gate.resolve();
  assert.deepEqual((await run).unclaimed, [lost]);
}

// A disabled key's pinned job occupies one slot. It must not prevent another
// key from using the remaining slots for fresh tasks.
{
  const bad = { ...worker(1), disabled: true };
  const pinned = { task_key: "pinned", credential_id: bad.credentialId };
  const started = [];
  const result = await runCredentialWorkerPool([pinned, ...rows(3)], [bad, worker(2)], {
    concurrency: 2,
    process: async (key, row) => started.push([key.slot, row.task_key]),
  });
  assert.equal(started.length, 3);
  assert(started.every(([slot]) => slot === "key-2"));
  assert.deepEqual(result.unclaimed, [pinned]);
}

console.log(JSON.stringify({ ok: true, tests: ["single-key-20-in-flight", "global-cap-across-25-keys", "immediate-slot-refill", "claims-once", "pending-job-reserves-one-slot", "missing-and-disabled-credentials-retain-capacity", "concurrency-argument-validation"] }));
