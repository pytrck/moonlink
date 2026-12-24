// Reader for MLNK v4 (see gcode.py for the layout).
export function readMlnk(buf) {
  const dv = new DataView(buf);
  const magic = new TextDecoder().decode(new Uint8Array(buf, 0, 4));
  if (magic !== "MLNK") throw new Error("not an MLNK file");
  const version = dv.getUint32(4, true);
  if (version !== 4) throw new Error(`unsupported MLNK version ${version}`);
  const hlen = dv.getUint32(8, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 12, hlen)));
  const n = header.points;
  let p = 12 + hlen;
  const take = (Type, count) => {
    const a = new Type(buf, p, count);
    p += count * Type.BYTES_PER_ELEMENT;
    return a;
  };
  const layerStarts = take(Uint32Array, header.layers + 2);
  // offsets, x, y, z: differences to the previous value in byte planes, low bytes first
  const offsets = new Uint32Array(n), xyz = new Uint16Array(3 * n);
  const b = take(Uint8Array, 4 * n);
  for (let i = 0, v = 0; i < n; i++) offsets[i] = v += b[i] | (b[i + n] << 8) | (b[i + 2 * n] << 16) | (b[i + 3 * n] << 24);
  for (let axis = 0; axis < 3; axis++) {
    const a = take(Uint8Array, 2 * n);
    for (let i = 0, v = 0; i < n; i++) xyz[3 * i + axis] = v = (v + (a[i] | (a[i + n] << 8))) & 0xffff;
  }
  const kinds = take(Uint8Array, n);
  if (p !== buf.byteLength) throw new Error("MLNK size mismatch");
  return { header, layerStarts, offsets, xyz, kinds };
}

// Last point index whose line has been read at file position fp (-1 if none).
export function pointAt(offsets, fp) {
  let lo = 0, hi = offsets.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid] <= fp) lo = mid + 1; else hi = mid;
  }
  return lo - 1;
}

// Layer index containing point p.
export function layerOf(layerStarts, p) {
  let lo = 0, hi = layerStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (layerStarts[mid] <= p) lo = mid; else hi = mid - 1;
  }
  return Math.min(lo, layerStarts.length - 2);
}
