"use strict";

const polygonClipping = require("polygon-clipping");
const proj4 = require("proj4");

class CadastreInputError extends Error {}

const MAX_PARCELS_PER_FILE = 200000;
const KPT_RECORD_TAGS = ["land_record"];

function utmZoneFor(lon) {
  return Math.min(60, Math.max(1, Math.floor((lon + 180) / 6) + 1));
}

function utmProjection(zone, south = false) {
  return `+proj=utm +zone=${zone}${south ? " +south" : ""} +datum=WGS84 +units=m +no_defs`;
}

// Accepts EPSG:4326 or WGS 84 / UTM (EPSG:326NN, 327NN). Local MSK systems have no EPSG code
// and need official parameters, so they are intentionally not guessed here.
function resolveSourceCrs(crs) {
  const value = String(crs || "EPSG:4326").trim().toUpperCase();
  if (value === "EPSG:4326") return null;
  const match = /^EPSG:(326|327)(\d{2})$/.exec(value);
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 60) {
    throw new CadastreInputError(
      "Поддерживаются EPSG:4326 и UTM WGS 84 (EPSG:326NN/327NN). Для МСК нужны официальные параметры пересчёта.",
    );
  }
  return utmProjection(Number(match[2]), match[1] === "327");
}

function validateLonLat(lon, lat) {
  return Number.isFinite(lon) && Number.isFinite(lat) && Math.abs(lon) <= 180 && Math.abs(lat) <= 90;
}

function cleanRing(points, toLonLat) {
  const ring = points.map(([x, y]) => toLonLat(x, y));
  for (const [lon, lat] of ring) {
    if (!validateLonLat(lon, lat)) throw new CadastreInputError("Координаты вне допустимого диапазона WGS 84.");
  }
  const first = ring[0];
  const last = ring[ring.length - 1];
  if (ring.length && (first[0] !== last[0] || first[1] !== last[1])) ring.push([...first]);
  return ring;
}

function textOf(block, tag) {
  const match = new RegExp(`<(?:\\w+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${tag}>`).exec(block);
  return match ? match[1].replace(/<[^>]+>/g, "").trim() : "";
}

function allBlocks(xml, tag) {
  const pattern = new RegExp(`<(?:\\w+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${tag}>`, "g");
  const blocks = [];
  let match;
  while ((match = pattern.exec(xml))) blocks.push(match[1]);
  return blocks;
}

// In MSK/CPT files x is northing and y is easting.
function parseOrdinates(spatialElement, projection) {
  const toLonLat = projection
    ? (easting, northing) => proj4(projection, "EPSG:4326", [easting, northing])
    : (lon, lat) => [lon, lat];
  const points = allBlocks(spatialElement, "ordinate").map(item => [
    Number(textOf(item, "y")), Number(textOf(item, "x")),
  ]);
  if (points.length < 3 || points.some(point => !point.every(Number.isFinite))) return null;
  return cleanRing(points, toLonLat);
}

function parseKptXml(xml, crs) {
  const projection = resolveSourceCrs(crs);
  const parcels = [];
  for (const tag of KPT_RECORD_TAGS) {
    for (const record of allBlocks(xml, tag)) {
      if (parcels.length >= MAX_PARCELS_PER_FILE) throw new CadastreInputError("В файле слишком много участков.");
      const number = textOf(record, "cad_number") || textOf(record, "cadastral_number");
      if (!number) continue;
      const polygons = [];
      for (const contour of allBlocks(record, "contour")) {
        const rings = allBlocks(contour, "spatial_element")
          .map(element => parseOrdinates(element, projection))
          .filter(Boolean);
        if (rings.length) polygons.push(rings);
      }
      if (!polygons.length) continue;
      const area = Number(textOf(allBlocks(record, "area")[0] || "", "value"));
      parcels.push({
        cadastral_number: number,
        category: textOf(allBlocks(record, "category")[0] || "", "value"),
        vri: textOf(record, "by_document") || textOf(record, "permitted_use"),
        declared_area: Number.isFinite(area) ? area : null,
        geometry: polygons.length === 1
          ? { type: "Polygon", coordinates: polygons[0] }
          : { type: "MultiPolygon", coordinates: polygons },
      });
    }
  }
  if (!parcels.length) throw new CadastreInputError("В XML не найдено участков (land_record) с координатами.");
  return parcels;
}

function pickProperty(properties, names) {
  for (const name of names) {
    const value = properties?.[name] ?? properties?.options?.[name];
    if (value !== undefined && value !== null && value !== "") return String(value);
  }
  return "";
}

function parseGeoJson(text) {
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new CadastreInputError("Файл не является корректным JSON/GeoJSON.");
  }
  const features = payload?.type === "FeatureCollection" ? payload.features
    : payload?.type === "Feature" ? [payload] : null;
  if (!Array.isArray(features)) throw new CadastreInputError("Ожидался GeoJSON FeatureCollection.");
  if (features.length > MAX_PARCELS_PER_FILE) throw new CadastreInputError("В файле слишком много участков.");
  const parcels = [];
  for (const feature of features) {
    const geometry = feature?.geometry;
    if (!geometry || !["Polygon", "MultiPolygon"].includes(geometry.type)) continue;
    const properties = feature.properties || {};
    const number = pickProperty(properties, ["cadastral_number", "cad_number", "cadNumber", "kn", "KAD_NOMER"]);
    if (!number) continue;
    const coordinates = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
    for (const polygon of coordinates) {
      for (const ring of polygon) {
        for (const point of ring) {
          if (!Array.isArray(point) || !validateLonLat(Number(point[0]), Number(point[1]))) {
            throw new CadastreInputError("GeoJSON должен быть в WGS 84 (EPSG:4326, долгота/широта).");
          }
        }
      }
    }
    const area = Number(pickProperty(properties, ["area", "area_value", "declared_area"]));
    parcels.push({
      cadastral_number: number,
      category: pickProperty(properties, ["category", "category_name"]),
      vri: pickProperty(properties, ["vri", "permitted_use", "utilization"]),
      declared_area: Number.isFinite(area) && area > 0 ? area : null,
      geometry: { type: geometry.type, coordinates: geometry.coordinates },
    });
  }
  if (!parcels.length) {
    throw new CadastreInputError("В файле нет полигонов с кадастровым номером (cadastral_number / cad_number).");
  }
  return parcels;
}

function parseCadastreFile(filename, text, crs) {
  const extension = String(filename).toLowerCase().split(".").pop();
  if (extension === "xml") return parseKptXml(text, crs);
  if (extension === "geojson" || extension === "json") return parseGeoJson(text);
  throw new CadastreInputError("Поддерживаются файлы .xml (КПТ), .geojson и .json.");
}

function toPolygons(geometry) {
  if (geometry?.type === "Polygon") return [geometry.coordinates];
  if (geometry?.type === "MultiPolygon") return geometry.coordinates;
  throw new CadastreInputError("Контур должен быть Polygon или MultiPolygon в WGS 84.");
}

function ringArea(ring) {
  let sum = 0;
  for (let index = 0; index < ring.length - 1; index += 1) {
    sum += ring[index][0] * ring[index + 1][1] - ring[index + 1][0] * ring[index][1];
  }
  return sum / 2;
}

function polygonsArea(polygons) {
  return polygons.reduce((total, polygon) => {
    const [outer, ...holes] = polygon;
    return total + Math.abs(ringArea(outer)) - holes.reduce((sum, hole) => sum + Math.abs(ringArea(hole)), 0);
  }, 0);
}

function projectPolygons(polygons, projection) {
  return polygons.map(polygon => polygon.map(ring => ring.map(point => proj4("EPSG:4326", projection, point))));
}

function unprojectPolygons(polygons, projection) {
  return polygons.map(polygon => polygon.map(ring => ring.map(point => proj4(projection, "EPSG:4326", point))));
}

function geometryBounds(polygons) {
  let west = Infinity; let south = Infinity; let east = -Infinity; let north = -Infinity;
  for (const polygon of polygons) {
    for (const [lon, lat] of polygon[0]) {
      west = Math.min(west, lon); east = Math.max(east, lon);
      south = Math.min(south, lat); north = Math.max(north, lat);
    }
  }
  return { west, south, east, north };
}

function validatePolygons(polygons) {
  for (const polygon of polygons) {
    if (!Array.isArray(polygon) || !polygon.length) throw new CadastreInputError("Пустой контур.");
    for (const ring of polygon) {
      if (!Array.isArray(ring) || ring.length < 4) throw new CadastreInputError("Контур должен иметь минимум 3 вершины.");
      for (const point of ring) {
        if (!Array.isArray(point) || !validateLonLat(Number(point[0]), Number(point[1]))) {
          throw new CadastreInputError("Координаты контура должны быть в WGS 84 (долгота, широта).");
        }
      }
    }
  }
}

// Areas are measured in the UTM zone of the contour centre, so they are metric (m²), not degrees².
function measureContour(geometry) {
  const polygons = toPolygons(geometry);
  validatePolygons(polygons);
  const bounds = geometryBounds(polygons);
  const centerLon = (bounds.west + bounds.east) / 2;
  const centerLat = (bounds.south + bounds.north) / 2;
  const zone = utmZoneFor(centerLon);
  const projection = utmProjection(zone, centerLat < 0);
  const projected = projectPolygons(polygons, projection);
  const areaM2 = polygonsArea(projected);
  if (!(areaM2 > 0)) throw new CadastreInputError("Площадь контура равна нулю — проверьте порядок и число вершин.");
  return { polygons, bounds, projection, projected, areaM2, zone };
}

function centroidOf(projected, projection) {
  // Area-weighted centroid of the largest outer ring is enough for the object card.
  const outer = projected
    .map(polygon => polygon[0])
    .sort((left, right) => Math.abs(ringArea(right)) - Math.abs(ringArea(left)))[0];
  const signed = ringArea(outer);
  let cx = 0; let cy = 0;
  for (let index = 0; index < outer.length - 1; index += 1) {
    const cross = outer[index][0] * outer[index + 1][1] - outer[index + 1][0] * outer[index][1];
    cx += (outer[index][0] + outer[index + 1][0]) * cross;
    cy += (outer[index][1] + outer[index + 1][1]) * cross;
  }
  const [lon, lat] = proj4(projection, "EPSG:4326", [cx / (6 * signed), cy / (6 * signed)]);
  return { lon, lat };
}

function intersectContour(geometry, candidates, { strict = false } = {}) {
  const contour = measureContour(geometry);
  const results = [];
  const overlaps = [];
  for (const candidate of candidates) {
    const parcelPolygons = toPolygons(candidate.geometry);
    const projectedParcel = projectPolygons(parcelPolygons, contour.projection);
    let overlap;
    try {
      overlap = polygonClipping.intersection(contour.projected, projectedParcel);
    } catch {
      if (strict) throw new CadastreInputError("Не удалось пересечь один из участков. Проверьте геометрию кадастрового слоя.");
      continue;
    }
    const overlapArea = polygonsArea(overlap);
    if (!(overlapArea > 0.5)) continue;
    overlaps.push(overlap);
    results.push({
      cadastral_number: candidate.cadastral_number,
      category: candidate.category,
      vri: candidate.vri,
      layer_name: candidate.layer_name,
      area_m2: Math.round(overlapArea),
      share_percent: Math.round((overlapArea / contour.areaM2) * 1000) / 10,
      geometry: { type: "MultiPolygon", coordinates: unprojectPolygons(overlap, contour.projection) },
    });
  }
  results.sort((left, right) => right.area_m2 - left.area_m2);
  // Imported layers can overlap or contain the same parcel more than once.
  let covered;
  try {
    covered = overlaps.length > 1 ? polygonsArea(polygonClipping.union(...overlaps))
      : overlaps.length ? polygonsArea(overlaps[0]) : 0;
  } catch {
    throw new CadastreInputError("Не удалось объединить кадастровые пересечения. Проверьте геометрию слоёв.");
  }
  const center = centroidOf(contour.projected, contour.projection);
  return {
    area_m2: Math.round(contour.areaM2),
    area_ha: Math.round(contour.areaM2 / 100) / 100,
    center,
    crs: `UTM зона ${contour.zone}`,
    bounds: contour.bounds,
    parcels: results,
    covered_m2: Math.round(Math.max(0, Math.min(covered, contour.areaM2))),
    uncovered_m2: Math.max(0, Math.round(contour.areaM2 - covered)),
  };
}

module.exports = {
  CadastreInputError,
  geometryBounds,
  intersectContour,
  measureContour,
  parseCadastreFile,
  parseGeoJson,
  parseKptXml,
  toPolygons,
};
