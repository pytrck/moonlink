// Reader for MLNK v2 (see gcode.py for the layout).
export function readMlnk(buf) {
  const dv = new DataView(buf);
  const magic = new TextDecoder().decode(new Uint8Array(buf, 0, 4));
  if (magic !== "MLNK") throw new Error("not an MLNK file");
  const version = dv.getUint32(4, true);
  if (version !== 2) throw new Error(`unsupported MLNK version ${version}`);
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
  const offsets = take(Uint32Array, n);
  const xyz = take(Uint16Array, 3 * n);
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
