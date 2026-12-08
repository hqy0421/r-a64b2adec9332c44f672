import { inputTransfers, packetInputBytes, plateBufferBytes } from '../geometry/packet.js';
import { assertReceipt, cancelled, checkSignal } from './plan.js';

// Allowance for buffers kept outstanding across the desk boundary while plates
// are being traced: the coordinate/directory buffers posted to a station plus
// the sampled toolpath and offset directory it returns.
//
// Sizing (see plateBufferBytes): the densest engraving plate keeps about
// 17.3 MiB outstanding at loupe grade. The allowance sits above one such plate
// but below two, so:
//   - any single plate always fits and its run can still be invoiced,
//   - two large plates together exceed it and are admitted one at a time,
//   - smaller plates still fan out across both stations at once.
export const DEFAULT_BUFFER_QUOTA = 32 * 1024 * 1024;

export function browserStation() {
  return new Worker(new URL('./worker.js', import.meta.url), {
    type: 'module',
    name: 'plate-tracer',
  });
}

export class StationPool {
  constructor(size = 2, factory = browserStation, bufferQuota = DEFAULT_BUFFER_QUOTA) {
    if (!Number.isInteger(size) || size < 1 || size > 8) {
      throw new RangeError('Invalid station count');
    }
    if (!Number.isInteger(bufferQuota) || bufferQuota <= 0) {
      throw new RangeError('Invalid buffer allowance');
    }
    this.factory = factory;
    this.bufferQuota = bufferQuota;
    this.reservedBytes = 0;
    this.waiting = [];
    this.closed = false;
    this.primed = false;
    this.cursor = 0;
    this.slots = Array.from({ length: size }, (_, index) => ({
      index,
      worker: null,
      active: null,
      completed: 0,
    }));
  }

  // Bytes a plate will keep outstanding (sent coordinates plus the buffers the
  // station will return) for its whole time away from the desk.
  requirement(job) {
    return plateBufferBytes(job);
  }

  // Admission check before any packet is encoded or posted. A plate that can
  // never fit is named outright instead of being queued against an allowance
  // it can never use.
  reserve(job) {
    const bytes = this.requirement(job);
    if (bytes > this.bufferQuota) {
      throw new RangeError(
        'Plate ' + job.layerId + ' needs ' + bytes +
        ' bytes of station buffer, over the ' + this.bufferQuota + ' byte allowance',
      );
    }
    return bytes;
  }

  status() {
    return {
      queued: this.waiting.map(entry => entry.job.id),
      bufferQuota: this.bufferQuota,
      reservedBytes: this.reservedBytes,
      availableBytes: this.bufferQuota - this.reservedBytes,
      slots: this.slots.map(slot => ({
        number: slot.index + 1,
        occupied: slot.active?.job.id ?? null,
        reserved: slot.active?.bytes ?? 0,
        completed: slot.completed,
        started: Boolean(slot.worker),
      })),
    };
  }

  submit(job, getPacket, signal, progress) {
    checkSignal(signal);
    if (this.closed) throw new Error('Stations are closed');
    const bytes = this.reserve(job);
    return new Promise((resolve, reject) => {
      const entry = {
        job,
        getPacket,
        signal,
        progress,
        resolve,
        reject,
        bytes,
        queuedAt: performance.now(),
        slot: null,
        detached: false,
        admitted: false,
        settled: false,
      };
      entry.abort = () => {
        // Abort can arrive more than once (cancellation, desk close, or a late
        // station reply racing the signal); an entry that has already settled
        // or left the queue has nothing left to release.
        if (entry.settled) return;
        if (entry.slot?.worker) {
          entry.slot.worker.postMessage({ kind: 'stop', id: job.id });
        } else if (!entry.slot) {
          this.waiting = this.waiting.filter(other => other !== entry);
          this.settle(entry, null, cancelled(signal.reason));
          this.dispatch();
        }
      };
      signal.addEventListener('abort', entry.abort, { once: true });
      this.waiting.push(entry);
      this.dispatch();
    });
  }

  settle(entry, value, error) {
    if (entry.settled) return;
    entry.settled = true;
    entry.signal.removeEventListener('abort', entry.abort);
    entry.slot = null;
    // Queued entries never reserved allowance; only admitted entries hold bytes.
    if (entry.admitted) this.reservedBytes -= entry.bytes;
    entry.admitted = false;
    if (error) entry.reject(error);
    else entry.resolve(value);
  }

  connect(slot) {
    const worker = this.factory();
    slot.worker = worker;
    worker.onmessage = event => {
      if (slot.worker === worker) this.receive(slot, event.data);
    };
    worker.onerror = event => {
      event.preventDefault?.();
      if (slot.worker === worker) {
        this.breakSlot(slot, new Error(event.message || 'Station went offline'));
      }
    };
    worker.onmessageerror = () => {
      if (slot.worker === worker) this.breakSlot(slot, new Error('Unreadable station reply'));
    };
  }

  breakSlot(slot, error) {
    slot.worker?.terminate();
    slot.worker = null;
    const entry = slot.active;
    slot.active = null;
    if (entry) this.settle(entry, null, error);
    this.dispatch();
  }

  dispatch() {
    if (this.closed) return;
    // The bench has a fixed set of independent station realms. They start on
    // the first piece of real work rather than at construction, so an idle
    // page holds no workers; once work begins every realm exists, regardless of
    // how many plates the buffer allowance admits at once.
    if (!this.primed) {
      this.primed = true;
      for (const slot of this.slots) {
        if (!slot.worker) this.connect(slot);
      }
    }
    // Match waiting plates against free stations while the allowance still
    // covers them. Queue order is fair: a head plate that does not fit beside
    // the work already outstanding blocks every later plate, even when a
    // smaller one would fit. reserve() guarantees the head can fit once enough
    // allowance returns, so this only stalls on temporary exhaustion.
    //
    // Free stations are chosen round-robin so plates admitted one at a time
    // still rotate through every station instead of always reusing the first
    // one; every station then contributes to the station totals. The cursor
    // only advances when a plate is actually placed.
    let scans = 0;
    let offset = 0;
    while (scans < this.slots.length && this.waiting.length) {
      const slot = this.slots[(this.cursor + offset) % this.slots.length];
      scans++;
      if (slot.active) {
        offset++;
        continue;
      }
      const entry = this.waiting[0];
      if (this.reservedBytes + entry.bytes > this.bufferQuota) return;
      this.waiting.shift();
      slot.active = entry;
      entry.slot = slot;
      entry.admitted = true;
      this.reservedBytes += entry.bytes;
      // Next dispatch starts after the station we just used.
      this.cursor = (this.cursor + offset + 1) % this.slots.length;
      offset = 0;
      scans = 0;
      try {
        if (!slot.worker) this.connect(slot);
        const packet = entry.getPacket();
        if (packetInputBytes(packet) !== entry.job.inputBytes) {
          throw new Error('Encoded plate buffers differ from the dispatch manifest');
        }
        const buffers = inputTransfers(packet);
        entry.sentAt = performance.now();
        slot.worker.postMessage({ kind: 'work', job: entry.job, packet }, buffers);
        entry.detached = buffers.every(buffer => buffer.byteLength === 0);
      } catch (error) {
        this.breakSlot(slot, error);
      }
    }
  }

  receive(slot, message) {
    const entry = slot.active;
    if (!entry || message.id !== entry.job.id) return;
    try {
      assertReceipt(entry.job, message);
    } catch (error) {
      this.breakSlot(slot, error);
      return;
    }
    if (message.kind === 'progress') {
      if (!entry.signal.aborted) entry.progress(message.completed, message.total);
      return;
    }
    slot.active = null;
    if (entry.signal.aborted || message.kind === 'cancelled') {
      this.settle(entry, null, cancelled(entry.signal.reason));
    } else if (message.kind === 'done') {
      slot.completed++;
      this.settle(entry, {
        ...message,
        trace: {
          ...message.trace,
          mode: 'worker',
          slot: slot.index + 1,
          detached: entry.detached,
          queuedAt: entry.queuedAt,
          sentAt: entry.sentAt,
          returnedAt: performance.now(),
        },
      });
    } else {
      this.settle(entry, null, new Error(message.reason || 'Unexpected station reply'));
    }
    this.dispatch();
  }

  close() {
    this.closed = true;
    const error = cancelled('Desk closed');
    const queued = this.waiting.splice(0);
    for (const entry of queued) this.settle(entry, null, error);
    for (const slot of this.slots) this.breakSlot(slot, error);
  }
}
