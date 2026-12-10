from __future__ import annotations

import math

import cv2
import numpy as np
from ultralytics.engine.results import Results
from ultralytics.utils.plotting import colors


def region_crops(result: Results) -> tuple[list[dict], list[np.ndarray]]:
    regions = []
    crops = []
    if result.boxes is None or not len(result.boxes):
        return regions, crops

    image = result.orig_img
    height, width = image.shape[:2]
    masks = result.masks.xyn if result.masks is not None else []
    boxes = result.boxes.xyxy.cpu().tolist()
    scores = result.boxes.conf.cpu().tolist()
    for index, (box, confidence) in enumerate(zip(boxes, scores)):
        x1, y1, x2, y2 = box
        crop = image[max(0, math.floor(y1)):min(height, math.ceil(y2)),
                     max(0, math.floor(x1)):min(width, math.ceil(x2))]
        if not crop.size:
            continue
        polygon = None
        if index < len(masks) and len(masks[index]) >= 3:
            points = np.asarray(masks[index], dtype=np.float32)
            simplified = cv2.approxPolyDP(points, 0.001, True).reshape(-1, 2)
            if len(simplified) >= 3:
                polygon = np.clip(simplified, 0, 1).astype(float).round(5).tolist()
        regions.append({
            "number": len(regions) + 1,
            "box": [round(value, 5) for value in (x1 / width, y1 / height, x2 / width, y2 / height)],
            "mask_polygon": polygon,
            "localization_confidence": confidence,
        })
        crops.append(crop)
    return regions, crops


def draw_regions(image: np.ndarray, regions: list[dict]) -> np.ndarray:
    height, width = image.shape[:2]
    scale = [width - 1, height - 1]
    fill = image.copy()
    outlines = []
    for region in regions:
        x1, y1, x2, y2 = region["box"]
        polygon = region["mask_polygon"]
        points = polygon or [(x1, y1), (x2, y1), (x2, y2), (x1, y2)]
        pixels = np.rint(np.clip(points, 0, 1) * scale).astype(np.int32)
        color = colors(region["number"] - 1, bgr=True)
        if polygon:
            cv2.fillPoly(fill, [pixels], color)
        outlines.append((pixels, color, str(region["number"])))

    marked = cv2.addWeighted(image, 0.78, fill, 0.22, 0)
    for pixels, color, _ in outlines:
        cv2.polylines(marked, [pixels], True, (30, 30, 30), 5, cv2.LINE_AA)
        cv2.polylines(marked, [pixels], True, color, 3, cv2.LINE_AA)
    font = cv2.FONT_HERSHEY_SIMPLEX
    for pixels, color, label in outlines:
        (text_width, text_height), baseline = cv2.getTextSize(label, font, 0.75, 2)
        x, y = pixels[np.argmin(pixels[:, 1])].tolist()
        left = max(0, min(x, width - text_width - 10))
        bottom = min(height - 1, max(y - 4, text_height + 9))
        top = max(0, bottom - text_height - baseline - 5)
        cv2.rectangle(marked, (left, top), (left + text_width + 9, bottom), (30, 30, 30), -1)
        cv2.rectangle(marked, (left, top), (left + text_width + 9, bottom), color, 2)
        cv2.putText(marked, label, (left + 4, bottom - baseline - 2), font, 0.75, (255, 255, 255), 2, cv2.LINE_AA)
    return marked
