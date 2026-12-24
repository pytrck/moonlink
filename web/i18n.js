// UI strings (English only).
const STR = {
  en: {
    connecting: "Connecting", printing: "Printing", paused: "Paused", complete: "Done",
    cancelled: "Cancelled", error: "Error", standby: "Idle", offline: "Offline",
    disconnected: "Disconnected", preview: "Preview", unknown: "Unknown state",
    live: "Live", manual: "Manual", liveBtn: "Live", ends: "Ends", layerN: "Layer {n}", filamentN: "Filament {n}",
    printerDown: "Printer unreachable, reconnecting…",
    klippyWait: "Klipper is {state}, waiting for it to be ready.",
    noPrint: "No print.", preparing: "Preparing the 3D model…", modelError: "Model: {error}",
    prepTitle: "Preparing the 3D model", prepDownload: "Downloading the G-code · {done} of {total} MB",
    prepDownloadNoSize: "Downloading the G-code · {done} MB", prepParse: "Building the toolpath…",
    prepLoad: "Loading into the viewer · {done} of {total} MB", prepWait: "Waiting for MoonLink…",
    serviceDown: "MoonLink service unreachable, retrying…",
    loadFailed: "load failed ({error})", notLoaded: "Not loaded: {error}",
    hm: "{h} h {m} min", m: "{m} min", left: "{time} left",
    nozzle: "Nozzle", layer: "Layer", bed: "Bed", chamber: "Chamber",
    colorsLayers: "Colors: filament", colorsType: "Colors: type",
    colorsTitle: "Switch colors: filament / feature type", legend: "Legend", legendHint: "Click to hide or show.",
    fitPrint: "View: print", fitPrinter: "View: printer", fitTitle: "Frame the print or the whole printer",
    next: "Next filament", soon: "under 1 min", about: "~{time}", changesLeft: "{n} changes left",
    need: "needs {need} g", needHave: "needs {need} g · {have} g left", needTitle: "Still needs about {need} g, {have} g left on the spool.",
    scrubFrom: "Hide layers below",
    followOn: "Following the print live", followOff: "Back to the live print",
    followAria: "Live: follow the print", play: "Play the print", pause: "Pause playback",
    speed: "Playback speed (1× = whole print in 10 min)", scrub: "Preview layer",
    device: "3D print preview",
  },
};


export function t(key, vars = {}) {
  const s = STR.en[key] ?? key;
  return s.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? "");
}

export function translateDom(root = document) {
  for (const el of root.querySelectorAll("[data-i18n]")) el.textContent = t(el.dataset.i18n);
  for (const el of root.querySelectorAll("[data-i18n-aria]")) el.setAttribute("aria-label", t(el.dataset.i18nAria));
  for (const el of root.querySelectorAll("[data-i18n-title]")) el.title = t(el.dataset.i18nTitle);
}
