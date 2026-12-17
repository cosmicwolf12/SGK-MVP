const content = document.querySelector("#page-content");
const breadcrumb = document.querySelector("#breadcrumb-current");
const toastRegion = document.querySelector("#toast-region");
const state = {
  page: "statistics", view: 0, selectedFiles: [], pollTimer: null, pollInFlight: false, pollTick: null,
  destroyCadastreMap: null, trendData: [], logAnalyses: [],
  context: {}, materialLinks: [],
};
const pageNames = {
  statistics: "СТАТИСТИКА",
  landfills: "РЕЕСТР СВАЛОК",
  map: "КАДАСТРОВАЯ КАРТА",
  upload: "АНАЛИЗ МАТЕРИАЛОВ",
  logs: "ЛОГИ АНАЛИЗА",
  "admin-logs": "ЛОГИ ПОЛЬЗОВАТЕЛЕЙ",
  reports: "ОТЧЁТЫ",
};

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

async function api(url, options = {}) {
  // Polling GET requests must not hang forever: a stalled fetch would freeze the progress panel.
  const { timeoutMs = 12000, ...init } = options;
  const readOnly = !init.method || init.method === "GET";
  const controller = readOnly ? new AbortController() : null;
  const timer = controller ? window.setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetch(url, controller ? { ...init, signal: init.signal || controller.signal } : init);
    const type = response.headers.get("content-type") || "";
    const body = type.includes("application/json") ? await response.json() : null;
    if (!response.ok) throw new Error(body?.error || `Ошибка запроса (${response.status})`);
    return body;
  } finally {
    if (timer) window.clearTimeout(timer);
  }
}

function toast(message, kind = "success") {
  const item = document.createElement("div");
  item.className = `toast ${kind}`;
  item.textContent = message;
  toastRegion.append(item);
  window.setTimeout(() => item.remove(), 4800);
}

function setPage(page, context = {}) {
  window.destroyLandfillMap?.();
  state.destroyCadastreMap?.();
  state.destroyCadastreMap = null;
  state.page = page;
  state.context = context;
  state.selectedFiles = [];
  const view = ++state.view;
  document.querySelectorAll(".nav-item").forEach(button => {
    button.classList.toggle("active", button.dataset.page === page);
  });
  breadcrumb.textContent = pageNames[page] || "ОТЧЁТ";
  content.innerHTML = `<div class="loading">Загружаю…</div>`;
  renderPage().catch(error => {
    if (view !== state.view) return;
    content.innerHTML = `<div class="card empty-state">${escapeHtml(error.message)}</div>`;
    toast(error.message, "error");
  });
}

function heading(title, description, action = "") {
  return `<div class="page-heading"><div><div class="eyebrow">ПАНЕЛЬ МОНИТОРИНГА</div><h1>${title}</h1><p>${description}</p></div>${action}</div>`;
}

function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? escapeHtml(value) : date.toLocaleString("ru-RU");
}

function duration(seconds) {
  if (!seconds) return "—";
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}м ${String(total % 60).padStart(2, "0")}с`;
}

function percentage(value) {
  return `${(value * 100).toFixed(1)}%`;
}

function analysisOutcome(item) {
  if (item.status === "queued") return "Ожидает обработки";
  if (!item.model_task) return isActiveAnalysis(item) ? "Определение модели" : "—";
  return item.model_task === "classify"
    ? `Кадров с типом: ${item.classified_frame_count}`
    : `Детекций: ${item.detection_count || 0}`;
}

function statusBadge(status) {
  const labels = {
    completed: ["Завершён", "green"],
    queued: ["В очереди", "gray"],
    processing: ["В работе", "blue"],
    failed: ["Ошибка", "red"],
    stopping: ["Остановка", "amber"],
  };
  const [text, tone] = labels[status] || [status || "—", "gray"];
  return `<span class="badge badge-${tone}">${escapeHtml(text)}</span>`;
}

function openReportButton(analysis) {
  if (analysis.status !== "completed") return "";
  if (analysis.report_id) {
    return `<button class="btn" data-open-report="${escapeHtml(analysis.report_id)}">Открыть отчёт</button><button class="btn" data-attach-analysis="${escapeHtml(analysis.id)}">К объекту</button>`;
  }
  return `<button class="btn" data-create-report="${escapeHtml(analysis.id)}">Создать отчёт</button><button class="btn" data-attach-analysis="${escapeHtml(analysis.id)}">К объекту</button>`;
}

function drawTrend(canvas, data) {
  const rect = canvas.getBoundingClientRect();
  const width = Math.max(300, rect.width);
  const height = Math.max(150, rect.height);
  const ratio = window.devicePixelRatio || 1;
  canvas.width = width * ratio;
  canvas.height = height * ratio;
  const ctx = canvas.getContext("2d");
  ctx.scale(ratio, ratio);
  const pad = { left: 33, right: 8, top: 12, bottom: 25 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const dates = Array.from({ length: 7 }, (_, offset) => {
    const day = new Date();
    day.setDate(day.getDate() - 6 + offset);
    return day.toISOString().slice(0, 10);
  });
  const lookup = new Map(data.map(item => [item.day, Number(item.count)]));
  const values = dates.map(date => lookup.get(date) || 0);
  const max = Math.max(5, ...values);
  ctx.font = "10px Segoe UI,Arial,sans-serif";
  ctx.textBaseline = "middle";
  for (let line = 0; line <= 3; line++) {
    const y = pad.top + innerH * line / 3;
    ctx.strokeStyle = "#edf0f4";
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(width - pad.right, y);
    ctx.stroke();
    ctx.fillStyle = "#8793a5";
    ctx.textAlign = "left";
    ctx.fillText(String(Math.round(max * (3 - line) / 3)), 0, y);
  }
  const step = innerW / dates.length;
  const barW = Math.min(24, step * 0.42);
  values.forEach((value, index) => {
    const x = pad.left + index * step + (step - barW) / 2;
    const barH = (value / max) * innerH;
    ctx.fillStyle = "#386be8";
    ctx.beginPath();
    ctx.roundRect(x, pad.top + innerH - barH, barW, Math.max(2, barH), 4);
    ctx.fill();
    ctx.fillStyle = "#7b8799";
    ctx.textAlign = "center";
    ctx.fillText(new Date(`${dates[index]}T12:00:00`).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" }), x + barW / 2, height - 9);
  });
}

async function renderStatistics() {
  const view = state.view;
  const dashboard = await api("/api/dashboard");
  if (view !== state.view) return;
  const totals = dashboard.totals;
  const recent = dashboard.recent;
  const showWaste = totals.waste_analyses > 0 || totals.detections === 0;
  const classes = showWaste ? dashboard.waste_types : dashboard.classes;
  const peak = Math.max(...classes.map(row => row.count), 1);
  const trendLabel = showWaste ? "Кадры с типом мусора" : "Детекции";
  content.innerHTML = `
    ${heading("Статистика", "Сводка по анализу фотографий и видео.",
      `<button class="btn btn-primary" data-nav="upload">＋ Новый анализ</button>`)}
    <div class="stats-grid">
      <div class="card stat-card"><div class="stat-label">Всего анализов</div><div class="stat-value">${totals.analyses}</div><div class="stat-foot">Загружено файлов</div></div>
      <div class="card stat-card"><div class="stat-label">${trendLabel}</div><div class="stat-value">${showWaste ? totals.classified_frames : totals.detections}</div><div class="stat-foot">По завершённым анализам</div></div>
      <div class="card stat-card"><div class="stat-label">Обработано кадров</div><div class="stat-value">${totals.frames}</div><div class="stat-foot">Фото и кадры видео</div></div>
      <div class="card stat-card"><div class="stat-label">Активные задачи</div><div class="stat-value">${totals.processing}</div><div class="stat-foot">${totals.failed} задач с ошибкой</div></div>
    </div>
    <div class="two-col">
      <div class="card card-pad"><div class="section-title"><h2>Динамика за неделю</h2><span class="chart-legend"><i class="legend-dot"></i>${trendLabel}</span></div><div class="chart-wrap"><canvas id="trend-chart" aria-label="${trendLabel} за неделю"></canvas></div></div>
      <div class="card card-pad"><div class="section-title"><h2>${showWaste ? "Типы мусора" : "Классы модели"}</h2><small>${showWaste ? "По числу кадров" : "По числу детекций"}</small></div>
        <div class="bar-chart">${classes.length ? classes.map(item => {
          const label = escapeHtml(item.class_label || item.class_name);
          return `<div class="bar-row"><span class="bar-name" title="${label}">${label}</span><div class="bar-track"><div class="bar-fill" style="width:${Math.max(2, item.count / peak * 100)}%"></div></div><span class="bar-count">${item.count}</span></div>`;
        }).join("") : `<div class="empty-inline">Пока нет результатов для сводки.</div>`}</div>
      </div>
    </div>
    <div class="card card-pad"><div class="section-title"><h2>Последние анализы</h2><button class="btn" data-nav="logs">Все логи →</button></div>
      ${analysisTable(recent)}
    </div>`;
  state.trendData = showWaste
    ? dashboard.daily.map(row => ({ day: row.day, count: row.classified_frames })) : dashboard.daily;
  drawTrend(content.querySelector("#trend-chart"), state.trendData);
}

function analysisTable(rows) {
  if (!rows.length) return `<div class="empty-inline">Анализов пока нет. Загрузите фото или видео, чтобы начать.</div>`;
  return `<div class="table-wrap"><table><thead><tr><th>ФАЙЛ</th><th>ТИП</th><th>СТАТУС</th><th>КАДРЫ</th><th>РЕЗУЛЬТАТ</th><th>ДАТА</th><th></th></tr></thead><tbody>
    ${rows.map(item => `<tr>
      <td><strong>${escapeHtml(item.source_name)}</strong><div class="report-card-meta">${escapeHtml(item.zone || "Не указан")} · ${escapeHtml(item.operator || "Оператор")}</div>${objectLinksMarkup(item.id)}</td>
      <td>${item.kind === "archive" ? "Фотоархив · " + item.source_file_count + " фото" : item.kind === "image" ? "Фото" : item.kind === "stream" ? "Поток" : item.kind === "drive" ? "Google Drive" : "Видео"}</td>
      <td>${statusBadge(item.status)}</td><td>${item.frame_count || 0}${item.kind === "archive" && item.source_file_count ? `/${item.source_file_count}` : ""}</td><td>${analysisOutcome(item)}</td>
      <td>${formatDate(item.created_at)}</td><td>${openReportButton(item)} ${item.status === "completed" ? `<button class="btn" data-details="${escapeHtml(item.id)}">Детали</button>` : ""}</td>
    </tr>`).join("")}</tbody></table></div>`;
}

function setSelectedFiles(files) {
  const accepted = files.filter(file => /\.(jpe?g|png|bmp|webp|tiff?|mp4|avi|mov|mkv|webm|m4v|zip)$/i.test(file.name));
  state.selectedFiles = accepted;
  const list = document.querySelector("#file-list");
  if (list) list.innerHTML = state.selectedFiles.length
    ? state.selectedFiles.map(file => `<div class="file-chip">${escapeHtml(file.name)} · ${(file.size / 1024 / 1024).toFixed(1)} МБ</div>`).join("")
    : `<div class="empty-inline">Файлы не выбраны</div>`;
  if (accepted.length !== files.length) toast("Часть файлов пропущена: поддерживаются фото, видео и ZIP-архивы с фотографиями.", "error");
}

function deviceMarkup() {
  return `<section class="analysis-device" aria-label="Устройство анализа">
    <div class="device-info" role="status" aria-live="polite"></div>
    <button class="btn btn-small" type="button" aria-label="Проверить видеокарту сервера повторно">Обновить</button>
  </section>`;
}

function initAnalysisDevice() {
  const panel = content.querySelector(".analysis-device");
  const info = panel.querySelector(".device-info");
  const button = panel.querySelector("button");
  async function check(refresh) {
    button.disabled = true;
    info.textContent = "Проверяем видеокарту сервера…";
    try {
      const result = await api(`/api/analysis-device${refresh ? "?refresh=1" : ""}`, { timeoutMs: 45000 });
      if (!panel.isConnected) return;
      if (!result?.device) {
        info.textContent = "Не удалось определить устройство анализа. Повторите проверку.";
        return;
      }
      const gpu = result.device === "cuda:0";
      const card = result.gpu_name || "PyTorch не обнаружил доступную видеокарту";
      const checked = new Date(result.checked_at).toLocaleTimeString("ru-RU");
      const models = result.model
        ? `<span>Основная модель · <strong>${escapeHtml(result.model)}</strong></span>`
          + (result.region_model ? `<span>Разметка · <strong>${escapeHtml(result.region_model)}</strong></span>` : "")
        : "Файл основной модели не найден";
      info.innerHTML = `<div class="device-heading"><strong>Видеокарта сервера</strong>
        <span class="badge badge-${gpu ? "green" : "blue"}">Автовыбор · ${gpu ? "GPU 0" : "CPU"}</span></div>
        <div>${escapeHtml(card)}</div>
        <div class="device-heading">${models}</div>
        <small>CUDA ${result.cuda_available ? "доступна" : "недоступна"} · PyTorch ${escapeHtml(result.torch_version)} · Проверено в ${escapeHtml(checked)}</small>`;
    } catch {
      info.textContent = "Сервер не ответил на запрос об устройстве. Повторите проверку.";
    } finally {
      button.disabled = false;
    }
  }
  button.addEventListener("click", () => check(true));
  void check(false);
}

async function renderUpload() {
  const view = state.view;
  const [analyses, objects, links] = await Promise.all([api("/api/analyses"), api("/api/landfills"), api("/api/landfill-materials")]);
  if (view !== state.view) return;
  state.materialLinks = links;
  content.innerHTML = `
    ${heading("Анализ материалов", "Загрузите фото, видео или ZIP → проверьте результат → создайте отчёт и сохраните его в карточке объекта.")}
    <form id="analysis-context" class="card card-pad object-context registry-section">
      <div class="section-title"><h2>1. Для какого объекта?</h2><button type="button" class="btn" id="toggle-new-object">+ Новый объект</button></div>
      <div id="new-upload-object" class="registry-actions" hidden><label class="field">Название объекта<input id="new-object-name" maxlength="160"></label><button type="button" id="create-upload-object" class="btn">Создать карточку</button></div>
      <div class="registry-form-grid"><label class="field full-width">Объект реестра<select name="landfill_id"><option value="">Пока без привязки — можно прикрепить результат позже</option>${objects.filter(l => !["resolved", "rejected"].includes(l.status)).map(l => `<option value="${l.id}">${escapeHtml(l.name)}</option>`).join("")}</select></label>
      <div id="analysis-evidence-fields" class="context-fields full-width" hidden>${evidenceFields({ stages: [] })}</div></div>
      <p id="analysis-object-hint" class="registry-note">Без привязки результат останется в анализах и отчётах.</p>
    </form>
    <div class="upload-layout">
      <div class="upload-stack">
        <form id="upload-form" class="card card-pad">
          <h2>2. Загрузите материалы</h2><label class="dropzone" id="dropzone" for="media-files">
            <span><span class="upload-symbol">⇧</span><strong>Перетащите фото, видео или ZIP-архив</strong><p>В ZIP фотографии ищутся во всех папках и обрабатываются одним заданием с общим отчётом.<br>JPG, PNG, MP4, MOV, AVI, ZIP</p><span class="btn">Выбрать файлы</span>
              <span class="file-list" id="file-list"><span class="empty-inline">Файлы не выбраны</span></span>
            </span>
          </label>
          <input class="file-input" id="media-files" type="file" multiple accept="image/*,video/*,.zip,application/zip">
          <div class="form-grid" style="margin-top:15px">
            <label class="field">Место съёмки / ориентир<input name="zone" maxlength="100" placeholder="Например: северная часть участка"></label>
            <label class="field">Оператор<input name="operator" maxlength="100" placeholder="Имя оператора"></label>
            <label class="field">Порог уверенности<input name="conf" type="number" min="0" max="1" step="0.05" value="0.25"></label>
            <label class="field">Размер входного кадра<input name="imgsz" type="number" min="64" max="2048" step="32" placeholder="Авто"></label>
            <button class="btn btn-primary full-width" type="submit">Запустить анализ выбранных файлов</button>
          </div>
        </form>
        <form id="stream-form" class="card card-pad">
          <div class="section-title"><h2>Ссылка на видео, архив или поток</h2><span class="badge badge-blue">Google Drive / RTSP / HTTPS</span></div>
          <div class="form-grid">
            <label class="field full-width">Публичная ссылка на видео или URL потока<input name="url" type="url" required placeholder="https://drive.google.com/file/d/…/view"></label>
            <div class="full-width" style="color:var(--muted);font-size:9px;line-height:1.6">Google Drive: видео или ZIP с фотографиями должны быть доступны по ссылке («Все, у кого есть ссылка — Читатель»), размер — до 512 МБ. Для видео поддерживается повторное подключение при временных сетевых сбоях. RTSP/HTTPS-потоки должны быть доступны по публичному IP. Не указывайте пароль в URL.</div>
            <button class="btn btn-primary full-width" type="submit">Скачать и запустить анализ</button>
          </div>
        </form>
      </div>
      <div class="card analysis-panel">
        <h2>3. Результаты и отчёты</h2><p>После анализа проверьте кадры и создайте отчёт. Если выбран объект, результат уже будет в его карточке.</p>
        ${deviceMarkup()}
        <div id="analysis-jobs" class="progress-list">${analyses.slice(0, 8).map(jobMarkup).join("") || `<div class="empty-inline">Загруженных файлов пока нет.</div>`}</div>
        <div class="section-title" style="margin-top:20px"><h2>Последние результаты</h2><button class="btn" data-nav="logs">Открыть логи</button></div>
        <div id="upload-detections" class="defect-list"><div class="loading">Загружаю…</div></div>
      </div>
    </div>`;

  initAnalysisDevice();
  const contextForm = document.getElementById("analysis-context");
  const objectSelect = contextForm.elements.landfill_id;
  let selectionVersion = 0;
  const updateObject = async () => {
    const version = ++selectionVersion;
    const id = objectSelect.value;
    const group = document.getElementById("analysis-evidence-fields");
    group.hidden = !id;
    group.querySelectorAll("input,select").forEach(el => { el.disabled = !id; });
    const submitButtons = [document.querySelector('#upload-form button[type="submit"]'), document.querySelector('#stream-form button[type="submit"]')];
    submitButtons.forEach(b => { b.disabled = Boolean(id); });
    document.getElementById("analysis-object-hint").innerHTML = id ? "Загружаю этапы объекта…" : "Без привязки результат останется в анализах и отчётах.";
    try {
      const item = id ? await api(lfPath(id)) : null;
      if (version !== selectionVersion || !contextForm.isConnected) return;
      contextForm.elements.stage_id.innerHTML = stageOptions(item || { stages: [] }, state.context.stageId);
      contextForm.elements.stage_id.closest("label").hidden = !item?.stages.length;
      if (item) {
        const hasBaseline = [...item.surveys, ...item.materials].some(m => m.kind === "baseline");
        contextForm.elements.kind.value = state.context.evidenceKind || (hasBaseline ? "intermediate" : "baseline");
      }
      document.getElementById("analysis-object-hint").innerHTML = item ? `Новые результаты сохранятся в карточке <button type="button" class="btn btn-small" data-nav="landfills" data-object="${item.id}">${escapeHtml(item.name)}</button>. Дату укажите по фактической съёмке.` : "Без привязки результат останется в анализах и отчётах.";
      submitButtons.forEach(b => { b.disabled = false; });
    } catch (error) {
      if (version !== selectionVersion || !contextForm.isConnected) return;
      document.getElementById("analysis-object-hint").textContent = error.message;
      submitButtons.forEach(b => { b.disabled = false; });
      toast(error.message, "error");
    }
  };
  contextForm.addEventListener("submit", event => event.preventDefault());
  objectSelect.onchange = () => { state.context.stageId = null; state.context.evidenceKind = null; void updateObject(); };
  if ([...objectSelect.options].some(o => o.value === state.context.landfillId)) objectSelect.value = state.context.landfillId;
  await updateObject();
  if (view !== state.view) return;
  document.getElementById("toggle-new-object").onclick = () => { document.getElementById("new-upload-object").hidden = !document.getElementById("new-upload-object").hidden; };
  document.getElementById("create-upload-object").onclick = async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const item = await lfJSON("/api/landfills", "POST", { name: document.getElementById("new-object-name").value });
      state.context = { landfillId: item.id };
      objectSelect.add(new Option(item.name, item.id)); objectSelect.value = item.id;
      document.getElementById("new-upload-object").hidden = true;
      await updateObject(); toast("Карточка создана. Выберите материалы для анализа.");
    } catch (error) { toast(error.message, "error"); } finally { button.disabled = false; }
  };
  document.querySelector("#media-files").addEventListener("change", event => setSelectedFiles([...event.target.files]));
  const dropzone = document.querySelector("#dropzone");
  dropzone.addEventListener("dragover", event => { event.preventDefault(); dropzone.classList.add("dragover"); });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
  dropzone.addEventListener("drop", event => { event.preventDefault(); dropzone.classList.remove("dragover"); setSelectedFiles([...event.dataTransfer.files]); });
  document.querySelector("#upload-form").addEventListener("submit", submitFiles);
  document.querySelector("#stream-form").addEventListener("submit", submitStream);
  await refreshUploadDetections();
  if (analyses.some(isActiveAnalysis)) startPolling();
}

function elapsedLabel(item) {
  const started = Date.parse(item.created_at);
  if (!Number.isFinite(started)) return "";
  const seconds = Math.max(0, Math.round((Date.now() - started) / 1000));
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

function archiveTotal(item) {
  const total = Number(item.source_file_count);
  return Number.isFinite(total) && total > 0 ? total : 0;
}

function jobCountLabel(item) {
  const done = Math.max(0, Number(item.frame_count) || 0);
  const active = isActiveAnalysis(item);
  if (item.status === "queued") return "Ожидает свободного воркера";
  if (item.kind === "drive" && active && !done) return "Скачивание файла из Google Drive…";
  if (item.kind === "archive") {
    const total = archiveTotal(item);
    if (!total) return `${done} фото обработано`;
    const percent = Math.round((Math.min(done, total) / total) * 100);
    if (done) return `${done} из ${total} фото · ${percent}%`;
    return active ? `Подготовка модели · 0 из ${total} фото` : `0 из ${total} фото`;
  }
  return `${done} кадров`;
}

function jobProgressMarkup(item) {
  const total = item.kind === "archive" ? archiveTotal(item) : 0;
  if (!total) return "";
  const done = Math.min(Math.max(0, Number(item.frame_count) || 0), total);
  const percent = Math.round((done / total) * 100);
  return `<div class="job-progress" role="progressbar" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${done}" aria-valuetext="${done} из ${total} фото"><div class="job-progress-track"><div style="width:${percent}%"></div></div></div>`;
}

function jobMarkup(item) {
  const active = isActiveAnalysis(item);
  const stop = active
    ? `<button class="btn btn-danger" data-stop="${escapeHtml(item.id)}">Остановить</button>` : "";
  const report = openReportButton(item);
  const timer = active ? ` · ${elapsedLabel(item)}` : "";
  return `<div class="progress-item"><div style="min-width:0;flex:1"><strong>${escapeHtml(item.source_name)}</strong><br><small>${jobCountLabel(item)} · ${analysisOutcome(item)}${timer}${item.error ? ` · ${escapeHtml(item.error)}` : ""}</small>${jobProgressMarkup(item)}${objectLinksMarkup(item.id)}</div><div class="job-actions">${statusBadge(item.status)}${report}${stop}</div></div>`;
}

function appendAnalysisContext(formData) {
  const form = document.getElementById("analysis-context");
  if (!form.reportValidity()) return false;
  for (const [key, value] of new FormData(form)) formData.set(key === "kind" ? "evidence_kind" : key, value);
  return true;
}

async function submitFiles(event) {
  event.preventDefault();
  if (!state.selectedFiles.length) return toast("Сначала выберите фото или видео.", "error");
  const form = event.currentTarget;
  const formData = new FormData(form);
  if (!appendAnalysisContext(formData)) return;
  state.selectedFiles.forEach(file => formData.append("files", file, file.name));
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const result = await api("/api/analyses", { method: "POST", body: formData });
    state.materialLinks = await api("/api/landfill-materials");
    state.selectedFiles = [];
    form.reset();
    if (form.isConnected) setSelectedFiles([]);
    toast(`Поставлено в очередь файлов: ${result.analyses.length}`);
    startPolling();
    await refreshUploadJobs();
  } catch (error) { toast(error.message, "error"); }
  finally { button.disabled = false; }
}

async function submitStream(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const formData = new FormData(form);
  if (!appendAnalysisContext(formData)) return;
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const result = await api("/api/streams", { method: "POST", body: formData });
    state.materialLinks = await api("/api/landfill-materials");
    const isDriveFile = result.analyses.some(item => item.kind === "drive");
    toast(isDriveFile ? "Файл из Google Drive поставлен в очередь скачивания и анализа." : "Поток подключён, анализ запущен. Нажмите «Остановить» после проверки.");
    startPolling();
    await refreshUploadJobs();
    form.reset();
  } catch (error) { toast(error.message, "error"); }
  finally { button.disabled = false; }
}

function isActiveAnalysis(item) {
  return item.status === "queued" || item.status === "processing" || item.status === "stopping";
}

const POLL_INTERVAL_MS = 1000;

function stopPolling() {
  if (state.pollTimer) window.clearInterval(state.pollTimer);
  state.pollTimer = null;
  state.pollTick = null;
}

function startPolling() {
  if (state.pollTimer) return;
  state.pollTick = async () => {
    if (state.pollInFlight) return;
    state.pollInFlight = true;
    try {
      const analyses = await api("/api/analyses");
      if (state.page === "upload") await refreshUploadJobs(analyses);
      else if (state.page === "statistics") await renderStatistics();
      else if (state.page === "logs") await renderLogs(analyses);
      if (!analyses.some(isActiveAnalysis)) {
        stopPolling();
        toast("Очередь анализа завершена.");
      }
    } catch (error) {
      // One failed request must not stop progress updates for the rest of the queue.
      console.error("Не удалось обновить состояние анализа:", error);
    } finally {
      state.pollInFlight = false;
    }
  };
  state.pollTimer = window.setInterval(() => void state.pollTick?.(), POLL_INTERVAL_MS);
  void state.pollTick();
}

// Browsers throttle timers in background tabs: refresh as soon as the page is visible again.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void state.pollTick?.();
});
window.addEventListener("focus", () => void state.pollTick?.());
window.addEventListener("online", () => void state.pollTick?.());

async function refreshUploadJobs(analyses) {
  const container = document.querySelector("#analysis-jobs");
  if (!container) return;
  const rows = analyses || await api("/api/analyses");
  container.innerHTML = rows.slice(0, 12).map(jobMarkup).join("") || `<div class="empty-inline">Загруженных файлов пока нет.</div>`;
  await refreshUploadDetections();
}

async function refreshUploadDetections() {
  const container = document.querySelector("#upload-detections");
  if (!container) return;
  const classifications = await api("/api/classifications/recent");
  const frames = classifications.length ? classifications : await api("/api/detections/recent");
  if (!container.isConnected) return;
  container.innerHTML = frames.length ? frames.map(defectCard).join("") : `<div class="empty-inline">Результаты появятся после завершения анализа.</div>`;
}

async function stopAnalysis(id) {
  try {
    await api(`/api/analyses/${encodeURIComponent(id)}/stop`, { method: "POST" });
    toast("Запрошена остановка анализа.");
  } catch (error) { toast(error.message, "error"); }
}

async function renderReports() {
  const view = state.view;
  const [reports, links] = await Promise.all([api("/api/reports"), api("/api/landfill-materials")]);
  if (view !== state.view) return;
  state.materialLinks = links;
  content.innerHTML = `
    ${heading("Отчёты", "Сводки по типам мусора и результаты инспекций. Доступен экспорт PDF и JSON.",
      `<button class="btn" data-nav="logs">К анализам →</button>`)}
    <div class="filter-row"><input id="report-search" type="search" placeholder="Поиск по файлу, отчёту или участку"><select id="report-status"><option value="">Все статусы</option><option value="completed">Завершён</option></select></div>
    <div id="report-list" class="report-list">${reports.length ? reports.map(reportCard).join("") : `<div class="card empty-state">Отчётов пока нет.<br>Завершите анализ и нажмите «Создать отчёт».</div>`}</div>`;
  document.querySelector("#report-search").addEventListener("input", filterReports);
  document.querySelector("#report-status").addEventListener("change", filterReports);
}

function reportCard(item) {
  const waste = item.model_task === "classify";
  const objects = state.materialLinks.filter(m => m.analysis_id === item.id).map(m => `${m.landfill_name} ${m.stage_name || ""}`).join(" ");
  return `<article class="card report-card" data-report-card data-search="${escapeHtml(`${item.report_number} ${item.source_name} ${item.zone} ${objects}`.toLowerCase())}">
    <div><div class="report-card-title">${escapeHtml(item.source_name)}</div><div class="report-card-meta">${escapeHtml(item.report_number)} · ${formatDate(item.report_created_at)}${waste ? " · Типы мусора" : ""}</div>${objectLinksMarkup(item.id)}</div>
    <div class="report-metric"><span>Участок</span><strong>${escapeHtml(item.zone)}</strong></div>
    <div class="report-metric"><span>${waste ? "Кадров с типом мусора" : "Детекции"}</span><strong>${waste ? item.classified_frame_count : item.detection_count}</strong></div>
    <div class="report-metric"><span>Оператор</span><strong>${escapeHtml(item.operator)}</strong></div>
    <div class="registry-actions"><button class="btn btn-primary" data-open-report="${escapeHtml(item.report_id)}">Открыть</button><button class="btn" data-attach-analysis="${escapeHtml(item.id)}">К объекту</button></div>
  </article>`;
}

function filterReports() {
  const query = document.querySelector("#report-search").value.trim().toLowerCase();
  document.querySelectorAll("[data-report-card]").forEach(card => {
    card.hidden = !card.dataset.search.includes(query);
  });
}

async function showReport(reportId) {
  const view = state.view;
  const [report, links] = await Promise.all([api(`/api/reports/${encodeURIComponent(reportId)}`, { timeoutMs: 60000 }), api("/api/landfill-materials")]);
  if (view !== state.view) return;
  window.destroyLandfillMap?.();
  state.destroyCadastreMap?.();
  state.destroyCadastreMap = null;
  state.view += 1;
  state.page = "report-detail";
  state.materialLinks = links;
  breadcrumb.textContent = "ОТЧЁТ";
  content.innerHTML = reportDetailMarkup(report);
  bindDetailActions(report);
}

function reportDetailMarkup(report) {
  const waste = report.model_task === "classify";
  const title = `${waste ? "Типы мусора ·" : "Инспекция"} ${escapeHtml(report.zone || report.source_name)}`;
  const video = ["video", "stream", "drive"].includes(report.kind);
  const header = `
    <div class="detail-header"><div><button class="btn" data-nav="reports">← Назад к отчётам</button><div class="page-heading" style="margin:15px 0 0">${heading(title, `${escapeHtml(report.report_number)} · Создан ${formatDate(report.report_created_at)}`)}</div></div>
      <div class="detail-actions">${video && !waste ? `<a class="btn" href="/api/analyses/${encodeURIComponent(report.id)}/video">⇩ Видео с разметкой</a>` : ""}
        <a class="btn" href="/api/reports/${encodeURIComponent(report.report_id)}/export.json">⇩ Экспорт JSON</a><a class="btn btn-primary" href="/api/reports/${encodeURIComponent(report.report_id)}/pdf">⇩ Скачать PDF</a><button class="btn" data-print>Печать</button></div>
    </div><div class="card card-pad object-overview registry-section"><div><strong>Объект и этап работ</strong><div class="registry-actions">${objectLinksMarkup(report.id) || '<span class="registry-note">Пока без привязки к реестру.</span>'}</div></div><button class="btn" data-attach-analysis="${escapeHtml(report.id)}">Прикрепить к объекту</button></div>`;
  if (waste) return `${header}${wasteDetailMarkup(report, video)}`;

  const seenFrames = new Set();
  const tableRows = report.detections.map((item, index) => `
    <tr><td class="mono">#${String(index + 1).padStart(2, "0")}</td>
      <td><strong>${escapeHtml(item.class_name)}</strong><div class="report-card-meta">${report.kind === "archive" ? `${escapeHtml(item.source_file)} · ` : ""}Кадр ${item.frame_index}${["video", "stream", "drive"].includes(report.kind) ? ` · ${Number(item.time_seconds).toFixed(2)} сек.` : ""}</div></td>
      <td class="mono">${Math.round(item.x1)}, ${Math.round(item.y1)} – ${Math.round(item.x2)}, ${Math.round(item.y2)}</td>
      <td><span class="badge ${item.confidence >= .75 ? "badge-red" : item.confidence >= .45 ? "badge-amber" : "badge-blue"}">${(item.confidence * 100).toFixed(1)}%</span></td>
      <td><select class="review-select" data-review-id="${item.id}">
        ${["Новая", "Проверена", "В плане ремонта", "Требует ремонта"].map(status => `<option ${item.review_status === status ? "selected" : ""}>${status}</option>`).join("")}
      </select></td>
      <td><button class="btn" data-preview="${fileUrl(report.id, item.image_rel)}">Кадр</button></td>
    </tr>`).join("");
  const frames = report.detections.filter(item => {
    if (seenFrames.has(item.image_rel)) return false;
    seenFrames.add(item.image_rel);
    return true;
  });
  return `${header}
    <div class="stats-grid">
      <div class="card stat-card"><div class="stat-label">Участок инспекции</div><div class="stat-value" style="font-size:17px">${escapeHtml(report.zone)}</div><div class="stat-foot">${escapeHtml(report.source_name)}</div></div>
      <div class="card stat-card"><div class="stat-label">Количество детекций</div><div class="stat-value">${report.detection_count}</div><div class="stat-foot">${report.detection_frame_count} кадров с объектами</div></div>
      <div class="card stat-card"><div class="stat-label">${report.kind === "archive" ? "Фотографий в архиве" : "Продолжительность"}</div><div class="stat-value">${report.kind === "archive" ? report.source_file_count : duration(report.duration_seconds)}</div><div class="stat-foot">${report.frame_count} ${report.kind === "archive" ? "фото обработано" : "кадров обработано"}</div></div>
      <div class="card stat-card"><div class="stat-label">Оператор смены</div><div class="stat-value" style="font-size:17px">${escapeHtml(report.operator)}</div><div class="stat-foot">${formatDate(report.created_at)}</div></div>
    </div>
    <div class="card card-pad"><div class="section-title"><h2>Обнаруженные объекты</h2><small>Координаты указаны в пикселях исходного кадра</small></div>
      ${report.detections.length ? `<div class="table-wrap"><table><thead><tr><th>№</th><th>Класс / кадр</th><th>Координаты X1,Y1 – X2,Y2</th><th>Уверенность</th><th>Статус проверки</th><th>Изображение</th></tr></thead><tbody>${tableRows}</tbody></table></div>` : `<div class="empty-inline">Модель не обнаружила объектов на этом материале.</div>`}
    </div>
    <div class="card card-pad" style="margin-top:14px"><div class="section-title"><h2>Кадры с детекциями</h2><small>${report.detection_frame_count} изображений</small></div>
      ${frames.length ? `<div class="image-grid">${frames.map(item => `<div class="image-tile" data-preview="${fileUrl(report.id, item.image_rel)}"><img loading="lazy" src="${fileUrl(report.id, item.image_rel)}" alt="Кадр ${item.frame_index} с детекциями"><div class="image-tile-info"><strong>Кадр ${item.frame_index}</strong>${escapeHtml(item.class_name)} · ${(item.confidence*100).toFixed(1)}%</div></div>`).join("")}</div>` : `<div class="empty-inline">Изображения для показа отсутствуют.</div>`}
    </div>`;
}

function wasteDetailMarkup(report, video) {
  const summary = report.waste_summary;
  const frames = report.classifications;
  let mediaLabel = "Фотографии";
  if (report.kind === "archive") mediaLabel = `Из ${report.source_file_count} фото в архиве`;
  else if (video) mediaLabel = `Выборочные кадры${report.duration_seconds ? ` · ${duration(report.duration_seconds)}` : ""}`;
  const frameByIndex = new Map(frames.map(frame => [frame.frame_index, frame]));
  const examples = summary.types.map(type => frameByIndex.get(type.example_frame_index));
  if (summary.uncertain_example_frame_index !== null) examples.push(frameByIndex.get(summary.uncertain_example_frame_index));
  const exampleNote = summary.uncertain_frames ? "По одному кадру на тип и пример ниже порога" : "По одному кадру на тип";
  const frameCaption = frame => `${escapeHtml(frame.source_file || report.source_name)} · кадр ${frame.frame_index}${video ? ` · ${frame.time_seconds.toFixed(1)} с` : ""}`;
  const summaryRows = summary.types.map(type => `<tr>
    <td><strong>${escapeHtml(type.class_label)}</strong></td><td>${type.frame_count}</td>
    <td><div class="waste-share">${percentage(type.frame_share)}<div class="bar-track" aria-hidden="true"><div class="bar-fill" style="width:${type.frame_share * 100}%"></div></div></div></td>
    <td>${percentage(type.mean_confidence)}</td></tr>`).join("");
  const exampleCards = examples.map(frame => {
    const url = fileUrl(report.id, frame.image_rel);
    const label = frame.meets_threshold ? `${escapeHtml(frame.class_label)} · ${percentage(frame.confidence)}` : "Тип не определён";
    return `<button type="button" class="image-tile waste-example" data-preview="${url}" data-waste-frame="${frame.frame_index}">
      <img loading="lazy" src="${url}" alt=""><span class="image-tile-info"><strong>${label}</strong>${frameCaption(frame)}</span></button>`;
  }).join("");
  const frameRows = frames.map(frame => {
    const [main, ...alternatives] = frame.predictions;
    const label = `${escapeHtml(main.class_label)} · ${percentage(main.confidence)}`;
    const previewLabel = frame.regions?.length ? `Разметка (${frame.regions.length})` : "Открыть кадр";
    return `<tr><td>${frameCaption(frame)}</td>
      <td>${frame.meets_threshold ? `<strong>${label}</strong>` : `<span class="badge badge-amber">Ниже порога</span><div class="report-card-meta">${label}</div>`}</td>
      <td>${alternatives.map(candidate => `<div>${escapeHtml(candidate.class_label)} · ${percentage(candidate.confidence)}</div>`).join("") || "—"}</td>
      <td><button type="button" class="btn" data-preview="${fileUrl(report.id, frame.image_rel)}" data-waste-frame="${frame.frame_index}">${previewLabel}</button></td></tr>`;
  }).join("");
  return `
    <div class="stats-grid">
      <div class="card stat-card"><div class="stat-label">Типов в сводке</div><div class="stat-value">${summary.types.length}</div><div class="stat-foot">${escapeHtml(report.model_name || "YOLO")}</div></div>
      <div class="card stat-card"><div class="stat-label">Обработано</div><div class="stat-value">${summary.total_frames}</div><div class="stat-foot">${mediaLabel}</div></div>
      <div class="card stat-card"><div class="stat-label">Кадров с типом</div><div class="stat-value">${summary.classified_frames}</div><div class="stat-foot">Уверенность от ${percentage(report.confidence)}</div></div>
      <div class="card stat-card"><div class="stat-label">Ниже порога</div><div class="stat-value">${summary.uncertain_frames}</div><div class="stat-foot">Кадры для ручной проверки</div></div>
    </div>
    <section class="card card-pad">
      <div class="section-title"><h2>Сводка по типам мусора</h2></div>
      <p class="waste-report-copy">Источник: ${escapeHtml(report.source_name)} · Участок: ${escapeHtml(report.zone)} · Оператор: ${escapeHtml(report.operator)}</p>
      ${summary.types.length ? `<div class="table-wrap"><table><thead><tr><th>Тип мусора</th><th>Кадров</th><th>Доля всех кадров</th><th>Средняя уверенность</th></tr></thead><tbody>${summaryRows}</tbody></table></div>` : `<div class="empty-inline">Ни один основной вариант не достиг порога уверенности.</div>`}
      <p class="waste-report-copy">${escapeHtml(summary.note)}</p>
      <p class="waste-report-copy">${report.region_model_name
        ? `Модель разметки: ${escapeHtml(report.region_model_name)} · Кадров с разметкой: ${summary.annotated_frames} · Областей: ${summary.region_count}. Цифры на изображении соответствуют подписям в просмотре кадра.`
        : "Этот анализ выполнен без модели разметки. Чтобы получить контуры, запустите новый анализ исходных файлов."}</p>
    </section>
    ${examples.length ? `<section class="card card-pad waste-report-section"><div class="section-title"><h2>Примеры кадров</h2><small>${exampleNote}</small></div><div class="image-grid">${exampleCards}</div></section>` : ""}
    ${frames.length ? `<details class="card card-pad waste-report-section" ${frames.length <= 12 ? "open" : ""}>
      <summary>Результаты по кадрам (${frames.length})</summary>
      <div class="table-wrap"><table><thead><tr><th>Фото / кадр</th><th>Основной вариант</th><th>Другие варианты модели</th><th>Изображение</th></tr></thead><tbody>${frameRows}</tbody></table></div>
    </details>` : ""}`;
}

function fileUrl(analysisId, relativePath) {
  return `/files/${encodeURIComponent(analysisId)}/${String(relativePath).split("/").map(encodeURIComponent).join("/")}`;
}

function defectCard(item) {
  return `<div class="defect-card"><img class="defect-thumb" loading="lazy" src="${fileUrl(item.analysis_id, item.image_rel)}" alt="">
    <div><div class="defect-name">${escapeHtml(item.class_label || item.class_name)}</div><div class="defect-meta">${escapeHtml(item.source_name)}<br>Кадр ${item.frame_index} · ${percentage(item.confidence)}</div></div>
    <span class="badge ${item.confidence >= .75 ? "badge-red" : item.confidence >= .45 ? "badge-amber" : "badge-blue"}">${item.confidence >= .75 ? "ВЫСОКАЯ" : item.confidence >= .45 ? "СРЕДНЯЯ" : "НИЗКАЯ"}</span>
  </div>`;
}

function bindDetailActions(report) {
  content.querySelectorAll("[data-review-id]").forEach(select => {
    select.addEventListener("change", async () => {
      try {
        await api(`/api/detections/${select.dataset.reviewId}`, {
          method: "PATCH", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ review_status: select.value }),
        });
        toast("Статус проверки сохранён.");
      } catch (error) { toast(error.message, "error"); }
    });
  });
  const frames = new Map((report.classifications || []).map(frame => [String(frame.frame_index), frame]));
  content.querySelectorAll("[data-preview]").forEach(element => {
    element.addEventListener("click", () => showImage(element.dataset.preview, frames.get(element.dataset.wasteFrame)));
  });
  content.querySelector("[data-print]")?.addEventListener("click", () => window.print());
}

function regionLegend(frame) {
  if (!frame) return "";
  if (frame.regions == null) return `<p class="waste-report-copy">Этот кадр сохранён без разметки.</p>`;
  if (!frame.regions.length) return `<p class="waste-report-copy">Модель разметки не выделила области мусора на этом кадре.</p>`;
  return `<section class="region-legend"><h3>Типы мусора в выделенных областях</h3><ol>
    ${frame.regions.map(region => `<li><strong>${escapeHtml(region.class_label)} · ${percentage(region.confidence)}</strong>${region.meets_threshold ? "" : ' <span class="badge badge-amber">Ниже порога</span>'}
      <small>Уверенность разметки: ${percentage(region.localization_confidence)}</small></li>`).join("")}
    </ol></section>`;
}

function showImage(src, frame) {
  const modal = document.createElement("div");
  modal.className = "modal-backdrop";
  modal.innerHTML = `<div class="modal-card"><img src="${escapeHtml(src)}" alt="${frame?.regions?.length ? "Кадр с пронумерованными областями мусора" : "Кадр анализа"}">${regionLegend(frame)}<div style="padding:8px;text-align:right"><button class="btn" data-close>Закрыть</button></div></div>`;
  modal.addEventListener("click", event => { if (event.target === modal || event.target.closest("[data-close]")) modal.remove(); });
  document.body.append(modal);
}

async function renderLogs(analyses) {
  if (!content.querySelector("#event-log")) {
    state.logAnalyses = [];
    content.innerHTML = `
    ${heading("Логи анализа", "Состояние задач, число обработанных кадров и результаты модели.")}
    <div class="card card-pad"><div class="section-title"><h2>История анализов</h2><button class="btn" data-nav="upload">＋ Анализ материалов</button></div>
      ${deviceMarkup()}
      <div class="filter-row"><input type="search" id="analysis-search" placeholder="Поиск по имени файла"><select id="analysis-state"><option value="">Все состояния</option><option value="completed">Завершён</option><option value="queued">В очереди</option><option value="processing">В работе</option><option value="failed">Ошибка</option></select></div>
      <div id="analysis-table"><div class="loading">Загружаю…</div></div>
    </div>
      <div class="card card-pad" style="margin-top:14px"><div class="section-title"><h2>Журнал событий</h2><small>События вашей учётной записи</small></div><div id="event-log"><div class="loading">Загружаю…</div></div></div>`;
    initAnalysisDevice();
    content.querySelector("#analysis-search").addEventListener("input", filterAnalyses);
    content.querySelector("#analysis-state").addEventListener("change", filterAnalyses);
  }
  const eventLog = content.querySelector("#event-log");
  const [rows, logs, links] = await Promise.all([analyses ?? api("/api/analyses"), api("/api/logs"), api("/api/landfill-materials")]);
  if (!eventLog.isConnected) return;
  state.logAnalyses = rows;
  state.materialLinks = links;
  filterAnalyses();
  eventLog.innerHTML = logListMarkup(logs);
}

function filterAnalyses() {
  const query = content.querySelector("#analysis-search").value.trim().toLowerCase();
  const status = content.querySelector("#analysis-state").value;
  const filtered = state.logAnalyses.filter(row => row.source_name.toLowerCase().includes(query) && (!status || row.status === status));
  content.querySelector("#analysis-table").innerHTML = analysisTable(filtered);
}

function logListMarkup(items, showActor = false) {
  const levels = {
    info: ["Событие", "blue"], success: ["Успех", "green"], error: ["Ошибка", "red"],
  };
  if (!items.length) return `<div class="empty-inline">Событий пока нет.</div>`;
  return `<div class="log-list">${items.map(item => {
    const [label, tone] = levels[item.level] || levels.info;
    const actor = showActor ? `<small class="log-actor">${escapeHtml(item.actor_username ?? "Без привязки к пользователю")}</small>` : "";
    return `<div class="log-row"><span class="mono">${formatDate(item.created_at)}</span><span class="badge badge-${tone}">${label}</span><span class="log-message">${actor}${escapeHtml(item.message)}</span><span class="log-source">${escapeHtml(item.source_name || "")}</span></div>`;
  }).join("")}</div>`;
}

async function renderAdminLogs() {
  content.innerHTML = `
    ${heading("Логи пользователей", "Журнал действий учётных записей и событий обработки. Доступен только СуперАдмину.")}
    <div class="card card-pad" id="admin-log-panel">
      <div class="section-title"><h2>Журнал пользователей</h2><button class="btn" type="button" id="admin-log-refresh">Обновить</button></div>
      <div class="filter-row"><label class="field">Пользователь<select id="admin-log-actor"><option value="">Все пользователи</option><option value="-">Без привязки к пользователю</option></select></label></div>
      <div class="log-feedback" id="admin-log-feedback" role="status"></div>
      <div id="admin-log-items"></div>
      <div class="log-actions"><button class="btn" type="button" id="admin-log-more" hidden>Показать более ранние</button></div>
    </div>`;
  const panel = content.querySelector("#admin-log-panel");
  const filter = panel.querySelector("#admin-log-actor");
  const refresh = panel.querySelector("#admin-log-refresh");
  const more = panel.querySelector("#admin-log-more");
  const feedback = panel.querySelector("#admin-log-feedback");
  const list = panel.querySelector("#admin-log-items");
  let nextBefore = null;

  async function load(append = false) {
    const params = new URLSearchParams();
    if (filter.value === "-") params.set("unassigned", "1");
    else if (filter.value) params.set("actor", filter.value.slice(2));
    if (append) params.set("before", nextBefore);
    else {
      nextBefore = null;
      more.hidden = true;
      list.replaceChildren();
    }
    refresh.disabled = filter.disabled = more.disabled = true;
    feedback.textContent = "Загружаю события…";
    try {
      const result = await api(`/api/admin/logs?${params}`);
      if (!panel.isConnected) return;
      if (result.actors) {
        filter.length = 2;
        for (const username of result.actors) filter.add(new Option(username, `u:${username}`));
      }
      if (append) list.insertAdjacentHTML("beforeend", logListMarkup(result.items, true));
      else list.innerHTML = logListMarkup(result.items, true);
      nextBefore = result.next_before;
      more.hidden = nextBefore === null;
      feedback.textContent = `Показано событий: ${list.querySelectorAll(".log-row").length}`;
    } catch (error) {
      if (panel.isConnected) feedback.textContent = error.message;
    } finally {
      refresh.disabled = filter.disabled = more.disabled = false;
    }
  }

  filter.addEventListener("change", () => load());
  refresh.addEventListener("click", () => load());
  more.addEventListener("click", () => load(true));
  await load();
}

async function renderMap() {
  return window.renderCadastreMap();
}

async function renderPage() {
  if (state.page === "landfills") return state.context.landfillId ? openLandfill(state.context.landfillId) : window.renderLandfillRegistry();
  if (state.page === "statistics") return renderStatistics();
  if (state.page === "upload") return renderUpload();
  if (state.page === "logs") return renderLogs();
  if (state.page === "admin-logs") return renderAdminLogs();
  if (state.page === "reports") return renderReports();
  if (state.page === "map") return renderMap();
}

document.addEventListener("click", async event => {
  const nav = event.target.closest("[data-page], [data-nav]");
  if (nav) {
    const page = nav.dataset.page || nav.dataset.nav;
    if (page) setPage(page, { landfillId: nav.dataset.object, stageId: nav.dataset.stage });
    return;
  }
  const stop = event.target.closest("[data-stop]");
  if (stop) return stopAnalysis(stop.dataset.stop);
  const attach = event.target.closest("[data-attach-analysis]");
  if (attach) {
    try { await showAttachAnalysis(attach.dataset.attachAnalysis); } catch (error) { toast(error.message, "error"); }
    return;
  }
  const create = event.target.closest("[data-create-report], [data-details]");
  if (create) {
    const view = state.view;
    const analysisId = create.dataset.createReport || create.dataset.details;
    try {
      const report = await api(`/api/analyses/${encodeURIComponent(analysisId)}/report`, { method: "POST" });
      if (view === state.view) await showReport(report.report_id);
    } catch (error) { toast(error.message, "error"); }
    return;
  }
  const open = event.target.closest("[data-open-report]");
  if (open) {
    try { await showReport(open.dataset.openReport); } catch (error) { toast(error.message, "error"); }
  }
});

window.addEventListener("resize", () => {
  const canvas = content.querySelector("#trend-chart");
  if (state.page === "statistics" && canvas) drawTrend(canvas, state.trendData);
});

window.addEventListener("hashchange", () => {
  if (location.hash === "#landfills") setPage("landfills");
});
setPage(location.hash === "#landfills" ? "landfills" : "statistics");
api("/api/analyses").then(rows => {
  if (rows.some(isActiveAnalysis)) startPolling();
}).catch(error => toast(error.message, "error"));
