"use strict";

const fs = require("node:fs");
const path = require("node:path");

const wasteLabels = {
  Appliances: "Бытовая техника",
  Asbestos: "Асбестосодержащие материалы",
  Construction_and_demolition_materials: "Строительные отходы и отходы сноса",
  Excavation_materials: "Грунт и материалы выемки",
  Furniture: "Мебель",
  Metal_barrels: "Металлические бочки",
  "Mixed_items_(incl._rare)": "Смешанные отходы (в том числе редкие)",
  Pallets: "Поддоны",
  Plastic: "Пластик",
  Plastic_packaging: "Пластиковая упаковка",
  Rubble: "Строительный бой",
  Scrap: "Металлолом",
  Textile: "Текстиль",
  Tyres: "Шины",
  Vehicles: "Транспортные средства",
  Wood: "Древесина",
};

function wasteTypeLabel(name) {
  return Object.hasOwn(wasteLabels, name) ? wasteLabels[name] : name;
}

function preferExample(frame, current) {
  if (!current) return true;
  const marked = Boolean(frame.regions?.length);
  const currentMarked = Boolean(current.regions?.length);
  return marked === currentMarked ? frame.confidence > current.confidence : marked;
}

function buildWasteReport(rows, threshold) {
  const classifications = rows.map(({ predictions_json, regions_json, ...frame }) => ({
    ...frame,
    class_label: wasteTypeLabel(frame.class_name),
    meets_threshold: frame.confidence >= threshold,
    predictions: JSON.parse(predictions_json).map(candidate => ({
      ...candidate, class_label: wasteTypeLabel(candidate.class_name),
    })),
    regions: regions_json == null ? null : JSON.parse(regions_json).map(region => ({
      ...region,
      class_label: wasteTypeLabel(region.class_name),
      meets_threshold: region.confidence >= threshold,
    })),
  }));
  const groups = new Map();
  let classifiedFrames = 0;
  let annotatedFrames = 0;
  let regionCount = 0;
  let uncertainExample = null;
  for (const frame of classifications) {
    if (frame.regions?.length) {
      annotatedFrames += 1;
      regionCount += frame.regions.length;
    }
    if (!frame.meets_threshold) {
      if (preferExample(frame, uncertainExample)) uncertainExample = frame;
      continue;
    }
    classifiedFrames += 1;
    if (!groups.has(frame.class_name)) {
      groups.set(frame.class_name, { count: 0, confidenceSum: 0, example: frame });
    }
    const group = groups.get(frame.class_name);
    group.count += 1;
    group.confidenceSum += frame.confidence;
    if (preferExample(frame, group.example)) group.example = frame;
  }
  const types = [...groups.values()].map(({ count, confidenceSum, example }) => ({
    class_name: example.class_name,
    class_label: example.class_label,
    frame_count: count,
    frame_share: count / classifications.length,
    mean_confidence: confidenceSum / count,
    example_frame_index: example.frame_index,
  })).sort((a, b) => b.frame_count - a.frame_count || b.mean_confidence - a.mean_confidence);
  return {
    classifications,
    waste_summary: {
      total_frames: classifications.length,
      classified_frames: classifiedFrames,
      uncertain_frames: classifications.length - classifiedFrames,
      annotated_frames: annotatedFrames,
      region_count: regionCount,
      uncertain_example_frame_index: uncertainExample?.frame_index ?? null,
      types,
      note: "Тип мусора относится к кадру целиком. Доли рассчитаны по кадрам и не отражают количество предметов, массу или объём отходов. Тип и состав материала требуют проверки.",
    },
  };
}

function drawWasteReport(doc, report, outputDir) {
  const summary = report.waste_summary;
  const left = doc.page.margins.left;
  const percent = value => `${(value * 100).toFixed(1)}%`;
  const temporal = ["video", "stream", "drive"].includes(report.kind);
  doc.text(`Модель: ${report.model_name || "YOLO"} · Порог: ${percent(report.confidence)}`);
  doc.text(`Кадров проанализировано: ${summary.total_frames} · С типом: ${summary.classified_frames} · Ниже порога: ${summary.uncertain_frames}`);
  if (report.region_model_name) {
    doc.text(`Разметка: ${report.region_model_name} · Кадров с контурами и рамками: ${summary.annotated_frames} · Областей: ${summary.region_count}`);
  }
  if (report.kind === "archive") doc.text(`Фотографий в архиве: ${report.source_file_count}`);
  else if (temporal) {
    const duration = report.duration_seconds ? ` · Продолжительность: ${report.duration_seconds.toFixed(1)} с` : "";
    doc.text(`Оценка по выборочным кадрам${duration}`);
  }
  doc.fillColor("#526178").text(summary.note).moveDown();
  doc.fontSize(13).fillColor("#172236").text("Сводка по типам мусора").moveDown(0.4);

  const columns = [
    { title: "Тип мусора", width: 338 },
    { title: "Кадры", width: 82 },
    { title: "Доля всех кадров", width: 155 },
    { title: "Средняя уверенность", width: 185 },
  ];
  const tableWidth = columns.reduce((width, column) => width + column.width, 0);
  const rowHeight = 21;
  const drawRow = (values, header = false) => {
    const y = doc.y;
    if (header) doc.rect(left, y, tableWidth, rowHeight).fill("#172236");
    else doc.rect(left, y, tableWidth, rowHeight).lineWidth(0.3).stroke("#dce3ed");
    doc.fontSize(9).fillColor(header ? "#ffffff" : "#172236");
    let x = left;
    for (const [index, column] of columns.entries()) {
      doc.text(String(values[index]), x + 6, y + 5, { width: column.width - 12, height: 14, ellipsis: true });
      x += column.width;
    }
    doc.x = left;
    doc.y = y + rowHeight;
  };
  const headers = columns.map(column => column.title);
  drawRow(headers, true);
  for (const type of summary.types) {
    if (doc.y + rowHeight > doc.page.height - doc.page.margins.bottom) {
      doc.addPage();
      drawRow(headers, true);
    }
    drawRow([type.class_label, type.frame_count, percent(type.frame_share), percent(type.mean_confidence)]);
  }
  if (!summary.types.length) {
    doc.moveDown(0.5).fillColor("#526178").text("Ни один основной вариант не достиг порога уверенности.");
  }

  const byIndex = new Map(report.classifications.map(frame => [frame.frame_index, frame]));
  const examples = summary.types.map(type => byIndex.get(type.example_frame_index));
  if (summary.uncertain_example_frame_index !== null) examples.push(byIndex.get(summary.uncertain_example_frame_index));
  for (let start = 0; start < examples.length; start += 2) {
    doc.addPage();
    doc.fontSize(16).fillColor("#172236").text("Примеры кадров и варианты модели", { align: "center" });
    const exampleWidth = 353;
    for (const [offset, frame] of examples.slice(start, start + 2).entries()) {
      const x = left + offset * 386;
      const imagePath = path.resolve(outputDir, frame.image_rel);
      doc.rect(x, 70, exampleWidth + 14, 450).lineWidth(0.5).stroke("#dce3ed");
      if (imagePath.startsWith(`${outputDir}${path.sep}`) && fs.existsSync(imagePath)) {
        doc.image(imagePath, x + 7, 78, { fit: [exampleWidth, 270], align: "center", valign: "center" });
      } else {
        doc.fontSize(9).fillColor("#526178").text("Изображение недоступно", x + 7, 210, { width: exampleWidth, align: "center" });
      }
      const caption = `${frame.source_file || report.source_name} · кадр ${frame.frame_index}${temporal ? ` · ${frame.time_seconds.toFixed(1)} с` : ""}`;
      const headline = frame.meets_threshold ? `${frame.class_label} · ${percent(frame.confidence)}` : "Тип не определён: ниже порога";
      doc.fontSize(11).fillColor("#172236").text(headline, x + 7, 355, { width: exampleWidth, height: 20, ellipsis: true });
      doc.fontSize(8).fillColor("#526178").text(caption, x + 7, 379, { width: exampleWidth, height: 22, ellipsis: true });
      const hasRegions = Boolean(frame.regions?.length);
      const details = hasRegions ? frame.regions.slice(0, 5) : frame.predictions;
      const label = hasRegions ? `Области на кадре (${frame.regions.length}):` : "Варианты модели для кадра:";
      doc.fontSize(9).fillColor("#172236").text(label, x + 7, 410, { width: exampleWidth });
      for (const [position, candidate] of details.entries()) {
        const flag = candidate.meets_threshold === false ? " · ниже порога" : "";
        doc.text(`${candidate.number ?? position + 1}. ${candidate.class_label} · ${percent(candidate.confidence)}${flag}`, x + 7, 426 + position * 15,
          { width: exampleWidth, height: 14, ellipsis: true });
      }
      if (frame.regions?.length > details.length) {
        doc.fontSize(8).text("Полный список областей — в веб-отчёте и JSON.", x + 7, 502, { width: exampleWidth });
      }
    }
  }
}

module.exports = { buildWasteReport, drawWasteReport, wasteTypeLabel };
