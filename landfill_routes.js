"use strict";

const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const PDFDocument = require("pdfkit");
const { CadastreInputError, geometryBounds, intersectContour, toPolygons } = require("./cadastre_local");
const { prepareLandfillContour } = require("./landfill_geometry");

const CASE_ID = /^[a-f0-9]{32}$/;
const TIFF = new Set([".tif", ".tiff"]);
const PHOTO = new Set([".jpg", ".jpeg", ".png"]);
const LABELS = { new: "Новая", confirmed: "Подтверждена", in_progress: "В работе", resolved: "Ликвидирована", rejected: "Отклонена" };
const METHODS = { median: "Медиана высот по границе", plane: "Плоскость по границе", constant: "Ручная отметка" };
const MAX_MEDIA = 128 * 1024 * 1024;
const MAX_SURVEYS = 100;
const dateNow = () => new Date().toISOString();
const idFor = () => crypto.randomUUID().replaceAll("-", "");
const parse = value => value == null ? null : JSON.parse(value);

class LandfillError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

function text(value, label, max, required = false) {
  if (typeof value !== "string" && value !== undefined) throw new LandfillError(`Некорректное поле «${label}».`);
  value = (value ?? "").trim();
  if ((required && !value) || value.length > max) throw new LandfillError(`Заполните поле «${label}» (до ${max} символов).`);
  return value;
}

function calendarDate(value, label) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new LandfillError(`Укажите поле «${label}».`);
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new LandfillError(`Некорректная дата в поле «${label}».`);
  }
  return value;
}

function requireConfirmed(row) {
  if (!row.confirmed_at || !row.polygon_json) throw new LandfillError("Сначала подтвердите контур объекта.", 409);
}

function requireEditable(row) {
  if (["resolved", "rejected"].includes(row.status)) throw new LandfillError("Карточка закрыта. Сначала верните её в черновик.", 409);
}

function runGeoWorker(root, executable, config) {
  return new Promise((resolve, reject) => {
    const useLauncher = process.platform === "win32" && /^py(?:\.exe)?$/i.test(path.basename(executable));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(DATABASE_URL$|PGPASSWORD$|APP_)/i.test(key)));
    const child = spawn(executable, [...(useLauncher ? ["-3"] : []), path.join(root, "geo_worker.py")], {
      cwd: root, env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    });
    let output = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new LandfillError("Обработка файла превысила 3 минуты. Попробуйте меньший растр.", 422));
    }, 180_000);
    child.stdout.setEncoding("utf8").on("data", chunk => {
      output += chunk;
      if (output.length > 64 * 1024) {
        child.kill();
        reject(new LandfillError("Некорректный ответ геообработчика.", 422));
      }
    });
    child.stdin.on("error", () => {});
    child.on("error", () => {
      clearTimeout(timer);
      reject(new LandfillError("Не удалось запустить Python для геообработки.", 503));
    });
    child.on("close", code => {
      clearTimeout(timer);
      try {
        const value = code === 0 ? JSON.parse(output) : null;
        if (value?.result) return resolve(value.result);
        if (value?.error) return reject(new LandfillError(value.error, 422));
      } catch { /* invalid worker response */ }
      reject(new LandfillError("Не удалось обработать файл. Проверьте формат и геопривязку.", 422));
    });
    child.stdin.end(`${JSON.stringify(config)}\n`);
  });
}

function renderPdf(response, card, font, directory) {
  const doc = new PDFDocument({ size: "A4", margin: 44 });
  doc.on("error", error => response.destroy(error));
  response.writeHead(200, {
    "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="landfill-${card.id.slice(0, 8)}.pdf"`,
    "Cache-Control": "private, no-store",
  });
  doc.pipe(response);
  const f = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });
  doc.font(font).fontSize(17).text("Карточка объекта — реестр свалок");
  doc.moveDown(0.4).fontSize(13).text(card.name);
  doc.fontSize(10).text(`Статус: ${LABELS[card.status]}`);
  if (card.description) doc.text(card.description);
  doc.moveDown(0.5).text(`Площадь: ${f.format(card.area_m2)} м² · расчёт в ${card.calculation_crs}`);
  doc.text(`Центр WGS 84 (широта, долгота): ${card.center_lat.toFixed(6)}, ${card.center_lon.toFixed(6)}`);
  doc.text(`Контур подтверждён: ${card.confirmed_at.slice(0, 10)} · ${card.confirmed_by ?? "локальный оператор"}`);
  doc.text(`Тип отходов (по карточке): ${card.waste_type || "не указан"}`);
  if (card.assignee) doc.text(`Ответственный: ${card.assignee} · срок: ${card.due_on}`);
  if (card.resolved_at) doc.text(`Ликвидация зафиксирована: ${card.resolved_at.slice(0, 10)}`);
  for (const stage of card.stages) {
    doc.moveDown(0.4).text(`Этап: ${stage.name} · ${stage.start_on || '—'} — ${stage.due_on || '—'}`);
    doc.text(`Ответственный: ${stage.assignee || 'не назначен'} · ${stage.status === 'completed' ? 'Завершён' : stage.status === 'in_progress' ? 'В работе' : 'Запланирован'}`);
    if (stage.notes) doc.text(stage.notes);
  }
  for (const material of card.materials) {
    doc.moveDown(0.4).text(`Обследование: ${material.captured_on} · ${material.source_name}`);
    doc.text(`Назначение: ${{ baseline: 'Исходное состояние', intermediate: 'Промежуточное обследование', follow_up: 'Контроль после ликвидации' }[material.kind]}`);
    const stage = card.stages.find(s => s.id === material.stage_id);
    if (stage) doc.text(`Этап: ${stage.name}`);
    if (material.report_number) doc.text(`Отчёт: ${material.report_number}`);
    if (material.notes) doc.text(material.notes);
  }
  if (card.cadastre) {
    doc.moveDown(0.5).text(`Кадастр: ${f.format(card.cadastre.covered_m2)} м² уникального покрытия, ${card.cadastre.parcels.length} пересечений.`);
    for (const parcel of card.cadastre.parcels.slice(0, 12)) doc.text(`• ${parcel.cadastral_number} — ${f.format(parcel.area_m2)} м²`);
    if (card.cadastre.parcels.length > 12) doc.text("Полный перечень участков доступен в GeoJSON.");
  }
  if (card.volume) {
    const v = card.volume;
    doc.moveDown(0.5).text(`Оценка объёма: ${f.format(v.volume_m3)} м³ · покрытие DSM: ${f.format(v.coverage_percent)} %.`);
    doc.text(`База: ${METHODS[v.base_method]}${v.base_elevation == null ? "" : ` (${f.format(v.base_elevation)} м)`}. Отсчёт высот: ${v.vertical_reference}.`);
    for (const warning of v.warnings) doc.text(warning);
  }
  const before = card.surveys.find(item => item.kind === "baseline");
  const after = card.surveys.find(item => item.id === card.resolved_survey_id) || card.surveys.findLast(item => item.kind === "follow_up");
  const mercatorY = lat => Math.asinh(Math.tan(lat * Math.PI / 180));
  for (const [label, survey] of [["Исходная съёмка", before], ["Повторная съёмка", after]]) {
    if (!survey) continue;
    if (doc.y > 480) doc.addPage();
    doc.moveDown(0.7).fontSize(10).text(`${label} · ${survey.captured_on} · ${survey.source_name}`);
    if (survey.notes) doc.text(survey.notes);
    if (doc.y > 570) doc.addPage();
    const image = path.join(directory, survey.id, "preview.png");
    if (!fs.existsSync(image)) continue;
    const { width, height, bounds } = survey.preview;
    const scale = Math.min(480 / width, 180 / height);
    const left = (doc.page.width - width * scale) / 2;
    const top = doc.y + 3;
    doc.image(image, left, top, { width: width * scale, height: height * scale });
    if (bounds) {
      const [[south, west], [north, east]] = bounds;
      const ring = card.polygon.coordinates[0].map(([lon, lat]) => [
        (lon - west) / (east - west), (mercatorY(north) - mercatorY(lat)) / (mercatorY(north) - mercatorY(south)),
      ]);
      if (ring.every(point => point.every(value => value >= 0 && value <= 1))) {
        doc.save().lineWidth(1.5).strokeColor("#db3347");
        ring.forEach(([x, y], i) => { doc[i ? "lineTo" : "moveTo"](left + x * width * scale, top + y * height * scale); });
        doc.closePath().stroke().restore();
      }
    }
    doc.x = doc.page.margins.left;
    doc.y = top + height * scale;
  }
  doc.moveDown().fontSize(9).text("Документ для пилотной проверки, не заменяет геодезическое или юридическое заключение.");
  doc.end();
}

function createLandfillApi({ db, root, dataDir, python, parseMultipart, moveFile, readJson, jsonResponse, serveFile, fontPaths, logActivity, selectParcels }) {
  const storage = path.join(dataDir, "landfills");
  let rasterBusy = false;

  async function useRasterSlot(task) {
    if (rasterBusy) throw new LandfillError("Уже обрабатывается другой растр или снимок. Повторите чуть позже.", 409);
    rasterBusy = true;
    try { return await task(); } finally { rasterBusy = false; }
  }

  async function getCase(sql, id, lock = false) {
    const row = await sql.get(`SELECT * FROM landfills WHERE id=?${lock && db.backend === "postgres" ? " FOR UPDATE" : ""}`, id);
    if (!row) throw new LandfillError("Карточка не найдена.", 404);
    return row;
  }

  async function event(tx, id, actor, action, message) {
    await tx.run("INSERT INTO landfill_events (landfill_id,created_at,actor_username,action,message) VALUES (?,?,?,?,?)",
      id, dateNow(), actor, action, message);
    await logActivity(actor, "info", `Реестр свалок №${id.slice(0, 8)}: ${message}`, null, tx);
  }

  async function detail(id) {
    const row = await getCase(db, id);
    const { polygon_json, cadastre_json, volume_json, dsm_rel: _dsm, ...fields } = row;
    const [surveys, events, stages, materials] = await Promise.all([
      db.all(`SELECT s.id,COALESCE(NULLIF(s.evidence_role,''),s.kind) AS kind,s.stage_id,s.captured_on,s.notes,s.media_type,s.source_name,s.preview_json,s.created_by,
        s.analysis_id,a.source_name AS analysis_name,r.id AS report_id FROM landfill_surveys s LEFT JOIN analyses a ON a.id=s.analysis_id
        LEFT JOIN reports r ON r.analysis_id=a.id
        WHERE s.landfill_id=? ORDER BY s.captured_on,s.created_at,s.id`, id),
      db.all("SELECT id,created_at,actor_username,action,message FROM landfill_events WHERE landfill_id=? ORDER BY id DESC LIMIT 100", id),
      db.all("SELECT * FROM landfill_stages WHERE landfill_id=? ORDER BY COALESCE(start_on,due_on,'9999'),created_at,id", id),
      db.all(`SELECT m.*,a.source_name,a.status,a.frame_count,r.id AS report_id,r.report_number
        FROM landfill_materials m JOIN analyses a ON a.id=m.analysis_id LEFT JOIN reports r ON r.analysis_id=a.id
        WHERE m.landfill_id=? ORDER BY m.captured_on,m.created_at,m.id`, id),
    ]);
    return {
      ...fields, polygon: parse(polygon_json), cadastre: parse(cadastre_json), volume: parse(volume_json), events, stages, materials,
      surveys: surveys.map(({ preview_json, ...survey }) => ({ ...survey, preview: parse(preview_json),
        preview_url: `/api/landfills/${id}/surveys/${survey.id}/preview` })),
    };
  }

  async function jsonObject(request) {
    const body = await readJson(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new LandfillError("Ожидался объект JSON.");
    return body;
  }

  async function materialContext(tx, id, body) {
    requireEditable(await getCase(tx, id, true));
    const stageId = body.stage_id || null;
    if (stageId && (!CASE_ID.test(stageId) || !await tx.get("SELECT id FROM landfill_stages WHERE id=? AND landfill_id=?", stageId, id))) {
      throw new LandfillError("Этап не принадлежит этому объекту.");
    }
    const kind = body.kind || "intermediate";
    if (!["baseline", "intermediate", "follow_up"].includes(kind)) throw new LandfillError("Выберите назначение обследования.");
    const captured = calendarDate(body.captured_on, "Дата съёмки");
    if (captured > dateNow().slice(0, 10)) throw new LandfillError("Дата съёмки не может быть в будущем.");
    return { stageId, kind, captured, notes: text(body.notes, "Комментарий", 1000) };
  }

  async function linkAnalysis(tx, id, analysisId, body, actor, pending = false) {
    const context = await materialContext(tx, id, body);
    const analysis = CASE_ID.test(analysisId || "") && await tx.get("SELECT id,status FROM analyses WHERE id=?", analysisId);
    if (!analysis || (!pending && analysis.status !== "completed")) throw new LandfillError("Выберите завершённый анализ или отчёт.");
    if (await tx.get("SELECT id FROM landfill_materials WHERE landfill_id=? AND analysis_id=?", id, analysisId)) {
      throw new LandfillError("Этот анализ уже прикреплён к объекту.", 409);
    }
    await tx.run(`INSERT INTO landfill_materials(id,landfill_id,analysis_id,stage_id,kind,captured_on,notes,created_at,created_by)
      VALUES(?,?,?,?,?,?,?,?,?)`, idFor(), id, analysisId, context.stageId, context.kind, context.captured, context.notes, dateNow(), actor);
    await tx.run("UPDATE landfills SET updated_at=? WHERE id=?", dateNow(), id);
    await event(tx, id, actor, "material", `${pending ? "Назначен новый" : "Прикреплён готовый"} анализ. Дата съёмки: ${context.captured}.`);
  }

  async function linkSubmission(tx, analysisId, body, actor) {
    if (!body.landfill_id) return;
    if (!CASE_ID.test(body.landfill_id)) throw new LandfillError("Выберите объект реестра.");
    await linkAnalysis(tx, body.landfill_id, analysisId, { ...body, kind: body.evidence_kind || "intermediate" }, actor, true);
  }

  async function saveStage(tx, id, stageId, body, actor) {
    requireEditable(await getCase(tx, id, true));
    if (stageId && !await tx.get("SELECT id FROM landfill_stages WHERE id=? AND landfill_id=?", stageId, id)) {
      throw new LandfillError("Этап не найден.", 404);
    }
    const name = text(body.name, "Название этапа", 160, true);
    const start = body.start_on ? calendarDate(body.start_on, "Начало этапа") : null;
    const due = body.due_on ? calendarDate(body.due_on, "Срок этапа") : null;
    if (start && due && due < start) throw new LandfillError("Срок этапа не может быть раньше начала.");
    const status = body.status || "planned";
    if (!["planned", "in_progress", "completed"].includes(status)) throw new LandfillError("Некорректный статус этапа.");
    const assignee = text(body.assignee, "Ответственный", 120);
    const notes = text(body.notes, "Примечание", 1000);
    if (stageId) await tx.run(`UPDATE landfill_stages SET name=?,start_on=?,due_on=?,status=?,assignee=?,notes=? WHERE id=? AND landfill_id=?`,
      name, start, due, status, assignee, notes, stageId, id);
    else await tx.run(`INSERT INTO landfill_stages(id,landfill_id,name,start_on,due_on,status,assignee,notes,created_at) VALUES(?,?,?,?,?,?,?,?,?)`,
      idFor(), id, name, start, due, status, assignee, notes, dateNow());
    await tx.run("UPDATE landfills SET updated_at=? WHERE id=?", dateNow(), id);
    await event(tx, id, actor, "stage", `Этап «${name}»: ${status === "completed" ? "завершён" : status === "in_progress" ? "в работе" : "запланирован"}.`);
  }

  async function workflow(id, actor, body) {
    await db.transaction(async tx => {
      const row = await getCase(tx, id, true);
      const when = dateNow();
      let message;
      let next = { status: row.status, assignee: row.assignee, due_on: row.due_on, confirmed_at: row.confirmed_at,
        confirmed_by: row.confirmed_by, resolved_at: row.resolved_at, resolved_survey_id: row.resolved_survey_id };
      switch (body.action) {
        case "confirm":
          if (row.status !== "new" || !row.polygon_json) throw new LandfillError("Для подтверждения сохраните контур черновика.", 409);
          next = { ...next, status: "confirmed", confirmed_at: when, confirmed_by: actor };
          message = "Контур и объект подтверждены.";
          break;
        case "assign": {
          if (!["confirmed", "in_progress"].includes(row.status)) throw new LandfillError("Назначение доступно после подтверждения объекта.", 409);
          const assignee = text(body.assignee, "Ответственный", 120, true);
          const due = calendarDate(body.due_on, "Срок выполнения");
          next = { ...next, status: "in_progress", assignee, due_on: due };
          message = `Назначен ответственный: ${assignee}. Срок: ${due}.`;
          break;
        }
        case "resolve": {
          if (row.status !== "in_progress") throw new LandfillError("Объект должен быть в работе.", 409);
          const repeat = await tx.get(`WITH evidence AS (
              SELECT id,landfill_id,COALESCE(NULLIF(evidence_role,''),kind) AS kind,captured_on,created_at FROM landfill_surveys
              UNION ALL SELECT m.id,m.landfill_id,m.kind,m.captured_on,m.created_at FROM landfill_materials m
                JOIN analyses a ON a.id=m.analysis_id WHERE a.status='completed'
            ) SELECT s.id,s.captured_on FROM evidence s
            WHERE s.landfill_id=? AND s.kind='follow_up' AND EXISTS (
              SELECT 1 FROM evidence b WHERE b.landfill_id=s.landfill_id AND b.kind='baseline' AND b.captured_on<s.captured_on
            ) ORDER BY s.captured_on DESC,s.created_at DESC,s.id DESC LIMIT 1`, id);
          if (!repeat) throw new LandfillError("Добавьте исходную съёмку и повторную съёмку с более поздней датой.", 409);
          const note = text(body.note, "Результат выезда", 600, true);
          next = { ...next, status: "resolved", resolved_at: when, resolved_survey_id: repeat.id };
          message = `Ликвидация подтверждена по съёмке от ${repeat.captured_on}. ${note}`;
          break;
        }
        case "reject":
          if (row.status !== "new") throw new LandfillError("Отклонить можно только черновик.", 409);
          next.status = "rejected";
          message = `Объект отклонён: ${text(body.note, "Причина", 600, true)}`;
          break;
        case "reopen":
          if (row.status === "new") throw new LandfillError("Карточка уже является черновиком.", 409);
          next = { status: "new", assignee: null, due_on: null, confirmed_at: null, confirmed_by: null, resolved_at: null, resolved_survey_id: null };
          message = `Карточка возвращена в черновик: ${text(body.note, "Причина", 600, true)}`;
          await tx.run("UPDATE landfills SET cadastre_json=NULL,volume_json=NULL WHERE id=?", id);
          break;
        default: throw new LandfillError("Неизвестное действие с карточкой.");
      }
      await tx.run(`UPDATE landfills SET status=?,assignee=?,due_on=?,confirmed_at=?,confirmed_by=?,resolved_at=?,resolved_survey_id=?,
        updated_at=?,revision=revision+1 WHERE id=?`, next.status, next.assignee, next.due_on, next.confirmed_at,
      next.confirmed_by, next.resolved_at, next.resolved_survey_id, when, id);
      await event(tx, id, actor, body.action, message);
    });
  }

  async function withUpload(request, task) {
    return useRasterSlot(async () => {
      await fsp.mkdir(storage, { recursive: true });
      const temporary = await fsp.mkdtemp(path.join(storage, ".incoming-"));
      try {
        let parts;
        try { parts = await parseMultipart(request, temporary, { maxFiles: 1, maxFileBytes: MAX_MEDIA }); }
        catch (error) { throw new LandfillError(error.message, error.message.includes("слишком большой") ? 413 : 400); }
        if (parts.files.length !== 1) throw new LandfillError("Приложите один файл.");
        return await task(parts.files[0], parts.fields, temporary);
      } finally { await fsp.rm(temporary, { recursive: true, force: true }); }
    });
  }

  async function addSurvey(request, id, actor) {
    requireEditable(await getCase(db, id));
    await withUpload(request, async (file, fields, temporary) => {
      const extension = path.extname(file.filename).toLowerCase();
      const ortho = TIFF.has(extension);
      if (!ortho && !PHOTO.has(extension)) throw new LandfillError("Нужен ортофотоплан GeoTIFF или фотография JPG/PNG.");
      if (!ortho && (await fsp.stat(file.path)).size > 16 * 1024 * 1024) throw new LandfillError("Фото превышает 16 МБ.", 413);
      const kind = fields.kind;
      if (!["baseline", "intermediate", "follow_up"].includes(kind)) throw new LandfillError("Укажите назначение обследования.");
      const captured = calendarDate(fields.captured_on, "Дата съёмки");
      if (captured > dateNow().slice(0, 10)) throw new LandfillError("Дата съёмки не может быть в будущем.");
      const analysisId = fields.analysis_id || null;
      if (analysisId && !CASE_ID.test(analysisId)) throw new LandfillError("Некорректный анализ YOLO.");
      const notes = text(fields.notes, "Комментарий к съёмке", 1000);
      const survey = idFor();
      const final = path.join(storage, id, survey);
      const sourceName = `original${extension}`;
      const source = path.join(temporary, sourceName);
      await moveFile(file.path, source);
      const meta = await runGeoWorker(root, python, { command: ortho ? "orthophoto" : "photo", source, output: path.join(temporary, "preview.png") });
      let promoted = false;
      try {
        await db.transaction(async tx => {
          requireEditable(await getCase(tx, id, true));
          const context = await materialContext(tx, id, fields);
          const { n } = await tx.get("SELECT count(*) AS n FROM landfill_surveys WHERE landfill_id=?", id);
          if (n >= MAX_SURVEYS) throw new LandfillError(`Не более ${MAX_SURVEYS} съёмок на карточку.`, 409);
          if (analysisId && !await tx.get("SELECT id FROM analyses WHERE id=? AND status='completed'", analysisId)) {
            throw new LandfillError("Можно привязать только завершённый анализ YOLO.");
          }
          await fsp.mkdir(path.dirname(final), { recursive: true });
          await fsp.rename(temporary, final);
          promoted = true;
          await tx.run(`INSERT INTO landfill_surveys(id,landfill_id,analysis_id,kind,captured_on,notes,media_type,source_name,
            source_rel,preview_rel,preview_json,created_at,created_by,stage_id,evidence_role) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, survey, id,
          analysisId, kind === "follow_up" ? "follow_up" : "baseline", captured, notes, ortho ? "orthophoto" : "photo", file.filename, `${survey}/${sourceName}`,
          `${survey}/preview.png`, JSON.stringify(meta), dateNow(), actor, context.stageId, kind);
          await tx.run("UPDATE landfills SET updated_at=? WHERE id=?", dateNow(), id);
          await event(tx, id, actor, "survey", `Материал обследования добавлен: ${captured}.`);
        });
      } catch (error) {
        if (promoted) await fsp.rm(final, { recursive: true, force: true });
        throw error;
      }
    });
  }

  async function addVolume(request, id, actor) {
    const row = await getCase(db, id);
    requireEditable(row); requireConfirmed(row);
    await withUpload(request, async (file, fields, temporary) => {
      const extension = path.extname(file.filename).toLowerCase();
      if (!TIFF.has(extension)) throw new LandfillError("Загрузите DSM в формате GeoTIFF.");
      const method = fields.method || "median";
      if (!Object.hasOwn(METHODS, method)) throw new LandfillError("Укажите известный метод базовой поверхности.");
      const reference = text(fields.vertical_reference, "Отсчёт высот DSM в метрах", 160, true);
      const baseElevation = method === "constant" && fields.base_elevation?.trim() ? Number(fields.base_elevation) : null;
      if (method === "constant" && !Number.isFinite(baseElevation)) throw new LandfillError("Укажите отметку базовой поверхности в метрах.");
      const result = await runGeoWorker(root, python, { command: "volume", source: file.path, method,
        base_elevation: baseElevation, geometry: parse(row.polygon_json), area_m2: row.area_m2 });
      const folder = path.join(storage, id);
      const relative = `dsm-${idFor()}${extension}`;
      const final = path.join(folder, relative);
      let promoted = false;
      let previous;
      try {
        await db.transaction(async tx => {
          const current = await getCase(tx, id, true);
          requireEditable(current); requireConfirmed(current);
          if (row.revision !== current.revision) throw new LandfillError("Карточка изменилась во время расчёта. Повторите загрузку.", 409);
          previous = current.dsm_rel;
          await fsp.mkdir(folder, { recursive: true });
          await moveFile(file.path, final);
          promoted = true;
          await tx.run("UPDATE landfills SET dsm_rel=?,volume_json=?,updated_at=? WHERE id=?",
            relative, JSON.stringify({ ...result, vertical_reference: reference, source_name: file.filename, calculated_at: dateNow() }), dateNow(), id);
          await event(tx, id, actor, "volume", `Оценка объёма DSM: ${Math.round(result.volume_m3)} м³ (${METHODS[method]}).`);
        });
      } catch (error) {
        if (promoted) await fsp.rm(final, { force: true });
        throw error;
      }
      if (/^dsm-[a-f0-9]{32}\.tiff?$/.test(previous || "")) await fsp.rm(path.join(folder, previous), { force: true }).catch(() => {});
    });
  }

  async function handle(request, response, pathname, method, actor) {
    if (pathname !== "/api/landfill-materials" && pathname !== "/api/landfills" && !pathname.startsWith("/api/landfills/")) return false;
    try {
      if (pathname === "/api/landfill-materials" && method === "GET") {
        jsonResponse(response, 200, await db.all(`SELECT m.analysis_id,m.landfill_id,l.name AS landfill_name,m.stage_id,s.name AS stage_name,m.captured_on,m.kind
          FROM landfill_materials m JOIN landfills l ON l.id=m.landfill_id LEFT JOIN landfill_stages s ON s.id=m.stage_id
          UNION SELECT v.analysis_id,v.landfill_id,l.name AS landfill_name,v.stage_id,s.name AS stage_name,v.captured_on,
            COALESCE(NULLIF(v.evidence_role,''),v.kind) AS kind
          FROM landfill_surveys v JOIN landfills l ON l.id=v.landfill_id LEFT JOIN landfill_stages s ON s.id=v.stage_id
          WHERE v.analysis_id IS NOT NULL`));
        return true;
      }
      if (pathname === "/api/landfills" && method === "GET") {
        jsonResponse(response, 200, await db.all(`SELECT id,name,status,waste_type,assignee,due_on,area_m2,center_lat,center_lon,
          polygon_json,updated_at,confirmed_at,((SELECT count(*) FROM landfill_surveys s WHERE s.landfill_id=l.id)
            + (SELECT count(*) FROM landfill_materials m WHERE m.landfill_id=l.id)) AS survey_count
          FROM landfills l ORDER BY updated_at DESC,id DESC LIMIT 300`));
        return true;
      }
      if (pathname === "/api/landfills" && method === "POST") {
        const body = await jsonObject(request);
        const name = text(body.name, "Название объекта", 160, true);
        const description = text(body.description, "Примечание", 2000);
        const id = idFor();
        const when = dateNow();
        await db.transaction(async tx => {
          await tx.run("INSERT INTO landfills(id,name,description,created_at,updated_at,created_by) VALUES (?,?,?,?,?,?)",
            id, name, description, when, when, actor);
          await event(tx, id, actor, "create", `Создана карточка «${name}».`);
        });
        jsonResponse(response, 201, await detail(id));
        return true;
      }
      const match = /^\/api\/landfills\/([a-f0-9]{32})(?:\/(.+))?$/.exec(pathname);
      if (!match) throw new LandfillError("Маршрут реестра не найден.", 404);
      const [, id, action] = match;
      if (!action && method === "GET") {
        jsonResponse(response, 200, await detail(id));
        return true;
      }
      if (!action && method === "PATCH") {
        const body = await jsonObject(request);
        await db.transaction(async tx => {
          const row = await getCase(tx, id, true);
          requireEditable(row);
          const name = text(body.name ?? row.name, "Название объекта", 160, true);
          const description = text(body.description ?? row.description, "Примечание", 2000);
          const waste = text(body.waste_type ?? row.waste_type, "Тип отходов", 160);
          if (name === row.name && description === row.description && waste === row.waste_type) return;
          await tx.run("UPDATE landfills SET name=?,description=?,waste_type=?,updated_at=?,revision=revision+1 WHERE id=?",
            name, description, waste, dateNow(), id);
          await event(tx, id, actor, "edit", "Атрибуты карточки обновлены.");
        });
      } else if (action === "contour" && method === "PUT") {
        const { geometry, center, area_m2, crs } = prepareLandfillContour((await jsonObject(request)).geometry);
        await db.transaction(async tx => {
          const row = await getCase(tx, id, true);
          if (row.status !== "new") throw new LandfillError("Контур можно изменить только в черновике.", 409);
          await tx.run(`UPDATE landfills SET polygon_json=?,area_m2=?,center_lon=?,center_lat=?,calculation_crs=?,
            revision=revision+1,updated_at=? WHERE id=?`, JSON.stringify(geometry), area_m2, center.lon, center.lat, crs, dateNow(), id);
          await event(tx, id, actor, "contour", `Сохранён контур черновика: ${Math.round(area_m2)} м².`);
        });
      } else if (action === "workflow" && method === "POST") await workflow(id, actor, await jsonObject(request));
      else if (action === "materials" && method === "POST") {
        const body = await jsonObject(request);
        await db.transaction(tx => linkAnalysis(tx, id, body.analysis_id, body, actor));
      } else if (action === "stages" && method === "POST") {
        const body = await jsonObject(request);
        await db.transaction(tx => saveStage(tx, id, null, body, actor));
      } else if (/^stages\/[a-f0-9]{32}$/.test(action || "") && method === "PATCH") {
        const body = await jsonObject(request);
        await db.transaction(tx => saveStage(tx, id, action.split("/")[1], body, actor));
      }
      else if (action === "surveys" && method === "POST") await addSurvey(request, id, actor);
      else if (action === "volume" && method === "POST") await addVolume(request, id, actor);
      else if (action === "cadastre" && method === "POST") {
        const row = await getCase(db, id);
        requireEditable(row); requireConfirmed(row);
        const geometry = parse(row.polygon_json);
        const { layer_id: layerId } = await jsonObject(request);
        if (layerId !== undefined && (!Number.isSafeInteger(layerId) || layerId < 1)) throw new LandfillError("Некорректный номер кадастрового слоя.");
        if (layerId !== undefined && !await db.get("SELECT id FROM cadastre_layers WHERE id=?", layerId)) {
          throw new LandfillError("Кадастровый слой не найден.", 404);
        }
        if (!await db.get("SELECT id FROM cadastre_layers LIMIT 1")) throw new LandfillError("Сначала импортируйте КПТ XML или GeoJSON на кадастровой карте.", 409);
        const candidates = await selectParcels(geometryBounds(toPolygons(geometry)), layerId);
        if (candidates.length > 5000) throw new LandfillError("Слишком много кадастровых участков, выберите отдельный слой.", 422);
        const result = intersectContour(geometry, candidates, { strict: true });
        await db.transaction(async tx => {
          const current = await getCase(tx, id, true);
          requireEditable(current); requireConfirmed(current);
          if (row.revision !== current.revision) throw new LandfillError("Карточка изменилась, пересчитайте пересечения.", 409);
          await tx.run("UPDATE landfills SET cadastre_json=?,updated_at=? WHERE id=?",
            JSON.stringify({ ...result, layer_id: layerId ?? null, calculated_at: dateNow() }), dateNow(), id);
          await event(tx, id, actor, "cadastre", `Кадастр рассчитан. Покрытая площадь без повторного учёта: ${result.covered_m2} м².`);
        });
      } else if (method === "GET" && /^surveys\/[a-f0-9]{32}\/preview$/.test(action || "")) {
        const survey = await db.get("SELECT preview_rel FROM landfill_surveys WHERE landfill_id=? AND id=?", id, action.split("/")[1]);
        if (!survey) throw new LandfillError("Съёмка не найдена.", 404);
        await serveFile(response, path.join(storage, id), survey.preview_rel, "private, no-store");
        return true;
      } else if (method === "GET" && ["export.geojson", "report.pdf"].includes(action)) {
        requireConfirmed(await getCase(db, id));
        const card = await detail(id);
        if (!card.confirmed_at || !card.polygon) throw new LandfillError("Сначала подтвердите контур объекта.", 409);
        if (action === "report.pdf") {
          const font = fontPaths.find(candidate => fs.existsSync(candidate));
          if (!font) throw new LandfillError("Для PDF установите системный шрифт с кириллицей.", 503);
          renderPdf(response, card, font, path.join(storage, id));
        } else {
          const data = Buffer.from(JSON.stringify({ type: "FeatureCollection", features: [
            { type: "Feature", id, geometry: card.polygon, properties: { role: "landfill", name: card.name, status: card.status,
              area_m2: card.area_m2, calculation_crs: card.calculation_crs, confirmed_at: card.confirmed_at,
              covered_m2: card.cadastre?.covered_m2 ?? null, volume_m3_estimate: card.volume?.volume_m3 ?? null } },
            ...(card.cadastre?.parcels ?? []).map(({ geometry, ...properties }) => ({ type: "Feature", geometry,
              properties: { ...properties, role: "cadastral_intersection" } })),
          ] }, null, 2));
          response.writeHead(200, { "Content-Type": "application/geo+json; charset=utf-8", "Content-Length": data.length,
            "Content-Disposition": `attachment; filename="landfill-${id.slice(0, 8)}.geojson"`, "Cache-Control": "private, no-store" });
          response.end(data);
        }
        return true;
      } else throw new LandfillError("Маршрут реестра не найден.", 404);
      jsonResponse(response, action === "surveys" ? 201 : 200, await detail(id));
    } catch (error) {
      if (response.headersSent) response.destroy(error);
      else if (error instanceof LandfillError || error instanceof CadastreInputError || error instanceof SyntaxError) {
        jsonResponse(response, error.status || 400, { error: error instanceof SyntaxError ? "Некорректный JSON." : error.message });
      } else throw error;
    }
    return true;
  }

  return { handle, linkSubmission };
}

module.exports = { createLandfillApi };
