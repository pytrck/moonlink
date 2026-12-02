# MoonLink

Live 3D preview of what your Klipper printer is printing, without a camera.
MoonLink reads the running job from Moonraker and grows the model layer by layer
inside a 3D printer frame that is sized from your own Klipper config. It shows
nozzle, bed and chamber temperatures and the time left. You can look at it on a
phone, on a desktop, or inside Mainsail's dashboard.

- **Read-only.** MoonLink never sends G-code, never starts, pauses or cancels anything, and never writes printer config.
- **Gentle on the printer.** Each G-code file is downloaded once per print, at most 2 MB/s, then parsed on the MoonLink host. Browsers get a compact pre-parsed model (about 7 MB gzip for a 44 MB file), not the raw G-code.
- **Fits most printers.** Bed size, round delta beds, extra extruders, heated bed and chamber sensors are auto-detected from Klipper.
- **Works with most slicers.** OrcaSlicer, PrusaSlicer, SuperSlicer, Bambu Studio and Cura (layer markers and feature types).

Features: live follow, manual layer scrubbing, playback (1–20×), colours by layer
or by feature type with a legend, an embed mode for dashboards, an installable PWA,
and English and Czech UI.

## Quick start (Docker)

Run MoonLink on any always-on machine that can reach your printer: the Raspberry Pi running Klipper, a NAS, a home server, or the same box as Spoolman.

```bash
git clone https://github.com/pytrck/moonlink.git && cd moonlink
cp .env.example .env        # set MOONRAKER_URL
docker compose up -d --build
```

Open `http://<host>:8765/`. When a print is running, the model appears after the
first download and parse, which takes about 20–30 s for a large file.

### Configuration (`.env`)

| Variable | Default | |
|---|---|---|
| `MOONRAKER_URL` | – (required) | Moonraker base URL, e.g. `http://printer.local` (through Mainsail/Fluidd) or `http://printer.local:7125` |
| `MOONRAKER_API_KEY` | empty | Only when Moonraker requires auth. Sent as `X-Api-Key`. |
| `BED_SIZE` | auto | `WxD` or `WxDxH` in mm, if auto-detection guesses wrong |
| `PORT` | `8765` | Host port |
| `CACHE_KEEP` | `20` | Cached print models kept on disk (~25 MB each) |

### Without Docker

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
MOONRAKER_URL=http://printer.local .venv/bin/python server.py
```

## In Mainsail's dashboard

Mainsail has no plugin panels. Spoolman has its own panel only because it is
built into Mainsail. What Mainsail *does* support is a webcam of type
**HTML Iframe**, which can show any web page:

Mainsail → Settings → Webcams → **Add webcam**. Set **Service** first, because
it changes which fields the dialog shows:

| Field | Value |
|---|---|
| Service | **HTML Iframe**, not MJPEG-Streamer |
| Name | `MoonLink` |
| URL Stream | `http://<moonlink-host>:8765/?embed=1` |
| URL Snapshot | not used, leave it as it is |
| Aspect ratio | 4:3 or 1:1, if the dialog offers it |
| Rotate / Flip / FPS / Crosshair | leave at the defaults |

`<moonlink-host>` is the machine that runs the MoonLink container, which is not
necessarily the printer. Write the address once, with `http://` at the start and
no slash before the port:

- ✅ `http://192.168.1.20:8765/?embed=1` (or `http://homeserver.local:8765/?embed=1`)
- ❌ `http://http//192.168.1.20/:8765/?embed=1`: doubled `http`, and `/` before `:8765`
- ❌ the printer's address, when MoonLink runs on another machine

To test the URL, open it in a normal browser tab first. If it works there, it
works in Mainsail. The URL must also be reachable from every device that opens
Mainsail (phone, laptop), not only from the printer. If Mainsail is served over
`https://`, the browser blocks an `http://` iframe.

This adds a webcam entry and does not replace your real camera. With more than one webcam, Mainsail's panel can
show them all side by side or switch between them. `?embed=1` shows only the
printer window with a small status pill.

## How it works

```
Klipper/Moonraker --WS subscribe + HTTP (read-only)--> MoonLink (Python, aiohttp)
                                                        - discovers bed/kinematics/heaters
                                                        - downloads + parses the G-code once
                                                        - caches a binary model (MLNK)
                                     browser / PWA  <-- static viewer (three.js) + /live WS
```

- **Where the printer is in the file.** The browser reveals the model up to `virtual_sdcard.file_position`, so it moves smoothly even within a layer. Klipper reads a few seconds ahead of the nozzle, so the view leads the nozzle slightly.
- **Layers.** Taken from `SET_PRINT_STATS_INFO CURRENT_LAYER` when the slicer emits it, otherwise from `;LAYER_CHANGE` (Prusa/Orca/Bambu/Super) or `;LAYER:n` (Cura).
- **Bed.** Klipper `toolhead.axis_minimum/maximum`, narrowed by the `bed_mesh` probe area. Delta printers get a round plate from `print_radius`.
- **Moves.** `G0`–`G3` (arcs with I/J), absolute and relative positioning and extrusion, `G92`, retractions.

## Security

MoonLink has no login. Anyone who can reach its port sees your printer's state
and the models of your prints. Keep it on your LAN or a VPN such as Tailscale,
and do not port-forward it to the internet.

## Troubleshooting

- **"Klipper … waiting"** means Klipper is not `ready`. MoonLink resubscribes on its own.
- **401 / 403 in the logs** means Moonraker wants auth. Set `MOONRAKER_API_KEY`.
- **Model sits off the plate.** Set `BED_SIZE`.
- **No layer numbers.** Your slicer emits no layer markers. Enable "label objects" or the layer-change G-code in the slicer.

## Development

```bash
.venv/bin/python -m unittest -v test_gcode test_server
```

Add `testdata/cc2_sample.gcode` (not committed) to also run the real-file test.
To open a model offline without a printer, use `?src=<file.mlnk>`. Force the UI language with `?lang=en` or `?lang=cs`.

## Limitations

- G2/G3 arcs given with `R` instead of `I/J` are drawn as straight lines.
- Lines are 1 px, not extruded tubes. Very dense prints look solid rather than shaded.
- Tested on an Elegoo Centauri Carbon 2 with OrcaSlicer. Other printers and slicers are covered by unit tests only so far.
- Fluidd has not been tested.

## License

MIT, see [LICENSE](LICENSE). three.js (MIT) is vendored in `web/vendor`.
