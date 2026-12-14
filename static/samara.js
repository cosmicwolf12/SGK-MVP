import { VectorTile } from "./vendor/vector-tile.js";
import { PbfReader } from "./vendor/pbf.js";

const SOURCE = "https://isogd-app.samregion.ru/ws/mapserver/api/ogc/collections/LandPlot/tiles";
const REGION = [[51.77, 47.93], [54.68, 53.58]];
const SIZE = 256;
const MAX_NATIVE_ZOOM = 17;

// Geometries are clipped to each tile. Keep them in tile pixels for display and hit testing only.
function decodeParcels(buffer) {
  const layer = new VectorTile(new PbfReader(buffer)).layers.LandPlot;
  const parcels = [];
  if (!layer) return parcels;
  const scale = SIZE / layer.extent;
  for (let i = 0; i < layer.length; i++) {
    const feature = layer.feature(i);
    const data = feature.properties;
    if (feature.type !== 3 || data.Status === "13D.2" || !data.CadastralNum) continue;
    const path = new Path2D();
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const ring of feature.loadGeometry()) {
      for (const [index, point] of ring.entries()) {
        const x = point.x * scale, y = point.y * scale;
        if (index === 0) path.moveTo(x, y);
        else path.lineTo(x, y);
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
      path.closePath();
    }
    parcels.push({ path, left, top, right, bottom, data });
  }
  return parcels;
}

export function samaraLayer(map, satellite, hint, numbers) {
  const L = window.L;
  const tiles = new Map();
  const hit = document.createElement("canvas").getContext("2d");
  const region = L.latLngBounds(REGION);
  let selected = null;
  const grid = L.gridLayer({
    bounds: region, noWrap: true, minZoom: 14, maxNativeZoom: MAX_NATIVE_ZOOM, zIndex: 5,
    maxZoom: 19, keepBuffer: 1, updateWhenIdle: true, updateWhenZooming: false,
    attribution: '<a href="https://gisogd.samregion.ru/ws/map/" target="_blank" rel="noopener">ГИСОГД Самарской области</a>',
  });

  function paint({ canvas, parcels, coords }) {
    const ctx = canvas.getContext("2d");
    const scale = canvas.width / SIZE;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, SIZE, SIZE);
    const aerial = map.hasLayer(satellite);
    for (const { path, data } of parcels) {
      const active = selected === data.CadastralNum;
      ctx.strokeStyle = active ? "#0066dd" : aerial ? "#ffdc76" : "#be3626";
      ctx.lineWidth = active ? 2.5 : 1.1;
      ctx.fillStyle = active ? "#1675ff52" : aerial ? "#ffde6610" : "#e25b361a";
      ctx.fill(path, "evenodd");
      ctx.stroke(path);
    }
    if (!numbers.checked || coords.z < 16) return;
    ctx.font = "11px Arial";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.strokeStyle = "#fffffff5";
    ctx.lineWidth = 3;
    ctx.fillStyle = "#172236";
    const labels = [];
    for (const { path, data, left, top, right, bottom } of parcels) {
      const text = data.CadastralNum;
      const half = ctx.measureText(text).width / 2 + 2;
      const x = Math.max(half, Math.min(SIZE - half, (left + right) / 2));
      const y = Math.max(8, Math.min(SIZE - 8, (top + bottom) / 2));
      if (!hit.isPointInPath(path, x, y, "evenodd")) continue;
      if (labels.some(p => Math.abs(p.y - y) < 15 && Math.abs(p.x - x) < p.half + half)) continue;
      labels.push({ x, y, half });
      ctx.strokeText(text, x, y);
      ctx.fillText(text, x, y);
    }
  }

  function visibleTiles() {
    const zoom = Math.min(MAX_NATIVE_ZOOM, map.getZoom());
    const bounds = map.getBounds();
    return [...tiles.values()].filter(({ coords, bounds: tileBounds }) => coords.z === zoom && bounds.intersects(tileBounds));
  }

  function updateHint() {
    if (!map.hasLayer(grid)) hint.textContent = "";
    else if (!region.intersects(map.getBounds())) hint.textContent = "Слой ГИСОГД доступен в Самарской области.";
    else if (map.getZoom() < 14) hint.textContent = "Приблизьте карту до масштаба улиц, чтобы увидеть участки.";
    else if (visibleTiles().some(tile => tile.failed)) hint.textContent = "Часть участков не загрузилась. Выключите и снова включите ГИСОГД для повтора.";
    else if (numbers.checked && map.getZoom() < 16) hint.textContent = "Приблизьте карту, чтобы увидеть номера.";
    else hint.textContent = "";
  }

  grid.createTile = (coords, done) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = SIZE * Math.min(2, Math.ceil(window.devicePixelRatio));
    const origin = coords.multiplyBy(SIZE);
    const bounds = L.latLngBounds(map.unproject(origin, coords.z), map.unproject(origin.add([SIZE, SIZE]), coords.z));
    const tile = { canvas, coords, origin, bounds, controller: new AbortController(), parcels: [] };
    tiles.set(canvas, tile);
    const signal = AbortSignal.any([tile.controller.signal, AbortSignal.timeout(15000)]);
    fetch(`${SOURCE}/${coords.z}/${coords.y}/${coords.x}`, { signal, referrerPolicy: "no-referrer" })
      .then(async response => {
        if (!response.ok) throw new Error(`ГИСОГД ${response.status}`);
        const buffer = await response.arrayBuffer();
        if (tile.controller.signal.aborted) return;
        tile.parcels = decodeParcels(buffer);
        paint(tile);
        done(null, canvas);
      }).catch(error => {
        if (tile.controller.signal.aborted) return;
        tile.failed = true;
        done(error, canvas);
        updateHint();
      });
    return canvas;
  };
  grid.on("tileunload", ({ tile }) => {
    tiles.get(tile)?.controller.abort();
    tiles.delete(tile);
  });
  const repaint = () => tiles.forEach(paint);
  map.on("baselayerchange", repaint);
  map.on("moveend", updateHint);
  grid.on("add", updateHint);
  grid.on("remove", () => { selected = null; hint.textContent = ""; });
  numbers.addEventListener("change", () => { repaint(); updateHint(); });

  function find({ latlng, number }) {
    const matches = new Map();
    for (const { coords, origin, bounds, parcels } of visibleTiles()) {
      if (latlng && !bounds.contains(latlng)) continue;
      const point = latlng && map.project(latlng, coords.z).subtract(origin);
      for (const { data, path, left, top, right, bottom } of parcels) {
        if (point && !hit.isPointInPath(path, point.x, point.y, "evenodd")) continue;
        if (number && data.CadastralNum !== number) continue;
        const parcelBounds = L.latLngBounds(map.unproject(origin.add([left, top]), coords.z),
          map.unproject(origin.add([right, bottom]), coords.z));
        if (number && !map.getBounds().intersects(parcelBounds)) continue;
        const center = parcelBounds.getCenter();
        matches.set(data.CadastralNum, { center, properties: {
          cadastral_number: data.CadastralNum, declared_area: Number(data.Area), address: data.Location,
          vri: data.PermittedUseType, updated: data.UpdateDate?.slice(0, 10).split("-").reverse().join("."),
          layer_name: "ГИСОГД Самарской области",
        } });
      }
    }
    return [...matches.values()].sort((a, b) => a.properties.declared_area - b.properties.declared_area);
  }
  function select(number) {
    if (number === selected) return;
    selected = number;
    repaint();
  }
  return { grid, find, select };
}
