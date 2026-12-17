import { VectorTile } from "./vendor/vector-tile.js";
import { PbfReader } from "./vendor/pbf.js";

const SOURCE = "https://isogd-app.samregion.ru/ws/mapserver/api/ogc/collections/LandPlot/tiles";
const NORTH_WEST = [47.93, 54.68];
const SOUTH_EAST = [53.58, 51.77];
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

export function samaraLayer(map, isDark, hint, numbers) {
  const tiles = new Map();
  const hit = document.createElement("canvas").getContext("2d");
  let selected = null;
  let container, removeCredit;
  let inRegion = false;

  function paint({ canvas, parcels, coords }) {
    const ctx = canvas.getContext("2d");
    const scale = canvas.width / SIZE;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, SIZE, SIZE);
    const aerial = isDark();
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

  function updateHint() {
    if (!container) hint.textContent = "";
    else if (!inRegion) hint.textContent = "Слой ГИСОГД доступен в Самарской области.";
    else if (map.getZoom() < 14) hint.textContent = "Приблизьте карту до масштаба улиц, чтобы увидеть участки.";
    else if ([...tiles.values()].some(tile => tile.failed)) hint.textContent = "Часть участков не загрузилась. Выключите и снова включите ГИСОГД для повтора.";
    else if (numbers.checked && map.getZoom() < 16) hint.textContent = "Приблизьте карту, чтобы увидеть номера.";
    else hint.textContent = "";
  }

  function loadTile(coords) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = SIZE * Math.min(2, Math.ceil(window.devicePixelRatio));
    canvas.className = "samara-tile";
    container.append(canvas);
    const tile = { canvas, coords, controller: new AbortController(), parcels: [] };
    const signal = AbortSignal.any([tile.controller.signal, AbortSignal.timeout(15000)]);
    fetch(`${SOURCE}/${coords.z}/${coords.y}/${coords.x}`, { signal, referrerPolicy: "no-referrer" })
      .then(async response => {
        if (!response.ok) throw new Error(`ГИСОГД ${response.status}`);
        const buffer = await response.arrayBuffer();
        if (tile.controller.signal.aborted) return;
        tile.parcels = decodeParcels(buffer);
        paint(tile);
      }).catch(() => {
        if (tile.controller.signal.aborted) return;
        tile.failed = true;
        updateHint();
      });
    return tile;
  }

  function discard(tile, key) {
    tile.controller.abort();
    tile.canvas.remove();
    tiles.delete(key);
  }

  // EvaMaps supplies a Web Mercator transform on every frame. Fetch only after
  // the gesture ends and use the same screen transform for drawing and picking.
  const grid = {
    onAdd(element, requestRender, context) {
      container = element;
      element.classList.add("samara-grid");
      removeCredit = context.addAttribution("ГИСОГД Самарской области");
      numbers.addEventListener("change", repaint);
    },
    onRender(view) {
      const center = view.project(view.center);
      const left = center.x - view.width / 2, top = center.y - view.height / 2;
      if (!view.moving) {
        const nw = view.project(NORTH_WEST), se = view.project(SOUTH_EAST);
        const x1 = Math.max(nw.x, left), y1 = Math.max(nw.y, top);
        const x2 = Math.min(se.x, left + view.width), y2 = Math.min(se.y, top + view.height);
        inRegion = x1 < x2 && y1 < y2;
        const visible = new Set();
        if (inRegion && view.zoom >= 14) {
          const z = Math.min(MAX_NATIVE_ZOOM, Math.round(view.zoom));
          const size = SIZE * 2 ** (view.zoom - z);
          for (let y = Math.floor(y1 / size); y < y2 / size; y++) {
            for (let x = Math.floor(x1 / size); x < x2 / size; x++) {
              const key = `${z}/${y}/${x}`;
              visible.add(key);
              if (!tiles.has(key)) tiles.set(key, loadTile({ x, y, z }));
            }
          }
        }
        tiles.forEach((tile, key) => { if (!visible.has(key)) discard(tile, key); });
        updateHint();
      }
      for (const tile of tiles.values()) {
        const { x, y, z } = tile.coords;
        tile.scale = 2 ** (view.zoom - z);
        tile.left = x * SIZE * tile.scale - left;
        tile.top = y * SIZE * tile.scale - top;
        tile.canvas.style.transform = `translate(${tile.left}px, ${tile.top}px) scale(${tile.scale})`;
      }
    },
    onRemove() {
      numbers.removeEventListener("change", repaint);
      tiles.forEach(discard);
      removeCredit();
      container = null;
      selected = null;
      hint.textContent = "";
    },
  };
  function repaint() {
    tiles.forEach(paint);
    updateHint();
  }

  function find({ point, number }) {
    const matches = new Map();
    if (!container) return [];
    const { clientWidth, clientHeight } = container;
    for (const tile of tiles.values()) {
      const x = point && (point.x - tile.left) / tile.scale;
      const y = point && (point.y - tile.top) / tile.scale;
      if (point && (x < 0 || x >= SIZE || y < 0 || y >= SIZE)) continue;
      for (const { data, path, left, top, right, bottom } of tile.parcels) {
        if (point && !hit.isPointInPath(path, x, y, "evenodd")) continue;
        if (number && data.CadastralNum !== number) continue;
        if (number && (tile.left + right * tile.scale < 0 || tile.top + bottom * tile.scale < 0
          || tile.left + left * tile.scale > clientWidth || tile.top + top * tile.scale > clientHeight)) continue;
        const center = map.unproject({
          x: tile.left + (left + right) / 2 * tile.scale,
          y: tile.top + (top + bottom) / 2 * tile.scale,
        });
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
  return { grid, find, select, repaint };
}
