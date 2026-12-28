"""MoonLink service.

Watches Moonraker over its WebSocket (read-only: subscribe, metadata, file download),
caches the current print as an MLNK model and serves the viewer plus live state.

  GET  /                     -> viewer
  GET  /api/state            -> current snapshot (JSON)
  GET  /api/model/<id>/<n>   -> n-th part of the gzipped model, what the viewer loads
  GET  /api/model/<id>.mlnk  -> whole model (gzip when the client accepts it)
  WS   /live                 -> snapshot on every printer update
  GET  /webcam/?action=stream|snapshot -> the viewer as an MJPEG camera, see camera.py
"""
import asyncio
import gzip
import hashlib
import json
import logging
import os
import re
import shutil
import sys
from pathlib import Path
from urllib.parse import quote

import aiohttp
from aiohttp import web

import camera
import gcode

MOONRAKER = os.environ.get("MOONRAKER_URL", "http://localhost:7125").rstrip("/")
API_KEY = os.environ.get("MOONRAKER_API_KEY", "")  # only needed when Moonraker requires auth
BED_SIZE = os.environ.get("BED_SIZE", "")  # "WxD" or "WxDxH" in mm, overrides auto-detection
PORT = int(os.environ.get("PORT", "8765"))
HERE = Path(__file__).resolve().parent
CACHE = Path(os.environ.get("CACHE_DIR", HERE / "cache"))
CACHE_KEEP = int(os.environ.get("CACHE_KEEP", "20"))  # 24/7 service: don't fill the disk
SEND_TIMEOUT = 2.0  # seconds; a viewer that can't take a status update by then is dropped
DOWNLOAD_RATE = 2 * 1024 * 1024  # bytes/s, keeps the printer's network and CPU relaxed mid-print
BASE_OBJECTS = {
    "print_stats": ["filename", "state", "print_duration", "total_duration",
                    "filament_used", "message", "info"],
    "virtual_sdcard": ["file_position", "file_size", "progress", "is_active"],
    "toolhead": ["extruder"],  # name of the active extruder
}
HEATER = ["temperature", "target"]
MODEL_ID = re.compile(r"^[0-9a-f]{16}$")
FOREVER = {"Cache-Control": "public, max-age=31536000, immutable"}  # a changed file gets a new model id
PART = 8 * 2**20  # bytes; WebKit's disk cache skips anything over 10 MB

log = logging.getLogger("moonlink")


def merge(dst, src):
    for k, v in src.items():
        if isinstance(v, dict) and isinstance(dst.get(k), dict):
            merge(dst[k], v)
        else:
            dst[k] = v
    return dst


def subscription_objects(names):
    """Objects to subscribe to, picked from printer.objects.list: every extruder, the bed
    and any chamber sensor/heater, so printers without a heated bed or with tool changers work."""
    objs = dict(BASE_OBJECTS)
    for n in names:
        kind = n.split(" ", 1)[0]
        if n == "heater_bed" or re.fullmatch(r"extruder\d*", n):
            objs[n] = HEATER
        elif kind in ("temperature_sensor", "temperature_fan", "heater_generic") and "chamber" in n.lower():
            objs[n] = HEATER
        elif n == "AFC":  # multi-material (Elegoo CANVAS, BoxTurtle...): which lane is loaded
            objs[n] = ["current_load"]
        elif kind in ("AFC_lane", "AFC_stepper"):  # each lane's colour and the tool it feeds
            objs[n] = ["map", "current_map", "color", "multi_color_hexes", "weight"]
    return objs


def lane_colors(status):
    """Filament colours AFC knows per lane (set by RFID, Spoolman or by hand on the printer):
    {"tools": {tool: "#rrggbb"}, "loaded": colour of the lane in the toolhead,
    "grams": {tool: what is left on its spool}}, or None."""
    tools, grams, loaded = {}, {}, None
    current = (status.get("AFC") or {}).get("current_load")
    for name, lane in status.items():
        kind, _, lane_name = name.partition(" ")
        if kind not in ("AFC_lane", "AFC_stepper") or not isinstance(lane, dict):
            continue
        m = HEX.fullmatch(str(lane.get("multi_color_hexes") or lane.get("color") or "").split(",")[0].strip())
        if not m:
            continue
        color = "#" + m.group(1).lower()
        maps = lane.get("map") or []
        for t in ([maps] if isinstance(maps, str) else maps) + [lane.get("current_map") or ""]:
            if re.fullmatch(r"T\d+", str(t)):
                tools.setdefault(int(str(t)[1:]), color)
                if lane.get("weight"):
                    grams.setdefault(int(str(t)[1:]), round(lane["weight"]))
        if lane_name == current:
            loaded = color
    return {"tools": tools, "loaded": loaded, "grams": grams} if tools or loaded else None


def printer_info(settings, toolhead, bed_size=""):
    """Build plate and kinematics from Klipper's config, in machine coordinates (mm)."""
    pr = settings.get("printer", {})
    kin = pr.get("kinematics", "cartesian")
    amin = toolhead.get("axis_minimum") or [0, 0, 0]
    amax = toolhead.get("axis_maximum") or [250, 250, 250]
    if bed_size:
        dims = [float(v) for v in bed_size.lower().split("x")]
        return {"kinematics": kin, "shape": "rect", "min": [0.0, 0.0], "max": dims[:2],
                "height": dims[2] if len(dims) > 2 else amax[2]}
    if "delta" in kin:
        mesh = settings.get("bed_mesh", {})
        r = pr.get("print_radius") or mesh.get("mesh_radius") or pr.get("delta_radius") or amax[0]
        return {"kinematics": kin, "shape": "circle", "radius": r, "height": amax[2]}
    lo = [max(amin[0], 0.0), max(amin[1], 0.0)]
    hi = [amax[0], amax[1]]
    mesh = settings.get("bed_mesh", {})
    if "mesh_min" in mesh and "mesh_max" in mesh:
        # travel limits often include parking/purge overshoot; probe area plus the same margin
        # on the far side is closer to the real plate
        for i in (0, 1):
            hi[i] = min(hi[i], mesh["mesh_max"][i] + mesh["mesh_min"][i] - lo[i])
    return {"kinematics": kin, "shape": "rect", "min": lo, "max": hi, "height": amax[2]}


def model_path(model_id):
    return CACHE / f"{model_id}.mlnk"


def packed(path):
    size = os.path.getsize(f"{path}.gz")
    return {"model_size": size, "parts": -(-size // PART)}


def write_cached(tmp, path):
    with open(tmp, "rb") as src, gzip.open(f"{path}.gz.tmp", "wb", compresslevel=6) as dst:
        shutil.copyfileobj(src, dst)
    os.replace(f"{path}.gz.tmp", f"{path}.gz")
    os.replace(tmp, path)  # last: the .mlnk existing means the cache entry is complete
    prune(path.parent, CACHE_KEEP)


def prune(cache_dir, keep):
    models = sorted(cache_dir.glob("*.mlnk"), key=lambda p: p.stat().st_mtime, reverse=True)
    for old in models[keep:]:
        old.unlink(missing_ok=True)
        Path(f"{old}.gz").unlink(missing_ok=True)


class Hub:
    def __init__(self, session=None):
        self.session = session
        self.status = {}
        self.connected = False
        self.klippy = "unknown"
        self.model = None  # {"id", "filename", "ready", "error"}
        self.spool = None  # {"id", "name", "color"} of the spool Spoolman says is loaded
        self.clients = set()
        self.printer = None  # printer_info()
        self._task = None
        self._task_fn = None  # file the running model task is for
        self._state = None
        self._pending = {}  # JSON-RPC id -> future
        self._next_id = 0

    def snapshot(self):
        return {"connected": self.connected, "klippy": self.klippy, "printer": self.printer,
                "status": self.status, "model": self.model, "spool": self.spool,
                "lanes": lane_colors(self.status)}

    async def rpc(self, ws, method, params=None):
        self._next_id += 1
        rid = self._next_id
        fut = asyncio.get_running_loop().create_future()
        self._pending[rid] = fut
        await ws.send_json({"jsonrpc": "2.0", "method": method, "params": params or {}, "id": rid})
        try:
            data = await asyncio.wait_for(fut, 15)
        finally:
            self._pending.pop(rid, None)
        if "error" in data:
            raise RuntimeError(data["error"].get("message", "rpc error"))
        return data["result"]

    def drop_pending(self):
        for fut in self._pending.values():
            fut.cancel()
        self._pending.clear()

    async def setup(self, ws):
        """Discover the printer, then subscribe. Runs on connect and on every klippy restart."""
        try:
            names = (await self.rpc(ws, "printer.objects.list"))["objects"]
            st = (await self.rpc(ws, "printer.objects.query", {"objects": {
                "configfile": ["settings"], "toolhead": ["axis_minimum", "axis_maximum"]}}))["status"]
            self.printer = printer_info(st["configfile"]["settings"], st["toolhead"], BED_SIZE)
            sub = await self.rpc(ws, "printer.objects.subscribe",
                                 {"objects": subscription_objects(names)})
            self.klippy = "ready"
            self.status = sub["status"]
            self.on_status()
            await self.load_spool(ws)
        except RuntimeError as e:  # Klipper not ready yet; notify_klippy_ready runs setup again
            log.info("klippy not ready: %s", e)
            self.klippy = "not ready"
        except (asyncio.TimeoutError, asyncio.CancelledError, ConnectionResetError):
            return
        await self.broadcast()

    async def load_spool(self, ws, spool_id=None, announce=False):
        """The loaded spool's colour from Spoolman via Moonraker; slicer colours are often a default grey."""
        spool = None
        try:
            if spool_id is None:
                spool_id = (await self.rpc(ws, "server.spoolman.get_spool_id"))["spool_id"]
            if spool_id:
                r = await self.rpc(ws, "server.spoolman.proxy", {
                    "request_method": "GET", "path": f"/v1/spool/{int(spool_id)}", "use_v2_response": True})
                spool = spool_info(r.get("response"))
        except (RuntimeError, asyncio.TimeoutError, KeyError, TypeError, ValueError, AttributeError):
            pass  # no Spoolman, or it is down: the viewer keeps the slicer's colours
        self.spool = spool
        if announce:
            await self.broadcast()

    async def broadcast(self):
        msg = json.dumps(self.snapshot())

        async def send(ws):
            try:
                await asyncio.wait_for(ws.send_str(msg), SEND_TIMEOUT)
            except (asyncio.TimeoutError, ConnectionResetError, RuntimeError):
                # one stuck viewer must not hold up the Moonraker reader or the other viewers
                self.clients.discard(ws)
                asyncio.create_task(ws.close())

        await asyncio.gather(*(send(ws) for ws in list(self.clients)))

    async def handle(self, data, ws):
        method = data.get("method")
        fut = self._pending.get(data.get("id"))
        if fut:
            if not fut.done():
                fut.set_result(data)
            return
        if method == "notify_status_update":
            merge(self.status, data["params"][0])
            self.on_status()
        elif method == "notify_klippy_ready":
            asyncio.create_task(self.setup(ws))
            return
        elif method == "notify_active_spool_set":
            # in a task: the RPC replies arrive through this same reader loop
            asyncio.create_task(self.load_spool(ws, (data.get("params") or [{}])[0].get("spool_id") or 0, True))
            return
        elif method in ("notify_klippy_shutdown", "notify_klippy_disconnected"):
            self.klippy = method.removeprefix("notify_klippy_")
        else:
            return
        await self.broadcast()

    def on_status(self):
        ps = self.status.get("print_stats", {})
        fn, state = ps.get("filename"), ps.get("state")
        started = state == "printing" and self._state != "printing"  # re-check: same name, new upload
        self._state = state
        if fn and (started or not self.model or self.model["filename"] != fn):
            if self._task and not self._task.done():
                if self._task_fn == fn:
                    return  # already checking or building this file; a pause/resume must not restart it
                self._task.cancel()
            self._task_fn = fn
            self._task = asyncio.create_task(self.ensure_model(fn))

    async def ensure_model(self, filename):
        s = self.session
        try:
            async with s.get(f"{MOONRAKER}/server/files/metadata",
                             params={"filename": filename}) as r:
                r.raise_for_status()
                meta = (await r.json())["result"]
            key = hashlib.sha1(f"{gcode.VERSION}.{gcode.PARSER}|{filename}|{meta.get('modified')}|{meta.get('size')}"
                               .encode()).hexdigest()[:16]
            path = model_path(key)
            if self.model and self.model["id"] == key and self.model["ready"]:
                return
            ready = path.exists()
            m = {"id": key, "filename": filename, "ready": ready, "error": None,
                 "estimated_time": meta.get("estimated_time"),  # slicer estimate, seconds
                 "colors": meta.get("filament_colors") or [],  # slicer filament colours, "#rrggbb" per tool
                 # progress for the viewer's loading card: downloading -> parsing -> ready
                 "stage": None if ready else "downloading", "bytes": 0, "size": meta.get("size"),
                 **(packed(path) if ready else {})}
            self.model = m
            await self.broadcast()
            if m["ready"]:
                return
            CACHE.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".tmp")
            # A separate process reads the file while it downloads: parsing a big one here would freeze
            # the live status for many seconds, and nothing has to wait for the download to finish.
            parser = await asyncio.create_subprocess_exec(
                sys.executable, str(HERE / "gcode.py"), "-", str(tmp),
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            try:
                log.info("downloading %s", filename)
                last = 0.0

                async def on_progress(n):
                    nonlocal last
                    m["bytes"] = n
                    now = asyncio.get_running_loop().time()
                    if now - last >= 0.5:  # twice a second is plenty for a progress bar
                        last = now
                        await self.broadcast()

                await download(s, filename, parser.stdin, on_progress)
                log.info("parsing %s", filename)
                m["stage"] = "parsing"
                await self.broadcast()
                out, err = await parser.communicate()
                if parser.returncode:
                    raise RuntimeError(err.decode(errors="replace").strip().rpartition("\n")[2])
                await asyncio.to_thread(write_cached, tmp, path)
                m.update(ready=True, stage=None, **packed(path))
                log.info("model %s ready: %s", key, out.decode().strip())
            finally:
                if parser.returncode is None:
                    parser.kill()
                tmp.unlink(missing_ok=True)
        except asyncio.CancelledError:
            raise
        except Exception as e:  # keep serving state even when the model can't be built
            log.exception("model for %s failed", filename)
            self.model = {"id": None, "filename": filename, "ready": False, "error": str(e)}
        await self.broadcast()


HEX = re.compile(r"#?([0-9a-fA-F]{6})")


def spool_info(spool):
    """{"id", "name", "color"} from a Spoolman spool, or None when it has no usable colour."""
    f = (spool or {}).get("filament") or {}
    hexes = (f.get("multi_color_hexes") or f.get("color_hex") or "").split(",")
    m = HEX.fullmatch(hexes[0].strip())
    return {"id": spool.get("id"), "name": f.get("name"), "color": "#" + m.group(1).lower()} if m else None


async def download(session, filename, out, on_progress=None):
    loop = asyncio.get_running_loop()
    async with session.get(f"{MOONRAKER}/server/files/gcodes/{quote(filename)}") as r:
        r.raise_for_status()
        t0, n = loop.time(), 0
        async for chunk in r.content.iter_chunked(64 * 1024):
            out.write(chunk)
            await out.drain()
            n += len(chunk)
            if on_progress:
                await on_progress(n)
            ahead = n / DOWNLOAD_RATE - (loop.time() - t0)
            if ahead > 0:
                await asyncio.sleep(ahead)


async def moonraker_loop(hub):
    url = MOONRAKER.replace("http", "ws", 1) + "/websocket"
    delay = 1
    while True:
        try:
            async with hub.session.ws_connect(url, heartbeat=30) as ws:
                log.info("connected to %s", url)
                hub.connected, delay = True, 1
                setup = asyncio.create_task(hub.setup(ws))
                try:
                    async for msg in ws:
                        if msg.type == aiohttp.WSMsgType.TEXT:
                            await hub.handle(json.loads(msg.data), ws)
                finally:
                    setup.cancel()
                    hub.drop_pending()
        except (aiohttp.ClientError, OSError, asyncio.TimeoutError) as e:
            log.warning("moonraker: %s", e)
        hub.connected = False
        await hub.broadcast()
        await asyncio.sleep(delay)
        delay = min(delay * 2, 30)


async def index(request):
    qs = request.query_string  # keep ?embed=1, ?lang=…
    raise web.HTTPFound("/web/index.html" + ("?" + qs if qs else ""))


async def state(request):
    return web.json_response(request.app["hub"].snapshot())


async def model_file(request):
    model_id = request.match_info["id"]
    path = model_path(model_id)
    if not MODEL_ID.match(model_id) or not path.exists():
        raise web.HTTPNotFound()
    return web.FileResponse(path, headers=FOREVER)


async def model_part(request):
    model_id, n = request.match_info["id"], int(request.match_info["n"])
    path = Path(f"{model_path(model_id)}.gz")
    if not MODEL_ID.match(model_id) or not path.exists():
        raise web.HTTPNotFound()

    def read():
        with open(path, "rb") as f:
            f.seek(n * PART)
            return f.read(PART)
    data = await asyncio.to_thread(read)
    if not data:
        raise web.HTTPNotFound()
    return web.Response(body=data, headers=FOREVER)


async def live(request):
    hub = request.app["hub"]
    ws = web.WebSocketResponse(heartbeat=30)
    await ws.prepare(request)
    hub.clients.add(ws)
    try:
        await ws.send_str(json.dumps(hub.snapshot()))
        async for _ in ws:  # viewer never sends anything; just wait for close
            pass
    finally:
        hub.clients.discard(ws)
    return ws


async def webcam(request):
    cam = request.app["camera"]
    if not camera.BROWSER:
        raise web.HTTPNotImplemented(text="No browser in this image: set CAMERA=1 in .env and rebuild it")
    try:
        jpeg = await cam.frame()
        if request.query.get("action") != "stream":
            return web.Response(body=jpeg, content_type="image/jpeg", headers={"Cache-Control": "no-store"})
    except Exception as e:
        raise web.HTTPServiceUnavailable(text=f"Camera: {e!r}")
    r = web.StreamResponse(headers={"Content-Type": "multipart/x-mixed-replace; boundary=frame",
                                    "Cache-Control": "no-store"})
    await r.prepare(request)
    try:
        while True:
            await r.write(b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: %d\r\n\r\n%s\r\n" % (len(jpeg), jpeg))
            jpeg = await cam.frame()
    except Exception as e:  # viewer left, or the browser died: apps connect again
        log.debug("camera stream ended: %r", e)
    return r


async def lifecycle(app):
    session = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=None, sock_connect=10),
                                    headers={"X-Api-Key": API_KEY} if API_KEY else None)
    app["hub"].session = session
    task = asyncio.create_task(moonraker_loop(app["hub"]))
    yield
    task.cancel()
    if app["camera"].task:
        app["camera"].task.cancel()
    await session.close()


async def revalidate_static(request, response):
    # Browsers otherwise cache /web heuristically and keep serving the old viewer after an update.
    if request.path.startswith("/web/"):
        response.headers.setdefault("Cache-Control", "no-cache")


def make_app():
    app = web.Application()
    app.on_response_prepare.append(revalidate_static)
    app["hub"] = Hub()
    app["camera"] = camera.Camera(f"http://127.0.0.1:{PORT}/web/index.html?embed&cam")
    app.cleanup_ctx.append(lifecycle)
    app.router.add_get("/", index)
    app.router.add_get("/api/state", state)
    app.router.add_get("/api/model/{id}.mlnk", model_file)
    app.router.add_get(r"/api/model/{id}/{n:\d{1,4}}", model_part)
    app.router.add_get("/live", live)
    app.router.add_get("/webcam/", webcam)
    app.router.add_static("/web", HERE / "web")
    return app


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    web.run_app(make_app(), port=PORT, print=lambda *_: log.info("serving on :%d", PORT))
