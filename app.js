const MAX_SAVED = 3;
const FALLBACK_LOC = { id: "gps", name: "My Location (Simcoe)", lat: 42.8334, lon: -80.3000, isGps: true };
const ECCC_BBOX_DEG = 1.5;
const ECCC_MAX_STATION_KM = 150;
const AUTO_REFRESH_MS = 10 * 60 * 1000;

let savedLocations = JSON.parse(localStorage.getItem("savedWeatherLocs")) || [];
let gpsLocation = { ...FALLBACK_LOC };
let activeLocation = gpsLocation;
let lastFetchTime = 0;

let map, radarLayers = [];
let radarFrames = [];
let currentFrameIdx = 0;
let isPlaying = true;
let radarTimer = null;
let activePastLayerName = null;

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

function makeUrl(hostParts, path) {
  return `https://${hostParts.join(".")}/${path}`;
}

document.addEventListener("DOMContentLoaded", () => {
  initMap();
  setupUIEvents();
  renderTabs();
  detectGPS();
});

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
  const osmHost = ["tile", "openstreetmap", "org"].join(".");
  L.tileLayer(`https://${osmHost}/{z}/{x}/{y}.png`, {
    attribution: "&copy; OpenStreetMap",
    maxZoom: 12
  }).addTo(map);
}

function detectGPS(options = {}) {
  if (!navigator.geolocation) {
    selectLocation(gpsLocation, options);
    return;
  }
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      gpsLocation.lat = pos.coords.latitude;
      gpsLocation.lon = pos.coords.longitude;
      gpsLocation.name = "My Location";
      renderTabs();
      selectLocation(gpsLocation, options);
    },
    () => {
      selectLocation(gpsLocation, options);
    },
    { timeout: 8000 }
  );
}

function selectLocation(loc, options = {}) {
  activeLocation = loc;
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
  const bbox = `${lon - ECCC_BBOX_DEG},${lat - ECCC_BBOX_DEG},${lon + ECCC_BBOX_DEG},${lat + ECCC_BBOX_DEG}`;
  const url = `${base}?f=json&bbox=${bbox}&limit=100`;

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

  return nearest ? { feature: nearest, distanceKm: minDist } : null;
}

function extractEcccPop(forecast) {
  const explicitPop = forecast.abbreviatedForecast?.pop?.value?.en;
  if (explicitPop !== undefined && explicitPop !== null) return Number(explicitPop);

  const text = forecast.cloudPrecip?.en || forecast.textSummary?.en || "";
  const match = text.match(/(\d+)\s*percent/i);
  return match ? parseInt(match[1], 10) : null;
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
  const windDirection = readEcccValue(cur.wind?.direction) ?? readEcccValue(hourlyRaw[0]?.wind?.direction);
  const humidity = readEcccNumber(cur.relativeHumidity);
  const precipProb = readEcccValue(hourlyRaw[0]?.lop) ?? 0;
  const isSnow =
    (temp !== null && temp <= 0) ||
    /snow|flurries|blizzard|ice|freezing|pellets/i.test(description);

  const hourly = hourlyRaw.slice(0, 24).map((h) => ({
    time: h.timestamp,
    temp: h.temperature?.value?.en ?? null,
    precipProb: h.lop?.value?.en ?? 0
  }));

  const daily = [];
  for (const f of forecastsRaw) {
    const periodName = f.period?.textForecastName?.en || "";
    const tempObj = Array.isArray(f.temperatures?.temperature)
      ? f.temperatures.temperature[0]
      : f.temperatures?.temperature;
    const tempClass = tempObj?.class?.en;
    const tempVal = tempObj?.value?.en ?? null;
    const desc = f.abbreviatedForecast?.textSummary?.en || "";
    const pop = extractEcccPop(f);
    const isNight = tempClass === "low" || /night|tonight/i.test(periodName);

    if (isNight) {
      if (daily.length === 0) {
        daily.push({
          label: periodName || "Tonight",
          description: desc,
          precipProb: pop,
          tempMax: null,
          tempMin: tempVal
        });
      } else {
        const prev = daily[daily.length - 1];
        if (prev.tempMin === null) {
          prev.tempMin = tempVal;
          if (pop !== null) {
            prev.precipProb = prev.precipProb !== null ? Math.max(prev.precipProb, pop) : pop;
          }
        }
      }
    } else if (daily.length < 7) {
      daily.push({
        label: abbreviateDayLabel(periodName),
        description: desc,
        precipProb: pop,
        tempMax: tempVal,
        tempMin: null
      });
    }
  }

  const alerts = (Array.isArray(props.warnings) ? props.warnings : []).map((w) => ({
    type: (w.type?.en || "statement").toLowerCase(),
    description: w.description?.en || "Weather Alert",
    text: readEcccValue(w.text) || readEcccValue(w.summary) || readEcccValue(w.message) || null,
    url: w.url?.en || "https://weather.gc.ca/warnings/index_e.html",
    eventIssue: w.eventIssue?.en || null,
    expiryTime: w.expiryTime?.en || null
  }));

  return {
    source: "eccc",
    stationName: props.name?.en || "Environment Canada",
    current: { temp, feelsLike, description, windSpeed, windDirection, humidity, precipProb, isSnow },
    hourly,
    daily: daily.slice(0, 7),
    alerts
  };
}

function normalizeOpenMeteoWeather(data) {
  const cur = data.current || {};
  const isSnow = cur.temperature_2m <= 0 || [71, 73, 75, 77, 85, 86].includes(cur.weather_code);

  const nowIdx = data.hourly.time.findIndex((t) => new Date(t) >= new Date());
  const start = nowIdx >= 0 ? nowIdx : 0;
  const hourly = [];
  for (let i = start; i < Math.min(start + 24, data.hourly.time.length); i++) {
    hourly.push({
      time: data.hourly.time[i],
      temp: data.hourly.temperature_2m[i],
      precipProb: data.hourly.precipitation_probability[i] ?? 0
    });
  }

  const daily = data.daily.time.map((dateStr, i) => {
    const date = new Date(dateStr + "T12:00:00");
    return {
      label: i === 0 ? "Today" : date.toLocaleDateString([], { weekday: "short" }),
      description: WMO_CODES[data.daily.weather_code[i]] || "",
      precipProb: data.daily.precipitation_probability_max[i] ?? 0,
      tempMax: data.daily.temperature_2m_max[i],
      tempMin: data.daily.temperature_2m_min[i]
    };
  });

  return {
    source: "open-meteo",
    stationName: null,
    current: {
      temp: cur.temperature_2m,
      feelsLike: cur.apparent_temperature,
      description: WMO_CODES[cur.weather_code] || "Conditions",
      windSpeed: cur.wind_speed_10m,
      windDirection: null,
      humidity: cur.relative_humidity_2m,
      precipProb: cur.precipitation_probability ?? 0,
      isSnow
    },
    hourly,
    daily,
    alerts: []
  };
}

async function fetchOpenMeteoHumidity(lat, lon) {
  const base = makeUrl(["api", "open-meteo", "com"], "v1/forecast");
  const url = `${base}?latitude=${lat}&longitude=${lon}&current=relative_humidity_2m`;
  const res = await fetch(url);
  if (!res.ok) return null;
  const data = await res.json();
  const rh = data?.current?.relative_humidity_2m;
  return typeof rh === "number" && Number.isFinite(rh) ? rh : null;
}

async function fetchWeather(loc, options = {}) {
  document.getElementById("cityName").textContent = loc.name;

  try {
    const eccc = await fetchNearestEcccStation(loc.lat, loc.lon);
    if (eccc) {
      const weather = normalizeEcccWeather(eccc.feature);
      if (weather.current.humidity === null || weather.current.humidity === undefined) {
        try {
          const fallbackRh = await fetchOpenMeteoHumidity(loc.lat, loc.lon);
          if (fallbackRh !== null) {
            weather.current.humidity = fallbackRh;
          }
        } catch (rhErr) {
          console.warn("Open-Meteo humidity fallback failed", rhErr);
        }
      }
      renderWeather(weather, options);
      return;
    }
  } catch (err) {
    console.warn("Environment Canada GeoMet unavailable, falling back to Open-Meteo", err);
  }

  const base = makeUrl(["api", "open-meteo", "com"], "v1/forecast");
  const params = `latitude=${loc.lat}&longitude=${loc.lon}&current=temperature_2m,relative_humidity_2m,apparent_temperature,precipitation_probability,weather_code,wind_speed_10m&hourly=temperature_2m,precipitation_probability,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=7`;

  try {
    const res = await fetch(`${base}?${params}`);
    if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`);
    const data = await res.json();
    renderWeather(normalizeOpenMeteoWeather(data), options);
  } catch (err) {
    renderAlerts([]);
    document.getElementById("weatherDesc").textContent = "Failed to load weather";
    document.getElementById("dataSource").classList.add("hidden");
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
    const typeClass = ["warning", "watch", "statement", "advisory"].includes(alert.type)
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

    const bodyText = document.createElement("p");
    bodyText.textContent = alert.text || `${alert.description} in effect for this area.`;
    details.appendChild(bodyText);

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

    const link = document.createElement("a");
    link.className = "alert-link";
    link.href = alert.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "Full Environment Canada bulletin ↗";
    link.onclick = (e) => e.stopPropagation();
    details.appendChild(link);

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

function renderWeather(weather, options = {}) {
  lastFetchTime = Date.now();
  const cur = weather.current;
  const desiredPastLayer = cur.isSnow ? "RADAR_1KM_RSNO" : "RADAR_1KM_RRAI";

  if (options.forceRadar || desiredPastLayer !== activePastLayerName) {
    activePastLayerName = desiredPastLayer;
    loadRadarTimeline(desiredPastLayer);
  }

  const fmtTemp = (v) => (v !== null && v !== undefined ? `${Math.round(v)}°` : "--°");

  document.getElementById("currentTemp").textContent = fmtTemp(cur.temp);
  document.getElementById("feelsLike").textContent = `Feels ${fmtTemp(cur.feelsLike)}`;
  document.getElementById("weatherDesc").textContent = cur.description;
  document.getElementById("windSpeed").textContent =
    cur.windSpeed !== null && cur.windSpeed !== undefined
      ? `${Math.round(cur.windSpeed)} km/h${cur.windDirection ? ` ${cur.windDirection}` : ""}`
      : "-- km/h";
  document.getElementById("humidity").textContent = cur.humidity !== null && cur.humidity !== undefined ? `${Math.round(Number(cur.humidity))}%` : "--%";
  document.getElementById("precipProb").textContent = `${cur.precipProb ?? 0}%`;

  const sourceEl = document.getElementById("dataSource");
  sourceEl.textContent = weather.source === "eccc" ? `ECCC • ${weather.stationName}` : "Open-Meteo";
  sourceEl.classList.remove("hidden");

  renderAlerts(weather.alerts);

  const hourlyEl = document.getElementById("hourlyList");
  hourlyEl.replaceChildren();
  for (const h of weather.hourly) {
    const item = document.createElement("div");
    item.className = "hour-item";

    const timeSpan = document.createElement("span");
    timeSpan.className = "muted";
    timeSpan.textContent = new Date(h.time).toLocaleTimeString([], { hour: "numeric" });

    const tempStrong = document.createElement("strong");
    tempStrong.textContent = fmtTemp(h.temp);

    const popSpan = document.createElement("span");
    popSpan.style.color = "var(--accent)";
    popSpan.style.fontSize = "0.75rem";
    popSpan.textContent = `💧${h.precipProb ?? 0}%`;

    item.append(timeSpan, tempStrong, popSpan);
    hourlyEl.appendChild(item);
  }

  const dailyEl = document.getElementById("dailyList");
  dailyEl.replaceChildren();
  for (const d of weather.daily) {
    const row = document.createElement("div");
    row.className = "day-row";

    const daySpan = document.createElement("span");
    daySpan.style.width = "60px";
    daySpan.style.fontWeight = "600";
    daySpan.textContent = d.label;

    const descSpan = document.createElement("span");
    descSpan.className = "muted";
    descSpan.style.flex = "1";
    descSpan.textContent = d.description;

    const popSpan = document.createElement("span");
    popSpan.style.color = "var(--accent)";
    popSpan.style.width = "48px";
    popSpan.style.textAlign = "right";
    popSpan.style.fontSize = "0.85rem";
    popSpan.textContent = d.precipProb !== null && d.precipProb !== undefined ? `💧${d.precipProb}%` : "💧--%";

    const tempSpan = document.createElement("span");
    tempSpan.style.width = "76px";
    tempSpan.style.textAlign = "right";
    const maxStrong = document.createElement("strong");
    maxStrong.textContent = fmtTemp(d.tempMax);
    const minMuted = document.createElement("span");
    minMuted.className = "muted";
    minMuted.textContent = fmtTemp(d.tempMin);
    tempSpan.append(maxStrong, " / ", minMuted);

    row.append(daySpan, descSpan, popSpan, tempSpan);
    dailyEl.appendChild(row);
  }
}

async function parseGeoMetTimes(wmsUrl, layerName) {
  const capUrl = `${wmsUrl}?service=WMS&version=1.3.0&request=GetCapabilities&layers=${layerName}`;
  const res = await fetch(capUrl);
  const text = await res.text();
  const xml = new DOMParser().parseFromString(text, "text/xml");
  const dimEl = xml.querySelector("Dimension[name='time']");
  if (!dimEl || !dimEl.textContent) return [];

  const [startStr, endStr, stepStr] = dimEl.textContent.trim().split("/");
  const startMs = Date.parse(startStr);
  const endMs = Date.parse(endStr);
  const stepMins = parseInt(stepStr.replace(/\D/g, ""), 10) || 6;

  const times = [];
  for (let t = startMs; t <= endMs; t += stepMins * 60000) {
    times.push(t);
  }
  return times;
}

async function loadRadarTimeline(pastLayerName = "RADAR_1KM_RRAI") {
  radarFrames.forEach(f => map.removeLayer(f.layer));
  radarFrames = [];

  const ecccHost = ["geo", "weather", "gc", "ca"].join(".");
  const wmsUrl = `https://${ecccHost}/geomet`;

  // 1. Past ~2 Hours from Environment Canada (Auto-switched Rain or Snow intensity)
  try {
    const pastTimes = await parseGeoMetTimes(wmsUrl, pastLayerName);
    const recentPast = pastTimes.slice(-20).filter((_, idx) => idx % 2 === 1);

    recentPast.forEach(t => {
      const isoTime = new Date(t).toISOString().split(".")[0] + "Z";
      const layer = L.tileLayer.wms(wmsUrl, {
        layers: pastLayerName,
        format: "image/png",
        transparent: true,
        version: "1.3.0",
        crs: L.CRS.EPSG3857,
        opacity: 0,
        zIndex: 10,
        time: isoTime
      }).addTo(map);

      radarFrames.push({ type: "past", time: new Date(t), layer });
    });
  } catch (e) {
    console.warn("GeoMet past radar unavailable", e);
  }

  // 2. Future ~90 Min Extrapolation (Radar_1km_dBZ-Extrapolation)
  try {
    const futureTimes = await parseGeoMetTimes(wmsUrl, "Radar_1km_dBZ-Extrapolation");
    futureTimes.forEach(t => {
      const isoTime = new Date(t).toISOString().split(".")[0] + "Z";
      const layer = L.tileLayer.wms(wmsUrl, {
        layers: "Radar_1km_dBZ-Extrapolation",
        format: "image/png",
        transparent: true,
        version: "1.3.0",
        crs: L.CRS.EPSG3857,
        opacity: 0,
        zIndex: 10,
        time: isoTime
      }).addTo(map);

      radarFrames.push({ type: "future", time: new Date(t), layer });
    });
  } catch (e) {
    console.warn("GeoMet future radar unavailable", e);
  }

  const slider = document.getElementById("radarSlider");
  slider.max = Math.max(0, radarFrames.length - 1);
  currentFrameIdx = 0;
  showRadarFrame(0);
  startRadarLoop();
}

function showRadarFrame(idx) {
  if (!radarFrames.length) return;
  currentFrameIdx = idx;

  radarFrames.forEach((f, i) => {
    f.layer.setOpacity(i === idx ? 0.75 : 0);
  });

  const frame = radarFrames[idx];
  document.getElementById("radarSlider").value = idx;
  document.getElementById("radarTime").textContent = frame.time.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  const badge = document.getElementById("radarBadge");
  if (frame.type === "past") {
    badge.textContent = "PAST RADAR";
    badge.className = "badge past";
  } else {
    badge.textContent = "FUTURE FORECAST";
    badge.className = "badge future";
  }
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

function setupUIEvents() {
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
        if (savedLocations.length < MAX_SAVED) {
          const newLoc = {
            id: `${place.latitude}_${place.longitude}`,
            name: place.name,
            lat: place.latitude,
            lon: place.longitude
          };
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
