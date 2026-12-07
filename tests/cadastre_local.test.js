"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const {
  CadastreInputError,
  intersectContour,
  measureContour,
  parseCadastreFile,
} = require("../cadastre_local");

const fixture = name => fs.readFileSync(path.join(__dirname, "fixtures", name), "utf8");
const dump = {
  type: "Polygon",
  coordinates: [[[49.3045, 53.5195], [49.3075, 53.5195], [49.3075, 53.5212], [49.3045, 53.5212], [49.3045, 53.5195]]],
};

test("parses GeoJSON parcels with attributes", () => {
  const parcels = parseCadastreFile("parcels_sample.geojson", fixture("parcels_sample.geojson"));
  assert.equal(parcels.length, 4);
  assert.equal(parcels[0].cadastral_number, "63:32:0000000:9001");
  assert.match(parcels[0].category, /сельскохозяйственного/);
});

test("measures a contour in metres and intersects it with parcels", () => {
  const parcels = parseCadastreFile("parcels_sample.geojson", fixture("parcels_sample.geojson"));
  const measured = measureContour(dump);
  assert.ok(Math.abs(measured.areaM2 - 37630) < 150, `area ${measured.areaM2}`);
  const result = intersectContour(dump, parcels);
  assert.equal(result.parcels.length, 3);
  const shares = Object.fromEntries(result.parcels.map(item => [item.cadastral_number, item.share_percent]));
  assert.ok(Math.abs(shares["63:32:0000000:9001"] - 50) < 0.5);
  assert.ok(Math.abs(shares["63:32:0000000:9002"] - 14.7) < 0.5);
  assert.ok(Math.abs(shares["63:32:0000000:9003"] - 35.3) < 0.5);
  assert.ok(result.uncovered_m2 < 100);
});

test("does not count an overlapping cadastral layer twice when measuring coverage", () => {
  const [parcel] = parseCadastreFile("parcels_sample.geojson", fixture("parcels_sample.geojson"));
  const single = intersectContour(dump, [parcel]);
  const duplicate = intersectContour(dump, [parcel, { ...parcel, layer_name: "Другой слой" }]);
  assert.ok(single.uncovered_m2 > 1000);
  assert.equal(duplicate.parcels.length, 2);
  assert.equal(duplicate.uncovered_m2, single.uncovered_m2);
});

test("KPT XML needs a supported CRS", () => {
  assert.throws(() => parseCadastreFile("kpt.xml", fixture("kpt_sample.xml"), "MSK-63"), CadastreInputError);
  const parcels = parseCadastreFile("kpt.xml", fixture("kpt_sample.xml"), "EPSG:32639");
  assert.equal(parcels.length, 1);
  assert.equal(parcels[0].cadastral_number, "63:32:0000000:9001");
  assert.equal(parcels[0].declared_area, 40000);
  assert.equal(parcels[0].geometry.type, "Polygon");
});

test("rejects degenerate contours and coordinates outside WGS 84", () => {
  assert.throws(() => measureContour({ type: "Polygon", coordinates: [[[1, 1], [2, 2], [1, 1]]] }), CadastreInputError);
  assert.throws(() => measureContour({
    type: "Polygon", coordinates: [[[500000, 5000000], [500100, 5000000], [500100, 5000100], [500000, 5000000]]],
  }), CadastreInputError);
});
