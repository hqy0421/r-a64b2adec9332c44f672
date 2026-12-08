export const KNOT_SIZE = 7;
export const SAMPLE_SIZE = 4;
export const QUALITIES = Object.freeze({ draft: 4, press: 16, loupe: 40 });

export function resolution(quality) {
  if (!Object.hasOwn(QUALITIES, quality)) {
    throw new RangeError('Unknown sampling grade');
  }
  return QUALITIES[quality];
}

export function encodePlate(layer) {
  const count = layer.strokes.reduce((n, stroke) => n + stroke.knots.length, 0);
  const coords = new Float64Array(count * KNOT_SIZE);
  const stops = new Uint32Array(layer.strokes.length + 1);
  const paths = [];
  let cursor = 0;
  for (const stroke of layer.strokes) {
    const index = paths.length;
    stops[index] = cursor;
    for (const knot of stroke.knots) {
      const pos = cursor++ * KNOT_SIZE;
      coords[pos] = knot.x;
      coords[pos + 1] = knot.y;
      coords[pos + 2] = knot.inX;
      coords[pos + 3] = knot.inY;
      coords[pos + 4] = knot.outX;
      coords[pos + 5] = knot.outY;
      coords[pos + 6] = knot.pressure;
    }
    paths.push({ id: stroke.id, closed: stroke.closed, width: stroke.width });
  }
  stops[paths.length] = cursor;
  return { layerId: layer.id, ink: layer.ink, paths, coords, stops };
}

export function validatePacket(packet) {
  if (!(packet.coords instanceof Float64Array) || !(packet.stops instanceof Uint32Array)) {
    throw new TypeError('Plate has invalid coordinate buffers');
  }
  const { coords, stops, paths } = packet;
  if (!paths.length || stops.length !== paths.length + 1 || stops[0] !== 0) {
    throw new Error('Plate directory does not match its paths');
  }
  if (coords.length !== stops.at(-1) * KNOT_SIZE) {
    throw new Error('Plate coordinate buffer is incomplete');
  }
  for (let index = 0; index < paths.length; index++) {
    if (stops[index + 1] < stops[index] + 2) {
      throw new Error('Every cut needs at least two knots');
    }
  }
}

export function inputTransfers(packet) {
  return [packet.coords.buffer, packet.stops.buffer];
}

export function outputTransfers(result) {
  return [result.samples.buffer, result.offsets.buffer];
}

// Bytes that stay outstanding while a plate is being traced off-desk: the
// coordinate and path-directory buffers transferred to the worker, plus the
// sampled toolpath and offset directory transferred back. Every term is
// countable from the job manifest before a single byte is posted.
export function plateBufferBytes(job) {
  const input = job.inputBytes;
  const output = job.samples * SAMPLE_SIZE * 8 + (job.paths + 1) * 4;
  return input + output;
}

// Actual input size of an encoded packet, used to check the job manifest
// against the buffers that are about to be transferred.
export function packetInputBytes(packet) {
  return inputTransfers(packet).reduce((total, buffer) => total + buffer.byteLength, 0);
}

export function sampleDirectory(packet, steps) {
  const offsets = new Uint32Array(packet.paths.length + 1);
  let total = 0;
  for (let index = 0; index < packet.paths.length; index++) {
    const knots = packet.stops[index + 1] - packet.stops[index];
    const segments = knots - (packet.paths[index].closed ? 0 : 1);
    total += segments * steps + 1;
    offsets[index + 1] = total;
  }
  return offsets;
}
