"""Bounded raster processing for the landfill registry. Input/output: one JSON message."""
from __future__ import annotations

import json
import math
import sys

MAX_PREVIEW_SIDE = 1600
MAX_VOLUME_WINDOW_PIXELS = 2_000_000
MAX_PHOTO_PIXELS = 32_000_000


def photo_preview(config: dict) -> dict:
    from PIL import Image, ImageOps

    with Image.open(config["source"], formats=("JPEG", "PNG")) as image:
        if image.width * image.height > MAX_PHOTO_PIXELS:
            raise ValueError("Фото превышает 32 мегапикселя.")
        preview = ImageOps.exif_transpose(image)
        preview.thumbnail((MAX_PREVIEW_SIDE, MAX_PREVIEW_SIDE))
        preview = preview.convert("RGB")
        preview.save(config["output"], format="PNG")
        return {"width": preview.width, "height": preview.height}


def orthophoto_preview(config: dict) -> dict:
    import numpy as np
    import rasterio
    from PIL import Image
    from pyproj import Transformer
    from rasterio.enums import ColorInterp, Resampling
    from rasterio.vrt import WarpedVRT

    with rasterio.open(config["source"], driver="GTiff") as source:
        if not source.crs or source.transform.is_identity:
            raise ValueError("Для ортофотоплана нужен GeoTIFF с CRS и геопривязкой.")
        with WarpedVRT(source, crs="EPSG:3857", resampling=Resampling.bilinear, warp_mem_limit=32) as vrt:
            scale = min(1, MAX_PREVIEW_SIDE / max(vrt.width, vrt.height))
            width, height = max(1, round(vrt.width * scale)), max(1, round(vrt.height * scale))
            colors = {color: index for index, color in enumerate(vrt.colorinterp, start=1)}
            rgb = (ColorInterp.red, ColorInterp.green, ColorInterp.blue)
            bands = [colors[color] for color in rgb] if all(color in colors for color in rgb) else [1]
            data = vrt.read(bands, out_shape=(len(bands), height, width), masked=True)
            mask = vrt.dataset_mask(out_shape=(height, width))
            rgba = np.zeros((height, width, 4), dtype=np.uint8)
            for index in range(3):
                band = data[min(index, len(bands) - 1)]
                if band.dtype == np.uint8:
                    rgba[:, :, index] = band.filled(0)
                    continue
                values = band.compressed()
                values = values[np.isfinite(values)]
                if values.size:
                    low, high = np.percentile(values[::max(1, values.size // 100_000)], [2, 98])
                    if high > low:
                        normalized = (band.astype(np.float64).filled(low) - low) * 255 / (high - low)
                        rgba[:, :, index] = np.clip(np.nan_to_num(normalized), 0, 255).astype(np.uint8)
                    else:
                        rgba[:, :, index] = 128
            rgba[:, :, 3] = mask
            west, south, east, north = vrt.bounds
            transformer = Transformer.from_crs(3857, 4326, always_xy=True)
            left, bottom = transformer.transform(west, south)
            right, top = transformer.transform(east, north)
            if not all(map(math.isfinite, (left, bottom, right, top))) or not (left < right and bottom < top):
                raise ValueError("Не удалось определить границы ортофотоплана.")
            Image.fromarray(rgba).save(config["output"], format="PNG")
            return {"width": width, "height": height, "bounds": [[bottom, left], [top, right]],
                    "source_crs": source.crs.to_string()}


def calculate_volume(config: dict) -> dict:
    import numpy as np
    import rasterio
    from rasterio.features import geometry_mask, geometry_window
    from rasterio.warp import transform_geom
    from rasterio.errors import WindowError

    method = config["method"]
    if method not in {"median", "plane", "constant"}:
        raise ValueError("Неизвестный метод базовой поверхности.")
    with rasterio.open(config["source"], driver="GTiff") as source:
        if not source.crs or not source.crs.is_projected or source.transform.is_identity:
            raise ValueError("DSM должна быть геопривязана в метрической проецированной CRS.")
        _, factor = source.crs.linear_units_factor
        if not math.isclose(factor, 1.0) or source.crs.to_epsg() == 3857:
            raise ValueError("Для объёма нужна локальная метрическая CRS, например UTM, не EPSG:3857.")
        geometry = transform_geom("EPSG:4326", source.crs, config["geometry"])
        try:
            window = geometry_window(source, [geometry], pad_x=1, pad_y=1)
        except WindowError as exc:
            raise ValueError("DSM не пересекает контур.") from exc
        if window.width * window.height > MAX_VOLUME_WINDOW_PIXELS:
            raise ValueError("Область DSM слишком велика (более 2 млн ячеек). Используйте менее детальную DSM.")
        transform = source.window_transform(window)
        pixel_area = abs(transform.a * transform.e - transform.b * transform.d)
        if not math.isfinite(pixel_area) or pixel_area <= 0:
            raise ValueError("Не удалось определить площадь ячейки DSM.")
        read = source.read(1, window=window, masked=True).astype(np.float64)
        elevations = read.data
        valid = ~np.ma.getmaskarray(read) & np.isfinite(elevations) & (np.abs(elevations) < 1e20)
        shape = elevations.shape
        inside = geometry_mask([geometry], out_shape=shape, transform=transform, invert=True)
        measured = inside & valid
        n_cells = int(np.count_nonzero(measured))
        if not n_cells:
            raise ValueError("Внутри контура нет пригодных данных DSM.")

        if method == "constant":
            base = float(config["base_elevation"])
            if not math.isfinite(base):
                raise ValueError("Укажите отметку базовой поверхности в метрах.")
        else:
            line = {"type": "LineString", "coordinates": geometry["coordinates"][0]}
            edge = geometry_mask([line], out_shape=shape, transform=transform, invert=True, all_touched=True) & valid
            if np.count_nonzero(edge) < 3:
                raise ValueError("Недостаточно данных DSM на границе. Уточните покрытие или задайте отметку вручную.")
            samples = elevations[edge]
            if method == "median":
                base = float(np.median(samples))
            else:
                rows, cols = np.nonzero(edge)
                step = max(1, math.ceil(len(rows) / 100_000))
                design = np.column_stack((rows[::step], cols[::step], np.ones(len(rows[::step]))))
                coefficients, _, rank, _ = np.linalg.lstsq(design, samples[::step], rcond=None)
                if rank != 3:
                    raise ValueError("По доступным граничным точкам нельзя построить плоскость.")
                r, c = np.nonzero(measured)
                base = coefficients[0] * r + coefficients[1] * c + coefficients[2]

        differences = elevations[measured] - base
        above = differences[differences > 0]
        volume = float(above.sum() * pixel_area)
        below = float(-differences[differences < 0].sum() * pixel_area)
        coverage = min(100.0, n_cells * pixel_area / float(config["area_m2"]) * 100)
        warnings = ["Ориентировочная оценка: DSM включает растительность, технику и другие надземные объекты."]
        if coverage < 95:
            warnings.append("DSM покрывает не весь контур или содержит пропуски. Объём относится только к пригодным ячейкам.")
        if below > volume * 0.2:
            warnings.append("Значительная часть поверхности ниже расчётной базы. Проверьте выбранный метод.")
        return {"volume_m3": volume, "negative_volume_m3": below, "base_method": method,
                "base_elevation": float(base) if method != "plane" else None,
                "cell_count": n_cells, "pixel_area_m2": pixel_area, "coverage_percent": coverage,
                "source_crs": source.crs.to_string(), "warnings": warnings}


def main() -> None:
    try:
        config = json.loads(sys.stdin.readline())
        if config["command"] == "photo":
            result = photo_preview(config)
        else:
            import rasterio
            with rasterio.Env(GDAL_CACHEMAX=32 * 1024 * 1024, GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR"):
                handler = {"orthophoto": orthophoto_preview, "volume": calculate_volume}[config["command"]]
                result = handler(config)
        print(json.dumps({"result": result}, ensure_ascii=True, allow_nan=False))
    except ImportError:
        print(json.dumps({"error": "Не установлены Python-зависимости геообработки (Rasterio, PyProj, NumPy, Pillow)."}))
    except ValueError as exc:
        print(json.dumps({"error": str(exc)}))
    except OSError:
        print(json.dumps({"error": "Не удалось прочитать или обработать файл. Проверьте его формат и геопривязку."}))


if __name__ == "__main__":
    main()
