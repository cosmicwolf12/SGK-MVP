"""Create synthetic data for the landfill pilot without touching real data or weights."""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
import rasterio
from PIL import Image
from pyproj import Transformer
from rasterio.transform import from_origin


def create_demo(destination: Path) -> None:
    destination.mkdir(parents=True, exist_ok=False)
    crs = "EPSG:32639"
    x, y = Transformer.from_crs(4326, crs, always_xy=True).transform(49.3049, 53.52)
    left, top = round(x) - 50, round(y) + 50
    transform = from_origin(left, top, 1, 1)
    to_geo = Transformer.from_crs(crs, 4326, always_xy=True)

    def polygon(col0: int, row0: int, col1: int, row1: int) -> dict:
        points = [(col0, row0), (col1, row0), (col1, row1), (col0, row1), (col0, row0)]
        return {"type": "Polygon", "coordinates": [[list(to_geo.transform(left + c, top - r)) for c, r in points]]}

    def write_json(name: str, data: dict) -> None:
        (destination / name).write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")

    write_json("contour.geojson", polygon(40, 40, 60, 60))
    # Deliberate overlaps: unique coverage ~300 m², row-by-row sum ~400 m².
    write_json("parcels.geojson", {"type": "FeatureCollection", "features": [
        {"type": "Feature", "geometry": polygon(32, 37, 55, 64),
         "properties": {"cadastral_number": "DEMO-01", "category": "Синтетический участок"}},
        {"type": "Feature", "geometry": polygon(45, 37, 55, 64),
         "properties": {"cadastral_number": "DEMO-02", "category": "Синтетический участок (перекрытие)"}},
    ]})
    rows, cols = np.indices((100, 100))
    ground = ((rows * 3 + cols * 2) % 19).astype(np.uint8)
    background = np.stack([75 + ground, 122 + ground, 79 + ground])
    background[:, 76:86] = np.array([152, 149, 132])[:, None, None]
    before = background.copy()
    before[:, 40:60, 40:60] = np.array([188, 136, 94])[:, None, None]
    before[:, 45:53, 44:49] = np.array([222, 196, 168])[:, None, None]
    for name, raster in [("before.tif", before), ("after.tif", background)]:
        with rasterio.open(destination / name, "w", driver="GTiff", width=100, height=100, count=3,
                           dtype="uint8", crs=crs, transform=transform) as output:
            output.write(raster)
    dsm = np.full((100, 100), 100, dtype=np.float32)
    dsm[40:60, 40:60] = 103
    with rasterio.open(destination / "dsm.tif", "w", driver="GTiff", width=100, height=100, count=1,
                       dtype="float32", crs=crs, transform=transform, nodata=-9999) as output:
        output.write(dsm, 1)
    Image.fromarray(background.transpose(1, 2, 0)).save(destination / "after.png")


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("directory", type=Path)
    create_demo(cli.parse_args().directory)
