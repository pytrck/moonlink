// UI strings. Language: ?lang=xx, else the browser's, else English.
const STR = {
  en: {
    connecting: "Connecting", printing: "Printing", paused: "Paused", complete: "Done",
    cancelled: "Cancelled", error: "Error", standby: "Idle", offline: "Offline",
    disconnected: "Disconnected", preview: "Preview", unknown: "Unknown state",
    live: "Live.", manual: "Manual.",
    printerDown: "Printer unreachable, reconnecting…",
    klippyWait: "Klipper is {state}, waiting for it to be ready.",
    noPrint: "No print.", preparing: "Preparing the 3D model…", modelError: "Model: {error}",
    serviceDown: "MoonLink service unreachable, retrying…",
    loadFailed: "load failed ({error})", notLoaded: "Not loaded: {error}",
    hm: "{h} h {m} min", m: "{m} min", left: "{time} left",
    nozzle: "Nozzle", layer: "Layer", bed: "Bed", chamber: "Chamber",
    colorsLayers: "Colors: layers", colorsType: "Colors: type",
    colorsTitle: "Switch colors: layer stripes / feature type", legend: "Feature types",
    followOn: "Following the print live", followOff: "Back to the live print",
    followAria: "Live: follow the print", play: "Play the print", pause: "Pause playback",
    speed: "Playback speed (1× = whole print in 10 min)", scrub: "Preview layer",
    device: "3D print preview",
  },
  cs: {
    connecting: "Připojuji", printing: "Tiskne", paused: "Pozastaveno", complete: "Hotovo",
    cancelled: "Zrušeno", error: "Chyba", standby: "Nečinná", offline: "Offline",
    disconnected: "Odpojeno", preview: "Náhled", unknown: "Neznámý stav",
    live: "Živě.", manual: "Ručně.",
    printerDown: "Tiskárna nedostupná, služba se znovu připojuje…",
    klippyWait: "Klipper je ve stavu {state}, čekám, až bude ready.",
    noPrint: "Žádný tisk.", preparing: "Připravuji 3D model…", modelError: "Model: {error}",
    serviceDown: "Služba MoonLink nedostupná, zkouším znovu…",
    loadFailed: "načtení selhalo ({error})", notLoaded: "Nenačteno: {error}",
    hm: "{h} h {m} min", m: "{m} min", left: "zbývá {time}",
    nozzle: "Tryska", layer: "Vrstva", bed: "Bed", chamber: "Komora",
    colorsLayers: "Barvy: vrstvy", colorsType: "Barvy: typ",
    colorsTitle: "Přepnout barvy: vrstvy / typ extruze", legend: "Typy extruze",
    followOn: "Sleduji tisk živě", followOff: "Zpět na živý tisk",
    followAria: "Živě: sledovat tisk", play: "Přehrát tisk", pause: "Pozastavit přehrávání",
    speed: "Rychlost přehrávání (1× = celý tisk za 10 min)", scrub: "Vrstva náhledu",
    device: "3D náhled tisku",
  },
};

const wanted = new URLSearchParams(location.search).get("lang") || navigator.language || "en";
export const lang = STR[wanted.slice(0, 2).toLowerCase()] ? wanted.slice(0, 2).toLowerCase() : "en";

export function t(key, vars = {}) {
  const s = STR[lang][key] ?? STR.en[key] ?? key;
  return s.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? "");
}

export function translateDom(root = document) {
  document.documentElement.lang = lang;
  for (const el of root.querySelectorAll("[data-i18n]")) el.textContent = t(el.dataset.i18n);
  for (const el of root.querySelectorAll("[data-i18n-aria]")) el.setAttribute("aria-label", t(el.dataset.i18nAria));
  for (const el of root.querySelectorAll("[data-i18n-title]")) el.title = t(el.dataset.i18nTitle);
}
