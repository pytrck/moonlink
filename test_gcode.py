import json
import math
import os
import shutil
import subprocess
import tempfile
import unittest

import gcode

HERE = os.path.dirname(os.path.abspath(__file__))
SAMPLE = os.path.join(HERE, "testdata", "cc2_sample.gcode")

SYNTH = b"""; header
M83
G90
SET_PRINT_STATS_INFO TOTAL_LAYER=2
G1 X10 Y10 Z0.2 F9000
;LAYER_CHANGE
SET_PRINT_STATS_INFO CURRENT_LAYER=1
;TYPE:Outer wall
G1 X20 Y10 E1.0
G1 E-0.8
G1 X20 Y20
G92 E0
G3 X10 Y30 I-10 J0 E2.0 ; quarter circle CCW around (10,20)
;LAYER_CHANGE
SET_PRINT_STATS_INFO CURRENT_LAYER=2
G91
G1 Z0.2
G90
G1 X15 Y30 E0.5
"""


def mm(model, i):
    h, xyz = model[0], model[3]
    return [v / h["scale"] + h["origin"][a] for a, v in enumerate(xyz[3 * i:3 * i + 3])]


def parse_text(text):
    fd, path = tempfile.mkstemp(suffix=".gcode")
    os.write(fd, text)
    os.close(fd)
    try:
        return gcode.parse(path)
    finally:
        os.remove(path)


class Synthetic(unittest.TestCase):
    def setUp(self):
        fd, self.path = tempfile.mkstemp(suffix=".gcode")
        os.write(fd, SYNTH)
        os.close(fd)
        self.model = gcode.parse(self.path)

    def tearDown(self):
        os.remove(self.path)

    def test_points_layers_kinds(self):
        h, ls, offs, xyz, kinds = self.model
        self.assertEqual(h["layers"], 2)
        self.assertEqual(h["total_layers"], 2)
        ext = [bool(k & gcode.EXTRUDE) for k in kinds]
        # travel, wall, travel (retract-only line adds no point), arc..., z-hop, wall
        self.assertFalse(ext[0])
        self.assertTrue(ext[1])
        self.assertFalse(ext[2])
        arc = range(3, ls[2])
        self.assertGreater(len(arc), 10)
        self.assertTrue(all(ext[i] for i in arc))
        for i in arc:  # every arc point sits on the circle
            px, py, _ = mm(self.model, i)
            self.assertAlmostEqual(math.hypot(px - 10, py - 20), 10, delta=0.02)
        self.assertEqual(mm(self.model, ls[2] - 1)[:2], [10, 30])
        self.assertAlmostEqual(mm(self.model, ls[2])[2], 0.4, places=2)  # relative z-hop
        self.assertFalse(ext[ls[2]])
        self.assertTrue(ext[-1])
        self.assertEqual(h["types"][kinds[1] & 0x7F], "Outer wall")
        self.assertEqual(list(offs), sorted(offs))
        self.assertEqual(offs[-1], len(SYNTH))

    def test_roundtrip(self):
        out = self.path + ".mlnk"
        try:
            gcode.write(self.model, out)
            back = gcode.read(out)
        finally:
            os.remove(out)
        self.assertEqual(back[0], self.model[0])
        for a, b in zip(back[1:], self.model[1:]):
            self.assertEqual(a, b)


class OtherSlicers(unittest.TestCase):
    def test_prusa_layer_change_without_klipper_macro(self):
        h, ls, *_ = parse_text(b"G1 X1 Y1 Z0.2\n;LAYER_CHANGE\n;TYPE:External perimeter\nG1 X5 E1\n"
                               b";LAYER_CHANGE\nG1 Z0.4\nG1 X1 E1\n;LAYER_CHANGE\nG1 Z0.6\nG1 X5 E1\n")
        self.assertEqual((h["layers"], h["total_layers"]), (3, 3))
        self.assertEqual(list(ls), [0, 1, 2, 4, 6])

    def test_cura_layer_markers_and_count(self):
        h, ls, *_ = parse_text(b";LAYER_COUNT:2\n;LAYER:0\n;TYPE:WALL-OUTER\nG1 X5 Y5 Z0.2 E1\n"
                               b";LAYER:1\nG1 Z0.4\nG1 X1 E1\n")
        self.assertEqual((h["layers"], h["total_layers"]), (2, 2))
        self.assertIn("WALL-OUTER", h["types"])

    def test_big_machine_and_negative_coords_keep_precision(self):
        m = parse_text(b"G1 X-30 Y-10 Z0.2\nG1 X900 Y800 Z500 E5\nG1 X123.45 Y67.89 Z250 E1\n")
        self.assertLess(m[0]["scale"], 100)  # span 930 mm does not fit 0.01 mm steps
        for i, want in enumerate([(-30, -10, 0.2), (900, 800, 500), (123.45, 67.89, 250)]):
            for got, w in zip(mm(m, i), want):
                self.assertAlmostEqual(got, w, delta=0.02)

    def test_tool_changes(self):
        h, *_ = parse_text(b"T0\nG1 X1 Y1 Z0.2\nG1 X5 E1\nT1 ; swap\nT2\nG1 X1 E1\n"
                           b"TIMELAPSE_TAKE_FRAME\nG1 X5 E1\nT0\nG1 X1 E1\n")
        self.assertEqual(h["tools"], [[2, 2], [4, 0]])  # T1 overridden by T2 before any move
        self.assertEqual(parse_text(b"G1 X1 Y1\nG1 X5 E1\n")[0]["tools"], [])
        # Orca + AFC (CANVAS on COSMOS): parameters after T<n>, the first tool only in a comment
        h, *_ = parse_text(b"PRINT_START BED=60 TOOL=3\n; MANUAL_TOOL_CHANGE T3\nG1 X1 Y1 Z0.2\nG1 X5 E1\n"
                           b"T1 PURGE_LENGTH=235.814\n; MANUAL_TOOL_CHANGE T1\nG1 X1 E1\n")
        self.assertEqual(h["tools"], [[0, 3], [2, 1]])
        self.assertEqual(h["purges"], [[2, 1, 235.814]])
        self.assertEqual(parse_text(b"G1 X1 E1\n; filament_colour = #323232;#E8351E\n")[0]["colors"],
                         ["#323232", "#E8351E"])


    def test_time_left_and_filament_used(self):
        h, *_ = parse_text(b"M73 P0 R30\nG1 X1 E1\nM73 P50 R15\nG1 X5 E1\n"
                           b"; filament used [mm] = 100.5, 20\n; filament used [cm3] = 1, 2\n; filament used [g] = 0.3, 0.06\n")
        self.assertEqual(h["times"], [[0, 30], [1, 15]])
        self.assertEqual((h["used_mm"], h["used_g"]), ([100.5, 20.0], [0.3, 0.06]))

    def test_unusual_moves_match_the_common_form(self):
        want = parse_text(b"G1 X1.5 Y2 Z0.2 F600\nG1 X5 E1.5 ; wall\nG1 X-7 E2\n")
        got = parse_text(b"G1  F600 Z0.2 Y2 X1.5\r\nG1 E1.5 X5\nG1 E2 X-7 F9\n")
        self.assertEqual(want[3], got[3])
        self.assertEqual(list(want[4]), list(got[4]))


@unittest.skipUnless(shutil.which("node"), "node missing")
class ViewerReader(unittest.TestCase):
    def test_reads_what_the_parser_writes(self):
        with tempfile.TemporaryDirectory() as d:
            out = os.path.join(d, "a.mlnk")
            model = gcode.parse(os.path.join(HERE, "fixtures", "cc2_3layers.gcode"))
            gcode.write(model, out)
            with open(os.path.join(HERE, "web", "mlnk.js")) as f:
                js = f.read() + """
                    const { readFileSync } = await import("node:fs");
                    const b = readFileSync(process.argv[1]), m = readMlnk(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
                    console.log(JSON.stringify([m.layerStarts, m.offsets, m.xyz, m.kinds].map((a) => [...a])));"""
            got = subprocess.run(["node", "--input-type=module", "-e", js, out], capture_output=True, text=True)
        self.assertEqual(got.stderr, "")
        self.assertEqual(json.loads(got.stdout), [list(a) for a in model[1:]])


class CC2Head(unittest.TestCase):
    """First 3 layers of a real OrcaSlicer file for the Centauri Carbon 2, committed so CI runs it."""

    def test_parses_real_slicer_output(self):
        path = os.path.join(HERE, "fixtures", "cc2_3layers.gcode")
        h, ls, offs, xyz, kinds = gcode.parse(path)
        self.assertEqual(h["layers"], 3)
        self.assertEqual(h["total_layers"], 646)  # from SET_PRINT_STATS_INFO, not the layers in the file
        self.assertEqual(h["file_size"], os.path.getsize(path))
        self.assertEqual(h["points"], 24327)
        self.assertEqual(list(ls), [0, 0, 15096, 22870, 24327])
        self.assertEqual(list(offs), sorted(offs))
        self.assertEqual([h["bounds"]["min"][2], h["bounds"]["max"][2]], [0.2, 0.44])  # 0.2, 0.36, 0.44
        self.assertEqual(h["colors"], ["#323232"])
        self.assertEqual(h["tools"], [])
        self.assertGreater(len(set(kinds.tolist())), 8)  # walls, infill, skirt, travel...


@unittest.skipUnless(os.path.exists(SAMPLE), "testdata/cc2_sample.gcode missing")
class RealCC2(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.model = gcode.parse(SAMPLE)

    def test_matches_printer(self):
        h, ls, offs, xyz, kinds = self.model
        self.assertEqual(h["layers"], 646)  # print_stats.info.total_layer on the CC2
        self.assertEqual(h["total_layers"], 646)
        self.assertEqual(h["file_size"], os.path.getsize(SAMPLE))
        self.assertEqual(list(offs), sorted(offs))
        self.assertEqual(list(ls), sorted(ls))
        b = h["bounds"]
        for i in (0, 1):  # CC2 bed is 256 x 256
            self.assertGreaterEqual(b["min"][i], -5)
            self.assertLessEqual(b["max"][i], 261)
        # variable layer height, so compare against the slicer's own last ;Z: marker
        with open(SAMPLE, "rb") as f:
            top = max(float(l[3:]) for l in f if l.startswith(b";Z:"))
        self.assertAlmostEqual(b["max"][2], top, places=2)


if __name__ == "__main__":
    unittest.main()
