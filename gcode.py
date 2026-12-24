"""G-code -> MoonLink binary model (MLNK v4).

One point per toolhead move, in file order. Point i is "done" once
virtual_sdcard.file_position >= offsets[i]. A segment i-1 -> i is extrusion
when kinds[i] & 0x80; the low 7 bits index header["types"].
header["tools"] lists [point index, tool] where a T<n> tool change takes effect,
header["purges"] [point index, tool, mm] flushed outside the print by AFC (slicers leave it out of
"filament used"), header["times"] [point index, minutes left] from the slicer's M73.

Layout (little-endian):
  b"MLNK" | u32 version | u32 header_len | header JSON (padded to 4)
  u32[layers+1] layer_starts   point index where layer k begins (k=0 is start gcode)
  u32[n]        offsets        byte offset just past the line that produced the point
  u16[n] x 3    x, y, z        (mm - origin[axis]) * scale; origin/scale fit the print
  u8[n]         kinds
offsets and x, y, z are stored as differences to the previous value, split into byte planes (all low
bytes first): the same size, but gzip halves it because neighbouring points are close together.
"""
import json
import math
import re
import struct
import sys
import time
from array import array
from itertools import accumulate, chain, compress

MAGIC = b"MLNK"
VERSION = 4
PARSER = 1  # bump when parse() reads files differently but the layout stays: cached models get rebuilt
MAX_SCALE = 100  # 0.01 mm steps when the print spans < 655 mm, coarser for bigger machines
ARC_STEP_MM = 0.5
EXTRUDE = 0x80

# Nearly every line of a file; anything unusual (relative arcs, odd word order) takes the general path.
MOVE = re.compile(rb"G[01] ++(?:X([-.\d]++) *+)?+(?:Y([-.\d]++) *+)?+(?:Z([-.\d]++) *+)?+(?:E([-.\d]++) *+)?+"
                  rb"(?:F[.\d]++ *+)?+[\r\n;]")  # possessive: a third faster, needs Python 3.11
WORD = re.compile(rb"([XYZEIJR])(-?\d*\.?\d+)")
LAYER = re.compile(rb"CURRENT_LAYER=(\d+)")
TOTAL = re.compile(rb"TOTAL_LAYER=(\d+)")
CURA_COUNT = re.compile(rb";LAYER_COUNT:(\d+)")
TOOL = re.compile(rb"T(\d+)\b")  # AFC adds parameters: "T1 PURGE_LENGTH=235.8"
PURGE = re.compile(rb"PURGE_LENGTH=(\d*\.?\d+)")
MINUTES = re.compile(rb"\bR(\d+)")
USED = re.compile(rb"; filament used \[(mm|g)\] = ([\d., ]+)")
COLOURS = re.compile(rb"; filament_colour = (.*)")  # Orca/Prusa/Bambu config block

assert sys.byteorder == "little", "MLNK arrays are written in native order"


def parse(path):
    x = y = z = e = 0.0
    abs_xyz = abs_e = True
    xs, ys, zs, offs, kinds = array("f"), array("f"), array("f"), array("I"), array("B")
    # Layer starts from three sources, best first: Klipper's SET_PRINT_STATS_INFO (what
    # print_stats.info reports), ;LAYER_CHANGE (Prusa/Orca/Bambu/Super), ;LAYER:n (Cura).
    layer_starts, change_starts, cura_starts = array("I", [0]), array("I", [0]), array("I", [0])
    types, type_idx, cur_type = ["Unknown"], {}, 0
    total_layers = 0
    tools = []  # [point index, tool]; tool 0 until the first T<n>
    purges, times, used = [], [], {}
    colors = []
    pos = 0
    move = MOVE.match

    def add(nx, ny, nz, ext, off):
        xs.append(nx)
        ys.append(ny)
        zs.append(nz)
        offs.append(off)
        kinds.append(cur_type | EXTRUDE if ext else cur_type)

    def set_tool(word):
        m = TOOL.match(word)
        if m:
            t = int(m.group(1))
            if tools and tools[-1][0] == len(offs):
                tools[-1][1] = t  # no move since the last change
            elif t != (tools[-1][1] if tools else 0):
                tools.append([len(offs), t])

    with sys.stdin.buffer if path == "-" else open(path, "rb") as f:
        for line in f:
            pos += len(line)
            m = move(line)
            if m:
                gx, gy, gz, ge = m.groups()
                nx = x if gx is None else float(gx) if abs_xyz else x + float(gx)
                ny = y if gy is None else float(gy) if abs_xyz else y + float(gy)
                nz = z if gz is None else float(gz) if abs_xyz else z + float(gz)
                de = 0.0
                if ge is not None:
                    v = float(ge)
                    de, e = (v - e, v) if abs_e else (v, e + v)
                if nx != x or ny != y:
                    add(nx, ny, nz, de > 0, pos)
                elif nz != z:
                    add(nx, ny, nz, False, pos)
                x, y, z = nx, ny, nz
                continue
            c = line[:1]
            if c == b";":
                if line.startswith(b";LAYER_CHANGE"):
                    change_starts.append(len(offs))
                elif line.startswith(b";LAYER:"):
                    cura_starts.append(len(offs))
                elif line.startswith(b";LAYER_COUNT:"):
                    total_layers = total_layers or int(CURA_COUNT.match(line).group(1))
                elif line.startswith(b"; filament_colour = "):
                    colors = [v.strip() for v in COLOURS.match(line).group(1).decode(errors="replace").split(";")]
                elif line.startswith(b";TYPE:"):
                    name = line[6:].strip().decode(errors="replace")
                    if name not in type_idx:
                        type_idx[name] = len(types)
                        types.append(name)
                    cur_type = type_idx[name]
                elif line.startswith(b"; filament used ["):
                    m = USED.match(line)
                    if m:
                        used[m.group(1).decode()] = [float(v) for v in m.group(2).split(b",")]
                elif line.startswith(b"; MANUAL_TOOL_CHANGE "):
                    # Orca with manual_filament_change: the first tool is only named here and in PRINT_START
                    set_tool(line[21:])
                continue
            body = line.split(b";", 1)[0]
            if c == b"G":
                code = body.split(None, 1)[0].upper()
                if code in (b"G0", b"G1", b"G2", b"G3"):
                    w = {k: float(v) for k, v in WORD.findall(body)}
                    nx = w.get(b"X", x if abs_xyz else 0.0) + (0.0 if abs_xyz else x)
                    ny = w.get(b"Y", y if abs_xyz else 0.0) + (0.0 if abs_xyz else y)
                    nz = w.get(b"Z", z if abs_xyz else 0.0) + (0.0 if abs_xyz else z)
                    de = 0.0
                    if b"E" in w:
                        de = w[b"E"] - e if abs_e else w[b"E"]
                        e = w[b"E"] if abs_e else e + w[b"E"]
                    moved_xy = nx != x or ny != y
                    ext = de > 0 and moved_xy
                    if code in (b"G2", b"G3") and (b"I" in w or b"J" in w):
                        cx, cy = x + w.get(b"I", 0.0), y + w.get(b"J", 0.0)
                        r = math.hypot(x - cx, y - cy)
                        a0 = math.atan2(y - cy, x - cx)
                        a1 = math.atan2(ny - cy, nx - cx)
                        sweep = a1 - a0
                        if code == b"G2":  # clockwise
                            if sweep >= 0:
                                sweep -= 2 * math.pi
                        elif sweep <= 0:
                            sweep += 2 * math.pi
                        steps = max(1, math.ceil(abs(sweep) * r / ARC_STEP_MM))
                        for s in range(1, steps):
                            a = a0 + sweep * s / steps
                            add(cx + r * math.cos(a), cy + r * math.sin(a),
                                z + (nz - z) * s / steps, ext, pos)
                        add(nx, ny, nz, ext, pos)
                    # shortcut: G2/G3 with R is drawn as a straight line; Orca emits I/J, upgrade if another slicer needs R
                    elif moved_xy or nz != z:
                        add(nx, ny, nz, ext, pos)
                    x, y, z = nx, ny, nz
                elif code == b"G90":
                    abs_xyz = True
                elif code == b"G91":
                    abs_xyz = False
                elif code == b"G92":
                    w = {k: float(v) for k, v in WORD.findall(body)}
                    x, y, z, e = (w.get(b"X", x), w.get(b"Y", y),
                                  w.get(b"Z", z), w.get(b"E", e))
            elif c == b"M":
                code = body.split(None, 1)[0].upper()
                if code == b"M82":
                    abs_e = True
                elif code == b"M83":
                    abs_e = False
                elif code == b"M73":
                    m = MINUTES.search(body)
                    if m:
                        times.append([len(offs), int(m.group(1))])
            elif c == b"T":
                set_tool(body)
                m = PURGE.search(body)
                if m:
                    purges.append([len(offs), tools[-1][1] if tools else 0, float(m.group(1))])
            elif line.startswith(b"SET_PRINT_STATS_INFO"):
                m = TOTAL.search(line)
                if m:
                    total_layers = int(m.group(1))
                m = LAYER.search(line)
                if m:
                    n = int(m.group(1))
                    while len(layer_starts) <= n:
                        layer_starts.append(len(offs))

    if len(layer_starts) == 1:  # no SET_PRINT_STATS_INFO in this file
        layer_starts = change_starts if len(change_starts) > 1 else cura_starts
    total_layers = total_layers or len(layer_starts) - 1
    layer_starts.append(len(offs))  # sentinel: end of last layer

    # Quantize to u16 with one scale for all axes and a per-axis origin fitted to the print.
    axes = (xs, ys, zs)
    origin = [min(a) for a in axes] if offs else [0.0, 0.0, 0.0]
    span = max(max(a) - o for a, o in zip(axes, origin)) if offs else 0.0
    scale = min(MAX_SCALE, 65534 / span) if span > 0 else MAX_SCALE
    xyz = array("H", bytes(6 * len(offs)))
    for i, (a, o) in enumerate(zip(axes, origin)):
        xyz[i::3] = array("H", [round((v - o) * scale) for v in a])
    ext = kinds.tobytes().translate(bytes(b & EXTRUDE for b in range(256)))
    header = {
        "version": VERSION, "scale": scale, "origin": origin,
        "points": len(offs), "layers": len(layer_starts) - 2,
        "total_layers": total_layers, "file_size": pos, "types": types, "tools": tools, "colors": colors,
        "purges": purges, "times": times, "used_mm": used.get("mm", []), "used_g": used.get("g", []),
        # floats hold 0.44 as 0.4399999; G-code has 3 decimals
        "bounds": {"min": [round(min(compress(a, ext)), 3) for a in axes],
                   "max": [round(max(compress(a, ext)), 3) for a in axes]} if any(ext) else None,
    }
    return header, layer_starts, offs, xyz, kinds


def pack(a):
    mask = (1 << 8 * a.itemsize) - 1
    d = array(a.typecode, [(v - w) & mask for v, w in zip(a, chain((0,), a))]).tobytes()
    return b"".join(d[k::a.itemsize] for k in range(a.itemsize))


def unpack(code, data):
    a = array(code)
    size, d = a.itemsize, bytearray(len(data))
    for k in range(size):
        d[k::size] = data[k * len(data) // size:(k + 1) * len(data) // size]
    a.frombytes(d)
    mask = (1 << 8 * size) - 1
    return array(code, accumulate(a, lambda v, w: (v + w) & mask))


def write(model, out_path):
    header, layer_starts, offs, xyz, kinds = model
    h = json.dumps(header, separators=(",", ":")).encode()
    h += b" " * (-len(h) % 4)
    with open(out_path, "wb") as f:
        f.write(MAGIC + struct.pack("<II", VERSION, len(h)) + h)
        layer_starts.tofile(f)
        for a in (offs, xyz[0::3], xyz[1::3], xyz[2::3]):
            f.write(pack(a))
        kinds.tofile(f)


def read(path):
    with open(path, "rb") as f:
        data = f.read()
    if data[:4] != MAGIC:
        raise ValueError("not an MLNK file")
    version, hlen = struct.unpack_from("<II", data, 4)
    if version != VERSION:
        raise ValueError(f"unsupported MLNK version {version}")
    header = json.loads(data[12:12 + hlen])
    p, n, out = 12 + hlen, header["points"], []
    for size in (4 * (header["layers"] + 2), 4 * n, 2 * n, 2 * n, 2 * n, n):
        out.append(data[p:p + size])
        p += size
    if p != len(data):
        raise ValueError("MLNK size mismatch")
    xyz = array("H", bytes(6 * n))
    for i in range(3):
        xyz[i::3] = unpack("H", out[2 + i])
    return header, array("I", out[0]), unpack("I", out[1]), xyz, array("B", out[5])


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("usage: python3 gcode.py <in.gcode or - for stdin> <out.mlnk>")
    t = time.time()
    model = parse(sys.argv[1])
    write(model, sys.argv[2])
    h = model[0]
    print(f"{h['points']} points, {h['layers']} layers (slicer says {h['total_layers']}), "
          f"bounds {h['bounds']}, {time.time() - t:.1f}s")
