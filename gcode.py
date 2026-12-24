"""G-code -> MoonLink binary model (MLNK v3).

One point per toolhead move, in file order. Point i is "done" once
virtual_sdcard.file_position >= offsets[i]. A segment i-1 -> i is extrusion
when kinds[i] & 0x80; the low 7 bits index header["types"].
header["tools"] lists [point index, tool] where a T<n> tool change takes effect.

Layout (little-endian):
  b"MLNK" | u32 version | u32 header_len | header JSON (padded to 4)
  u32[layers+1] layer_starts   point index where layer k begins (k=0 is start gcode)
  u32[n]        offsets        byte offset just past the line that produced the point
  u16[3n]       xyz            (mm - origin[axis]) * scale, interleaved; origin/scale fit the print
  u8[n]         kinds
"""
import json
import math
import re
import struct
import sys
import time
from array import array

MAGIC = b"MLNK"
VERSION = 3
PARSER = 2  # bump when parse() reads files differently but the layout stays: cached models get rebuilt
MAX_SCALE = 100  # 0.01 mm steps when the print spans < 655 mm, coarser for bigger machines
ARC_STEP_MM = 0.5
EXTRUDE = 0x80

WORD = re.compile(rb"([XYZEIJR])(-?\d*\.?\d+)")
LAYER = re.compile(rb"CURRENT_LAYER=(\d+)")
TOTAL = re.compile(rb"TOTAL_LAYER=(\d+)")
CURA_COUNT = re.compile(rb";LAYER_COUNT:(\d+)")
TOOL = re.compile(rb"T(\d+)\b")  # AFC adds parameters: "T1 PURGE_LENGTH=235.8"
COLOURS = re.compile(rb"; filament_colour = (.*)")  # Orca/Prusa/Bambu config block

assert sys.byteorder == "little", "MLNK arrays are written in native order"


def parse(path):
    x = y = z = e = 0.0
    abs_xyz = abs_e = True
    xyzf, offs, kinds = array("f"), array("I"), array("B")
    # Layer starts from three sources, best first: Klipper's SET_PRINT_STATS_INFO (what
    # print_stats.info reports), ;LAYER_CHANGE (Prusa/Orca/Bambu/Super), ;LAYER:n (Cura).
    layer_starts, change_starts, cura_starts = array("I", [0]), array("I", [0]), array("I", [0])
    types, type_idx, cur_type = ["Unknown"], {}, 0
    total_layers = 0
    tools = []  # [point index, tool]; tool 0 until the first T<n>
    colors = []
    lo, hi = [math.inf] * 3, [-math.inf] * 3
    pos = 0

    def add(nx, ny, nz, ext, off):
        xyzf.extend((nx, ny, nz))
        offs.append(off)
        kinds.append(cur_type | (EXTRUDE if ext else 0))
        if ext:
            for i, v in enumerate((nx, ny, nz)):
                lo[i] = min(lo[i], v)
                hi[i] = max(hi[i], v)

    def set_tool(word):
        m = TOOL.match(word)
        if m:
            t = int(m.group(1))
            if tools and tools[-1][0] == len(offs):
                tools[-1][1] = t  # no move since the last change
            elif t != (tools[-1][1] if tools else 0):
                tools.append([len(offs), t])

    with open(path, "rb") as f:
        for line in f:
            pos += len(line)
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
            elif c == b"T":
                set_tool(body)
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
    if offs:
        origin = [min(xyzf[i::3]) for i in range(3)]
        span = max(max(xyzf[i::3]) - origin[i] for i in range(3))
    else:
        origin, span = [0.0, 0.0, 0.0], 0.0
    scale = min(MAX_SCALE, 65534 / span) if span > 0 else MAX_SCALE
    xyz = array("H", bytes(2 * len(xyzf)))
    for i in range(3):
        o = origin[i]
        xyz[i::3] = array("H", [round((v - o) * scale) for v in xyzf[i::3]])
    header = {
        "version": VERSION, "scale": scale, "origin": origin,
        "points": len(offs), "layers": len(layer_starts) - 2,
        "total_layers": total_layers, "file_size": pos, "types": types, "tools": tools, "colors": colors,
        "bounds": {"min": lo, "max": hi} if lo[0] != math.inf else None,
    }
    return header, layer_starts, offs, xyz, kinds


def write(model, out_path):
    header, *arrays = model
    h = json.dumps(header, separators=(",", ":")).encode()
    h += b" " * (-len(h) % 4)
    with open(out_path, "wb") as f:
        f.write(MAGIC + struct.pack("<II", VERSION, len(h)) + h)
        for a in arrays:
            a.tofile(f)


def read(path):
    with open(path, "rb") as f:
        data = f.read()
    if data[:4] != MAGIC:
        raise ValueError("not an MLNK file")
    version, hlen = struct.unpack_from("<II", data, 4)
    if version != VERSION:
        raise ValueError(f"unsupported MLNK version {version}")
    header = json.loads(data[12:12 + hlen])
    p, n = 12 + hlen, header["points"]
    out = [header]
    for code, count in (("I", header["layers"] + 2), ("I", n), ("H", 3 * n), ("B", n)):
        a = array(code)
        a.frombytes(data[p:p + count * a.itemsize])
        p += count * a.itemsize
        out.append(a)
    if p != len(data):
        raise ValueError("MLNK size mismatch")
    return tuple(out)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("usage: python3 gcode.py <in.gcode> <out.mlnk>")
    t = time.time()
    model = parse(sys.argv[1])
    write(model, sys.argv[2])
    h = model[0]
    print(f"{h['points']} points, {h['layers']} layers (slicer says {h['total_layers']}), "
          f"bounds {h['bounds']}, {time.time() - t:.1f}s")
