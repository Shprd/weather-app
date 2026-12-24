const MAX_SAVED = 3;
const FALLBACK_LOC = { id: "gps", name: "My Location (Waterloo)", lat: 43.4608, lon: -80.3786 };
const cachedGps = JSON.parse(localStorage.getItem("lastKnownGps"));
const ECCC_BBOX_DEG = 1.5;
const ECCC_MAX_STATION_KM = 150;
const AUTO_REFRESH_MS = 10 * 60 * 1000;

let savedLocations = JSON.parse(localStorage.getItem("savedWeatherLocs")) || [];
let gpsLocation = cachedGps || { ...FALLBACK_LOC };
let activeLocation = gpsLocation;
let lastFetchTime = 0;

let map;
let radarFrames = [];
let currentFrameIdx = 0;
let isPlaying = false;
let radarTimer = null;
let radarLoadToken = 0;

let radarDirty = true;
let weatherLoadToken = 0;
let selectedHourIndex = null;
let renderedHourlyItems = [];
let selectedPeriodKey = null;
let renderedPeriodMap = new Map();

const STATION_CACHE_KEY = "ecccStationIdCache";
let stationIdCache = {};
try {
  stationIdCache = JSON.parse(localStorage.getItem(STATION_CACHE_KEY)) || {};
} catch (_) {
  stationIdCache = {};
}

function saveStationIdCache(key, id) {
  if (!id) return;
  stationIdCache[key] = id;
  try {
    localStorage.setItem(STATION_CACHE_KEY, JSON.stringify(stationIdCache));
  } catch (_) {}
}


const WMO_CODES = {
  0: "Clear sky", 1: "Mainly clear", 2: "Partly cloudy", 3: "Overcast",
  45: "Fog", 48: "Depositing rime fog",
  51: "Light drizzle", 53: "Moderate drizzle", 55: "Dense drizzle",
  61: "Slight rain", 63: "Moderate rain", 65: "Heavy rain",
  71: "Slight snow", 73: "Moderate snow", 75: "Heavy snow",
  80: "Rain showers", 81: "Moderate showers", 82: "Violent showers",
  85: "Snow showers", 86: "Heavy snow showers",
  95: "Thunderstorm", 96: "Thunderstorm w/ hail"
};

const COMPASS_POINTS = [
  "N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
  "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"
];

function degToCompass(deg) {
  if (typeof deg !== "number" || !Number.isFinite(deg)) return "";
  const idx = Math.round((((deg % 360) + 360) % 360) / 22.5) % 16;
  return COMPASS_POINTS[idx];
}

function getGustIconSvg() {
  return `<svg class="gust-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.7 7.7a2.5 2.5 0 1 1 1.8 4.3H2"/><path d="M9.6 4.6A2 2 0 1 1 11 8H2"/><path d="M12.6 19.4A2 2 0 1 0 14 16H2"/></svg>`;
}

function makeUrl(hostParts, path) {
  return `https://${hostParts.join(".")}/${path}`;
}

let appInitialized = false;
function initApp() {
  if (appInitialized) return;
  appInitialized = true;
  initMap();
  setupUIEvents();
  renderTabs();
  detectGPS();
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || !lastFetchTime) return;
  if (Date.now() - lastFetchTime <= AUTO_REFRESH_MS) return;

  if (activeLocation.id === "gps") {
    detectGPS({ forceRadar: true });
  } else {
    fetchWeather(activeLocation, { forceRadar: true });
  }
});

function initMap() {
  map = L.map("radarMap", { zoomControl: false }).setView([activeLocation.lat, activeLocation.lon], 7);

  // Full-detail OpenStreetMap (streets, neighborhoods, rivers, single set of labels)
  const osmHost = ["tile", "openstreetmap", "org"].join(".");
  L.tileLayer(`https://${osmHost}/{z}/{x}/{y}.png`, {
    attribution: "&copy; OpenStreetMap",
    maxZoom: 16
  }).addTo(map);
}

function detectGPS(options = {}) {
  // Show cached GPS (or fallback) immediately so the screen isn't blank while GPS locks
  selectLocation(gpsLocation, options);

  if (!navigator.geolocation) return;

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const movedKm = haversineKm(
        gpsLocation.lat,
        gpsLocation.lon,
        pos.coords.latitude,
        pos.coords.longitude
      );
      const hadFallbackLabel = gpsLocation.name !== "My Location";

      gpsLocation = {
        id: "gps",
        name: "My Location",
        lat: pos.coords.latitude,
        lon: pos.coords.longitude
      };
      localStorage.setItem("lastKnownGps", JSON.stringify(gpsLocation));

      if (activeLocation.id === "gps") {
        activeLocation = gpsLocation;
        if (movedKm > 1 || options.forceRadar) {
          selectLocation(gpsLocation, options);
          return;
        }
        if (hadFallbackLabel) {
          document.getElementById("cityName").textContent = gpsLocation.name;
        }
      }
      renderTabs();
    },
    () => {
      // Keep cached GPS or fallback silently if GPS times out
    },
    { enableHighAccuracy: false, timeout: 8000, maximumAge: 300000 }
  );
}

function selectLocation(loc, options = {}) {
  activeLocation = loc;
  radarDirty = true;
  renderTabs();
  map.setView([loc.lat, loc.lon], 7);
  fetchWeather(loc, options);
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function fetchNearestEcccStation(lat, lon) {
  const base = makeUrl(["api", "weather", "gc", "ca"], "collections/citypageweather-realtime/items");
  const cacheKey = `${lat.toFixed(2)},${lon.toFixed(2)}`;

  // 1. Fast path: direct single-station lookup from saved station ID
  const cachedId = stationIdCache[cacheKey];
  if (cachedId) {
    try {
      const directRes = await fetch(`${base}/${encodeURIComponent(cachedId)}?f=json`);
      if (directRes.ok) {
        const item = await directRes.json();
        if (item?.properties?.currentConditions) return item;
      }
    } catch (_) {
      delete stationIdCache[cacheKey];
    }
  }

  // 2. Tight-to-wide bbox fallback for new locations
  for (const [deg, limit] of [[0.25, 5], [0.6, 12], [ECCC_BBOX_DEG, 25]]) {
    const bbox = `${lon - deg},${lat - deg},${lon + deg},${lat + deg}`;
    const url = `${base}?f=json&bbox=${bbox}&limit=${limit}`;

    const res = await fetch(url);
    if (!res.ok) throw new Error(`ECCC HTTP ${res.status}`);
    const data = await res.json();
    const features = Array.isArray(data.features) ? data.features : [];

    let nearest = null;
    let minDist = Infinity;

    for (const feature of features) {
      const coords = feature.geometry?.coordinates;
      if (!Array.isArray(coords) || coords.length < 2 || !feature.properties?.currentConditions) continue;
      const [fLon, fLat] = coords;
      const dist = haversineKm(lat, lon, fLat, fLon);
      if (dist <= ECCC_MAX_STATION_KM && dist < minDist) {
        minDist = dist;
        nearest = feature;
      }
    }

    if (nearest) {
      if (nearest.id) saveStationIdCache(cacheKey, nearest.id);
      return nearest;
    }
  }

  return null;
}

function extractEcccPop(forecast, accum = null) {
  const explicitPop = readEcccNumber(forecast.abbreviatedForecast?.pop);
  if (explicitPop !== null) return explicitPop;

  const text = `${forecast.cloudPrecip?.en || ""} ${forecast.textSummary?.en || ""}`;
  const match = text.match(/(\d+)\s*percent/i);
  if (match) return parseInt(match[1], 10);

  if (accum) return 100;

  const summary = (forecast.abbreviatedForecast?.textSummary?.en || "").trim();
  const isUncertain = /\b(chance|risk|possible|isolated|scattered|few)\b/i.test(`${summary} ${text}`);
  const mentionsPrecip = /\b(rain|showers?|snow|flurries|drizzle|thunderstorms?|freezing rain|ice pellets|blizzard)\b/i.test(summary);

  if (mentionsPrecip && !isUncertain) {
    return 100;
  }

  return 0;
}

function formatAccumValue(val, unit) {
  if (val === null || val === undefined || !Number.isFinite(val)) return null;
  const rounded = Math.round(val * 10) / 10;
  if (rounded < 0.1) return null;
  const display = rounded < 2 ? rounded : Math.round(rounded);
  return `${display} ${unit}`;
}

function extractEcccAccumulation(forecast) {
  const accumNode = forecast.precipitation?.accumulation;
  const items = Array.isArray(accumNode) ? accumNode : accumNode ? [accumNode] : [];

  for (const item of items) {
    const rawVal = readEcccValue(item.amount ?? item.value ?? item);
    const unitRaw = (readEcccValue(item.units ?? item.unit) || "").toString().trim().toLowerCase();
    const unit = unitRaw === "cm" ? "cm" : unitRaw === "mm" ? "mm" : null;
    if (rawVal !== null && unit) {
      const str = String(rawVal).trim();
      const rangeMatch = str.match(/(\d+(?:\.\d+)?)\s*(?:to|-)\s*(\d+(?:\.\d+)?)/i);
      if (rangeMatch) return `${rangeMatch[1]}–${rangeMatch[2]} ${unit}`;
      const num = Number(str);
      if (Number.isFinite(num) && num >= 0.1) return formatAccumValue(num, unit);
    }
  }

  const text = forecast.textSummary?.en || "";
  const textMatch = text.match(
    /(?:amount|accumulation|rainfall|snowfall)[^.]*?(\d+(?:\.\d+)?)(?:\s*(?:to|-)\s*(\d+(?:\.\d+)?))?\s*(cm|mm)\b/i
  ) || text.match(/\b(\d+(?:\.\d+)?)\s*(?:to|-)\s*(\d+(?:\.\d+)?)\s*(cm|mm)\b/i);

  if (textMatch) {
    const [, minVal, maxVal, unitRaw] = textMatch;
    const unit = unitRaw.toLowerCase();
    return maxVal ? `${minVal}–${maxVal} ${unit}` : `${minVal} ${unit}`;
  }

  return null;
}

function abbreviateDayLabel(name) {
  if (!name) return "";
  if (/^(today|tonight)$/i.test(name)) return name;
  return name.slice(0, 3);
}

function readEcccValue(node) {
  if (node === null || node === undefined) return null;
  const val = node.value !== undefined ? node.value : node;
  if (val !== null && typeof val === "object" && "en" in val) {
    return val.en ?? null;
  }
  return val ?? null;
}

function readEcccNumber(node) {
  const raw = readEcccValue(node);
  if (raw === null || raw === undefined || raw === "") return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

function mapDescriptionToIcon(description) {
  const d = description || "";
  if (/thunder|storm/i.test(d)) return "storm";
  if (/snow|flurries|blizzard|ice|freezing|pellets/i.test(d)) return "snow";
  if (/rain|drizzle|shower/i.test(d)) return "rain";
  if (/fog|mist|haze|smoke/i.test(d)) return "fog";
  if (/overcast|cloudy/i.test(d)) return "clouds";
  if (/partly|mainly|mix|variable/i.test(d)) return "partly-cloudy";
  if (/clear|sun/i.test(d)) return "sun";
  return "partly-cloudy";
}

function mapEcccIconCode(code, description) {
  const n = code !== null && code !== undefined ? Number(code) : NaN;
  if (Number.isFinite(n)) {
    if ([0, 1].includes(n)) return "sun";
    if ([30, 31].includes(n)) return "moon";
    if ([2, 3, 4, 5, 22].includes(n)) return "partly-cloudy";
    if ([32, 33, 34, 35].includes(n)) return "partly-cloudy-night";
    if ([10, 20, 21].includes(n)) return "clouds";
    if ([6, 11, 12, 13, 14, 15, 28, 36].includes(n)) return "rain";
    if ([7, 8, 16, 17, 18, 25, 26, 27, 37, 38, 40].includes(n)) return "snow";
    if ([23, 24, 44, 45].includes(n)) return "fog";
    if ([9, 19, 39, 41, 42, 43, 46, 47].includes(n)) return "storm";
  }
  const fallback = mapDescriptionToIcon(description);
  const hour = new Date().getHours();
  const isNightNow = hour < 7 || hour >= 18;
  if (isNightNow && fallback === "sun") return "moon";
  if (isNightNow && fallback === "partly-cloudy") return "partly-cloudy-night";
  return fallback;
}

function mapWmoIconCode(code, isNight = false) {
  if ([0, 1].includes(code)) return isNight ? "moon" : "sun";
  if (code === 2) return isNight ? "partly-cloudy-night" : "partly-cloudy";
  if (code === 3) return "clouds";
  if ([45, 48].includes(code)) return "fog";
  if ([51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82].includes(code)) return "rain";
  if ([71, 73, 75, 77, 85, 86].includes(code)) return "snow";
  if ([95, 96, 99].includes(code)) return "storm";
  return isNight ? "partly-cloudy-night" : "partly-cloudy";
}

function getWeatherIconSvg(iconKey) {
  const icons = {
    sun: `<svg viewBox="0 0 48 48" fill="none"><circle cx="24" cy="24" r="9" fill="#fbbf24"/><g stroke="#fbbf24" stroke-width="2.5" stroke-linecap="round"><line x1="24" y1="5" x2="24" y2="10"/><line x1="24" y1="38" x2="24" y2="43"/><line x1="5" y1="24" x2="10" y2="24"/><line x1="38" y1="24" x2="43" y2="24"/><line x1="10.6" y1="10.6" x2="14.1" y2="14.1"/><line x1="33.9" y1="33.9" x2="37.4" y2="37.4"/><line x1="37.4" y1="10.6" x2="33.9" y2="14.1"/><line x1="14.1" y1="33.9" x2="10.6" y2="37.4"/></g></svg>`,
    moon: `<svg viewBox="0 0 48 48" fill="none"><path d="M31.5 29.5A12.5 12.5 0 0 1 18.5 11a12.5 12.5 0 1 0 16.5 16.5c-1.1.7-2.3 1.4-3.5 2Z" fill="#fde68a"/></svg>`,
    "partly-cloudy": `<svg viewBox="0 0 48 48" fill="none"><circle cx="30" cy="17" r="7" fill="#fbbf24"/><path d="M14 36h19a7 7 0 0 0 .8-13.9A9.5 9.5 0 0 0 15.2 20 8 8 0 0 0 14 36Z" fill="#e2e8f0"/></svg>`,
    "partly-cloudy-night": `<svg viewBox="0 0 48 48" fill="none"><path d="M32 22.5A7.5 7.5 0 0 1 24.5 11a7.5 7.5 0 1 0 9.8 9.8c-.7.5-1.5 1.1-2.3 1.7Z" fill="#fde68a"/><path d="M13 36h19a7 7 0 0 0 .8-13.9A9.5 9.5 0 0 0 14.2 20 8 8 0 0 0 13 36Z" fill="#cbd5e1"/></svg>`,
    clouds: `<svg viewBox="0 0 48 48" fill="none"><path d="M13 35h22a7.5 7.5 0 0 0 1-14.9A10 10 0 0 0 16.5 17 8.5 8.5 0 0 0 13 35Z" fill="#cbd5e1"/></svg>`,
    rain: `<svg viewBox="0 0 48 48" fill="none"><path d="M12 29h23a6.5 6.5 0 0 0 .8-12.9A9 9 0 0 0 18 14a7.5 7.5 0 0 0-6 15Z" fill="#94a3b8"/><g stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"><line x1="17" y1="34" x2="14" y2="41"/><line x1="24" y1="34" x2="21" y2="41"/><line x1="31" y1="34" x2="28" y2="41"/></g></svg>`,
    snow: `<svg viewBox="0 0 48 48" fill="none"><path d="M12 29h23a6.5 6.5 0 0 0 .8-12.9A9 9 0 0 0 18 14a7.5 7.5 0 0 0-6 15Z" fill="#94a3b8"/><g fill="#e2e8f0"><circle cx="17" cy="36" r="2.2"/><circle cx="24" cy="39" r="2.2"/><circle cx="31" cy="36" r="2.2"/></g></svg>`,
    fog: `<svg viewBox="0 0 48 48" fill="none"><path d="M12 27h23a6 6 0 0 0 .8-11.9A8.5 8.5 0 0 0 19 13a7 7 0 0 0-7 14Z" fill="#94a3b8"/><g stroke="#cbd5e1" stroke-width="2.5" stroke-linecap="round"><line x1="11" y1="33" x2="37" y2="33"/><line x1="14" y1="39" x2="34" y2="39"/></g></svg>`,
    storm: `<svg viewBox="0 0 48 48" fill="none"><path d="M12 28h23a6.5 6.5 0 0 0 .8-12.9A9 9 0 0 0 18 13a7.5 7.5 0 0 0-6 15Z" fill="#64748b"/><path d="M25 29l-5 8h5l-2 7 7-9h-5l3-6Z" fill="#fbbf24"/></svg>`
  };
  return icons[iconKey] || icons["partly-cloudy"];
}

function normalizePressureTendency(raw) {
  const val = (readEcccValue(raw) ?? "").toString().trim().toLowerCase();
  if (val === "rising" || val === "falling" || val === "steady") return val;
  return null;
}

function computeOpenMeteoPressureTrend(data) {
  const cur = data?.current;
  const times = data?.hourly?.time;
  const pressures = data?.hourly?.pressure_msl;
  if (!cur || !Array.isArray(times) || !Array.isArray(pressures) || !times.length) return null;

  const curP = cur.pressure_msl;
  if (typeof curP !== "number" || !Number.isFinite(curP)) return null;

  const curMs = cur.time ? new Date(cur.time).getTime() : Date.now();
  const targetMs = curMs - 3 * 3600 * 1000;

  let closestIdx = -1;
  let minDiff = Infinity;
  for (let i = 0; i < times.length; i++) {
    const p = pressures[i];
    if (typeof p !== "number" || !Number.isFinite(p)) continue;
    const diff = Math.abs(new Date(times[i]).getTime() - targetMs);
    if (diff < minDiff) {
      minDiff = diff;
      closestIdx = i;
    }
  }

  if (closestIdx < 0) return null;
  const delta = curP - pressures[closestIdx];
  if (delta > 0.5) return "rising";
  if (delta < -0.5) return "falling";
  return "steady";
}

function isHourlySnow(icon, conditionText, temp) {
  const cond = conditionText || "";
  if (icon === "rain" || icon === "storm" || /rain|drizzle|shower|thunder|storm|freezing rain/i.test(cond)) {
    return false;
  }
  if (icon === "snow" || /snow|flurries|blizzard|ice pellets|pellets/i.test(cond)) {
    return true;
  }
  return temp !== null && temp !== undefined && temp <= 0;
}

function formatObservedAt(timestamp, timeZone, tzAbbr, stationName) {
  if (!timestamp) return null;

  const line1 = stationName ? `Observed at: ${stationName}` : "Observed at:";

  // Open-Meteo returns local wall-clock ISO strings without 'Z' (e.g., "2026-12-20T11:00")
  if (!timestamp.endsWith("Z") && !timestamp.includes("+")) {
    const [datePart, timePart] = timestamp.split("T");
    if (!datePart || !timePart) return null;
    const [year, month, day] = datePart.split("-").map(Number);
    const [hour, minute] = timePart.split(":").map(Number);
    const localDate = new Date(year, month - 1, day, hour, minute);

    const timeStr = localDate.toLocaleTimeString("en-US", {
      hour: "numeric",
      minute: "2-digit",
      hour12: true
    }).toLowerCase();
    const weekday = localDate.toLocaleDateString("en-CA", { weekday: "long" });
    const monthName = localDate.toLocaleDateString("en-CA", { month: "long" });
    const tzName = timeZone
      ? new Intl.DateTimeFormat("en-CA", { timeZone, timeZoneName: "short" })
          .formatToParts(new Date())
          .find((p) => p.type === "timeZoneName")?.value || tzAbbr
      : tzAbbr;
    const line2 = `${timeStr}${tzName ? ` ${tzName}` : ""} ${weekday} ${day} ${monthName} ${year}`;
    return { line1, line2 };
  }

  // Environment Canada returns UTC ISO strings ending in 'Z'
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return null;

  const partsOpts = {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZoneName: "short",
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric"
  };
  if (timeZone) {
    partsOpts.timeZone = timeZone;
  }

  const parts = new Intl.DateTimeFormat("en-CA", partsOpts).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value || "";

  const dayPeriod = get("dayPeriod").replace(/\./g, "").toLowerCase();
  const timeStr = `${get("hour")}:${get("minute")} ${dayPeriod}`.trim();
  const tz = get("timeZoneName");
  const line2 = `${timeStr}${tz ? ` ${tz}` : ""} ${get("weekday")} ${get("day")} ${get("month")} ${get("year")}`;

  return { line1, line2 };
}

function normalizeAlertTokens(str) {
  return (str || "")
    .toLowerCase()
    .replace(/\b(yellow|orange|red)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 2);
}

function isPointInRing(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const intersect =
      yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi || 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function isPointInPolygonRings(lon, lat, rings) {
  if (!Array.isArray(rings) || !rings.length) return false;
  if (!isPointInRing(lon, lat, rings[0] || [])) return false;
  for (let i = 1; i < rings.length; i++) {
    if (isPointInRing(lon, lat, rings[i] || [])) return false;
  }
  return true;
}

function isPointInGeometry(lon, lat, geometry) {
  if (!geometry || !Array.isArray(geometry.coordinates)) return false;
  if (geometry.type === "Polygon") {
    return isPointInPolygonRings(lon, lat, geometry.coordinates);
  }
  if (geometry.type === "MultiPolygon") {
    return geometry.coordinates.some((poly) => isPointInPolygonRings(lon, lat, poly));
  }
  return false;
}

async function fetchFullEcccAlertTexts(lat, lon, stationCoords = null) {
  try {
    const base = makeUrl(["api", "weather", "gc", "ca"], "collections/weather-alerts/items");
    const points = [[lat, lon]];
    if (
      Array.isArray(stationCoords) &&
      stationCoords.length >= 2 &&
      haversineKm(lat, lon, stationCoords[1], stationCoords[0]) > 2
    ) {
      points.push([stationCoords[1], stationCoords[0]]);
    }

    const d = 0.15;
    const responses = await Promise.all(
      points.map(([pLat, pLon]) =>
        fetch(`${base}?f=json&bbox=${pLon - d},${pLat - d},${pLon + d},${pLat + d}&limit=25`)
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null)
      )
    );

    const seen = new Set();
    const results = [];

    for (const data of responses) {
      const features = Array.isArray(data?.features) ? data.features : [];
      for (const f of features) {
        const p = f.properties || {};
        const titleRaw = [
          p.alert_name_en,
          p.name_en,
          p.headline_en,
          p.alert_type
        ]
          .filter(Boolean)
          .join(" ");
        const area = (p.feature_name_en || p.area_en || "").trim();
        const body = (
          p.alert_text_en ||
          p.text_en ||
          p.description_en ||
          readEcccValue(p.alert_text) ||
          readEcccValue(p.text) ||
          ""
        ).trim();

        if (!body) continue;
        const dedupeKey = `${titleRaw.toLowerCase()}|${area.toLowerCase()}|${body.slice(0, 80)}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        const matchesUserPoint = isPointInGeometry(lon, lat, f.geometry);
        const matchesStationPoint =
          Array.isArray(stationCoords) && stationCoords.length >= 2
            ? isPointInGeometry(stationCoords[0], stationCoords[1], f.geometry)
            : false;

        results.push({
          title: titleRaw.toLowerCase(),
          tokens: normalizeAlertTokens(titleRaw),
          area,
          body,
          matchesUserPoint,
          matchesStationPoint
        });
      }
    }

    return results;
  } catch (_) {
    return [];
  }
}

function computeDewPointC(tempC, relHumidity) {
  if (typeof tempC !== "number" || !Number.isFinite(tempC)) return null;
  if (typeof relHumidity !== "number" || !Number.isFinite(relHumidity) || relHumidity <= 0) return null;
  const a = 17.625;
  const b = 243.04;
  const alpha = Math.log(relHumidity / 100) + (a * tempC) / (b + tempC);
  return (b * alpha) / (a - alpha);
}

function normalizeEcccWeather(feature) {
  const props = feature.properties || {};
  const cur = props.currentConditions || {};
  const hourlyRaw = props.hourlyForecastGroup?.hourlyForecasts || props.hourlyForecastGroup?.hourlyForecast || [];
  const forecastsRaw = props.forecastGroup?.forecasts || [];

  const temp = readEcccValue(cur.temperature) ?? readEcccValue(hourlyRaw[0]?.temperature);
  const feelsLike = readEcccValue(cur.windChill) ?? readEcccValue(cur.humidex) ?? temp;
  const description =
    readEcccValue(cur.condition) ||
    readEcccValue(hourlyRaw[0]?.condition) ||
    forecastsRaw[0]?.abbreviatedForecast?.textSummary?.en ||
    "Conditions";
  const windSpeed = readEcccNumber(cur.wind?.speed) ?? readEcccNumber(hourlyRaw[0]?.wind?.speed);
  const windGust = readEcccNumber(cur.wind?.gust) ?? readEcccNumber(hourlyRaw[0]?.wind?.gust);
  const windDirection = readEcccValue(cur.wind?.direction) ?? readEcccValue(hourlyRaw[0]?.wind?.direction);
  const humidity = readEcccNumber(cur.relativeHumidity);
  const precipProb = readEcccValue(hourlyRaw[0]?.lop) ?? 0;
  const observedAt = readEcccValue(cur.timestamp) || readEcccValue(hourlyRaw[0]?.timestamp) || null;
  const rawStation =
    readEcccValue(cur.station) ||
    props.name?.en ||
    "Environment Canada";
  const provRaw =
    readEcccValue(cur.station?.province) ||
    readEcccValue(props.provinceCode) ||
    (typeof feature.id === "string" ? feature.id.split("-")[0] : "");
  const provCode = /^[a-z]{2}$/i.test(provRaw.trim()) ? provRaw.trim().toUpperCase() : "";
  const observationStation =
    provCode && !new RegExp(`\\b${provCode}$`, "i").test(rawStation.trim())
      ? `${rawStation.trim()} ${provCode}`
      : rawStation.trim();
  const isSnow =
    (temp !== null && temp <= 0) ||
    /snow|flurries|blizzard|ice|freezing|pellets/i.test(description);

  const hourly = hourlyRaw.slice(0, 24).map((h) => {
    const hTemp = readEcccNumber(h.temperature);
    const hCond = readEcccValue(h.condition) || "";
    const hIcon = mapEcccIconCode(h.iconCode?.value, hCond);
    const hFeelsLike = readEcccNumber(h.windChill) ?? readEcccNumber(h.humidex) ?? hTemp;
    const hIsSnow = isHourlySnow(hIcon, hCond, hTemp);
    const hWindSpeed = readEcccNumber(h.wind?.speed);
    const hWindDir = readEcccValue(h.wind?.direction) || "";
    const hWindGusts = readEcccNumber(h.wind?.gust);

    return {
      time: h.timestamp,
      temp: hTemp,
      feelsLike: hFeelsLike,
      icon: hIcon,
      conditionText: hCond || "Conditions",
      windSpeed: hWindSpeed !== null ? Math.round(hWindSpeed) : null,
      windDir: hWindDir,
      windGusts: hWindGusts !== null ? Math.round(hWindGusts) : null,
      isSnow: hIsSnow,
      precipProb: readEcccNumber(h.lop) ?? 0,
      accum: null
    };
  });

  const daily = [];
  for (const f of forecastsRaw) {
    const periodName = f.period?.textForecastName?.en || "";
    const periodTitle = periodName.trim();
    const tempObj = Array.isArray(f.temperatures?.temperature)
      ? f.temperatures.temperature[0]
      : f.temperatures?.temperature;
    const tempClass = tempObj?.class?.en;
    const tempVal = tempObj?.value?.en ?? null;
    const desc = f.abbreviatedForecast?.textSummary?.en || "";
    const fullText = (f.textSummary?.en || "").trim() || desc;
    const iconCode = f.abbreviatedForecast?.icon?.value ?? f.abbreviatedForecast?.iconCode?.value;
    const icon = mapEcccIconCode(iconCode, desc);
    const accum = extractEcccAccumulation(f);
    const pop = extractEcccPop(f);
    const isSnow = isHourlySnow(icon, desc, tempVal);
    const isNight = tempClass === "low" || /night|tonight/i.test(periodName);

    const periodData = {
      description: desc,
      textSummary: fullText,
      periodTitle,
      icon,
      temp: tempVal,
      precipProb: pop,
      accum,
      isSnow
    };

    if (isNight) {
      if (daily.length === 0) {
        daily.push({
          label: periodName || "Tonight",
          day: null,
          night: periodData
        });
      } else {
        const prev = daily[daily.length - 1];
        if (!prev.night) {
          prev.night = periodData;
        }
      }
    } else if (daily.length < 7) {
      daily.push({
        label: abbreviateDayLabel(periodName),
        day: periodData,
        night: null
      });
    }
  }

  const alerts = (Array.isArray(props.warnings) ? props.warnings : []).map((w) => {
    const rawType = (w.type?.en || "").toLowerCase();
    const desc = w.description?.en || "Weather Alert";
    const combined = `${rawType} ${desc.toLowerCase()}`;

    let severity = "statement";
    if (/\bred\b/.test(combined)) severity = "red";
    else if (/\borange\b/.test(combined)) severity = "orange";
    else if (/\byellow\b/.test(combined)) severity = "yellow";
    else if (combined.includes("warning")) severity = "red";
    else if (combined.includes("watch")) severity = "orange";
    else if (combined.includes("advisory")) severity = "yellow";

    return {
      type: severity,
      description: desc,
      text: readEcccValue(w.text) || readEcccValue(w.summary) || readEcccValue(w.message) || null,
      url: w.url?.en || "https://weather.gc.ca",
      eventIssue: w.eventIssue?.en || null,
      expiryTime: w.expiryTime?.en || null
    };
  });

  const icon = mapEcccIconCode(cur.iconCode?.value ?? hourlyRaw[0]?.iconCode?.value, description);
  const sunrise = props.riseSet?.sunrise?.en || null;
  const sunset = props.riseSet?.sunset?.en || null;
  const pressure = readEcccNumber(cur.pressure);
  const pressureTendency = normalizePressureTendency(cur.pressure?.tendency);
  const visibility = readEcccNumber(cur.visibility);
  const dewPoint = readEcccNumber(cur.dewpoint) ?? computeDewPointC(temp, humidity);

  return {
    source: "eccc",
    stationName: props.name?.en || "Environment Canada",
    timeZone: null,
    current: {
      temp,
      feelsLike,
      description,
      icon,
      windSpeed,
      windGust,
      windDirection,
      humidity,
      precipProb,
      isSnow,
      observedAt,
      observationStation
    },
    observations: { sunrise, sunset, pressure, pressureTendency, visibility, dewPoint },
    hourly,
    daily: daily.slice(0, 7),
    alerts
  };
}

function normalizeOpenMeteoWeather(data) {
  const cur = data.current || {};
  const isSnow = cur.temperature_2m <= 0 || [71, 73, 75, 77, 85, 86].includes(cur.weather_code);

  const zNow = getZonedClockParts(new Date(), data.timezone || null);
  const pad2 = (n) => String(n).padStart(2, "0");
  const targetIsoHour = `${zNow.year}-${pad2(zNow.month)}-${pad2(zNow.day)}T${pad2(zNow.hour)}:00`;
  const nowIdx = data.hourly.time.findIndex((t) => t >= targetIsoHour);
  const start = nowIdx >= 0 ? nowIdx : 0;
  const hourly = [];
  for (let i = start; i < Math.min(start + 24, data.hourly.time.length); i++) {
    const hTemp = data.hourly.temperature_2m[i];
    const hCode = data.hourly.weather_code?.[i];
    const hIcon = mapWmoIconCode(hCode);
    const hFeelsLike = data.hourly.apparent_temperature?.[i] ?? hTemp;
    const hCond = WMO_CODES[hCode] || "";
    const hIsSnow = isHourlySnow(hIcon, hCond, hTemp);
    const hRain = data.hourly.rain?.[i] ?? 0;
    const hSnow = data.hourly.snowfall?.[i] ?? 0;
    const hAccum = hSnow >= 0.1
      ? formatAccumValue(hSnow, "cm")
      : formatAccumValue(hRain, "mm");
    const hWindSpeed = data.hourly.wind_speed_10m?.[i];
    const hWindDir = degToCompass(data.hourly.wind_direction_10m?.[i]);
    const hWindGusts = data.hourly.wind_gusts_10m?.[i];

    hourly.push({
      time: data.hourly.time[i],
      temp: hTemp,
      feelsLike: hFeelsLike,
      icon: hIcon,
      conditionText: hCond || "Conditions",
      windSpeed: typeof hWindSpeed === "number" && Number.isFinite(hWindSpeed) ? Math.round(hWindSpeed) : null,
      windDir: hWindDir,
      windGusts: typeof hWindGusts === "number" && Number.isFinite(hWindGusts) ? Math.round(hWindGusts) : null,
      isSnow: hIsSnow || hSnow >= 0.1,
      precipProb: data.hourly.precipitation_probability[i] ?? 0,
      accum: hAccum
    });

  }

  const summarizePeriod = (indices, isNight, fallbackTemp, fallbackCode, fallbackPop) => {
    const temps = indices.map((idx) => data.hourly.temperature_2m[idx]).filter((v) => typeof v === "number");
    const pops = indices.map((idx) => data.hourly.precipitation_probability[idx]).filter((v) => typeof v === "number");
    const codes = indices.map((idx) => data.hourly.weather_code?.[idx]).filter((v) => typeof v === "number");
    const winds = indices.map((idx) => data.hourly.wind_speed_10m?.[idx]).filter((v) => typeof v === "number" && Number.isFinite(v));
    const gusts = indices.map((idx) => data.hourly.wind_gusts_10m?.[idx]).filter((v) => typeof v === "number" && Number.isFinite(v));
    const apparents = indices.map((idx) => data.hourly.apparent_temperature?.[idx]).filter((v) => typeof v === "number" && Number.isFinite(v));

    const temp = temps.length ? (isNight ? Math.min(...temps) : Math.max(...temps)) : fallbackTemp;
    const precipProb = pops.length ? Math.max(...pops) : (fallbackPop ?? 0);
    const code = codes.length ? Math.max(...codes) : fallbackCode;
    const description = WMO_CODES[code] || "";
    const icon = mapWmoIconCode(code);
    const rainSum = indices.reduce((sum, idx) => sum + (data.hourly.rain?.[idx] ?? 0), 0);
    const snowSum = indices.reduce((sum, idx) => sum + (data.hourly.snowfall?.[idx] ?? 0), 0);
    const accum = snowSum >= 0.1
      ? formatAccumValue(snowSum, "cm")
      : formatAccumValue(rainSum, "mm");
    const isSnow = isHourlySnow(icon, description, temp) || snowSum >= 0.1;

    let textSummary = description;
    if (description) {
      const dirCounts = {};
      for (const idx of indices) {
        const d = degToCompass(data.hourly.wind_direction_10m?.[idx]);
        if (d) dirCounts[d] = (dirCounts[d] || 0) + 1;
      }
      const dir = Object.entries(dirCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || "";
      const maxWind = winds.length ? Math.round(Math.max(...winds)) : null;
      const maxGust = gusts.length ? Math.round(Math.max(...gusts)) : null;
      const feelsVal = apparents.length ? Math.round(isNight ? Math.min(...apparents) : Math.max(...apparents)) : null;
      const tempLabel = temp !== null && temp !== undefined ? Math.round(temp) : null;
      const feelsStr = feelsVal !== null && tempLabel !== null && Math.abs(feelsVal - tempLabel) >= 2
        ? ` (feels like ${feelsVal}°)`
        : "";
      const gustStr = maxGust !== null && maxWind !== null && maxGust > maxWind + 5
        ? ` gusting to ${maxGust}`
        : "";
      const windStr = maxWind !== null
        ? ` Wind ${maxWind} km/h${dir ? ` ${dir}` : ""}${gustStr}.`
        : "";
      const accumStr = accum
        ? ` Expected ${isSnow ? "snowfall" : "rainfall"} ${accum}.`
        : (precipProb >= 20 ? ` ${precipProb}% chance of precipitation.` : "");
      const tempPart = tempLabel !== null ? ` ${isNight ? "Low" : "High"} ${tempLabel}°${feelsStr}.` : "";
      textSummary = `${description}.${tempPart}${windStr}${accumStr}`;
    }

    return {
      description,
      textSummary,
      icon,
      temp,
      precipProb,
      accum,
      isSnow
    };
  };

  const daily = data.daily.time.map((dateStr, i) => {
    const date = new Date(dateStr + "T12:00:00");
    const nextDateStr = data.daily.time[i + 1];
    const dayStart = `${dateStr}T06:00`;
    const dayEnd = `${dateStr}T18:00`;
    const nightEnd = nextDateStr ? `${nextDateStr}T06:00` : `${dateStr}T23:59`;

    const dayIndices = [];
    const nightIndices = [];
    data.hourly.time.forEach((t, idx) => {
      if (t >= dayStart && t < dayEnd) {
        dayIndices.push(idx);
      } else if (t >= dayEnd && t <= nightEnd) {
        nightIndices.push(idx);
      }
    });

    const fallbackCode = data.daily.weather_code[i];
    const fallbackPop = data.daily.precipitation_probability_max[i] ?? 0;

    return {
      label: i === 0 ? "Today" : date.toLocaleDateString([], { weekday: "short" }),
      day: summarizePeriod(dayIndices, false, data.daily.temperature_2m_max[i], fallbackCode, fallbackPop),
      night: summarizePeriod(nightIndices, true, data.daily.temperature_2m_min[i], fallbackCode, fallbackPop)
    };
  });

  return {
    source: "open-meteo",
    stationName: null,
    timeZone: data.timezone || null,
    current: {
      temp: cur.temperature_2m,
      feelsLike: cur.apparent_temperature,
      description: WMO_CODES[cur.weather_code] || "Conditions",
      icon: mapWmoIconCode(cur.weather_code),
      windSpeed: cur.wind_speed_10m,
      windGust: typeof cur.wind_gusts_10m === "number" ? cur.wind_gusts_10m : null,
      windDirection: null,
      humidity: cur.relative_humidity_2m,
      precipProb: cur.precipitation_probability ?? 0,
      isSnow,
      observedAt: cur.time || null,
      tzAbbr: data.timezone_abbreviation || null,
      observationStation: "Open-Meteo"
    },
    observations: {
      sunrise: data.daily?.sunrise?.[0] || null,
      sunset: data.daily?.sunset?.[0] || null,
      pressure:
        typeof (cur.pressure_msl ?? cur.surface_pressure) === "number"
          ? (cur.pressure_msl ?? cur.surface_pressure) / 10
          : null,
      pressureTendency: computeOpenMeteoPressureTrend(data),
      visibility:
        typeof cur.visibility === "number" && Number.isFinite(cur.visibility)
          ? Math.round(cur.visibility / 1000)
          : null,
      uvIndex:
        typeof cur.uv_index === "number" && Number.isFinite(cur.uv_index)
          ? cur.uv_index
          : null,
      dewPoint:
        typeof cur.dew_point_2m === "number" && Number.isFinite(cur.dew_point_2m)
          ? cur.dew_point_2m
          : computeDewPointC(cur.temperature_2m, cur.relative_humidity_2m)
    },
    hourly,
    daily,
    alerts: []
  };
}

const weatherCache = new Map();
const CACHE_TTL_MS = 10 * 60 * 1000;

async function fetchAirQuality(lat, lon) {
  const ecccAqUrl =
    `${makeUrl(["api", "weather", "gc", "ca"], "collections/aqhi-observations-realtime/items")}` +
    `?f=json&bbox=${lon - 0.8},${lat - 0.8},${lon + 0.8},${lat + 0.8}&latest=true&limit=10`;
  const omAqUrl =
    `${makeUrl(["air-quality-api", "open-meteo", "com"], "v1/air-quality")}` +
    `?latitude=${lat}&longitude=${lon}&current=us_aqi,pm2_5`;

  try {
    const [ecccRes, omRes] = await Promise.allSettled([
      fetch(ecccAqUrl).then((r) => (r.ok ? r.json() : null)),
      fetch(omAqUrl).then((r) => (r.ok ? r.json() : null))
    ]);

    let source = null;
    let value = null;
    let risk = null;
    let cls = null;

    if (ecccRes.status === "fulfilled" && Array.isArray(ecccRes.value?.features)) {
      let nearestAqhi = null;
      let minDist = Infinity;

      for (const feature of ecccRes.value.features) {
        const coords = feature.geometry?.coordinates;
        const rawAqhi = feature.properties?.aqhi;
        if (!Array.isArray(coords) || coords.length < 2) continue;
        if (rawAqhi === null || rawAqhi === undefined) continue;
        const numAqhi = Number(rawAqhi);
        if (!Number.isFinite(numAqhi)) continue;

        const [fLon, fLat] = coords;
        const dist = haversineKm(lat, lon, fLat, fLon);
        if (dist <= ECCC_MAX_STATION_KM && dist < minDist) {
          minDist = dist;
          nearestAqhi = numAqhi;
        }
      }

      if (nearestAqhi !== null) {
        const rounded = Math.max(1, Math.round(nearestAqhi));
        source = "eccc";
        if (rounded > 10) {
          value = "10+";
          risk = "Very High";
          cls = "aq-very-high";
        } else if (rounded >= 7) {
          value = String(rounded);
          risk = "High";
          cls = "aq-high";
        } else if (rounded >= 4) {
          value = String(rounded);
          risk = "Moderate";
          cls = "aq-moderate";
        } else {
          value = String(rounded);
          risk = "Low";
          cls = "aq-low";
        }
      }
    }

    let pm25 = null;
    if (omRes.status === "fulfilled" && omRes.value?.current) {
      const current = omRes.value.current;
      if (typeof current.pm2_5 === "number" && Number.isFinite(current.pm2_5)) {
        pm25 = current.pm2_5;
      }
      if (!source && typeof current.us_aqi === "number" && Number.isFinite(current.us_aqi)) {
        const roundedAqi = Math.max(0, Math.round(current.us_aqi));
        source = "open-meteo";
        value = String(roundedAqi);
        if (roundedAqi > 200) {
          risk = "Hazardous";
          cls = "aq-extreme";
        } else if (roundedAqi >= 151) {
          risk = "Unhealthy";
          cls = "aq-very-high";
        } else if (roundedAqi >= 101) {
          risk = "Sensitive";
          cls = "aq-high";
        } else if (roundedAqi >= 51) {
          risk = "Moderate";
          cls = "aq-moderate";
        } else {
          risk = "Good";
          cls = "aq-low";
        }
      }
    }

    if (!source && pm25 === null) return null;
    return { source, value, risk, cls, pm25 };
  } catch (_) {
    return null;
  }
}

async function fetchWeather(loc, options = {}) {
  const token = ++weatherLoadToken;
  document.getElementById("cityName").textContent = loc.name;

  const cacheKey = `${loc.lat.toFixed(2)},${loc.lon.toFixed(2)}`;
  const cached = weatherCache.get(cacheKey);
  const ageMs = cached ? Date.now() - cached.ts : Infinity;

  // Instant switch between saved city tabs within the current session (< 10 min)
  if (cached && ageMs < CACHE_TTL_MS && !options.forceRadar) {
    renderWeather(cached.data, options);
    if (ageMs < CACHE_TTL_MS / 2) return;
  }

  const ecccPromise = fetchNearestEcccStation(loc.lat, loc.lon);
  const aqPromise = fetchAirQuality(loc.lat, loc.lon);
  const omFullBase = makeUrl(["api", "open-meteo", "com"], "v1/forecast");
  const omFullParams = `latitude=${loc.lat}&longitude=${loc.lon}&current=temperature_2m,relative_humidity_2m,apparent_temperature,precipitation_probability,weather_code,wind_speed_10m,wind_gusts_10m,pressure_msl,visibility,uv_index,dew_point_2m&hourly=temperature_2m,apparent_temperature,precipitation_probability,weather_code,pressure_msl,rain,snowfall,wind_speed_10m,wind_direction_10m,wind_gusts_10m&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset&timezone=auto&past_hours=6&forecast_days=7`;
  const omPromise = fetch(`${omFullBase}?${omFullParams}`).then((r) => {
    if (!r.ok) throw new Error(`Open-Meteo HTTP ${r.status}`);
    return r.json();
  });

  // Render Open-Meteo in ~0.4s if Environment Canada takes > 1.5s, then upgrade when ECCC arrives
  let ecccSettled = false;
  let omNormalized = null;

  const slowTimer = !cached
    ? setTimeout(() => {
        if (!ecccSettled && omNormalized && token === weatherLoadToken) {
          renderWeather(omNormalized, options);
        }
      }, 1500)
    : null;

  omPromise
    .then((data) => {
      if (token !== weatherLoadToken) return;
      omNormalized = normalizeOpenMeteoWeather(data);
      if (ecccSettled && !weatherCache.has(cacheKey)) {
        weatherCache.set(cacheKey, { ts: Date.now(), data: omNormalized });
        renderWeather(omNormalized, options);
      }
    })
    .catch(() => {});

  try {
    const eccc = await ecccPromise;
    ecccSettled = true;
    if (slowTimer) clearTimeout(slowTimer);
    if (token !== weatherLoadToken) return;

    if (eccc) {
      const weather = normalizeEcccWeather(eccc);
      
      if (weather.alerts.length) {
        const fullAlerts = await fetchFullEcccAlertTexts(
          loc.lat,
          loc.lon,
          eccc.geometry?.coordinates
        );
        if (token !== weatherLoadToken) return;

        const cityHint = (loc.name || "").replace(/^My Location\s*\(|\)$/g, "").trim().toLowerCase();
        const stationHint = (weather.stationName || "").trim().toLowerCase();

        const pickBestAlert = (candidates) => {
          if (!candidates.length) return null;
          return [...candidates].sort((a, b) => {
            const score = (item) => {
              let s = 0;
              if (item.matchesUserPoint) s += 100;
              if (item.matchesStationPoint) s += 50;
              const areaLower = item.area.toLowerCase();
              if (cityHint && areaLower.includes(cityHint)) s += 30;
              if (stationHint && areaLower.includes(stationHint)) s += 20;
              return s;
            };
            return score(b) - score(a);
          })[0];
        };

        for (const alert of weather.alerts) {
          const descLower = alert.description.toLowerCase();
          const descTokens = normalizeAlertTokens(alert.description);

          const titleMatches = fullAlerts.filter(
            (fa) => fa.title && (descLower.includes(fa.title) || fa.title.includes(descLower))
          );

          let bestMatch = pickBestAlert(titleMatches);

          if (!bestMatch && descTokens.length) {
            const tokenMatches = fullAlerts.filter((fa) => {
              const overlap = descTokens.filter((t) => fa.tokens.includes(t)).length;
              return overlap / descTokens.length >= 0.6;
            });
            bestMatch = pickBestAlert(tokenMatches);
          }

          if (!bestMatch && fullAlerts.length === 1) {
            bestMatch = fullAlerts[0];
          }

          if (bestMatch) {
            if (!alert.text && bestMatch.body) alert.text = bestMatch.body;
            if (!alert.area && bestMatch.area) alert.area = bestMatch.area;
          }
        }
      }

      try {
        const omData = await omPromise;
        if (token !== weatherLoadToken) return;
        const omWeather = omNormalized || normalizeOpenMeteoWeather(omData);
        if ((weather.current.windGust === null || weather.current.windGust === undefined) && omWeather.current.windGust !== null) {
          weather.current.windGust = omWeather.current.windGust;
        }
        if (omWeather.timeZone) weather.timeZone = omWeather.timeZone;
        if ((weather.current.humidity === null || weather.current.humidity === undefined) && omWeather.current.humidity !== null) {
          weather.current.humidity = omWeather.current.humidity;
        }
        if ((weather.observations.visibility === null || weather.observations.visibility === undefined) && omWeather.observations.visibility !== null) {
          weather.observations.visibility = omWeather.observations.visibility;
        }
        if (!weather.observations.pressureTendency && omWeather.observations.pressureTendency) {
          weather.observations.pressureTendency = omWeather.observations.pressureTendency;
        }
        if ((weather.observations.uvIndex === null || weather.observations.uvIndex === undefined) && omWeather.observations.uvIndex !== null) {
          weather.observations.uvIndex = omWeather.observations.uvIndex;
        }
        if ((weather.observations.dewPoint === null || weather.observations.dewPoint === undefined) && omWeather.observations.dewPoint !== null) {
          weather.observations.dewPoint = omWeather.observations.dewPoint;
        }
        if (Array.isArray(weather.hourly) && Array.isArray(omWeather.hourly)) {
          const omByHourMs = new Map(
            omWeather.hourly.map((h) => [Math.floor(new Date(h.time).getTime() / 3600000), h])
          );
          for (const h of weather.hourly) {
            const match = omByHourMs.get(Math.floor(new Date(h.time).getTime() / 3600000));
            if (!match) continue;
            if (match.accum) {
              h.accum = match.accum;
              if (match.accum.endsWith("cm")) h.isSnow = true;
            }
            if ((h.windSpeed === null || h.windSpeed === undefined) && match.windSpeed !== null && match.windSpeed !== undefined) {
              h.windSpeed = match.windSpeed;
            }
            if (!h.windDir && match.windDir) {
              h.windDir = match.windDir;
            }
            if ((h.windGusts === null || h.windGusts === undefined) && match.windGusts !== null && match.windGusts !== undefined) {
              h.windGusts = match.windGusts;
            }
            if ((!h.conditionText || h.conditionText === "Conditions") && match.conditionText) {
              h.conditionText = match.conditionText;
            }
          }
        }
        if (Array.isArray(weather.daily) && Array.isArray(omWeather.daily)) {
          const omByLabel = new Map(omWeather.daily.map((d) => [d.label.toLowerCase(), d]));
          for (const d of weather.daily) {
            const omDay = omByLabel.get(d.label.toLowerCase());
            if (!omDay) continue;
            if (d.day) {
              if (d.day.precipProb === 0 && (omDay.day?.precipProb ?? 0) >= 30) {
                d.day.precipProb = omDay.day.precipProb;
              }
              if (!d.day.accum && d.day.precipProb > 0 && omDay.day?.accum) {
                d.day.accum = omDay.day.accum;
              }
            }
            if (d.night) {
              if (d.night.precipProb === 0 && (omDay.night?.precipProb ?? 0) >= 30) {
                d.night.precipProb = omDay.night.precipProb;
              }
              if (!d.night.accum && d.night.precipProb > 0 && omDay.night?.accum) {
                d.night.accum = omDay.night.accum;
              }
            }
          }
        }

      } catch (_) {}

      const airQuality = await aqPromise;
      if (token !== weatherLoadToken) return;
      weather.airQuality = airQuality;

      weatherCache.set(cacheKey, { ts: Date.now(), data: weather });
      renderWeather(weather, options);
      return;
    }
  } catch (err) {
    ecccSettled = true;
    if (slowTimer) clearTimeout(slowTimer);
    if (token !== weatherLoadToken) return;
    console.warn("Environment Canada GeoMet unavailable, using Open-Meteo", err);
  }

  try {
    const [omData, airQuality] = await Promise.all([omPromise, aqPromise]);
    if (token !== weatherLoadToken) return;
    const weather = omNormalized || normalizeOpenMeteoWeather(omData);
    weather.airQuality = airQuality;
    weatherCache.set(cacheKey, { ts: Date.now(), data: weather });
    renderWeather(weather, options);
  } catch (err) {
    if (token !== weatherLoadToken) return;
    if (!cached) {
      renderAlerts([]);
      document.getElementById("weatherDesc").textContent = "Failed to load weather";
      const observedEl = document.getElementById("observedAt");
      if (observedEl) observedEl.textContent = "";
      document.getElementById("dataSource").classList.add("hidden");
    }
  }
}

function renderAlerts(alerts) {
  const container = document.getElementById("alertsContainer");
  container.replaceChildren();

  if (!alerts || !alerts.length) {
    container.classList.add("hidden");
    return;
  }

  container.classList.remove("hidden");
  for (const alert of alerts) {
    const banner = document.createElement("div");
    const typeClass = ["red", "orange", "yellow", "statement", "warning", "watch", "advisory"].includes(alert.type)
      ? `alert-${alert.type}`
      : "alert-statement";
    banner.className = `alert-banner ${typeClass}`;
    banner.setAttribute("role", "button");
    banner.setAttribute("tabindex", "0");
    banner.setAttribute("aria-expanded", "false");

    const header = document.createElement("div");
    header.className = "alert-header";

    const title = document.createElement("span");
    title.className = "alert-title";
    title.textContent = `⚠ ${alert.description}`;

    const chevron = document.createElement("span");
    chevron.className = "alert-chevron";
    chevron.textContent = "▾";

    header.append(title, chevron);

    const details = document.createElement("div");
    details.className = "alert-details hidden";

    if (alert.area) {
      const areaEl = document.createElement("div");
      areaEl.className = "alert-area";
      areaEl.textContent = `In effect for: ${alert.area}`;
      details.appendChild(areaEl);
    }

    const fullText = alert.text || `${alert.description} in effect for this area.`;
    for (const para of fullText.split(/\n{2,}/)) {
      const cleaned = para.trim();
      if (!cleaned) continue;
      const p = document.createElement("p");
      p.textContent = cleaned;
      details.appendChild(p);
    }

    const timeParts = [];
    if (alert.eventIssue) {
      timeParts.push(`Issued ${new Date(alert.eventIssue).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`);
    }
    if (alert.expiryTime) {
      timeParts.push(`Expires ${new Date(alert.expiryTime).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`);
    }
    if (timeParts.length) {
      const meta = document.createElement("span");
      meta.className = "alert-meta";
      meta.textContent = timeParts.join(" • ");
      details.appendChild(meta);
    }

    const toggleExpand = () => {
      const expanded = banner.classList.toggle("expanded");
      details.classList.toggle("hidden", !expanded);
      banner.setAttribute("aria-expanded", String(expanded));
    };

    banner.onclick = toggleExpand;
    banner.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggleExpand();
      }
    };

    banner.append(header, details);
    container.appendChild(banner);
  }
}

function getMoonPhaseInfo(date = new Date()) {
  const SYNODIC_MS = 29.53058867 * 86400 * 1000;
  const REF_NEW_MOON_MS = Date.UTC(2000, 0, 6, 18, 14, 0);
  const elapsed = (((date.getTime() - REF_NEW_MOON_MS) % SYNODIC_MS) + SYNODIC_MS) % SYNODIC_MS;
  const phase = elapsed / SYNODIC_MS;
  const illumination = Math.round(((1 - Math.cos(2 * Math.PI * phase)) / 2) * 100);
  const phases = [
    { emoji: "🌑", name: "New Moon" },
    { emoji: "🌒", name: "Waxing Crescent" },
    { emoji: "🌓", name: "First Quarter" },
    { emoji: "🌔", name: "Waxing Gibbous" },
    { emoji: "🌕", name: "Full Moon" },
    { emoji: "🌖", name: "Waning Gibbous" },
    { emoji: "🌗", name: "Last Quarter" },
    { emoji: "🌘", name: "Waning Crescent" }
  ];
  const idx = Math.floor(phase * 8 + 0.5) % 8;
  return { ...phases[idx], illumination };
}

function getZonedClockParts(date, timeZone) {
  if (!timeZone) {
    return {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes()
    };
  }
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(date);
  const get = (t) => Number(parts.find((p) => p.type === t)?.value || 0);
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour") === 24 ? 0 : get("hour"),
    minute: get("minute")
  };
}

function parseSunClock(raw, timeZone) {
  if (!raw) return null;

  // Open-Meteo wall-clock string without offset (already in the target city's local time)
  if (typeof raw === "string" && !raw.endsWith("Z") && !/[+-]\d{2}:?\d{2}$/.test(raw)) {
    const [datePart, timePart] = raw.split("T");
    if (!datePart || !timePart) return null;
    const [year, month, day] = datePart.split("-").map(Number);
    const [hour, minute] = timePart.split(":").map(Number);
    const period = hour >= 12 ? "p.m." : "a.m.";
    const hour12 = hour % 12 || 12;
    return {
      year,
      month,
      day,
      hour,
      minute,
      label: `${hour12}:${String(minute).padStart(2, "0")} ${period}`
    };
  }

  // ECCC UTC ISO string (ends in 'Z' or offset)
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return null;
  const parts = getZonedClockParts(d, timeZone);
  const opts = { hour: "numeric", minute: "2-digit", hour12: true };
  if (timeZone) opts.timeZone = timeZone;
  return {
    ...parts,
    label: d.toLocaleTimeString("en-CA", opts)
  };
}

function renderObservations(obs, timeZone, airQuality = null) {
  const obsDateEl = document.getElementById("obsDate");
  if (obsDateEl) {
    const dateOpts = { weekday: "short", month: "short", day: "numeric" };
    if (timeZone) dateOpts.timeZone = timeZone;
    obsDateEl.textContent = new Date().toLocaleDateString("en-CA", dateOpts);
  }
  const sunriseEl = document.getElementById("sunriseTime");
  const sunsetEl = document.getElementById("sunsetTime");
  const arcProgress = document.getElementById("sunArcProgress");
  const sunDot = document.getElementById("sunDot");
  const sunFillWedge = document.getElementById("sunFillWedge");

    const riseInfo = parseSunClock(obs?.sunrise, timeZone);
  const setInfo = parseSunClock(obs?.sunset, timeZone);

  sunriseEl.textContent = riseInfo ? riseInfo.label : "--:--";
  sunsetEl.textContent = setInfo ? setInfo.label : "--:--";

  const arcLength = Math.PI * 56;
  if (riseInfo && setInfo) {
    const nowParts = getZonedClockParts(new Date(), timeZone);

    const nowMins = nowParts.hour * 60 + nowParts.minute;
    const riseMins = riseInfo.hour * 60 + riseInfo.minute;
    const setMins = setInfo.hour * 60 + setInfo.minute;

    let progress = 0;
    if (nowMins >= setMins) {
      progress = 1;
    } else if (nowMins <= riseMins) {
      progress = 0;
    } else {
      progress = (nowMins - riseMins) / (setMins - riseMins);
    }

    const theta = Math.PI * (1 - progress);
    const dotX = 80 + 56 * Math.cos(theta);
    const dotY = 62 - 56 * Math.sin(theta);

    arcProgress.style.strokeDashoffset = (arcLength * (1 - progress)).toFixed(2);
    sunDot.setAttribute("cx", dotX.toFixed(1));
    sunDot.setAttribute("cy", dotY.toFixed(1));
    if (sunFillWedge) {
      sunFillWedge.setAttribute(
        "d",
        progress > 0 ? `M 80 62 L 24 62 A 56 56 0 0 1 ${dotX.toFixed(1)} ${dotY.toFixed(1)} Z` : ""
      );
    }
    sunDot.style.opacity = nowMins >= setMins || nowMins <= riseMins ? "0.45" : "1";
    sunDot.classList.remove("hidden");
  } else {
    arcProgress.style.strokeDashoffset = arcLength.toFixed(2);
    if (sunFillWedge) sunFillWedge.setAttribute("d", "");
    sunDot.classList.add("hidden");
  }

  const pressureEl = document.getElementById("pressureValue");
  const trendEl = document.getElementById("pressureTrend");
  if (obs?.pressure !== null && obs?.pressure !== undefined) {
    pressureEl.textContent = `${obs.pressure.toFixed(1)} kPa`;
  } else {
    pressureEl.textContent = "-- kPa";
  }

  trendEl.className = "pressure-trend";
  trendEl.replaceChildren();
  const trendMap = {
    rising: { arrow: "↗", label: "Rising", cls: "trend-rising" },
    falling: { arrow: "↘", label: "Falling", cls: "trend-falling" },
    steady: { arrow: "→", label: "Steady", cls: "trend-steady" }
  };
  const trendInfo = trendMap[obs?.pressureTendency];
  if (trendInfo) {
    const arrowSpan = document.createElement("span");
    arrowSpan.className = "pressure-arrow";
    arrowSpan.textContent = trendInfo.arrow;
    trendEl.append(arrowSpan, ` ${trendInfo.label}`);
    trendEl.classList.add(trendInfo.cls);
  }

  const visEl = document.getElementById("visibilityValue");
  visEl.textContent =
    obs?.visibility !== null && obs?.visibility !== undefined
      ? `${Math.round(obs.visibility * 10) / 10} km`
      : "-- km";

  const uvEl = document.getElementById("uvIndex");
  if (uvEl) {
    uvEl.className = "uv-value";
    const uvVal = obs?.uvIndex;
    if (uvVal !== null && uvVal !== undefined && !Number.isNaN(Number(uvVal))) {
      const rounded = Math.round(Number(uvVal));
      let risk = "Low";
      let cls = "uv-low";
      if (rounded >= 11) {
        risk = "Extreme";
        cls = "uv-extreme";
      } else if (rounded >= 8) {
        risk = "Very High";
        cls = "uv-very-high";
      } else if (rounded >= 6) {
        risk = "High";
        cls = "uv-high";
      } else if (rounded >= 3) {
        risk = "Moderate";
        cls = "uv-moderate";
      }
      uvEl.textContent = `${rounded} (${risk})`;
      uvEl.classList.add(cls);
    } else {
      uvEl.textContent = "--";
    }
  }

  const aqLabelEl = document.getElementById("aqhiLabel");
  const aqValueEl = document.getElementById("aqhiValue");
  const aqPm25El = document.getElementById("aqhiPm25");
  if (aqLabelEl && aqValueEl && aqPm25El) {
    aqLabelEl.textContent = airQuality?.source === "open-meteo" ? "Air Quality (AQI)" : "Air Quality (AQHI)";
    aqValueEl.className = "aqhi-value";
    if (airQuality?.value && airQuality?.risk) {
      aqValueEl.textContent = `${airQuality.value} (${airQuality.risk})`;
      if (airQuality.cls) aqValueEl.classList.add(airQuality.cls);
    } else {
      aqValueEl.textContent = "--";
    }

    if (typeof airQuality?.pm25 === "number" && Number.isFinite(airQuality.pm25)) {
      const pm = airQuality.pm25;
      const formatted = pm < 10 ? pm.toFixed(1) : String(Math.round(pm));
      aqPm25El.textContent = pm >= 35 ? `Smoke • PM2.5: ${formatted} µg/m³` : `PM2.5: ${formatted} µg/m³`;
    } else {
      aqPm25El.textContent = "PM2.5: -- µg/m³";
    }
  }

  const moon = getMoonPhaseInfo();
  document.getElementById("moonEmoji").textContent = moon.emoji;
  document.getElementById("moonPhaseName").textContent = moon.name;
  document.getElementById("moonIllumination").textContent = `${moon.illumination}% illuminated`;

  const dewPointEl = document.getElementById("dewPointValue");
  if (dewPointEl) {
    dewPointEl.textContent =
      obs?.dewPoint !== null && obs?.dewPoint !== undefined && Number.isFinite(Number(obs.dewPoint))
        ? `${Math.round(Number(obs.dewPoint))}°`
        : "--°";
  }
}

function getTempRangeGradient(low, high) {
  const getColor = (t) => {
    if (t <= -10) return "#6366f1"; // Deep indigo (extreme cold)
    if (t <= 0) return "#38bdf8";   // Icy blue (freezing)
    if (t <= 25) return "#fbbf24";  // Amber gold (mild/warm)
    return "#f97316";               // Orange-red (hot)
  };

  if (high <= low) return getColor(low);

  const stops = [`${getColor(low)} 0%`];
  for (const threshold of [-10, 0, 25]) {
    if (low < threshold && high > threshold) {
      const pct = ((threshold - low) / (high - low)) * 100;
      const startPct = Math.max(0, pct - 6).toFixed(1);
      const endPct = Math.min(100, pct + 6).toFixed(1);
      stops.push(`${getColor(threshold - 0.1)} ${startPct}%`);
      stops.push(`${getColor(threshold + 0.1)} ${endPct}%`);
    }
  }
  stops.push(`${getColor(high)} 100%`);

  return `linear-gradient(90deg, ${stops.join(", ")})`;
}

function closeHourlyDetailStrip() {
  selectedHourIndex = null;
  const hourlyEl = document.getElementById("hourlyList");
  if (hourlyEl) {
    hourlyEl.querySelectorAll(".hour-item.is-selected").forEach((el) => {
      el.classList.remove("is-selected");
    });
  }
  const strip = document.getElementById("hourlyDetailStrip");
  if (strip) {
    strip.hidden = true;
    strip.replaceChildren();
  }
}

function renderHourlyDetailStrip(idx) {
  const item = renderedHourlyItems[idx];
  const strip = document.getElementById("hourlyDetailStrip");
  const hourlyEl = document.getElementById("hourlyList");
  if (!item || !strip || !hourlyEl) {
    closeHourlyDetailStrip();
    return;
  }

  hourlyEl.querySelectorAll(".hour-item").forEach((el, i) => {
    el.classList.toggle("is-selected", i === idx);
  });

  const leftEl = document.createElement("div");
  leftEl.className = "hourly-detail-left";
  const timeStrong = document.createElement("strong");
  timeStrong.textContent = item.timeLabel;
  leftEl.append(timeStrong, document.createTextNode(` • ${item.conditionText}`));

  const rightEl = document.createElement("div");
  rightEl.className = "hourly-detail-right";

  const windSpan = document.createElement("span");
  windSpan.className = "hourly-detail-wind";
  if (item.windSpeed !== null && item.windSpeed !== undefined) {
    windSpan.textContent = `Wind ${item.windSpeed} km/h${item.windDir ? ` ${item.windDir}` : ""}`;
  } else {
    windSpan.textContent = "Wind -- km/h";
  }
  rightEl.appendChild(windSpan);

  const hasGust =
    item.windGusts !== null &&
    item.windGusts !== undefined &&
    item.windSpeed !== null &&
    item.windSpeed !== undefined &&
    item.windGusts > item.windSpeed;

  if (hasGust) {
    const gustSpan = document.createElement("span");
    gustSpan.className = "hourly-detail-gust";
    gustSpan.innerHTML = `${getGustIconSvg()}<span>Gusts ${item.windGusts} km/h</span>`;
    rightEl.appendChild(gustSpan);
  }

  strip.replaceChildren(leftEl, rightEl);
  strip.hidden = false;
}

function formatHourlyLabel(rawTime, timeZone) {
  if (!rawTime) return "";

  // Open-Meteo wall-clock string without offset (already in target city's local time)
  if (typeof rawTime === "string" && !rawTime.endsWith("Z") && !/[+-]\d{2}:?\d{2}$/.test(rawTime)) {
    const timePart = rawTime.split("T")[1];
    if (!timePart) return "";
    const hour = Number(timePart.split(":")[0]);
    if (!Number.isFinite(hour)) return "";
    const period = hour >= 12 ? "PM" : "AM";
    const hour12 = hour % 12 || 12;
    return `${hour12} ${period}`;
  }

  // ECCC UTC ISO string
  const opts = { hour: "numeric", hour12: true };
  if (timeZone) opts.timeZone = timeZone;
  return new Date(rawTime).toLocaleTimeString("en-US", opts);
}

function renderWeather(weather, options = {}) {
  lastFetchTime = Date.now();
  const cur = weather.current;

  if (options.forceRadar || radarDirty) {
    radarDirty = true;
    const isRadarVisible = !document.getElementById("radarView").classList.contains("hidden");
    if (isRadarVisible) {
      radarDirty = false;
      loadRadarTimeline();
    }
  }

  const fmtTemp = (v) => (v !== null && v !== undefined ? `${Math.round(v)}°` : "--°");

  document.getElementById("currentIcon").innerHTML = getWeatherIconSvg(cur.icon);
  const heroCard = document.querySelector(".current-card");
  if (heroCard) {
    heroCard.classList.remove("glow-sun", "glow-moon", "glow-rain", "glow-snow", "glow-storm", "glow-clouds");
    const glowMap = {
      sun: "glow-sun",
      "partly-cloudy": "glow-sun",
      moon: "glow-moon",
      "partly-cloudy-night": "glow-moon",
      rain: "glow-rain",
      snow: "glow-snow",
      storm: "glow-storm",
      clouds: "glow-clouds",
      fog: "glow-clouds"
    };
    heroCard.classList.add(glowMap[cur.icon] || "glow-clouds");
  }
  document.getElementById("currentTemp").textContent = fmtTemp(cur.temp);
  document.getElementById("feelsLike").textContent = `Feels ${fmtTemp(cur.feelsLike)}`;
  document.getElementById("weatherDesc").textContent = cur.description;

  const observedEl = document.getElementById("observedAt");
  if (observedEl) {
    const obs = formatObservedAt(cur.observedAt, weather.timeZone, cur.tzAbbr, cur.observationStation);
    observedEl.replaceChildren();
    if (obs) {
      const line1El = document.createElement("span");
      line1El.className = "observed-line";
      line1El.textContent = obs.line1;

      const line2El = document.createElement("span");
      line2El.className = "observed-line";
      line2El.textContent = obs.line2;

      observedEl.append(line1El, line2El);
      observedEl.classList.remove("hidden");
    } else {
      observedEl.classList.add("hidden");
    }
  }

    const windEl = document.getElementById("windSpeed");
  windEl.replaceChildren();
  if (cur.windSpeed !== null && cur.windSpeed !== undefined) {
    const mainSpan = document.createElement("span");
    mainSpan.textContent = `${Math.round(cur.windSpeed)} km/h${cur.windDirection ? ` ${cur.windDirection}` : ""}`;
    windEl.appendChild(mainSpan);

    const hasGust =
      cur.windGust !== null &&
      cur.windGust !== undefined &&
      Math.round(cur.windGust) > Math.round(cur.windSpeed);
    if (hasGust) {
      const gustSpan = document.createElement("span");
      gustSpan.className = "wind-gust";
      gustSpan.innerHTML = `${getGustIconSvg()}Gusts ${Math.round(cur.windGust)} km/h`;
      windEl.appendChild(gustSpan);
    }
  } else {
    windEl.textContent = "-- km/h";
  }

  document.getElementById("humidity").textContent =
    cur.humidity !== null && cur.humidity !== undefined
      ? `${Math.round(Number(cur.humidity))}%`
      : "--%";
  document.getElementById("precipProb").textContent = `${cur.precipProb ?? 0}%`;

  const sourceEl = document.getElementById("dataSource");
  sourceEl.textContent = weather.source === "eccc" ? `ECCC • ${weather.stationName}` : "Open-Meteo";
  sourceEl.classList.remove("hidden");

  renderAlerts(weather.alerts);
  renderObservations(weather.observations, weather.timeZone, weather.airQuality);

  const hourlyEl = document.getElementById("hourlyList");
  hourlyEl.replaceChildren();
  closeHourlyDetailStrip();
  renderedHourlyItems = [];
  weather.hourly.forEach((h, idx) => {
    const timeLabel = idx === 0
      ? "Now"
      : formatHourlyLabel(h.time, weather.timeZone);

    renderedHourlyItems.push({
      timeLabel,
      conditionText: h.conditionText || "Conditions",
      windSpeed: h.windSpeed ?? null,
      windDir: h.windDir || "",
      windGusts: h.windGusts ?? null
    });

    const item = document.createElement("div");
    item.className = "hour-item";
    item.dataset.hourIdx = String(idx);

    const timeSpan = document.createElement("span");
    timeSpan.className = "muted hour-time";
    timeSpan.textContent = timeLabel;

    const iconSpan = document.createElement("span");
    iconSpan.className = "hour-icon";
    iconSpan.setAttribute("aria-hidden", "true");
    iconSpan.innerHTML = getWeatherIconSvg(h.icon);

    const tempStrong = document.createElement("strong");
    tempStrong.className = "hour-temp";
    tempStrong.textContent = fmtTemp(h.temp);

    const feelsSpan = document.createElement("span");
    feelsSpan.className = "hour-feels";
    feelsSpan.textContent = `Feels ${fmtTemp(h.feelsLike)}`;

    const popSpan = document.createElement("span");
    popSpan.className = "hour-pop";
    popSpan.textContent = `${h.isSnow ? "❄️" : "💧"} ${h.precipProb ?? 0}%`;

    item.append(timeSpan, iconSpan, tempStrong, feelsSpan, popSpan);

    if (h.accum) {
      const accumSpan = document.createElement("span");
      accumSpan.className = "hour-accum";
      accumSpan.textContent = h.accum;
      item.appendChild(accumSpan);
    }

    hourlyEl.appendChild(item);
  });

  const dailyEl = document.getElementById("dailyList");
  dailyEl.replaceChildren();
  selectedPeriodKey = null;
  renderedPeriodMap.clear();

  const renderPeriodRow = (period, isNight, dayLabel, periodKey) => {
    const row = document.createElement("div");
    row.className = `period-row ${isNight ? "night-period" : "day-period"}`;
    row.dataset.periodKey = periodKey;

    renderedPeriodMap.set(periodKey, {
      headerTitle: period.periodTitle || `${dayLabel} ${isNight ? "Night" : "Day"}`,
      icon: period.icon,
      tempLabel:
        period.temp !== null && period.temp !== undefined
          ? `${isNight ? "Low" : "High"} ${Math.round(period.temp)}°`
          : "",
      textSummary: period.textSummary || period.description || ""
    });

    const badge = document.createElement("span");
    badge.className = "period-badge";
    badge.textContent = isNight ? "🌙 Night" : "☀️ Day";

    const iconSpan = document.createElement("span");
    iconSpan.className = "period-icon";
    iconSpan.setAttribute("aria-hidden", "true");
    iconSpan.innerHTML = getWeatherIconSvg(period.icon);

    const descSpan = document.createElement("span");
    descSpan.className = "period-desc muted";
    descSpan.textContent = period.description;

        const popSpan = document.createElement("span");
    popSpan.className = "period-pop";
    const popIcon = period.isSnow ? "❄️" : "💧";
    const popLine = document.createElement("span");
    popLine.textContent =
      period.precipProb !== null && period.precipProb !== undefined
        ? `${popIcon} ${period.precipProb}%`
        : `${popIcon} --%`;
    popSpan.appendChild(popLine);

    if (period.accum) {
      const accumLine = document.createElement("span");
      accumLine.className = "period-accum";
      accumLine.textContent = period.accum;
      popSpan.appendChild(accumLine);
    }

    const tempStrong = document.createElement("strong");
    tempStrong.className = "period-temp";
    tempStrong.textContent = fmtTemp(period.temp);

    row.append(badge, iconSpan, descSpan, popSpan, tempStrong);
    return row;
  };

    const allTemps = weather.daily
    .flatMap((d) => [d.day?.temp, d.night?.temp])
    .filter((t) => t !== null && t !== undefined && Number.isFinite(Number(t)))
    .map(Number);
  const weekMin = allTemps.length ? Math.min(...allTemps) : 0;
  const weekMax = allTemps.length ? Math.max(...allTemps) : 1;
  const weekSpan = Math.max(1, weekMax - weekMin);

    weather.daily.forEach((d, dayIdx) => {
    const group = document.createElement("div");
    group.className = "day-group";

    const headerRow = document.createElement("div");
    headerRow.className = "day-header-row";

    const heading = document.createElement("div");
    heading.className = "day-heading";
    heading.textContent = d.label;
    headerRow.appendChild(heading);

    const dayTemps = [d.day?.temp, d.night?.temp]
      .filter((t) => t !== null && t !== undefined && Number.isFinite(Number(t)))
      .map(Number);

    if (dayTemps.length) {
      const low = Math.min(...dayTemps);
      const high = Math.max(...dayTemps);
      const leftPct = ((low - weekMin) / weekSpan) * 100;
      const widthPct = Math.max(10, ((high - low) / weekSpan) * 100);

      const rangeWrap = document.createElement("div");
      rangeWrap.className = "day-range-wrap";

      const minSpan = document.createElement("span");
      minSpan.className = "day-range-min";
      minSpan.textContent = fmtTemp(low);

      const track = document.createElement("div");
      track.className = "day-range-track";

      const fill = document.createElement("div");
      fill.className = "day-range-fill";
      fill.style.left = `${leftPct.toFixed(1)}%`;
      fill.style.width = `${Math.min(100 - leftPct, widthPct).toFixed(1)}%`;

      track.appendChild(fill);

      fill.style.background = getTempRangeGradient(low, high);

      if (dayIdx === 0 && cur.temp !== null && cur.temp !== undefined && Number.isFinite(Number(cur.temp))) {
        const clampedTemp = Math.min(weekMax, Math.max(weekMin, Number(cur.temp)));
        const dotPct = ((clampedTemp - weekMin) / weekSpan) * 100;
        const dot = document.createElement("div");
        dot.className = "day-range-dot";
        dot.style.left = `${dotPct.toFixed(1)}%`;
        track.appendChild(dot);
      }

      const maxSpan = document.createElement("span");
      maxSpan.className = "day-range-max";
      maxSpan.textContent = fmtTemp(high);

      rangeWrap.append(minSpan, track, maxSpan);
      headerRow.appendChild(rangeWrap);
    }

    group.appendChild(headerRow);

    if (d.day) group.appendChild(renderPeriodRow(d.day, false, d.label, `${dayIdx}-day`));
    if (d.night) group.appendChild(renderPeriodRow(d.night, true, d.label, `${dayIdx}-night`));

    dailyEl.appendChild(group);
  });
}

async function loadRadarTimeline() {
  const token = ++radarLoadToken;
  radarFrames.forEach((f) => {
    if (f.layer) map.removeLayer(f.layer);
  });
  radarFrames = [];

  try {
    const rvApi = makeUrl(["api", "rainviewer", "com"], "public/weather-maps.json");
    const res = await fetch(rvApi);
    if (!res.ok) throw new Error(`RainViewer HTTP ${res.status}`);
    const data = await res.json();
    if (token !== radarLoadToken) return;

    const host = data.host || makeUrl(["tilecache", "rainviewer", "com"], "");
    const cleanHost = host.replace(/\/+$/, "");
    const past = (data.radar?.past || []).slice(-12); // Full past 2 hours (every 10 min)
    const useRetina = (window.devicePixelRatio || 1) >= 2;
    const tilePx = useRetina ? 512 : 256;

    past.forEach((item) => {
      // Color scheme 2 = Universal Blue/Green/Yellow/Red intensity; 1_1 = smooth + snow enabled
      const url = `${cleanHost}${item.path}/${tilePx}/{z}/{x}/{y}/2/1_1.png`;
      const layer = L.tileLayer(url, {
        tileSize: tilePx,
        zoomOffset: useRetina ? -1 : 0,
        opacity: 0,
        zIndex: 10,
        maxNativeZoom: useRetina ? 8 : 7,
        maxZoom: 16
      }).addTo(map);
      radarFrames.push({ time: new Date(item.time * 1000), layer });
    });

    const slider = document.getElementById("radarSlider");
    slider.max = Math.max(0, radarFrames.length - 1);

    if (!radarFrames.length) {
      slider.value = 0;
      document.getElementById("radarTime").textContent = "--:--";
      return;
    }

    currentFrameIdx = radarFrames.length - 1;
    showRadarFrame(currentFrameIdx);
    startRadarLoop();
  } catch (err) {
    console.warn("Radar timeline unavailable", err);
  }
}

function showRadarFrame(idx) {
  if (!radarFrames.length) return;
  currentFrameIdx = idx;

  radarFrames.forEach((f, i) => {
    f.layer.setOpacity(i === idx ? 0.65 : 0);
  });

  const frame = radarFrames[idx];
  document.getElementById("radarSlider").value = idx;
  document.getElementById("radarTime").textContent = frame.time.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true
  });

  const badge = document.getElementById("radarBadge");
  if (badge) {
    badge.textContent = idx === radarFrames.length - 1 ? "LATEST" : "PAST RADAR";
    badge.className = "badge past";
  }
}

function renderRadarLegend() {
  const legendEl = document.getElementById("radarLegend");
  if (!legendEl) return;
  legendEl.replaceChildren();

  const scale = document.createElement("div");
  scale.className = "radar-legend-scale";
  const lightLabel = document.createElement("span");
  lightLabel.className = "radar-legend-label";
  lightLabel.textContent = "Light";
  const bar = document.createElement("div");
  bar.className = "radar-legend-bar";
  bar.setAttribute("aria-label", "Precipitation intensity from light blue/green to heavy red");
  const heavyLabel = document.createElement("span");
  heavyLabel.className = "radar-legend-label";
  heavyLabel.textContent = "Heavy";
  scale.append(lightLabel, bar, heavyLabel);
  legendEl.appendChild(scale);
}

function startRadarLoop() {
  if (radarTimer) clearInterval(radarTimer);
  radarTimer = setInterval(() => {
    if (!isPlaying || !radarFrames.length) return;
    const next = (currentFrameIdx + 1) % radarFrames.length;
    showRadarFrame(next);
  }, 850);
}
function renderTabs() {
  const tabsEl = document.getElementById("locationTabs");
  tabsEl.replaceChildren();

  const gpsBtn = document.createElement("button");
  gpsBtn.className = `tab-btn ${activeLocation.id === "gps" ? "active" : ""}`;
  gpsBtn.textContent = `📍 ${gpsLocation.name}`;
  gpsBtn.onclick = () => selectLocation(gpsLocation);
  tabsEl.appendChild(gpsBtn);

  savedLocations.forEach((loc, index) => {
    const btn = document.createElement("button");
    btn.className = `tab-btn ${activeLocation.id === loc.id ? "active" : ""}`;
    btn.append(document.createTextNode(`${loc.name} `));

    const removeSpan = document.createElement("span");
    removeSpan.className = "tab-remove";
    removeSpan.textContent = "×";
    removeSpan.onclick = (e) => {
      e.stopPropagation();
      removeSavedLocation(index);
    };

    btn.appendChild(removeSpan);
    btn.onclick = () => selectLocation(loc);
    tabsEl.appendChild(btn);
  });

  const addBtn = document.getElementById("openAddModalBtn");
  addBtn.disabled = savedLocations.length >= MAX_SAVED;
  document.getElementById("savedCount").textContent = savedLocations.length;
}

function removeSavedLocation(index) {
  const removed = savedLocations[index];
  savedLocations.splice(index, 1);
  localStorage.setItem("savedWeatherLocs", JSON.stringify(savedLocations));
  if (activeLocation.id === removed.id) {
    selectLocation(gpsLocation);
  } else {
    renderTabs();
  }
}

function switchView(viewName) {
  const isRadar = viewName === "radar";

  document.getElementById("forecastView").classList.toggle("hidden", isRadar);
  document.getElementById("radarView").classList.toggle("hidden", !isRadar);

  const forecastBtn = document.getElementById("navForecastBtn");
  const radarBtn = document.getElementById("navRadarBtn");
  forecastBtn.classList.toggle("active", !isRadar);
  forecastBtn.setAttribute("aria-pressed", String(!isRadar));
  radarBtn.classList.toggle("active", isRadar);
  radarBtn.setAttribute("aria-pressed", String(isRadar));

  window.scrollTo(0, 0);

  if (isRadar && map) {
    map.invalidateSize({ animate: false });
    map.setView([activeLocation.lat, activeLocation.lon], map.getZoom() || 7, { animate: false });
    if (radarDirty) {
      radarDirty = false;
      loadRadarTimeline();
    }
  }
}

function setupUIEvents() {
  document.getElementById("navForecastBtn").onclick = () => switchView("forecast");
  document.getElementById("navRadarBtn").onclick = () => switchView("radar");

  const hourlyListEl = document.getElementById("hourlyList");
  if (hourlyListEl) {
    hourlyListEl.addEventListener("click", (e) => {
      const card = e.target.closest(".hour-item");
      if (!card || !hourlyListEl.contains(card)) return;
      const idx = Number.parseInt(card.dataset.hourIdx, 10);
      if (Number.isNaN(idx)) return;
      if (selectedHourIndex === idx) {
        closeHourlyDetailStrip();
      } else {
        selectedHourIndex = idx;
        renderHourlyDetailStrip(idx);
      }
    });
  }

  const dailyListEl = document.getElementById("dailyList");
  if (dailyListEl) {
    dailyListEl.addEventListener("click", (e) => {
      const row = e.target.closest(".period-row");
      if (!row || !dailyListEl.contains(row)) return;

      dailyListEl.querySelectorAll(".period-detail-drawer").forEach((el) => el.remove());
      dailyListEl.querySelectorAll(".period-row.is-selected").forEach((el) => el.classList.remove("is-selected"));

      const key = row.dataset.periodKey;
      if (!key || selectedPeriodKey === key) {
        selectedPeriodKey = null;
        return;
      }

      const data = renderedPeriodMap.get(key);
      if (!data) {
        selectedPeriodKey = null;
        return;
      }

      selectedPeriodKey = key;
      row.classList.add("is-selected");

      const drawer = document.createElement("div");
      drawer.className = "period-detail-drawer";

      const header = document.createElement("div");
      header.className = "period-detail-header";

      const titleEl = document.createElement("strong");
      titleEl.textContent = data.headerTitle;

      const metaEl = document.createElement("span");
      metaEl.className = "period-detail-meta";

      const iconEl = document.createElement("span");
      iconEl.className = "period-detail-icon";
      iconEl.setAttribute("aria-hidden", "true");
      iconEl.innerHTML = getWeatherIconSvg(data.icon);

      const tempEl = document.createElement("strong");
      tempEl.textContent = data.tempLabel;

      metaEl.append(iconEl, tempEl);
      header.append(titleEl, metaEl);

      const body = document.createElement("div");
      body.className = "period-detail-text";
      const p = document.createElement("p");
      p.textContent = data.textSummary;
      body.appendChild(p);

      drawer.append(header, body);
      row.insertAdjacentElement("afterend", drawer);
    });
  }

  renderRadarLegend();

  document.getElementById("playPauseBtn").onclick = () => {
    isPlaying = !isPlaying;
    document.getElementById("playPauseBtn").textContent = isPlaying ? "Pause" : "Play";
  };

  document.getElementById("radarSlider").oninput = (e) => {
    isPlaying = false;
    document.getElementById("playPauseBtn").textContent = "Play";
    showRadarFrame(parseInt(e.target.value, 10));
  };

  const modal = document.getElementById("addModal");
  document.getElementById("openAddModalBtn").onclick = () => {
    document.getElementById("searchResults").replaceChildren();
    document.getElementById("citySearchInput").value = "";
    modal.classList.remove("hidden");
  };

  document.getElementById("closeModalBtn").onclick = () => modal.classList.add("hidden");

  document.getElementById("searchCityBtn").onclick = searchCities;
  document.getElementById("citySearchInput").onkeydown = (e) => {
    if (e.key === "Enter") searchCities();
  };
}

async function searchCities() {
  const query = document.getElementById("citySearchInput").value.trim();
  if (!query) return;

  const resEl = document.getElementById("searchResults");
  resEl.replaceChildren();
  const loadingLi = document.createElement("li");
  loadingLi.textContent = "Searching...";
  resEl.appendChild(loadingLi);

  try {
    const host = ["geocoding-api", "open-meteo", "com"].join(".");
    const url = `https://${host}/v1/search?name=${encodeURIComponent(query)}&count=5&language=en&format=json`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();

    resEl.replaceChildren();
    if (!data.results || !data.results.length) {
      const emptyLi = document.createElement("li");
      emptyLi.textContent = "No cities found.";
      resEl.appendChild(emptyLi);
      return;
    }

    data.results.forEach(place => {
      const li = document.createElement("li");
      const region = [place.admin1, place.country].filter(Boolean).join(", ");
      li.textContent = `${place.name} (${region})`;
      li.onclick = () => {
        const newLoc = {
          id: `${place.latitude}_${place.longitude}`,
          name: place.name,
          lat: place.latitude,
          lon: place.longitude
        };
        const existing = savedLocations.find((l) => l.id === newLoc.id);
        if (existing) {
          document.getElementById("addModal").classList.add("hidden");
          selectLocation(existing);
          return;
        }
        if (savedLocations.length < MAX_SAVED) {
          savedLocations.push(newLoc);
          localStorage.setItem("savedWeatherLocs", JSON.stringify(savedLocations));
          document.getElementById("addModal").classList.add("hidden");
          selectLocation(newLoc);
        }
      };
      resEl.appendChild(li);
    });
  } catch (err) {
    resEl.replaceChildren();
    const errLi = document.createElement("li");
    errLi.textContent = `Error: ${err.message}`;
    resEl.appendChild(errLi);
  }
}

if (typeof L !== "undefined" && document.readyState !== "loading") {
  initApp();
}
