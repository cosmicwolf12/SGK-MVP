"use strict";

const NUMBER_FORMAT = new Intl.NumberFormat("ru-RU");
const SAMARA_PLACES = [
  ["Самара", [50.111, 53.195]], ["Вся область", [50.7, 53.23], 7],
  ["Тольятти", [49.416, 53.51]], ["Сызрань", [48.472, 53.155]],
  ["Кинель", [50.65, 53.223]], ["Похвистнево", [52.126, 53.651]],
  ["Кошки", [50.467, 54.202]], ["Большая Глушица", [50.474, 52.387]],
];
const CRS_OPTIONS = [
  ["EPSG:4326", "WGS 84 (EPSG:4326) — GeoJSON и XML в градусах"],
  ["EPSG:32639", "UTM 39N (EPSG:32639) — Самарская обл."],
  ["EPSG:32638", "UTM 38N (EPSG:32638)"],
  ["EPSG:32637", "UTM 37N (EPSG:32637) — центр РФ"],
];

function cadastralDetails(properties) {
  const rows = [
    ["Кадастровый номер", properties.cadastral_number],
    ["Адрес", properties.address],
    ["Категория земель", properties.category],
    ["Вид использования", properties.vri],
    ["Обновлено", properties.updated],
    ["Площадь по ЕГРН, м²", properties.declared_area ? NUMBER_FORMAT.format(properties.declared_area) : ""],
    ["Слой", properties.layer_name],
  ].filter(([, value]) => value);
  return rows.map(([label, value]) =>
    `<div class="cadastre-detail"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`,
  ).join("");
}

function extractPolygon(payload) {
  if (!payload) return null;
  if (payload.type === "Polygon" || payload.type === "MultiPolygon") return payload;
  if (payload.type === "Feature") return extractPolygon(payload.geometry);
  if (payload.type === "FeatureCollection") {
    for (const feature of payload.features || []) {
      const geometry = extractPolygon(feature);
      if (geometry) return geometry;
    }
  }
  return null;
}

function downloadJson(filename, payload) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/geo+json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

function polygonParts(geometry) {
  return geometry.type === "MultiPolygon" ? geometry.coordinates : [geometry.coordinates];
}

function polygonBounds(geometries) {
  return EvaMaps.LngLatBounds.fromLngLats(geometries.flatMap(polygonParts).flatMap(rings => rings[0]));
}

// One EvaMaps canvas layer per dataset, not a separate SVG for each of 2,000 parcels.
// Cache paths in the initial viewport and transform them together when the map moves.
function polygonOverlay(style, zIndex) {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  canvas.className = "cadastre-polygons";
  let features = [], shapes = [], origin, zoom, redraw;
  let offset, scale;
  return {
    onAdd(element, requestRender) {
      element.style.pointerEvents = "none";
      element.style.zIndex = zIndex;
      element.append(canvas);
      redraw = requestRender;
    },
    onRemove() {
      canvas.remove();
      redraw = null;
      shapes = [];
      origin = null;
    },
    setFeatures(rows) {
      features = rows;
      origin = null;
      shapes = [];
      redraw?.();
    },
    onRender(view) {
      const dpr = Math.min(2, window.devicePixelRatio);
      const width = Math.round(view.width * dpr), height = Math.round(view.height * dpr);
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      ctx.clearRect(0, 0, width, height);
      if (!features.length) return;
      if (!origin) {
        origin = view.center;
        zoom = view.zoom;
        const center = view.project(origin);
        for (const feature of features) {
          const paint = typeof style === "function" ? style(feature) : style;
          for (const rings of polygonParts(feature.geometry)) {
            const path = new Path2D();
            for (const ring of rings) {
              for (const [index, coord] of ring.entries()) {
                const p = view.project(coord);
                if (index) path.lineTo(p.x - center.x, p.y - center.y);
                else path.moveTo(p.x - center.x, p.y - center.y);
              }
              path.closePath();
            }
            shapes.push({ feature, paint, path });
          }
        }
      }
      offset = view.locationPoint(origin);
      scale = 2 ** (view.zoom - zoom);
      ctx.save();
      ctx.setTransform(dpr * scale, 0, 0, dpr * scale, offset.x * dpr, offset.y * dpr);
      for (const { path, paint } of shapes) {
        ctx.fillStyle = paint.fillColor;
        ctx.globalAlpha = paint.fillOpacity;
        ctx.fill(path, "evenodd");
        ctx.globalAlpha = 1;
        ctx.strokeStyle = paint.color;
        ctx.lineWidth = paint.weight / scale;
        ctx.setLineDash(paint.dashed ? [4 / scale, 3 / scale] : []);
        ctx.stroke(path);
      }
      ctx.restore();
    },
    find(point) {
      if (!shapes.length) return null;
      const x = (point.x - offset.x) / scale, y = (point.y - offset.y) / scale;
      return shapes.findLast(({ path }) => ctx.isPointInPath(path, x, y, "evenodd"))?.feature;
    },
  };
}

async function renderCadastreMap() {
  const view = state.view;
  const objects = await api("/api/landfills");
  if (view !== state.view) return;
  const selected = objects.find(item => item.id === state.context.landfillId);
  content.innerHTML = `
    ${heading("Кадастровая карта", "Найдите объект реестра, проверьте границы и участки. Отчёты и план работ доступны в карточке объекта.")}
    <div class="card card-pad object-context registry-section"><div class="registry-actions"><label class="field">Объект реестра<select id="map-registry-object"><option value="">Все объекты</option>${objects.map(l => `<option value="${l.id}" ${l.id === selected?.id ? "selected" : ""}>${escapeHtml(l.name)}${l.polygon_json ? "" : " · границы ещё не указаны"}</option>`).join("")}</select></label>
      ${selected ? `<button class="btn btn-primary" data-nav="landfills" data-object="${selected.id}">Открыть карточку объекта</button><button class="btn" data-nav="upload" data-object="${selected.id}">Анализ материалов объекта</button>` : `<button class="btn" data-nav="landfills">Перейти в реестр</button>`}</div>
      <p class="registry-note">${selected ? `<strong>${escapeHtml(selected.name)}</strong> · ${selected.polygon_json ? "Границы объекта выделены на карте." : "Границ пока нет. Нарисуйте контур и сохраните его в карточку."}` : "Выберите объект в списке или нажмите на его метку. Без выбора объекта контур используется только для расчёта."}</p>
    </div>
    <div class="card card-pad cadastre-card">
      <div class="cadastre-toolbar">
        <form id="cadastre-search-form" class="cadastre-search-row">
          <input id="cadastre-query" type="search" minlength="3" maxlength="100" required
            placeholder="Кадастровый номер на экране или в загруженных слоях" aria-label="Кадастровый номер">
          <button id="cadastre-search-button" class="btn btn-primary" type="submit">Найти</button>
        </form>
        <div class="cadastre-actions">
          <button id="contour-draw" class="btn" type="button">Нарисовать контур</button>
          <button id="contour-finish" class="btn btn-primary" type="button" hidden>Завершить</button>
          <label class="btn cadastre-file-button">Контур из GeoJSON
            <input id="contour-file" type="file" accept=".geojson,.json" hidden>
          </label>
          <button id="contour-clear" class="btn" type="button" hidden>Сбросить</button>
        </div>
      </div>
      <div class="cadastre-online">
        <select id="samara-place" aria-label="Перейти к населённому пункту">
          ${SAMARA_PLACES.map(([name], i) => `<option value="${i}">${name}</option>`).join("")}
        </select>
        <label><input id="samara-enabled" type="checkbox" checked> Участки ГИСОГД</label>
        <label><input id="samara-numbers" type="checkbox" checked> Кадастровые номера</label>
        <span id="samara-hint" role="status"></span>
      </div>
      <div id="cadastre-status" class="cadastre-status" role="status"></div>
      <div class="cadastre-layout">
        <div id="cadastre-map" class="cadastre-map" role="application" aria-label="Кадастровая карта"></div>
        <aside class="cadastre-sidebar">
          <div id="cadastre-object" class="cadastre-object">
            <div class="empty-inline">Нажмите на участок, чтобы увидеть сведения.</div>
          </div>
          <details class="cadastre-section">
            <summary class="cadastre-results-heading"><strong>Загрузить КПТ / GeoJSON</strong><span id="layer-count">0</span></summary>
            <form id="layer-form" class="layer-form">
              <input id="layer-name" type="text" maxlength="100" placeholder="Название слоя (необязательно)" aria-label="Название слоя">
              <select id="layer-crs" aria-label="Система координат файла">
                ${CRS_OPTIONS.map(([value, label]) => `<option value="${value}">${escapeHtml(label)}</option>`).join("")}
              </select>
              <input id="layer-file" type="file" accept=".xml,.geojson,.json" required aria-label="Файл КПТ или GeoJSON">
              <button id="layer-submit" class="btn btn-primary" type="submit">Загрузить слой</button>
            </form>
            <div id="layer-list" class="layer-list"></div>
          </details>
        </aside>
      </div>
      <div id="contour-result" class="contour-result"></div>
      <div class="cadastre-attribution-note">
        <a href="https://gisogd.samregion.ru/ws/map/" target="_blank" rel="noopener">Онлайн-слой ГИСОГД</a> служит для просмотра. Площадь пересечений рассчитывается в UTM по загруженным файлам.
        Для МСК нужны официальные параметры пересчёта.
      </div>
    </div>`;

  const mapElement = document.querySelector("#cadastre-map");
  const E = window.EvaMaps;
  if (!E) {
    document.querySelector("#cadastre-status").textContent = "Не удалось загрузить EvaMaps.";
    return;
  }
  const map = new E.Map(mapElement, { center: SAMARA_PLACES[0][1], zoom: 17, maxZoom: 19, fullscreenControl: true });
  document.getElementById("map-registry-object").onchange = event => setPage("map", { landfillId: event.target.value });
  const registryLayer = E.layerGroup();
  for (const item of objects.filter(item => item.polygon_json)) {
    const geometry = JSON.parse(item.polygon_json);
    for (const rings of polygonParts(geometry)) {
      registryLayer.addLayer(E.polygon(rings, { color: item.id === selected?.id ? "#d9464d" : "#16856b", weight: 3, fillOpacity: 0.14 }));
    }
    const icon = document.createElement("button");
    icon.type = "button"; icon.className = "map-object-marker"; icon.textContent = item.name; icon.title = "Открыть карточку объекта";
    icon.addEventListener("click", event => { event.stopPropagation(); setPage("landfills", { landfillId: item.id }); });
    registryLayer.addLayer(E.marker([item.center_lon, item.center_lat], { icon }));
  }
  if (selected?.polygon_json) map.fitBounds(polygonBounds([JSON.parse(selected.polygon_json)]), { padding: 50, maxZoom: 18 });
  const themes = E.themeLayers();
  const satellite = new E.TileLayer({
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    attribution: "Esri World Imagery",
  });
  const nspdParcels = E.wmsLayer({
    url: "https://nspd.gov.ru/api/aeggis/v3/36048/wms",
    layers: "36048",
    format: "image/png",
    transparent: true,
    version: "1.3.0",
    attribution: "НСПД",
  });
  const osmContext = polygonOverlay(feature => feature.properties.building
    ? { color: "#8a5a00", weight: 1, fillColor: "#f5a623", fillOpacity: 0.3 }
    : { color: "#2e7d32", weight: 1, dashed: true, fillColor: "#66bb6a", fillOpacity: 0.12 }, 1);
  let osmToken = 0;
  let osmTimer = null;
  let osmController = null;
  let osmRequestKey = "";
  let osmCache = null;
  const parcelCache = [];
  let parcelTimer = null;
  let parcelController = null;
  let displayedParcelCache = null;
  const containsBounds = (outer, inner) => outer.west <= inner.west && outer.south <= inner.south
    && outer.east >= inner.east && outer.north >= inner.north;
  mapElement.addEventListener("pointermove", event => {
    if (!map.hasLayer(osmContext) || event.buttons) return;
    const rect = mapElement.getBoundingClientRect();
    const t = osmContext.find({ x: event.clientX - rect.left - mapElement.clientLeft, y: event.clientY - rect.top - mapElement.clientTop })?.properties;
    mapElement.title = t ? [t.building ? "Здание" : `Землепользование: ${t.landuse}`, t.name].filter(Boolean).join(" · ") : "";
  });
  const loadOsmContext = async () => {
    if (!map.hasLayer(osmContext) || map.getZoom() < 15) return;
    const bounds = map.getBounds();
    if (osmCache && osmCache.expiresAt > Date.now() && containsBounds(osmCache.bounds, bounds)) {
      osmRequestKey = "";
      osmController?.abort();
      osmController = null;
      osmContext.setFeatures(osmCache.features);
      return;
    }
    const box = `${bounds.south},${bounds.west},${bounds.north},${bounds.east}`;
    const requestKey = [bounds.south, bounds.west, bounds.north, bounds.east].map(value => value.toFixed(4)).join(",");
    if (requestKey === osmRequestKey) return;
    const token = ++osmToken;
    osmRequestKey = requestKey;
    osmController?.abort();
    osmController = new AbortController();
    const query = `[out:json][timeout:25];(way["landuse"](${box});way["building"](${box}););out geom 3000;`;
    try {
      const response = await fetch("https://overpass-api.de/api/interpreter", {
        method: "POST",
        body: "data=" + encodeURIComponent(query),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        signal: osmController.signal,
      });
      if (!response.ok) throw new Error(String(response.status));
      const data = await response.json();
      if (token !== osmToken) return;
      const features = data.elements.filter(el => el.geometry && el.geometry.length > 3).map(el => ({
        type: "Feature",
        properties: el.tags || {},
        geometry: { type: "Polygon", coordinates: [el.geometry.map(p => [p.lon, p.lat])] },
      }));
      osmCache = { bounds, features, expiresAt: Date.now() + 5 * 60 * 1000 };
      osmContext.setFeatures(features);
    } catch (error) {
      if (error.name !== "AbortError" && token === osmToken) {
        document.querySelector("#cadastre-status").textContent = "Справочный слой OSM временно недоступен.";
      }
    }
  };
  const scheduleOsmContext = () => {
    window.clearTimeout(osmTimer);
    osmToken += 1;
    osmRequestKey = "";
    osmController?.abort();
    osmController = null;
    if (!map.hasLayer(osmContext) || map.getZoom() < 15) {
      osmContext.setFeatures([]);
      mapElement.removeAttribute("title");
      return;
    }
    osmTimer = window.setTimeout(() => { void loadOsmContext(); }, 350);
  };
  const layers = E.layersControl(themes, {
    "Спутник Esri": satellite, "Участки НСПД": nspdParcels, "Здания и земли OSM": osmContext, "Реестр свалок": registryLayer,
  }, { overlaysOn: ["Реестр свалок"] }).addTo(map);
  map.on("moveend", scheduleOsmContext).on("resize", scheduleOsmContext);

  const status = document.querySelector("#cadastre-status");
  const objectElement = document.querySelector("#cadastre-object");
  const resultElement = document.querySelector("#contour-result");
  const layerList = document.querySelector("#layer-list");
  const drawButton = document.querySelector("#contour-draw");
  const finishButton = document.querySelector("#contour-finish");
  const clearButton = document.querySelector("#contour-clear");

  const parcelLayer = polygonOverlay({ color: "#1554c0", weight: 1.5, fillColor: "#4285f4", fillOpacity: 0.15 }, 2);
  const searchLayer = polygonOverlay({ color: "#e24b39", weight: 3, fillColor: "#ffb34f", fillOpacity: 0.3 }, 2);
  map.add(parcelLayer).add(searchLayer);
  let contourLayer = null;
  let overlapLayer = null;
  let drawing = false;
  let vertices = [];
  let draftLayer = null;
  let lastContour = null;
  let samara = null;
  const isDark = () => map.hasLayer(satellite) || map.hasLayer(themes["Тёмная"]);
  layers.on("baseChange", () => samara?.repaint());
  layers.on("overlayChange", ({ layer, active }) => {
    if (layer === osmContext) scheduleOsmContext();
    if (layer === satellite) {
      if (active && map.hasLayer(nspdParcels)) map.remove(nspdParcels).add(nspdParcels);
      samara?.repaint();
    }
  });
  const enabled = document.querySelector("#samara-enabled");
  const numbers = document.querySelector("#samara-numbers");
  const hint = document.querySelector("#samara-hint");
  const initialObject = objectElement.innerHTML;
  const clearOnline = () => {
    samara?.select(null);
    if (objectElement.dataset.online) {
      delete objectElement.dataset.online;
      objectElement.innerHTML = initialObject;
    }
  };
  document.querySelector("#samara-place").addEventListener("change", event => {
    const [, center, zoom = 17] = SAMARA_PLACES[event.target.value];
    clearOnline();
    if (!drawing) status.textContent = "";
    map.setView(center, zoom);
  });
  import("./samara.js?v=2").then(({ samaraLayer }) => {
    if (!mapElement.isConnected) return;
    samara = samaraLayer(map, isDark, hint, numbers);
    const toggle = () => {
      numbers.disabled = !enabled.checked;
      if (enabled.checked) map.add(samara.grid);
      else {
        clearOnline();
        map.remove(samara.grid);
      }
    };
    enabled.addEventListener("change", toggle);
    toggle();
  }).catch(() => {
    enabled.checked = false;
    enabled.disabled = numbers.disabled = true;
    hint.textContent = "Не удалось подключить ГИСОГД. Доступны локальные слои.";
  });
  state.destroyCadastreMap = () => {
    osmToken++;
    loadToken++;
    window.clearTimeout(osmTimer);
    window.clearTimeout(parcelTimer);
    osmController?.abort();
    parcelController?.abort();
    map.destroy();
  };

  const showParcel = feature => {
    clearOnline();
    objectElement.innerHTML = `<div class="cadastre-object-title">${escapeHtml(feature.properties.cadastral_number)}</div>${cadastralDetails(feature.properties)}`;
  };
  const showOnline = matches => {
    clearOnline();
    if (!matches.length) return;
    objectElement.dataset.online = "true";
    objectElement.replaceChildren();
    const details = document.createElement("div");
    const choose = index => {
      const { properties } = matches[index];
      samara.select(properties.cadastral_number);
      details.innerHTML = cadastralDetails(properties);
    };
    if (matches.length > 1) {
      const picker = document.createElement("select");
      picker.setAttribute("aria-label", "Участки в этой точке");
      matches.forEach(({ properties }) => picker.add(new Option(properties.cadastral_number)));
      picker.onchange = () => choose(picker.selectedIndex);
      objectElement.append(picker);
    }
    objectElement.append(details);
    choose(0);
  };

  let loadToken = 0;
  let parcelRequestKey = "";
  const loadParcels = async () => {
    const token = ++loadToken;
    if (map.getZoom() < 12) {
      parcelRequestKey = "";
      parcelController?.abort();
      parcelController = null;
      displayedParcelCache = null;
      parcelLayer.setFeatures([]);
      return;
    }
    const bounds = map.getBounds();
    const cached = parcelCache.find(entry => entry.expiresAt > Date.now() && containsBounds(entry.bounds, bounds));
    if (cached) {
      parcelRequestKey = "";
      parcelController?.abort();
      parcelController = null;
      if (displayedParcelCache !== cached) {
        parcelLayer.setFeatures(cached.collection.features);
        displayedParcelCache = cached;
      }
      if (cached.collection.truncated) status.textContent = "Показаны первые 2000 участков — приблизьте карту.";
      return;
    }
    const bbox = [bounds.west, bounds.south, bounds.east, bounds.north].join(",");
    const requestKey = [bounds.west, bounds.south, bounds.east, bounds.north].map(value => value.toFixed(4)).join(",");
    if (requestKey === parcelRequestKey) return;
    parcelRequestKey = requestKey;
    parcelController?.abort();
    parcelController = new AbortController();
    try {
      const collection = await api(`/api/cadastre/parcels?bbox=${bbox}`, { signal: parcelController.signal });
      if (token !== loadToken || !mapElement.isConnected) return;
      parcelLayer.setFeatures(collection.features);
      displayedParcelCache = { bounds, collection, expiresAt: Date.now() + 30 * 1000 };
      parcelCache.unshift(displayedParcelCache);
      parcelCache.splice(3);
      if (collection.truncated) status.textContent = "Показаны первые 2000 участков — приблизьте карту.";
    } catch (error) {
      if (error.name !== "AbortError" && token === loadToken) status.textContent = error.message;
    }
  };
  const scheduleParcels = () => {
    window.clearTimeout(parcelTimer);
    loadToken += 1;
    parcelRequestKey = "";
    parcelController?.abort();
    parcelController = null;
    if (map.getZoom() < 12) {
      void loadParcels();
      return;
    }
    parcelTimer = window.setTimeout(() => { void loadParcels(); }, 250);
  };
  map.on("moveend", scheduleParcels).on("resize", scheduleParcels);
  scheduleParcels();
  const invalidateParcelCache = () => {
    parcelCache.length = 0;
    displayedParcelCache = null;
    searchLayer.setFeatures([]);
  };

  const refreshLayers = async () => {
    const layers = await api("/api/cadastre/layers");
    if (!mapElement.isConnected) return;
    document.querySelector("#layer-count").textContent = String(layers.length);
    layerList.innerHTML = layers.length ? layers.map(layer => `
      <div class="layer-item">
        <div><strong>${escapeHtml(layer.name)}</strong><span>${NUMBER_FORMAT.format(layer.parcel_count)} уч. · ${formatDate(layer.created_at)}</span></div>
        <button class="btn btn-small" type="button" data-delete-layer="${layer.id}" aria-label="Удалить слой">✕</button>
      </div>`).join("") : `<div class="empty-inline">Слоёв пока нет.</div>`;
  };

  layerList.addEventListener("click", async event => {
    const button = event.target.closest("[data-delete-layer]");
    if (!button || !window.confirm("Удалить кадастровый слой вместе с участками?")) return;
    try {
      await api(`/api/cadastre/layers/${button.dataset.deleteLayer}`, { method: "DELETE" });
      await refreshLayers();
      invalidateParcelCache();
      scheduleParcels();
      toast("Слой удалён.");
    } catch (error) {
      toast(error.message, "error");
    }
  });

  document.querySelector("#layer-form").addEventListener("submit", async event => {
    event.preventDefault();
    const form = event.currentTarget;
    const file = document.querySelector("#layer-file").files[0];
    if (!file) return;
    const body = new FormData();
    body.append("name", document.querySelector("#layer-name").value.trim());
    body.append("crs", document.querySelector("#layer-crs").value);
    body.append("files", file);
    const submit = document.querySelector("#layer-submit");
    submit.disabled = true;
    status.textContent = "Загружаю и разбираю кадастровый файл…";
    try {
      const layer = await api("/api/cadastre/layers", { method: "POST", body });
      form.reset();
      await refreshLayers();
      invalidateParcelCache();
      map.fitBounds(layer.bounds, { maxZoom: 16, padding: 30 });
      status.textContent = `Слой «${layer.name}» загружен: ${NUMBER_FORMAT.format(layer.parcel_count)} участков.`;
      toast("Кадастровый слой загружен.");
      scheduleParcels();
    } catch (error) {
      status.textContent = error.message;
      toast(error.message, "error");
    } finally {
      submit.disabled = false;
    }
  });

  document.querySelector("#cadastre-search-form").addEventListener("submit", async event => {
    event.preventDefault();
    const query = document.querySelector("#cadastre-query").value.trim();
    try {
      const collection = await api(`/api/cadastre/search?${new URLSearchParams({ query })}`);
      if (!mapElement.isConnected) return;
      searchLayer.setFeatures(collection.features);
      if (!collection.features.length) {
        const matches = samara?.find({ number: query }) || [];
        showOnline(matches);
        if (matches.length) {
          map.panTo(matches[0].center);
          status.textContent = "Участок найден на карте ГИСОГД.";
        } else {
          status.textContent = "Номер не найден в загруженных слоях и на видимом участке карты. Поиск ГИСОГД работает в пределах экрана.";
        }
        return;
      }
      map.fitBounds(polygonBounds(collection.features.map(feature => feature.geometry)), { maxZoom: 17, padding: 30 });
      showParcel(collection.features[0]);
      status.textContent = `Найдено участков: ${collection.features.length}.`;
    } catch (error) {
      status.textContent = error.message;
    }
  });

  const stopDrawing = () => {
    drawing = false;
    vertices = [];
    draftLayer?.remove();
    draftLayer = null;
    mapElement.classList.remove("is-drawing");
    map.setDoubleClickZoom(true);
    drawButton.hidden = false;
    finishButton.hidden = true;
  };

  const clearContour = () => {
    stopDrawing();
    contourLayer?.remove();
    overlapLayer?.remove();
    contourLayer = overlapLayer = null;
    lastContour = null;
    resultElement.innerHTML = "";
    clearButton.hidden = true;
  };

  const renderResult = result => {
    const rows = result.parcels.map(item => `
      <tr>
        <td><strong>${escapeHtml(item.cadastral_number)}</strong><div class="report-card-meta">${escapeHtml(item.layer_name)}</div></td>
        <td>${escapeHtml(item.category || "—")}</td>
        <td>${escapeHtml(item.vri || "—")}</td>
        <td class="num">${NUMBER_FORMAT.format(item.area_m2)}</td>
        <td class="num">${item.share_percent.toFixed(1)}%</td>
      </tr>`).join("");
    resultElement.innerHTML = `
      <div class="contour-summary">
        <div><span>Площадь контура</span><strong>${NUMBER_FORMAT.format(result.area_m2)} м²</strong><em>${result.area_ha.toFixed(2)} га</em></div>
        <div><span>Центр (WGS 84)</span><strong>${result.center.lat.toFixed(6)}, ${result.center.lon.toFixed(6)}</strong><em>широта, долгота</em></div>
        <div><span>Система для расчёта</span><strong>${escapeHtml(result.crs)}</strong><em>метрическая проекция</em></div>
        <div><span>Вне загруженных участков</span><strong>${NUMBER_FORMAT.format(result.uncovered_m2)} м²</strong><em>нет в кадастровых слоях</em></div>
      </div>
      ${result.parcels.length ? `
      <div class="table-wrap"><table class="data-table">
        <thead><tr><th>Участок</th><th>Категория земель</th><th>Вид использования</th><th>Площадь, м²</th><th>Доля</th></tr></thead>
        <tbody>${rows}</tbody></table></div>`
        : `<div class="empty-inline">Контур не пересекает участки загруженных слоёв.</div>`}
      <div class="contour-export"><button id="contour-export" class="btn" type="button">Скачать контур (GeoJSON)</button>
        ${selected?.status === "new" ? `<button id="save-object-map-contour" type="button" class="btn btn-primary">Сохранить границы в «${escapeHtml(selected.name)}»</button>` : ""}</div>`;
    document.getElementById("save-object-map-contour")?.addEventListener("click", async event => {
      event.currentTarget.disabled = true;
      try {
        await lfJSON(`${lfPath(selected.id)}/contour`, "PUT", { geometry: lastContour });
        toast("Границы сохранены в карточке объекта.");
        setPage("landfills", { landfillId: selected.id });
      } catch (error) { toast(error.message, "error"); if (event.target.isConnected) event.target.disabled = false; }
    });
    document.querySelector("#contour-export").addEventListener("click", () => {
      downloadJson("dump-contour.geojson", {
        type: "Feature",
        properties: {
          area_m2: result.area_m2, area_ha: result.area_ha, center_lat: result.center.lat, center_lon: result.center.lon,
          crs_for_area: result.crs,
          parcels: result.parcels.map(({ cadastral_number, category, vri, area_m2, share_percent }) =>
            ({ cadastral_number, category, vri, area_m2, share_percent })),
        },
        geometry: lastContour,
      });
    });
  };

  const analyzeContour = async geometry => {
    status.textContent = "Считаю площадь и пересечения…";
    try {
      const result = await api("/api/cadastre/intersect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ geometry }),
      });
      lastContour = geometry;
      overlapLayer?.remove();
      overlapLayer = E.geoJSON({ type: "GeometryCollection", geometries: result.parcels.map(item => item.geometry) }, {
        style: { color: "#b3261e", weight: 1, fillColor: "#e24b39", fillOpacity: 0.45 },
      }).addTo(map);
      renderResult(result);
      clearButton.hidden = false;
      status.textContent = `Площадь контура: ${NUMBER_FORMAT.format(result.area_m2)} м² (${result.area_ha.toFixed(2)} га), участков: ${result.parcels.length}.`;
    } catch (error) {
      status.textContent = error.message;
      toast(error.message, "error");
    }
  };

  const showContour = geometry => {
    const bounds = polygonBounds([geometry]);
    contourLayer?.remove();
    contourLayer = E.geoJSON(geometry, {
      style: { color: "#d97706", weight: 3, fillColor: "#fbbf24", fillOpacity: 0.2 },
    }).addTo(map);
    map.fitBounds(bounds, { maxZoom: 18, padding: 40 });
  };

  drawButton.addEventListener("click", () => {
    clearContour();
    drawing = true;
    mapElement.classList.add("is-drawing");
    map.setDoubleClickZoom(false);
    drawButton.hidden = true;
    finishButton.hidden = false;
    clearButton.hidden = false;
    status.textContent = "Щёлкайте по карте, чтобы поставить вершины контура (минимум 3), затем нажмите «Завершить».";
  });
  map.on("click", event => {
    if (!drawing) {
      const feature = searchLayer.find(event.point) || parcelLayer.find(event.point);
      if (feature) showParcel(feature);
      else if (samara && enabled.checked) showOnline(samara.find({ point: event.point }));
      return;
    }
    vertices.push(event.lngLat);
    draftLayer?.remove();
    const outline = vertices.length > 2 ? E.polygon(vertices, { color: "#d97706", weight: 3, fillOpacity: 0.15 })
      : E.polyline(vertices, { color: "#d97706" });
    draftLayer = E.layerGroup([outline, E.pointsLayer(vertices, { color: "#b45309", radius: 4 })]).addTo(map);
    status.textContent = `Вершин: ${vertices.length}. ${vertices.length < 3 ? "Нужно минимум 3." : "Нажмите «Завершить», чтобы рассчитать площадь."}`;
  });
  finishButton.addEventListener("click", async () => {
    if (vertices.length < 3) {
      status.textContent = "Нужно минимум 3 вершины.";
      return;
    }
    const geometry = { type: "Polygon", coordinates: [[...vertices, vertices[0]]] };
    stopDrawing();
    showContour(geometry);
    clearButton.hidden = false;
    await analyzeContour(geometry);
  });
  clearButton.addEventListener("click", clearContour);

  document.querySelector("#contour-file").addEventListener("change", async event => {
    const file = event.target.files[0];
    event.target.value = "";
    if (!file) return;
    try {
      const geometry = extractPolygon(JSON.parse(await file.text()));
      if (!geometry) throw new Error("В файле нет Polygon/MultiPolygon.");
      clearContour();
      showContour(geometry);
      await analyzeContour(geometry);
    } catch (error) {
      status.textContent = error instanceof SyntaxError ? "Файл контура не является корректным GeoJSON." : error.message;
    }
  });

  await refreshLayers();
  if (mapElement.isConnected) scheduleParcels();
}
