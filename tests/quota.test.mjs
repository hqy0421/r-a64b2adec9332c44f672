import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DrawingDesk } from '../artwork/editor.js';
import { registerSheet, rosetteSheet } from '../artwork/samples.js';
import { planRun } from '../execution/plan.js';
import { executePlan } from '../execution/runner.js';
import { StationPool } from '../execution/pool.js';
import { encodePlate, plateBufferBytes } from '../geometry/packet.js';
import { tracePlate } from '../geometry/kernel.js';
import { ProofAssembly } from '../proof/assembly.js';

class LocalStation {
  constructor() {
    this.messages = [];
    this.closed = false;
  }
  postMessage(message, transfers = []) {
    this.messages.push(structuredClone(message, { transfer: transfers }));
  }
  deliver(message) {
    this.onmessage({ data: message });
  }
  terminate() {
    this.closed = true;
  }
}

function pressPlan() {
  const desk = new DrawingDesk(registerSheet());
  const plan = planRun(desk.document, desk.revision, 'press', 1);
  return { desk, plan };
}

function receiptFor(job, layer) {
  return {
    id: job.id,
    runId: job.runId,
    layerId: job.layerId,
    kind: 'done',
    result: tracePlate(encodePlate(layer), job.quality),
    trace: {},
  };
}

// Locate the endpoint currently serving a job by reading the pool's live slot
// ownership and matching the slot's actual worker object, so a reused or
// reconnected station and its earlier messages cannot mislead us.
function stationFor(pool, endpoints, jobId) {
  const slot = pool.slots.find(item => item.active?.job.id === jobId);
  return slot ? endpoints.find(endpoint => endpoint === slot.worker) : undefined;
}

test('a single affordable plate is admitted and releases its allowance on return', async () => {
  const { desk, plan } = pressPlan();
  const endpoints = [];
  const pool = new StationPool(2, () => {
    const station = new LocalStation();
    endpoints.push(station);
    return station;
  });
  const [job] = plan.jobs;
  const needed = plateBufferBytes(job);
  pool.bufferQuota = needed;
  assert.equal(pool.status().reservedBytes, 0);
  const done = pool.submit(job, () => encodePlate(desk.document.layers[0]),
    new AbortController().signal, () => {});
  // First dispatch primes both station realms, but only the first gets work.
  assert.equal(endpoints.length, 2);
  assert.deepEqual(stationFor(pool, endpoints, job.id).messages.map(m => m.kind), ['work']);
  assert.equal(pool.status().reservedBytes, needed);
  assert.equal(pool.status().availableBytes, 0);
  stationFor(pool, endpoints, job.id).deliver(receiptFor(job, desk.document.layers[0]));
  await done;
  assert.equal(pool.status().reservedBytes, 0);
  assert.equal(pool.status().slots[0].reserved, 0);
  pool.close();
});

test('two plates that together exceed the allowance are posted one at a time', async () => {
  const { desk, plan } = pressPlan();
  const [a, b] = plan.jobs;
  const needed = plateBufferBytes(a);
  // One plate fits, two together do not.
  const posts = [];
  const endpoints = [];
  const factory = () => {
    const station = new LocalStation();
    const original = station.postMessage.bind(station);
    station.postMessage = (message, transfers) => {
      if (message.kind === 'work') posts.push(message.job.layerId);
      original(message, transfers);
    };
    endpoints.push(station);
    return station;
  };
  const pool = new StationPool(2, factory, needed + 1);
  const aDone = pool.submit(a, () => encodePlate(desk.document.layers[0]),
    new AbortController().signal, () => {});
  const bDone = pool.submit(b, () => encodePlate(desk.document.layers[1]),
    new AbortController().signal, () => {});
  // Both stations are idle, but only the head plate may leave the desk.
  assert.deepEqual(posts, ['ochre']);
  assert.deepEqual(pool.status().queued, [b.id]);
  assert.equal(pool.status().reservedBytes, needed);
  // Returning the first plate frees the allowance and only then posts the second.
  stationFor(pool, endpoints, a.id).deliver(receiptFor(a, desk.document.layers[0]));
  await aDone;
  assert.deepEqual(posts, ['ochre', 'lake']);
  assert.equal(pool.status().reservedBytes, needed);
  // The second plate may reuse the first station; delivery finishes it.
  stationFor(pool, endpoints, b.id).deliver(receiptFor(b, desk.document.layers[1]));
  await bDone;
  assert.equal(pool.status().reservedBytes, 0);
  pool.close();
});

test('two small plates that fit together still run on both stations at once', async () => {
  const { desk, plan } = pressPlan();
  const [a, b] = plan.jobs;
  const endpoints = [];
  const pool = new StationPool(2, () => {
    const station = new LocalStation();
    endpoints.push(station);
    return station;
  }, plateBufferBytes(a) * 2);
  const jobs = [a, b];
  const promises = jobs.map((job, i) => pool.submit(job, () => encodePlate(desk.document.layers[i]),
    new AbortController().signal, () => {}));
  assert.equal(endpoints.length, 2);
  endpoints[0].deliver(receiptFor(a, desk.document.layers[0]));
  endpoints[1].deliver(receiptFor(b, desk.document.layers[1]));
  await Promise.all(promises);
  assert.equal(pool.status().reservedBytes, 0);
  pool.close();
});

test('a plate over the allowance is named and refused before reaching a worker', () => {
  const { desk, plan } = pressPlan();
  const [job] = plan.jobs;
  const endpoints = [];
  const pool = new StationPool(2, () => {
    const station = new LocalStation();
    endpoints.push(station);
    return station;
  }, plateBufferBytes(job) - 1);
  assert.throws(() => pool.reserve(job), (error) => {
    assert.ok(error instanceof RangeError);
    assert.match(error.message, /Plate ochre/);
    assert.match(error.message, /allowance/);
    return true;
  });
  assert.throws(() => pool.submit(job, () => encodePlate(desk.document.layers[0]),
    new AbortController().signal, () => {}), /Plate ochre/);
  // Refusal happens before dispatch, so no station realm is ever started.
  assert.deepEqual(endpoints, []);
  assert.equal(pool.status().reservedBytes, 0);
  assert.deepEqual(pool.status().queued, []);
  pool.close();
});

test('the runner names the first oversize plate before posting anything and keeps the run uninvoiceable', async () => {
  const desk = new DrawingDesk(rosetteSheet(false));
  const plan = planRun(desk.document, desk.revision, 'press', 1);
  const first = plan.jobs[0];
  const endpoints = [];
  const pool = new StationPool(2, () => {
    const station = new LocalStation();
    endpoints.push(station);
    return station;
  }, plateBufferBytes(first) - 1);
  const assembly = new ProofAssembly(plan);
  await assert.rejects(executePlan({
    document: desk.document, plan, pool, mode: 'worker',
    signal: new AbortController().signal,
    onProgress: () => {},
    onReceipt: (job, receipt) => assembly.accept(job, receipt),
  }), /Plate ochre/);
  assert.deepEqual(endpoints, []);
  // No plate was traced, so no proof can be finished and no ticket issued.
  assert.throws(() => assembly.finish(), /Every visible plate/);
  assert.equal(pool.status().reservedBytes, 0);
  pool.close();
});

test('a later large plate that fits alone is named only when no allowance can ever cover it', () => {
  const { plan } = pressPlan();
  const [small] = plan.jobs;
  const pool = new StationPool(2, () => new LocalStation(), plateBufferBytes(small) * 4);
  // Both real plates fit; a fabricated oversized job is refused by name.
  const monster = { ...small, layerId: 'carbon', inputBytes: 10 * 1024 * 1024, samples: small.samples, paths: small.paths };
  assert.throws(() => pool.reserve(monster), /Plate carbon/);
});

test('queued cancellation releases the head-of-queue block so waiting plates advance', async () => {
  const { desk, plan } = pressPlan();
  const [a, b] = plan.jobs;
  const needed = plateBufferBytes(a);
  const endpoints = [];
  // Two small plates fit together; quota covers both but not a third.
  const pool = new StationPool(2, () => {
    const station = new LocalStation();
    endpoints.push(station);
    return station;
  }, needed * 2);
  const first = new AbortController();
  const second = new AbortController();
  const third = new AbortController();
  const aDone = pool.submit(a, () => encodePlate(desk.document.layers[0]),
    first.signal, () => {});
  const bDone = pool.submit(b, () => encodePlate(desk.document.layers[1]),
    second.signal, () => {});
  // Both stations fill immediately.
  assert.equal(endpoints.length, 2);
  const cJob = { ...a, id: a.id + '/extra', layerId: 'moss' };
  const cDone = pool.submit(cJob, () => encodePlate(desk.document.layers[0]),
    third.signal, () => {});
  assert.deepEqual(pool.status().queued, [cJob.id]);
  // Cancelling the queued head removes the block; nothing was held for it.
  third.abort();
  await assert.rejects(cDone, { name: 'AbortError' });
  assert.deepEqual(pool.status().queued, []);
  assert.equal(pool.status().reservedBytes, needed * 2);
  // Returning one in-flight plate now has an empty queue to feed.
  stationFor(pool, endpoints, a.id).deliver(receiptFor(a, desk.document.layers[0]));
  await aDone;
  assert.equal(pool.status().reservedBytes, needed);
  stationFor(pool, endpoints, b.id).deliver(receiptFor(b, desk.document.layers[1]));
  await bDone;
  assert.equal(pool.status().reservedBytes, 0);
  pool.close();
});

test('in-flight cancellation returns the held allowance', async () => {
  const { desk, plan } = pressPlan();
  const [a, b] = plan.jobs;
  const needed = plateBufferBytes(a);
  const endpoints = [];
  const pool = new StationPool(2, () => {
    const station = new LocalStation();
    endpoints.push(station);
    return station;
  }, needed * 2);
  const first = new AbortController();
  const aDone = pool.submit(a, () => encodePlate(desk.document.layers[0]),
    first.signal, () => {});
  const bDone = pool.submit(b, () => encodePlate(desk.document.layers[1]),
    new AbortController().signal, () => {});
  assert.equal(pool.status().reservedBytes, needed * 2);
  first.abort();
  const aStation = stationFor(pool, endpoints, a.id);
  assert.deepEqual(aStation.messages.map(m => m.kind), ['work', 'stop']);
  aStation.deliver({ ...receiptFor(a, desk.document.layers[0]), kind: 'cancelled' });
  await assert.rejects(aDone, { name: 'AbortError' });
  assert.equal(pool.status().reservedBytes, needed);
  stationFor(pool, endpoints, b.id).deliver(receiptFor(b, desk.document.layers[1]));
  await bDone;
  assert.equal(pool.status().reservedBytes, 0);
  pool.close();
});

test('a failed station releases the allowance it held for the next affordable plate', async () => {
  const { desk, plan } = pressPlan();
  const [a, b] = plan.jobs;
  const needed = plateBufferBytes(a);
  const endpoints = [];
  const pool = new StationPool(2, () => {
    const station = new LocalStation();
    endpoints.push(station);
    return station;
  }, needed + 1);
  const aDone = pool.submit(a, () => encodePlate(desk.document.layers[0]),
    new AbortController().signal, () => {});
  const bDone = pool.submit(b, () => encodePlate(desk.document.layers[1]),
    new AbortController().signal, () => {});
  assert.equal(pool.status().reservedBytes, needed);
  assert.deepEqual(pool.status().queued, [b.id]);
  // The workstation holding the first plate fails while the second is queued.
  const failed = stationFor(pool, endpoints, a.id);
  failed.onerror({ message: 'Station went offline', preventDefault() {} });
  await assert.rejects(aDone, /Station went offline/);
  // Its allowance is returned and the queued plate is admitted, reconnecting
  // the broken slot through a fresh station realm.
  assert.equal(pool.status().reservedBytes, needed);
  const next = stationFor(pool, endpoints, b.id);
  assert.deepEqual(next.messages.map(m => m.job.layerId), ['lake']);
  next.deliver(receiptFor(b, desk.document.layers[1]));
  await bDone;
  assert.equal(pool.status().reservedBytes, 0);
  pool.close();
});

test('a full proof still completes through a one-plate-at-a-time allowance', async () => {
  const desk = new DrawingDesk(rosetteSheet(false));
  const plan = planRun(desk.document, desk.revision, 'press', 1);
  const needed = Math.max(...plan.jobs.map(plateBufferBytes));
  const endpoints = [];
  const pool = new StationPool(2, () => {
    const station = new LocalStation();
    endpoints.push(station);
    return station;
  }, needed + 1);
  const assembly = new ProofAssembly(plan);
  const tracing = executePlan({
    document: desk.document, plan, pool, mode: 'worker',
    signal: new AbortController().signal,
    onProgress: () => {},
    onReceipt: (job, receipt) => assembly.accept(job, receipt),
  });
  // Drain the queue one admission at a time; the allowance never covers two plates.
  for (const job of plan.jobs) {
    assert.equal(pool.status().reservedBytes, needed);
    await Promise.resolve();
    stationFor(pool, endpoints, job.id).deliver(
      receiptFor(job, desk.document.layers[job.order]));
  }
  await tracing;
  const proof = assembly.finish();
  assert.equal(proof.plates.length, plan.jobs.length);
  assert.equal(proof.samples, plan.jobs.reduce((total, job) => total + job.samples, 0));
  assert.equal(pool.status().reservedBytes, 0);
  pool.close();
});

test('after a cancelled run, a fresh affordable run reclaims the allowance and finishes', async () => {
  const desk = new DrawingDesk(rosetteSheet(false));
  const plan = planRun(desk.document, desk.revision, 'press', 1);
  const needed = Math.max(...plan.jobs.map(plateBufferBytes));
  const endpoints = [];
  const pool = new StationPool(2, () => {
    const station = new LocalStation();
    endpoints.push(station);
    return station;
  }, needed + 1);
  const firstController = new AbortController();
  const firstRun = executePlan({
    document: desk.document, plan, pool, mode: 'worker',
    signal: firstController.signal,
    onProgress: () => {},
    onReceipt: () => assert.fail('cancelled run delivers nothing'),
  });
  assert.equal(pool.status().reservedBytes, needed);
  firstController.abort();
  stationFor(pool, endpoints, plan.jobs[0].id).deliver(
    { ...receiptFor(plan.jobs[0], desk.document.layers[0]), kind: 'cancelled' });
  await assert.rejects(firstRun, { name: 'AbortError' });
  assert.equal(pool.status().reservedBytes, 0);
  // A later, affordable proof gets the bytes back and runs to completion.
  const assembly = new ProofAssembly(plan);
  const retry = executePlan({
    document: desk.document, plan, pool, mode: 'worker',
    signal: new AbortController().signal,
    onProgress: () => {},
    onReceipt: (job, receipt) => assembly.accept(job, receipt),
  });
  for (const job of plan.jobs) {
    // Let each receipt settle and the next dispatch place the following plate
    // before delivering its reply, mirroring the asynchronous worker timeline.
    await Promise.resolve();
    stationFor(pool, endpoints, job.id).deliver(
      receiptFor(job, desk.document.layers[job.order]));
  }
  await retry;
  const proof = assembly.finish();
  assert.equal(proof.plates.length, plan.jobs.length);
  pool.close();
});
