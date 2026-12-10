from __future__ import annotations

import json
import math
import sys
import time
import traceback
from collections import defaultdict
from collections.abc import Iterator
from contextlib import redirect_stdout
from pathlib import Path

import cv2
import numpy as np
from ultralytics import YOLO
from ultralytics.engine.results import Results

from waste_annotation import draw_regions, region_crops

CLASS_NAME_ALIASES = {"несанкционированная свалка": "waste"}


def emit(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def predict_results(model: YOLO, source: str | list[str] | list[np.ndarray], options: dict) -> Iterator[Results]:
    if isinstance(source, list):
        # Ultralytics opens every image in a list before inference.
        batch_size = 8 if model.task == "classify" else 1
        batches = (source[start:start + batch_size] for start in range(0, len(source), batch_size))
    else:
        batches = (source,)
    for batch in batches:
        with redirect_stdout(sys.stderr):
            results = iter(model.predict(source=batch, **options))
        while True:
            with redirect_stdout(sys.stderr):
                result = next(results, None)
            if result is None:
                break
            yield result


def source_filename(result_path: str, source_root: Path) -> str:
    path = Path(result_path).resolve()
    try:
        return path.relative_to(source_root).as_posix()
    except ValueError:
        return path.name


def write_jpeg(path: Path, image) -> None:
    encoded, buffer = cv2.imencode(".jpg", image)
    if not encoded:
        raise OSError(f"Не удалось сохранить кадр: {path}")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(buffer.tobytes())


def type_predictions(result: Results) -> list[dict]:
    if result.probs is None:
        raise ValueError("Модель не вернула оценки типов мусора.")
    return [
        {"class_name": str(result.names[class_id]), "confidence": score}
        for class_id, score in zip(result.probs.top5, result.probs.top5conf.tolist())
    ]


def emit_classification(result: Results, frame_index: int, frame_count: int, time_seconds: float,
                        source_file: str, output_dir: Path, regions: list[dict] | None) -> None:
    predictions = type_predictions(result)
    image = result.orig_img
    height, width = image.shape[:2]
    scale = 1280 / max(height, width)
    if scale < 1:
        size = (max(1, round(width * scale)), max(1, round(height * scale)))
        image = cv2.resize(image, size, interpolation=cv2.INTER_AREA)
    if regions:
        image = draw_regions(image, regions)
    image_rel = Path("classification_frames") / f"frame_{frame_index:06d}.jpg"
    write_jpeg(output_dir / image_rel, image)
    emit({
        "type": "classification",
        "frame_index": frame_index,
        "frame_count": frame_count,
        "source_file": source_file,
        "time_seconds": time_seconds,
        "image_rel": image_rel.as_posix(),
        "predictions": predictions,
        "regions": regions,
    })


def process_job(config: dict, model: YOLO, segmenter: YOLO | None) -> None:
    source = config["source"]
    source_root = Path(config["source_root"]).resolve()
    output_dir = Path(config["output_dir"]).resolve()
    is_stream = config["kind"] == "stream"
    is_video = config["kind"] in {"video", "stream", "drive"}
    is_classification = model.task == "classify"
    fps = duration = 0.0
    stride = 1
    frame_count = detection_count = detection_frame_count = 0
    next_progress = time.monotonic()
    stream_started = None
    next_stream_sample = 0.0
    detection_frame_indexes: dict[str, int] = defaultdict(int)

    try:
        if is_video and not is_stream and isinstance(source, str):
            capture = cv2.VideoCapture(source)
            try:
                if not capture.isOpened():
                    raise ValueError(f"Не удалось открыть видео: {Path(source).name}")
                fps = capture.get(cv2.CAP_PROP_FPS)
                frame_total = capture.get(cv2.CAP_PROP_FRAME_COUNT)
            finally:
                capture.release()
            if not math.isfinite(fps) or fps < 0:
                fps = 0.0
            if fps > 0 and math.isfinite(frame_total) and frame_total > 0:
                duration = frame_total / fps
                if is_classification:
                    stride = max(1, min(round(fps), int(frame_total)))

        default_imgsz = 640
        if is_classification:
            default_imgsz = model.overrides.get("imgsz") or 224
        image_size = config.get("imgsz") or default_imgsz
        options = {
            "conf": config["conf"],
            "imgsz": image_size,
            "max_det": 100,
            "stream": True,
            "vid_stride": stride,
            "save": not is_classification,
            "project": str(output_dir.parent),
            "name": output_dir.name,
            "exist_ok": True,
            "verbose": False,
        }
        classification_options = {"imgsz": image_size, "stream": True, "save": False, "verbose": False}
        if segmenter is not None:
            options.update(imgsz=segmenter.overrides.get("imgsz") or 960, conf=0.20)
        for result in predict_results(segmenter or model, source, options):
            sample_time = time.monotonic()
            if is_classification and is_stream:
                if sample_time < next_stream_sample:
                    continue
                if stream_started is None:
                    stream_started = sample_time
                next_stream_sample = sample_time + 1
            frame_count += 1
            if is_classification:
                frame_index = frame_count * stride
                elapsed = (frame_index - 1) / fps if fps > 0 else 0.0
                if stream_started is not None:
                    elapsed = sample_time - stream_started
                source_file = source_filename(result.path, source_root)
                regions = None
                if segmenter is not None:
                    regions, crops = region_crops(result)
                    candidates = predict_results(model, [result.orig_img, *crops], classification_options)
                    result = next(candidates)
                    for region, candidate in zip(regions, candidates, strict=True):
                        region.update(type_predictions(candidate)[0])
                emit_classification(result, frame_index, frame_count, elapsed, source_file, output_dir, regions)
                continue
            boxes = result.boxes
            detections = []
            if boxes is not None and len(boxes):
                detection_count += len(boxes)
                detection_frame_count += 1
                source_file = source_filename(result.path, source_root)
                detection_frame_indexes[source_file] += 1
                source_rel = Path(source_file)
                image_rel = (
                    Path("detection_frames")
                    / source_rel.parent
                    / source_rel.stem
                    / f"frame_{detection_frame_indexes[source_file]:06d}.jpg"
                )
                write_jpeg(output_dir / image_rel, result.plot(labels=False, conf=False))
                names = result.names
                masks = result.masks.xy if result.masks is not None else []
                for index, (coords, score, class_id) in enumerate(zip(
                    boxes.xyxy.cpu().tolist(),
                    boxes.conf.cpu().tolist(),
                    boxes.cls.int().cpu().tolist(),
                )):
                    class_name = (
                        names.get(class_id, str(class_id))
                        if isinstance(names, dict)
                        else names[class_id]
                    )
                    class_name = CLASS_NAME_ALIASES.get(str(class_name), str(class_name))
                    mask_polygon = None
                    if index < len(masks) and len(masks[index]) >= 3:
                        step = max(1, math.ceil(len(masks[index]) / 200))
                        points = [[round(float(x), 2), round(float(y), 2)] for x, y in masks[index][::step]]
                        if len(points) >= 3 and all(math.isfinite(x) and math.isfinite(y) for x, y in points):
                            mask_polygon = points
                    detections.append({
                        "class_name": class_name,
                        "confidence": float(score),
                        "x1": float(coords[0]),
                        "y1": float(coords[1]),
                        "x2": float(coords[2]),
                        "y2": float(coords[3]),
                        "mask_polygon": mask_polygon,
                    })
                emit({
                    "type": "frame",
                    "frame_index": frame_count,
                    "source_file": source_file,
                    "time_seconds": (frame_count - 1) / fps if fps > 0 else 0.0,
                    "image_rel": image_rel.as_posix(),
                    "detections": detections,
                })
            elif time.monotonic() >= next_progress:
                emit({"type": "progress", "frame_count": frame_count})
                next_progress = time.monotonic() + 1
        if is_classification and not frame_count:
            raise ValueError("Не удалось прочитать ни одного кадра для классификации.")
    except Exception as exc:
        print(traceback.format_exc(), file=sys.stderr, flush=True)
        emit({"type": "error", "error": str(exc)})

    emit({
        "type": "done",
        "frame_count": frame_count,
        "detection_count": detection_count,
        "detection_frame_count": detection_frame_count,
        "duration_seconds": duration,
    })


def main() -> int:
    model: YOLO | None = None
    model_path: Path | None = None
    segmenter: YOLO | None = None
    segmenter_path: Path | None = None
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            config = json.loads(line)
            requested_model_path = Path(config["model_path"]).resolve()
            if not requested_model_path.is_file():
                raise FileNotFoundError(f"Файл модели не найден: {requested_model_path}")
            if model is None or requested_model_path != model_path:
                with redirect_stdout(sys.stderr):
                    model = YOLO(str(requested_model_path))
                model_path = requested_model_path
            active_segmenter = None
            region_model_name = None
            if model.task == "classify" and config.get("segment_model_path"):
                requested_segmenter = Path(config["segment_model_path"]).resolve()
                if segmenter is None or requested_segmenter != segmenter_path:
                    if not requested_segmenter.is_file():
                        raise FileNotFoundError(f"Файл модели разметки не найден: {requested_segmenter}")
                    with redirect_stdout(sys.stderr):
                        loaded = YOLO(str(requested_segmenter))
                    if loaded.task not in {"detect", "segment"}:
                        raise ValueError("Для разметки нужны веса детекции или сегментации YOLO.")
                    segmenter = loaded
                    segmenter_path = requested_segmenter
                active_segmenter = segmenter
                region_model_name = requested_segmenter.name
                if region_model_name == "best.pt" and requested_segmenter.parent.name:
                    region_model_name = f"{requested_segmenter.parent.name}/{region_model_name}"
            model_name = requested_model_path.name
            if model_name.lower() == "best.pt" and requested_model_path.parent.name:
                model_name = f"{requested_model_path.parent.name}/{model_name}"
            emit({"type": "model", "task": model.task, "name": model_name, "region_model_name": region_model_name})
            process_job(config, model, active_segmenter)
        except Exception as exc:
            print(traceback.format_exc(), file=sys.stderr, flush=True)
            emit({"type": "error", "error": str(exc)})
            emit({
                "type": "done",
                "frame_count": 0,
                "detection_count": 0,
                "detection_frame_count": 0,
                "duration_seconds": 0.0,
            })
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
