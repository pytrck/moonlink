"""The viewer as an MJPEG webcam, for apps that show cameras but no web pages (Mobileraker).

A headless Chromium opens the viewer and is photographed for as long as somebody asks for pictures.
"""
import asyncio
import base64
import contextlib
import logging
import os
import shutil
import signal
import tempfile
from pathlib import Path

import aiohttp

BROWSER = shutil.which("chromium-headless-shell")  # only in images built with CAMERA=1
WIDTH, HEIGHT, DPR = 480, 360, 2  # few CSS pixels: the text stays readable in a phone-sized panel
FPS = 4  # at most; drawn on the processor, so a big model gets fewer, see REST
REST = 2  # idle for this many times as long as a picture took
IDLE = 60  # seconds without a request until the browser is closed
LOAD = 5  # seconds the first picture may wait for the model; Mobileraker gives up after 10

log = logging.getLogger("moonlink")


class Camera:
    def __init__(self, url):
        self.url = url
        self.task = None
        self.asked = asyncio.Event()

    async def frame(self):
        """The next picture (JPEG bytes)."""
        if self.task is None or self.task.done():
            self.next = asyncio.get_running_loop().create_future()
            self.task = asyncio.create_task(self.run())
        self.asked.set()
        return await asyncio.wait_for(asyncio.shield(self.next), 20)

    async def run(self):
        try:
            with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as profile:
                await self.film(Path(profile))
        except Exception as e:
            log.warning("camera: %r", e)
            self.next.set_exception(e)
            self.next.exception()  # nobody may be waiting any more

    async def film(self, profile):
        browser = await asyncio.create_subprocess_exec(
            "nice", BROWSER, "--remote-debugging-port=0", f"--user-data-dir={profile}",
            "--no-sandbox",  # containers don't allow Chromium's own; it only ever opens this service
            "--disable-dev-shm-usage", "--no-proxy-server", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
            f"--window-size={WIDTH},{HEIGHT}", f"--force-device-scale-factor={DPR}", "about:blank",
            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL, start_new_session=True)
        try:
            address = profile / "DevToolsActivePort"  # written once it listens: port, path
            async with asyncio.timeout(15):
                while not address.exists() or len(where := address.read_text().split()) < 2:
                    if browser.returncode is not None:
                        raise RuntimeError(f"browser exited with {browser.returncode}")
                    await asyncio.sleep(0.05)
            async with aiohttp.ClientSession() as s, s.ws_connect(
                    f"ws://127.0.0.1:{where[0]}{where[1]}", max_msg_size=0) as ws:
                await self.photograph(ws)
        finally:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(browser.pid, signal.SIGKILL)  # the command is a script, the browser itself its child
            await browser.wait()

    async def photograph(self, ws):
        sent = 0

        async def call(method, **params):
            nonlocal sent
            sent += 1
            await ws.send_json({"id": sent, "method": method, "params": params, **page})
            async with asyncio.timeout(15):
                while (msg := await ws.receive_json()).get("id") != sent:
                    pass  # events
            if "error" in msg:
                raise RuntimeError(f"{method}: {msg['error']}")
            return msg["result"]

        page = {}
        target = (await call("Target.createTarget", url=self.url))["targetId"]
        page = {"sessionId": (await call("Target.attachToTarget", targetId=target, flatten=True))["sessionId"]}
        loop = asyncio.get_running_loop()

        async def draw():
            r = await call("Runtime.evaluate", expression="window.moonlinkFrame?.()", returnByValue=True)
            return r["result"].get("value")

        deadline = loop.time() + LOAD
        while True:
            try:
                await asyncio.wait_for(self.asked.wait(), IDLE)
            except TimeoutError:
                self.task = None  # before the browser is gone: the next request starts a new one
                return
            self.asked.clear()
            t0 = loop.time()
            while not await draw() and loop.time() < deadline:
                await asyncio.sleep(0.1)
            shot = await call("Page.captureScreenshot", format="jpeg", quality=80, optimizeForSpeed=True)
            done, self.next = self.next, loop.create_future()
            done.set_result(base64.b64decode(shot["data"]))
            took = loop.time() - t0
            await asyncio.sleep(max(1 / FPS - took, min(REST * took, 2)))  # apps give up after some seconds without a picture
