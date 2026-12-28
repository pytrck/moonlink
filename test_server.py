import asyncio
import base64
import unittest

import camera
import server


class Merge(unittest.TestCase):
    def test_nested_delta(self):
        s = {"print_stats": {"state": "printing", "info": {"current_layer": 8, "total_layer": 646}}}
        server.merge(s, {"print_stats": {"info": {"current_layer": 9}}})
        self.assertEqual(s["print_stats"], {"state": "printing",
                                            "info": {"current_layer": 9, "total_layer": 646}})


CC2_SETTINGS = {  # trimmed configfile.settings from an Elegoo Centauri Carbon 2
    "printer": {"kinematics": "corexy", "max_velocity": 500.0},
    "bed_mesh": {"mesh_min": [10.0, 10.0], "mesh_max": [246.0, 246.0]},
}
CC2_TOOLHEAD = {"axis_minimum": [-2.0, -2.0, -4.0, 0.0], "axis_maximum": [256.5, 270.0, 258.0, 0.0]}


class PrinterInfo(unittest.TestCase):
    def test_cc2_plate_from_mesh_not_travel_limits(self):
        self.assertEqual(server.printer_info(CC2_SETTINGS, CC2_TOOLHEAD),
                         {"kinematics": "corexy", "shape": "rect", "min": [0.0, 0.0],
                          "max": [256.0, 256.0], "height": 258.0})

    def test_no_mesh_uses_travel_limits(self):
        info = server.printer_info({"printer": {"kinematics": "cartesian"}},
                                   {"axis_minimum": [0, -5, 0], "axis_maximum": [220, 220, 250]})
        self.assertEqual((info["min"], info["max"], info["height"]), ([0, 0.0], [220, 220], 250))

    def test_delta_is_round(self):
        info = server.printer_info({"printer": {"kinematics": "delta", "print_radius": 100.0}},
                                   {"axis_minimum": [-100, -100, -5], "axis_maximum": [100, 100, 300]})
        self.assertEqual((info["shape"], info["radius"], info["height"]), ("circle", 100.0, 300))

    def test_bed_size_override(self):
        info = server.printer_info(CC2_SETTINGS, CC2_TOOLHEAD, "300x200x400")
        self.assertEqual((info["max"], info["height"]), ([300.0, 200.0], 400.0))

    def test_subscription_picks_heaters_that_exist(self):
        objs = server.subscription_objects(
            ["extruder", "extruder1", "heater_bed", "temperature_sensor chamber",
             "temperature_host mainboard", "heater_fan extruder", "fan"])
        self.assertEqual(set(objs) - set(server.BASE_OBJECTS),
                         {"extruder", "extruder1", "heater_bed", "temperature_sensor chamber"})
        self.assertNotIn("heater_bed", server.subscription_objects(["extruder"]))


class FakeMoonraker:
    """Answers the hub's JSON-RPC calls the way Moonraker does."""

    def __init__(self, hub, ready=True):
        self.hub, self.ready, self.calls = hub, ready, []

    async def send_json(self, msg):
        self.calls.append(msg["method"])
        if not self.ready:
            reply = {"error": {"message": "Klippy Host not connected"}, "id": msg["id"]}
        elif msg["method"] == "printer.objects.list":
            reply = {"result": {"objects": ["extruder", "heater_bed", "toolhead"]}, "id": msg["id"]}
        elif msg["method"] == "printer.objects.query":
            reply = {"result": {"status": {"configfile": {"settings": CC2_SETTINGS},
                                           "toolhead": CC2_TOOLHEAD}}, "id": msg["id"]}
        else:
            reply = {"result": {"status": {"print_stats": {"state": "standby", "filename": ""}}},
                     "id": msg["id"]}
        import asyncio
        asyncio.get_running_loop().call_soon(lambda: asyncio.ensure_future(self.hub.handle(reply, self)))


class Setup(unittest.IsolatedAsyncioTestCase):
    async def test_discovers_printer_then_subscribes(self):
        hub = server.Hub()
        ws = FakeMoonraker(hub)
        await hub.setup(ws)
        self.assertEqual(ws.calls, ["printer.objects.list", "printer.objects.query",
                                    "printer.objects.subscribe", "server.spoolman.get_spool_id"])
        self.assertIsNone(hub.spool)  # this fake has no Spoolman
        self.assertEqual(hub.klippy, "ready")
        self.assertEqual(hub.printer["max"], [256.0, 256.0])
        self.assertEqual(hub.status["print_stats"]["state"], "standby")

    async def test_klippy_not_ready_waits(self):
        hub = server.Hub()
        await hub.setup(FakeMoonraker(hub, ready=False))
        self.assertEqual(hub.klippy, "not ready")
        self.assertIsNone(hub.printer)


class Prune(unittest.TestCase):
    def test_keeps_newest(self):
        import os, tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            for i in range(4):
                for suffix in (".mlnk", ".mlnk.gz"):
                    p = Path(d, f"{i:016x}{suffix}")
                    p.write_bytes(b"x")
                    os.utime(p, (i, i))
            server.prune(Path(d), 2)
            self.assertEqual(sorted(p.name for p in Path(d).iterdir()),
                             [f"{i:016x}{s}" for i in (2, 3) for s in (".mlnk", ".mlnk.gz")])


class Download(unittest.IsolatedAsyncioTestCase):
    async def test_reports_progress_up_to_the_file_size(self):
        from unittest.mock import AsyncMock, Mock
        from aiohttp import web, ClientSession
        from aiohttp.test_utils import TestServer
        body = bytes(200 * 1024)
        app = web.Application()
        app.router.add_get("/server/files/gcodes/{name}", lambda r: web.Response(body=body))
        async with TestServer(app) as ts, ClientSession() as session:
            old, server.MOONRAKER = server.MOONRAKER, str(ts.make_url("")).rstrip("/")
            seen = []

            async def on_progress(n):
                seen.append(n)
            try:
                out = Mock(drain=AsyncMock())
                await server.download(session, "a.gcode", out, on_progress)
            finally:
                server.MOONRAKER = old
        self.assertEqual(b"".join(c.args[0] for c in out.write.call_args_list), body)
        self.assertEqual(seen[-1], len(body))
        self.assertEqual(seen, sorted(seen))


class OnStatus(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.hub = server.Hub()
        self.calls = []

        async def fake(fn):
            self.calls.append(fn)
            self.hub.model = {"id": "x", "filename": fn, "ready": True, "error": None}

        self.hub.ensure_model = fake

    async def feed(self, delta):
        await self.hub.handle({"method": "notify_status_update", "params": [delta, 0]}, None)
        await asyncio_yield()

    async def test_new_file_and_restart_trigger_check(self):
        await self.feed({"print_stats": {"filename": "a.gcode", "state": "printing"}})
        await self.feed({"virtual_sdcard": {"file_position": 100}})  # no new check
        await self.feed({"print_stats": {"state": "complete"}})
        await self.feed({"print_stats": {"state": "printing"}})  # same name, maybe re-uploaded
        await self.feed({"print_stats": {"filename": "b.gcode"}})
        self.assertEqual(self.calls, ["a.gcode", "a.gcode", "b.gcode"])


class ResumeDuringDownload(unittest.IsolatedAsyncioTestCase):
    async def test_pause_and_resume_keep_building_the_model(self):
        import asyncio
        import tempfile
        from pathlib import Path
        from aiohttp import web, ClientSession
        from aiohttp.test_utils import TestServer
        body = b"G1 X1 Y1 Z0.2\nG1 X5 E1\nG1 X9 E2\n"
        entered, gate = asyncio.Event(), asyncio.Event()

        async def gcode_file(request):
            r = web.StreamResponse()
            await r.prepare(request)
            await r.write(body[:10])
            entered.set()
            await gate.wait()  # hold the download open while the print is paused and resumed
            await r.write(body[10:])
            return r

        meta = {"result": {"size": len(body), "modified": 1}}
        app = web.Application()
        app.router.add_get("/server/files/metadata", lambda r: web.json_response(meta))
        app.router.add_get("/server/files/gcodes/{name}", gcode_file)
        old = server.MOONRAKER, server.CACHE
        async with TestServer(app) as ts, ClientSession() as session:
            with tempfile.TemporaryDirectory() as d:
                server.MOONRAKER, server.CACHE = str(ts.make_url("")).rstrip("/"), Path(d)
                try:
                    hub = server.Hub(session)
                    feed = lambda delta: hub.handle({"method": "notify_status_update", "params": [delta, 0]}, None)
                    await feed({"print_stats": {"filename": "a.gcode", "state": "printing"}})
                    await asyncio.wait_for(entered.wait(), 5)
                    first = hub._task
                    await feed({"print_stats": {"state": "paused"}})
                    await feed({"print_stats": {"state": "printing"}})
                    self.assertIs(hub._task, first)  # not cancelled and restarted
                    gate.set()
                    await asyncio.wait_for(first, 5)
                    self.assertTrue(hub.model["ready"], hub.model)
                finally:
                    server.MOONRAKER, server.CACHE = old


class ModelParts(unittest.IsolatedAsyncioTestCase):
    async def test_parts_add_up_to_the_gzipped_model(self):
        import tempfile
        from pathlib import Path
        from aiohttp.test_utils import TestClient, TestServer
        body, mid, old = bytes(range(25)), "0" * 16, (server.CACHE, server.PART)
        with tempfile.TemporaryDirectory() as d:
            server.CACHE, server.PART = Path(d), 10
            try:
                Path(d, f"{mid}.mlnk.gz").write_bytes(body)
                info = server.packed(Path(d, f"{mid}.mlnk"))
                self.assertEqual(info, {"model_size": 25, "parts": 3})
                app = server.make_app()
                app.cleanup_ctx.clear()  # no printer
                async with TestClient(TestServer(app)) as c:
                    got = [await c.get(f"/api/model/{mid}/{i}") for i in range(info["parts"])]
                    self.assertEqual(b"".join([await r.read() for r in got]), body)
                    self.assertIn("immutable", got[0].headers["Cache-Control"])
                    self.assertNotIn("Content-Encoding", got[0].headers)
                    for bad in (f"{mid}/3", f"{'1' * 16}/0", "../x/0", "..%2Fx/0"):
                        self.assertEqual((await c.get(f"/api/model/{bad}")).status, 404)
            finally:
                server.CACHE, server.PART = old


class Webcam(unittest.IsolatedAsyncioTestCase):
    async def test_streams_what_the_browser_shows(self):
        from aiohttp.test_utils import TestClient, TestServer
        pictures = [b"\xff\xd8one\xff\xd9", b"\xff\xd8two\xff\xd9"]

        class Browser:  # speaks just enough of the DevTools protocol
            async def send_json(self, m):
                result = {"targetId": "t", "sessionId": "s", "result": {"value": True},
                          "data": base64.b64encode(pictures[self.n % 2]).decode()}
                self.n += m["method"] == "Page.captureScreenshot"
                self.answers = [{"method": "some.event"}, {"id": m["id"], "result": result}]

            async def receive_json(self):
                return self.answers.pop(0)

        async def film(cam, profile):
            await cam.photograph(browser)

        browser = Browser()
        browser.n = 0
        old = camera.BROWSER, camera.Camera.film, camera.FPS, camera.IDLE
        camera.Camera.film, camera.FPS, camera.IDLE = film, 1000, 0.05
        try:
            app = server.make_app()
            app.cleanup_ctx.clear()  # no printer
            async with TestClient(TestServer(app)) as c:
                camera.BROWSER = None
                self.assertEqual((await c.get("/webcam/?action=stream")).status, 501)
                camera.BROWSER = "browser"
                r = await c.get("/webcam/?action=stream")
                self.assertTrue(r.headers["Content-Type"].startswith("multipart/x-mixed-replace"))
                got = b""
                while got.count(b"\xff\xd9") < 2:
                    got += await r.content.readany()
                self.assertLess(got.index(pictures[0]), got.index(pictures[1]))
                r.close()
                await asyncio.sleep(0.3)
                self.assertIsNone(app["camera"].task)  # nobody watching: closed
                r = await c.get("/webcam/?action=snapshot")  # and started again
                self.assertEqual((r.content_type, await r.read() in pictures), ("image/jpeg", True))
        finally:
            camera.BROWSER, camera.Camera.film, camera.FPS, camera.IDLE = old


class Broadcast(unittest.IsolatedAsyncioTestCase):
    async def test_slow_viewer_is_dropped_without_delaying_others(self):
        import asyncio

        class WS:
            def __init__(self, delay):
                self.delay, self.got, self.closed = delay, [], False

            async def send_str(self, m):
                await asyncio.sleep(self.delay)
                self.got.append(m)

            async def close(self):
                self.closed = True

        hub = server.Hub()
        fast, slow = WS(0), WS(60)
        hub.clients = {fast, slow}
        old, server.SEND_TIMEOUT = server.SEND_TIMEOUT, 0.05
        try:
            await asyncio.wait_for(hub.broadcast(), 1)
        finally:
            server.SEND_TIMEOUT = old
        await asyncio.sleep(0)
        self.assertEqual(len(fast.got), 1)
        self.assertEqual(hub.clients, {fast})
        self.assertTrue(slow.closed)


class Spool(unittest.IsolatedAsyncioTestCase):
    def test_spool_info(self):
        f = lambda **kw: {"id": 9, "filament": {"name": "PLA purple", **kw}}
        self.assertEqual(server.spool_info(f(color_hex="7B3FA0")), {"id": 9, "name": "PLA purple", "color": "#7b3fa0"})
        self.assertEqual(server.spool_info(f(color_hex="FFF", multi_color_hexes="00FF00,FF0000"))["color"], "#00ff00")
        self.assertIsNone(server.spool_info(f(color_hex="")))
        self.assertIsNone(server.spool_info(None))

    async def test_active_spool_and_no_spoolman(self):
        import asyncio
        hub = server.Hub()
        calls = []

        async def rpc(ws, method, params=None):
            calls.append(method)
            if method == "server.spoolman.get_spool_id":
                return {"spool_id": 10}
            return {"response": {"id": params["path"].rsplit("/", 1)[1], "filament": {"name": "x", "color_hex": "F5F5F2"}}}
        hub.rpc = rpc
        await hub.load_spool(None)
        self.assertEqual(hub.spool["color"], "#f5f5f2")
        self.assertEqual(hub.snapshot()["spool"], hub.spool)

        await hub.handle({"method": "notify_active_spool_set", "params": [{"spool_id": 9}]}, None)
        await asyncio.sleep(0)
        self.assertEqual(hub.spool["id"], "9")
        await hub.handle({"method": "notify_active_spool_set", "params": [{"spool_id": None}]}, None)
        await asyncio.sleep(0)
        self.assertIsNone(hub.spool)  # spool removed: back to the slicer's colours

        async def missing(ws, method, params=None):
            raise RuntimeError("Method not found")  # Moonraker without the spoolman component
        hub.rpc = missing
        await hub.load_spool(None)
        self.assertIsNone(hub.spool)


class Lanes(unittest.TestCase):
    """AFC (Elegoo CANVAS on COSMOS, BoxTurtle...): lane colours without Spoolman."""

    def test_subscribes_to_afc_lanes(self):
        objs = server.subscription_objects(["AFC", "AFC_lane CANVAS_1", "AFC_stepper lane2", "AFC_hub x"])
        self.assertEqual(objs["AFC"], ["current_load"])
        self.assertIn("color", objs["AFC_lane CANVAS_1"])
        self.assertIn("map", objs["AFC_stepper lane2"])
        self.assertNotIn("AFC_hub x", objs)

    def test_tool_map_and_loaded_lane(self):
        st = {"AFC": {"current_load": "CANVAS_2"},
              "AFC_lane CANVAS_1": {"map": ["T0"], "color": "#FF0000"},
              "AFC_lane CANVAS_2": {"map": ["T1"], "current_map": "T1", "color": "7B3FA0", "weight": 405.11},
              "AFC_lane CANVAS_3": {"map": ["T2"], "color": "#"},  # empty lane: no colour set
              "AFC_lane CANVAS_4": {"map": "T3", "color": "", "multi_color_hexes": "00ff00,0000ff"}}
        self.assertEqual(server.lane_colors(st),
                         {"tools": {0: "#ff0000", 1: "#7b3fa0", 3: "#00ff00"}, "loaded": "#7b3fa0", "grams": {1: 405}})
        self.assertIsNone(server.lane_colors({"print_stats": {}}))  # no AFC: slicer or Spoolman colours


async def asyncio_yield():
    import asyncio
    await asyncio.sleep(0)


if __name__ == "__main__":
    unittest.main()


class Index(unittest.IsolatedAsyncioTestCase):
    async def test_redirect_keeps_query(self):
        from aiohttp import web
        from aiohttp.test_utils import make_mocked_request
        for path, want in [("/?embed=1", "/web/index.html?embed=1"), ("/", "/web/index.html")]:
            with self.assertRaises(web.HTTPFound) as cm:
                await server.index(make_mocked_request("GET", path))
            self.assertEqual(cm.exception.location, want)


class StaticCache(unittest.IsolatedAsyncioTestCase):
    async def test_web_files_revalidate(self):
        from aiohttp.test_utils import TestClient, TestServer
        app = server.make_app()
        app.cleanup_ctx.clear()  # no Moonraker connection in tests
        async with TestClient(TestServer(app)) as c:
            r = await c.get("/web/index.html")
            self.assertEqual(r.status, 200)
            self.assertEqual(r.headers["Cache-Control"], "no-cache")
