<p align="center">
  <img src="web/icon-512.png" width="96" height="96" alt="MoonLink icon">
</p>

<h1 align="center">MoonLink</h1>

<p align="center">
  <b>Is your Printer on Klipper? MoonLink visualizes your print live in 3D. Via Mainsail (or not). No camera needed.</b>
</p>

<p align="center">
  <img src="docs/moonlink-live.gif" width="880" alt="MoonLink following a live print: the model grows layer by layer, with temperatures and the time left">
</p>

My printer's camera died, I missed seeing the print, and a G-code viewer was too
boring. So I built this. MoonLink shows the job that is printing right now as a 3D
model that grows layer by layer, with temperatures and the time left.

- **Read-only.** It never sends G-code or touches the print.
- **Fits your printer.** Bed, frame and heaters come from your Klipper config.
- **Anywhere.** Phone, desktop, or inside Mainsail.
- **Your colours.** Filament colours from the slicer, multi-colour included, or by feature type.
- **Look inside.** Show a range of layers, hide supports or a filament, zoom to a detail.
- **Multi-colour prints.** The next filament change and, with [AFC](https://github.com/AFCProject/AFC-Klipper-Add-On), whether each spool has enough left.

<p align="center">
  <img src="docs/moonlink-anywhere.gif" width="880" alt="MoonLink on a phone and inside a Mainsail webcam panel">
</p>

## Setup

You need a computer that is always on and can reach your printer: the Raspberry Pi
that runs Klipper, a NAS or a home server. It needs [Docker](https://docs.docker.com/engine/install/).

**1. Find your printer's address.** It's the address you open Mainsail or Fluidd at,
for example `http://192.168.1.50`. To check it, open `http://192.168.1.50/server/info`
in a browser. If you see text starting with `{"result"`, the address is right. If not,
try it with `:7125` at the end (`http://192.168.1.50:7125`).

**2. Install MoonLink.** Pick one of the two ways:

<table>
<tr><th>A. Ready-made image (easiest)</th><th>B. Build it yourself</th></tr>
<tr><td>

No git needed, and it starts in seconds.

```bash
mkdir moonlink && cd moonlink
curl -fsSLO https://raw.githubusercontent.com/pytrck/moonlink/main/docker-compose.yml
curl -fsSL -o .env https://raw.githubusercontent.com/pytrck/moonlink/main/.env.example
```

</td><td>

For tinkering with the code. Building takes a few minutes on a Pi.

```bash
git clone https://github.com/pytrck/moonlink.git
cd moonlink
cp .env.example .env
```

</td></tr>
</table>

**3. Put your printer's address in the settings file.** Open it with `nano .env`, change this line,
then save with `Ctrl+O`, `Enter` and close with `Ctrl+X`:

```
MOONRAKER_URL=http://192.168.1.50
```

**4. Start it.**

| A. Ready-made image | B. Build it yourself |
|---|---|
| `docker compose up -d` | `docker compose up -d --build` |

**5. Open it.** Go to `http://<this-computer>:8765/` in your browser, for example
`http://192.168.1.20:8765/`. You should see your printer. When a print is running,
the model appears after about 20–30 s.

**On your phone:** open the same address and choose *Add to Home Screen*. It then opens like an app.

**Update to a new version** (in the `moonlink` folder):

| A. Ready-made image | B. Build it yourself |
|---|---|
| `docker compose pull && docker compose up -d` | `git pull && docker compose up -d --build` |

### Add it to Mainsail

1. In Mainsail, open **Settings → Webcams → Add webcam**.
2. Set **Service** to **HTML Iframe** first. The other fields change after that.
3. **Name:** `MoonLink`
4. **URL Stream:** `http://<this-computer>:8765/?embed=1` (the computer running MoonLink, not the printer)
5. Leave everything else as it is and save.

MoonLink now shows up next to your other webcams on the dashboard.

### Add it to Mobileraker

Mobileraker shows cameras but no web pages, so MoonLink can film itself and pose as a normal webcam.
This needs a browser inside the image (+565 MB), so you have to build the image yourself (B above):

1. Put `CAMERA=1` in `.env` and run `docker compose up -d --build`.
2. In Mobileraker, edit your printer and add a webcam with **Cam Mode** `Mjpeg Streamer`.
3. **Stream URL:** `http://<this-computer>:8765/webcam/?action=stream`
4. **Snapshot URL:** `http://<this-computer>:8765/webcam/?action=snapshot`

The browser only runs while somebody is watching. It draws on the processor: a small print gets about
2 pictures a second, a huge one less than one.

Fill in both URLs before you save the webcam for the first time. If Moonraker reports its version as `?`,
Mobileraker keeps the first version of a webcam as a broken copy that it cannot delete.

### If something doesn't work

- **Nothing shows, or "Offline":** run `docker compose logs` in the `moonlink` folder.
  A line with `connected to` means MoonLink reached the printer. If it's missing, check the address from step 1.
- **`401` or `403` in the logs:** your printer wants an API key. On the printer itself, run
  `curl http://localhost:7125/access/api_key`, put the key in `.env` as `MOONRAKER_API_KEY=…`, then run step 4 again.
- **Mainsail shows a copy of itself in the webcam:** the URL points at the printer instead of MoonLink.
- **The model sits off the plate:** set your bed size in `.env`, for example `BED_SIZE=256x256x256`.

## Good to know

- There is no login. Keep MoonLink on your LAN or a VPN, never on the open internet.
- Tested on an Elegoo Centauri Carbon 2 with OrcaSlicer. Other slicers (Prusa, Super, Bambu Studio, Cura) are covered by tests.

## License

MIT, see [LICENSE](LICENSE). Bundles three.js (MIT) and the Archivo font (SIL OFL 1.1).

<p align="center"><sub>Made with ❤️ and a little bit of Claude.</sub></p>
