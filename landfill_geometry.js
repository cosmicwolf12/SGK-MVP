"use strict";

const { CadastreInputError, intersectContour, measureContour } = require("./cadastre_local");

const MAX_VERTICES = 500;
const same = (a, b) => a[0] === b[0] && a[1] === b[1];

function orientation(a, b, c) {
  const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  return Math.abs(cross) <= 1e-15 ? 0 : Math.sign(cross);
}

function spans(a, b, c) {
  return a.every((v, axis) => Math.min(v, b[axis]) - 1e-12 <= c[axis] && c[axis] <= Math.max(v, b[axis]) + 1e-12);
}

function intersects(a, b, c, d) {
  const abC = orientation(a, b, c), abD = orientation(a, b, d);
  const cdA = orientation(c, d, a), cdB = orientation(c, d, b);
  return (abC * abD < 0 && cdA * cdB < 0) || (!abC && spans(a, b, c)) || (!abD && spans(a, b, d))
    || (!cdA && spans(c, d, a)) || (!cdB && spans(c, d, b));
}

function prepareLandfillContour(input) {
  const raw = input?.coordinates?.[0];
  if (input?.type !== "Polygon" || !Array.isArray(input.coordinates) || input.coordinates.length !== 1
    || !Array.isArray(raw) || raw.length < 3 || raw.length > MAX_VERTICES + 1) {
    throw new CadastreInputError(`Нужен один внешний контур Polygon с 3–${MAX_VERTICES} вершинами.`);
  }
  if (raw.some(point => !Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite)
    || Math.abs(point[0]) > 180 || point[1] < -80 || point[1] > 84)) {
    throw new CadastreInputError("Контур должен содержать долготу и широту WGS 84 в пределах зон UTM.");
  }
  const ring = same(raw[0], raw.at(-1)) ? raw.slice(0, -1) : raw.slice();
  if (ring.length < 3 || ring.length > MAX_VERTICES || new Set(ring.map(String)).size !== ring.length) {
    throw new CadastreInputError("У контура должны быть разные вершины без повторов.");
  }
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i], b = ring[(i + 1) % ring.length], c = ring[(i + 2) % ring.length];
    if (!orientation(a, b, c) && (spans(a, b, c) || spans(b, c, a))) {
      throw new CadastreInputError("Контур содержит наложенные стороны.");
    }
    for (let j = i + 2; j < ring.length; j += 1) {
      if (i === 0 && j === ring.length - 1) continue;
      if (intersects(a, b, ring[j], ring[(j + 1) % ring.length])) {
        throw new CadastreInputError("Контур содержит самопересечения.");
      }
    }
  }
  const geometry = { type: "Polygon", coordinates: [[...ring, ring[0]]] };
  const { bounds, areaM2, zone } = measureContour(geometry);
  if (bounds.east - bounds.west > 1 || bounds.north - bounds.south > 1 || areaM2 < 1) {
    throw new CadastreInputError("Контур должен описывать один локальный объект площадью не менее 1 м².");
  }
  const { center } = intersectContour(geometry, []);
  return { geometry, center, area_m2: areaM2, crs: `EPSG:${(bounds.north + bounds.south < 0 ? 32700 : 32600) + zone}` };
}

module.exports = { prepareLandfillContour };
