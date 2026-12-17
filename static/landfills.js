"use strict";

const landfillLabels = { new: "Новая", confirmed: "Готова к работе", in_progress: "В работе", resolved: "Убрана", rejected: "Отклонена" };
const landfillColors = { new: "gray", confirmed: "blue", in_progress: "amber", resolved: "green", rejected: "red" };
const landfillMethods = { median: "Медиана высот по границе", plane: "Плоскость по границе", constant: "Ручная отметка" };
const lfNum = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });
const lfArea = n => n == null ? "—" : `${lfNum.format(n)} м²`;
const lfStatus = item => `<span class="badge badge-${landfillColors[item.status]}">${landfillLabels[item.status]}</span>`;
const lfDate = value => value ? new Date(`${value}T12:00:00`).toLocaleDateString("ru-RU") : "—";
const lfToday = () => {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};
const lfPath = id => `/api/landfills/${encodeURIComponent(id)}`;
const evidenceKinds = { baseline: "До уборки", intermediate: "Ход работ", follow_up: "После уборки" };
const stageLabels = { planned: "Запланирован", in_progress: "В работе", completed: "Завершён" };
const repeatPair = item => {
  const evidence = [...item.surveys, ...item.materials.filter(m => m.status === "completed")];
  return evidence.some(repeat => repeat.kind === "follow_up" && evidence.some(base => base.kind === "baseline" && base.captured_on < repeat.captured_on));
};
const stageOptions = (item, selected = "") => `<option value="">Без этапа</option>${item.stages.map(s => `<option value="${s.id}" ${s.id === selected ? "selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}`;
function evidenceFields(item, selected = "") {
  const hasBaseline = [...(item.surveys || []), ...(item.materials || [])].some(m => m.kind === "baseline");
  const kind = item.surveys || item.materials ? (hasBaseline ? "intermediate" : "baseline") : "intermediate";
  return `<label class="field">Когда снято?<input name="captured_on" type="date" value="${lfToday()}" max="${lfToday()}" required></label>
    <label class="field">Что на материалах?<select name="kind">${Object.entries(evidenceKinds).map(([k, label]) => `<option value="${k}" ${k === kind ? "selected" : ""}>${label}</option>`).join("")}</select></label>
    <label class="field full-width" ${item.stages.length ? "" : "hidden"}>Этап плана — необязательно<select name="stage_id">${stageOptions(item, selected)}</select></label>`;
}

function objectLinksMarkup(analysisId) {
  const links = (state.materialLinks || []).filter(m => m.analysis_id === analysisId);
  return links.map(m => `<button class="btn btn-small" data-nav="landfills" data-object="${m.landfill_id}">${escapeHtml(m.landfill_name)}${m.stage_name ? ` · ${escapeHtml(m.stage_name)}` : ""}</button>`).join(" ");
}

async function showAttachAnalysis(analysisId) {
  const rows = await api("/api/landfills");
  document.getElementById("attach-analysis-dialog")?.remove();
  const dialog = document.createElement("dialog");
  dialog.id = "attach-analysis-dialog";
  dialog.className = "object-dialog";
  dialog.innerHTML = `<form class="registry-fields" id="attach-analysis-form"><div class="section-title"><h2>Прикрепить к объекту</h2><button class="btn" type="button" data-close-dialog>Закрыть</button></div>
    <p class="registry-note">Анализ и его отчёт будут доступны в карточке. Загружать файлы повторно не нужно.</p>
    <label class="field">Объект<select name="landfill_id" required><option value="">Выберите объект</option>${rows.filter(l => !["resolved", "rejected"].includes(l.status)).map(l => `<option value="${l.id}">${escapeHtml(l.name)}</option>`).join("")}<option value="new">+ Создать новый объект</option></select></label>
    <label class="field" id="attach-new-name" hidden>Название нового объекта<input name="name" maxlength="160" disabled></label>
    <div id="attach-evidence" class="registry-fields">${evidenceFields({ stages: [] })}</div>
    <label class="field">Комментарий<textarea name="notes" rows="2" maxlength="1000"></textarea></label>
    <button class="btn btn-primary" type="submit">Прикрепить и открыть карточку</button></form>`;
  document.body.append(dialog);
  dialog.querySelector("[data-close-dialog]").onclick = () => dialog.close();
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  const objectSelect = dialog.querySelector('[name="landfill_id"]');
  let selectionVersion = 0;
  objectSelect.onchange = async () => {
    const version = ++selectionVersion;
    const value = objectSelect.value;
    const name = dialog.querySelector('[name="name"]');
    name.closest("label").hidden = name.disabled = value !== "new";
    name.required = value === "new";
    const stage = dialog.querySelector('[name="stage_id"]');
    stage.innerHTML = stageOptions({ stages: [] });
    stage.closest("label").hidden = true;
    if (value && value !== "new") {
      try {
        const item = await api(lfPath(value));
        if (version === selectionVersion && dialog.isConnected) {
          stage.innerHTML = stageOptions(item);
          stage.closest("label").hidden = !item.stages.length;
        }
      } catch (error) { toast(error.message, "error"); }
    }
  };
  bindLandfillForm("attach-analysis-form", async data => {
    let id = data.get("landfill_id");
    if (id === "new") {
      const created = await lfJSON("/api/landfills", "POST", { name: data.get("name") });
      id = created.id;
      objectSelect.add(new Option(created.name, id));
      objectSelect.value = id;
    }
    return lfJSON(`${lfPath(id)}/materials`, "POST", { ...Object.fromEntries(data), analysis_id: analysisId });
  }, "Анализ прикреплён.", item => { dialog.close(); setPage("landfills", { landfillId: item.id }); });
  dialog.showModal();
}

let landfillMap;
window.destroyLandfillMap = () => { landfillMap?.destroy(); landfillMap = null; };

function lfJSON(url, method, body) {
  return api(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

function bindLandfillForm(id, save, message, done) {
  const form = document.getElementById(id);
  if (!form) return;
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const button = form.querySelector('button[type="submit"]');
    if (!button) return;
    const data = new FormData(form);
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    try {
      const next = await save(data);
      if (form.isConnected) {
        await done(next);
        if (message) toast(message);
      }
    } catch (error) { if (form.isConnected) toast(error.message, "error"); }
    finally { button.disabled = false; button.removeAttribute("aria-busy"); }
  });
}

async function renderLandfillRegistry() {
  const view = state.view;
  const rows = await api("/api/landfills");
  if (view !== state.view) return;
  content.innerHTML = `
    <div class="registry-simple">${heading("Реестр свалок", "Добавьте свалку, сохраняйте фотографии и отмечайте ход уборки.", '<button class="btn btn-primary" id="new-landfill">+ Добавить свалку</button>')}
    <section class="card card-pad">
      <div class="filter-row"><input type="search" id="landfill-search" aria-label="Поиск по названию или ответственному" placeholder="Название или ответственный">
        <select id="landfill-filter" aria-label="Статус объекта"><option value="">Все статусы</option>
          ${Object.entries(landfillLabels).map(([status, label]) => `<option value="${status}">${label}</option>`).join("")}</select></div>
      <div id="landfill-rows"></div></section></div>`;
  const search = document.getElementById("landfill-search");
  const filter = document.getElementById("landfill-filter");
  const render = () => {
    const needle = search.value.trim().toLocaleLowerCase("ru-RU");
    const visible = rows.filter(row => (!filter.value || row.status === filter.value)
      && `${row.name} ${row.assignee || ""}`.toLocaleLowerCase("ru-RU").includes(needle));
    const today = lfToday();
    document.getElementById("landfill-rows").innerHTML = visible.length ? `<div class="landfill-list">${visible.map(row => `<button class="landfill-row" type="button" data-landfill="${row.id}">
      <span class="landfill-row-main"><strong>${escapeHtml(row.name)}</strong><span>${row.assignee ? escapeHtml(row.assignee) : "Ответственный пока не назначен"}${row.due_on ? ` · до ${lfDate(row.due_on)}` : ""}</span></span>
      <span class="landfill-row-meta">${row.survey_count} материалов${row.confirmed_at ? ` · ${lfArea(row.area_m2)}` : ""}</span>
      <span class="registry-actions">${row.status === "in_progress" && row.due_on < today ? '<span class="badge badge-red">Просрочено</span>' : ""}${lfStatus(row)}<span aria-hidden="true">→</span></span></button>`).join("")}</div>`
      : `<div class="registry-empty"><strong>${rows.length ? "Ничего не найдено" : "Пока нет ни одной свалки"}</strong><p>${rows.length ? "Попробуйте другое название или статус." : "Нажмите «Добавить свалку». Для начала достаточно названия или адреса."}</p>${rows.length ? "" : '<button class="btn btn-primary" id="first-landfill">+ Добавить свалку</button>'}</div>`;
    document.getElementById("first-landfill")?.addEventListener("click", showCreateLandfill);
  };
  search.addEventListener("input", render);
  filter.addEventListener("change", render);
  document.getElementById("landfill-rows").addEventListener("click", event => {
    const button = event.target.closest("[data-landfill]");
    if (button) openLandfill(button.dataset.landfill).catch(error => toast(error.message, "error"));
  });
  render();
  document.getElementById("new-landfill").onclick = showCreateLandfill;
}

function registryDialog(title, markup) {
  document.getElementById("registry-dialog")?.remove();
  const dialog = document.createElement("dialog");
  dialog.id = "registry-dialog";
  dialog.className = "object-dialog registry-simple";
  dialog.setAttribute("aria-labelledby", "registry-dialog-title");
  dialog.innerHTML = `<div class="section-title"><h2 id="registry-dialog-title">${title}</h2><button type="button" class="btn" data-close>Закрыть</button></div>${markup}`;
  document.body.append(dialog);
  dialog.querySelector("[data-close]").onclick = () => dialog.close();
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  dialog.showModal();
  return dialog;
}

function showCreateLandfill() {
  const dialog = registryDialog("Добавить свалку", `<form class="registry-fields" id="landfill-create">
    <p class="registry-note">Укажите место. Фото и остальные сведения можно добавить позже.</p>
    <label class="field">Название или адрес<input name="name" maxlength="160" required placeholder="Например, свалка у посёлка Берёзовка" autofocus></label>
    <label class="field">Комментарий — необязательно<textarea name="description" maxlength="2000" rows="2" placeholder="Как найти это место"></textarea></label>
    <button class="btn btn-primary" type="submit">Создать карточку</button></form>`);
  bindLandfillForm("landfill-create", data => lfJSON("/api/landfills", "POST", Object.fromEntries(data)), "Свалка добавлена.",
    next => { dialog.close(); return openLandfill(next.id); });
}

function registryWorkflow(item) {
  const status = item.status;
  const closed = ["resolved", "rejected"].includes(status);
  const evidence = [...item.surveys, ...item.materials.filter(m => m.status === "completed")];
  const hasBaseline = evidence.some(m => m.kind === "baseline");
  const instruction = closed ? (status === "resolved" ? "Уборка завершена" : "Карточка отклонена")
    : status === "new" ? (item.polygon ? "Место указано. Подтвердите границы" : "Укажите место на карте")
    : status === "confirmed" ? "Назначьте ответственного за уборку" : "Уборка в работе";
  return `<section class="card card-pad registry-next registry-fields"><div><span class="registry-kicker">${closed ? "Результат" : "Следующий шаг"}</span><h2>${instruction}</h2></div>
    ${item.assignee ? `<p>Ответственный: <strong>${escapeHtml(item.assignee)}</strong> · до ${lfDate(item.due_on)}</p>` : ""}
    ${status === "new" ? `<form id="landfill-confirm" class="registry-fields">
      <p class="registry-note">${item.polygon ? "Проверьте выделенную территорию. После подтверждения можно назначить уборку." : "Откройте карту и обведите свалку. Фотографии можно добавить уже сейчас."}</p>
      ${item.polygon ? '<button class="btn btn-primary" type="submit">Подтвердить границы</button>' : '<button class="btn btn-primary" type="button" id="show-location">Указать на карте</button>'}</form>` : ""}
    ${["confirmed", "in_progress"].includes(status) ? `${status === "in_progress" ? '<details class="registry-fold"><summary>Изменить ответственного или срок</summary>' : ""}<form id="landfill-assign" class="registry-form-grid">
      <label class="field">Кто отвечает за уборку?<input name="assignee" required maxlength="120" value="${escapeHtml(item.assignee || "")}" placeholder="ФИО или организация"></label>
      <label class="field">Убрать до<input name="due_on" type="date" required value="${escapeHtml(item.due_on || "")}"></label>
      <button class="btn ${status === "confirmed" ? "btn-primary" : ""}" type="submit">${status === "confirmed" ? "Начать работу" : "Сохранить"}</button></form>${status === "in_progress" ? "</details>" : ""}` : ""}
    ${status === "in_progress" ? `<form id="landfill-resolve" class="registry-fields">
      ${repeatPair(item) ? '<label class="field">Результат проверки<textarea name="note" rows="2" maxlength="600" placeholder="Что проверили после уборки" required></textarea></label><button class="btn btn-primary" type="submit">Подтвердить: свалка убрана</button>' : `<p class="registry-note">${hasBaseline ? "Когда уборка закончится, добавьте фото «После уборки» с датой позже исходной съёмки." : "Добавьте материалы «До уборки», затем «После уборки» с более поздней датой."}</p><button class="btn" type="button" id="add-control-material">Добавить ${hasBaseline ? "фото после уборки" : "фото до уборки"}</button>`}</form>` : ""}
    ${closed ? `<p class="registry-note">${status === "resolved" ? "Материалы и отчёты сохранены. Чтобы продолжить работу, откройте «Другие действия» внизу карточки." : "Причина сохранена в истории. При необходимости карточку можно вернуть в работу через «Другие действия»."}</p>` : ""}</section>`;
}

function registrySurveys(item, editable) {
  const observations = [...item.surveys, ...item.materials].sort((a, b) => b.captured_on.localeCompare(a.captured_on));
  return `<section class="card card-pad registry-section" id="object-materials"><div class="section-title"><div><h2>Фото и отчёты</h2><p class="registry-note">${observations.length ? `Сохранено материалов: ${observations.length}` : "Сохраните, как выглядело место до и после уборки."}</p></div>${editable ? '<button class="btn btn-primary" id="add-landfill-material">+ Добавить материалы</button>' : ""}</div>
    <div class="observation-list">${observations.map(s => `<article class="observation">
      ${s.preview_url ? `<a href="${escapeHtml(s.preview_url)}" target="_blank" rel="noopener"><img loading="lazy" src="${escapeHtml(s.preview_url)}" alt="Фото обследования"></a>` : `<div class="observation-icon" aria-hidden="true">▤</div>`}
      <div class="observation-body"><strong>${lfDate(s.captured_on)} · ${escapeHtml(evidenceKinds[s.kind])}</strong>
        <p>${escapeHtml(s.source_name)}</p><p class="registry-note">${escapeHtml(item.stages.find(stage => stage.id === s.stage_id)?.name || "Без этапа")}${s.status ? ` · ${escapeHtml({ completed: "Анализ завершён", queued: "В очереди", processing: "Анализируется", failed: "Ошибка анализа", stopping: "Останавливается" }[s.status] || s.status)}` : ""}</p>
        ${s.notes ? `<p class="registry-note">${escapeHtml(s.notes)}</p>` : ""}
      </div><div class="registry-actions">${s.report_id ? `<button class="btn" data-open-report="${s.report_id}">Открыть отчёт</button>` : s.analysis_id && (!s.status || s.status === "completed") ? `<button class="btn" data-create-report="${s.analysis_id}">Создать отчёт</button>` : ""}</div>
    </article>`).join("") || `<div class="registry-empty"><strong>Добавьте первые фотографии</strong><p>Можно загрузить фото или прикрепить уже готовый анализ.</p></div>`}</div>
    </section>`;
}

function showLandfillMaterial(item, analyses, done, kind) {
  const available = analyses.filter(a => a.status === "completed" && !item.materials.some(m => m.analysis_id === a.id));
  const dialog = registryDialog("Добавить материалы", `<div class="registry-choice" role="group" aria-label="Источник материалов"><button type="button" class="btn" data-source="photo" aria-pressed="true">Загрузить фото</button><button type="button" class="btn" data-source="ready" aria-pressed="false">Готовый анализ</button></div>
    <form id="landfill-material-form" class="registry-form-grid">
      <fieldset class="full-width registry-fields" data-fields="photo"><label class="field">Выберите фото<input name="files" type="file" accept=".tif,.tiff,.jpg,.jpeg,.png" required></label><p class="registry-note">JPG или PNG до 16 МБ. Можно также загрузить снимок для карты GeoTIFF до 128 МБ.</p></fieldset>
      <fieldset class="full-width registry-fields" data-fields="ready" hidden disabled><label class="field">Готовый анализ<select name="analysis_id" required><option value="">Выберите результат</option>${available.map(a => `<option value="${a.id}">${escapeHtml(a.source_name)}${a.report_id ? " · есть отчёт" : ""}</option>`).join("")}</select></label><p class="registry-note">${available.length ? "Файлы уже загружены — повторно загружать их не нужно." : "Пока нет готовых анализов для добавления. Можно загрузить фото или запустить новый анализ ниже."}</p></fieldset>
      ${evidenceFields(item)}
      <label class="field full-width">Комментарий — необязательно<textarea name="notes" rows="2" maxlength="1000"></textarea></label>
      <button type="submit" class="btn btn-primary full-width">Сохранить материалы</button>
    </form><div class="registry-dialog-footer"><span>Нужен анализ фотографий или видео с ИИ?</span><button type="button" class="btn" id="material-new-analysis">Перейти к анализу</button></div>`);
  let source = "photo";
  if (kind) dialog.querySelector('[name="kind"]').value = kind;
  dialog.querySelectorAll("[data-source]").forEach(button => button.onclick = () => {
    source = button.dataset.source;
    dialog.querySelectorAll("[data-source]").forEach(b => b.setAttribute("aria-pressed", String(b === button)));
    dialog.querySelectorAll("[data-fields]").forEach(group => { group.hidden = group.disabled = group.dataset.fields !== source; });
    dialog.querySelector('[type="submit"]').disabled = source === "ready" && !available.length;
  });
  dialog.querySelector("#material-new-analysis").onclick = () => { dialog.close(); setPage("upload", { landfillId: item.id, evidenceKind: kind }); };
  bindLandfillForm("landfill-material-form", data => source === "photo"
    ? api(`${lfPath(item.id)}/surveys`, { method: "POST", body: data })
    : lfJSON(`${lfPath(item.id)}/materials`, "POST", Object.fromEntries(data)), "Материалы сохранены.", next => { dialog.close(); done(next); });
}

function registryStages(item, editable) {
  const fields = (s = {}) => `<label class="field full-width">Название этапа<input name="name" list="stage-suggestions" maxlength="160" required value="${escapeHtml(s.name || "")}" placeholder="Выберите подсказку или введите своё название"></label>
    <label class="field">Начало<input name="start_on" type="date" value="${escapeHtml(s.start_on || "")}"></label>
    <label class="field">Срок<input name="due_on" type="date" value="${escapeHtml(s.due_on || "")}"></label>
    <label class="field">Ответственный<input name="assignee" maxlength="120" value="${escapeHtml(s.assignee || "")}"></label>
    <label class="field">Статус этапа<select name="status">${Object.entries(stageLabels).map(([k, label]) => `<option value="${k}" ${k === s.status ? "selected" : ""}>${label}</option>`).join("")}</select></label>
    <label class="field full-width">Задачи и примечания<textarea name="notes" maxlength="1000" rows="2">${escapeHtml(s.notes || "")}</textarea></label>`;
  return `<details class="card card-pad registry-section registry-fold" id="object-plan"><summary>План на годы <span class="registry-note">${item.stages.length ? `Этапов: ${item.stages.length}` : "Необязательно"}</span></summary>
    <p class="registry-note">Если работа займёт несколько лет, добавьте этапы со своими сроками и ответственными.</p>
    <datalist id="stage-suggestions">${["Первичное обследование", "Подготовка документации", "Согласования и финансирование", "Ликвидация", "Контроль результата", "Мониторинг территории"].map(n => `<option value="${n}"></option>`).join("")}</datalist>
    <div class="stage-list">${item.stages.map(s => `<article class="stage-card"><div class="section-title"><h3>${escapeHtml(s.name)}</h3><span class="badge badge-${s.status === "completed" ? "green" : s.status === "in_progress" ? "blue" : "gray"}">${stageLabels[s.status]}</span></div>
      <p>${s.start_on ? lfDate(s.start_on) : "Начало не задано"} → ${s.due_on ? lfDate(s.due_on) : "Срок не задан"}</p><p class="registry-note">${escapeHtml(s.assignee || "Ответственный не назначен")}</p>
      ${s.notes ? `<p>${escapeHtml(s.notes)}</p>` : ""}
      <p class="registry-note">Материалов: ${[...item.surveys, ...item.materials].filter(m => m.stage_id === s.id).length}</p>
      ${editable ? `<div class="registry-actions"><button class="btn" data-nav="upload" data-object="${item.id}" data-stage="${s.id}">Анализ для этапа</button></div><details><summary>Изменить этап</summary><form class="registry-form-grid stage-edit" data-stage-id="${s.id}">${fields(s)}<button class="btn full-width" type="submit">Сохранить этап</button></form></details>` : ""}</article>`).join("")}</div>
    ${editable ? `<details class="object-form-panel"><summary>+ Добавить этап</summary><form id="landfill-stage" class="registry-form-grid">${fields()}<button class="btn btn-primary full-width" type="submit">Добавить этап</button></form></details>` : ""}</details>`;
}

function registryCalculations(item, layers, editable) {
  const cadastral = item.cadastre;
  const volume = item.volume;
  const active = item.confirmed_at && editable;
  return `<div class="registry-layout registry-section"><section class="card card-pad registry-fields">
    <div class="section-title"><h2>Кадастровые пересечения</h2><button class="btn" type="button" data-nav="map" data-object="${item.id}">Показать объект на карте</button></div>
    ${active && layers.length ? `<form id="landfill-cadastre" class="registry-fields">
      <label class="field">Локальный кадастровый слой<select name="layer_id"><option value="">Все импортированные слои</option>
      ${layers.map(layer => `<option value="${layer.id}" ${cadastral?.layer_id === layer.id ? "selected" : ""}>${escapeHtml(layer.name)}</option>`).join("")}</select></label>
      <button class="btn" type="submit">Рассчитать пересечения</button></form>` : `<p class="registry-note">${!item.confirmed_at ? "Расчёт доступен после подтверждения контура." : !layers.length ? "Импортируйте официальный КПТ XML или GeoJSON на кадастровой карте." : "Расчёты закрытой карточки сохранены."}</p>`}
    ${cadastral ? `<p><strong>Покрыто без повторного учёта: ${lfArea(cadastral.covered_m2)}</strong> · не покрыто: ${lfArea(cadastral.uncovered_m2)}</p>
      ${cadastral.parcels.length ? `<div class="table-wrap registry-results"><table><thead><tr><th>Участок</th><th>Слой</th><th>Площадь</th><th>Доля контура</th></tr></thead>
        <tbody>${cadastral.parcels.map(parcel => `<tr><td>${escapeHtml(parcel.cadastral_number)}</td><td>${escapeHtml(parcel.layer_name || "—")}</td><td>${lfArea(parcel.area_m2)}</td><td>${lfNum.format(parcel.share_percent)} %</td></tr>`).join("")}</tbody></table></div>` : '<p class="registry-note">Пересечений нет.</p>'}` : ""}
    </section><section class="card card-pad registry-fields"><div class="section-title"><h2>Оценка объёма по DSM</h2><span class="badge badge-amber">Ориентировочно</span></div>
    ${active ? `<form id="landfill-volume" class="registry-fields">
      <label class="field">DSM — GeoTIFF в локальной метрической CRS<input name="files" type="file" accept=".tif,.tiff" required></label>
      <label class="field">Отсчёт высот (значения в метрах)<input name="vertical_reference" maxlength="160" placeholder="Например, Балтийская система высот" required></label>
      <label class="field">Базовая поверхность<select name="method" id="landfill-method">${Object.entries(landfillMethods).map(([value, name]) => `<option value="${value}">${name}</option>`).join("")}</select></label>
      <label class="field" id="landfill-base" hidden>Отметка базовой поверхности, м<input name="base_elevation" type="number" step="any" disabled></label>
      <button class="btn" type="submit">Оценить объём</button></form>` : ""}
    ${volume ? `<div><strong>${lfNum.format(volume.volume_m3)} м³</strong> · покрытие DSM: ${lfNum.format(volume.coverage_percent)} %
      <p class="registry-note">${escapeHtml(landfillMethods[volume.base_method])}${volume.base_elevation == null ? "" : ` (${lfNum.format(volume.base_elevation)} м)`}. Отсчёт: ${escapeHtml(volume.vertical_reference)}.</p>
      <ul class="registry-steps">${volume.warnings.map(warning => `<li>${escapeHtml(warning)}</li>`).join("")}</ul></div>` : `<p class="registry-note">Объём — оценка по цифровой модели поверхности, не геодезическое заключение.</p>`}</section></div>`;
}

function initRegistryMap(item, done) {
  const E = window.EvaMaps;
  const target = document.getElementById("landfill-map");
  if (!E) { target.textContent = "Не удалось загрузить EvaMaps."; return; }
  const editable = item.status === "new";
  const map = landfillMap = E.create(target, {
    center: [item.center_lon ?? 49.30, item.center_lat ?? 53.52], zoom: item.center_lat == null ? 12 : 17,
    fullscreenControl: true,
  });
  const rasters = item.surveys.filter(survey => survey.media_type === "orthophoto" && survey.preview?.bounds);
  const picker = document.getElementById("landfill-layer");
  // Keep the raster below the contour even when switching surveys after editing.
  const imagery = E.layerGroup().addTo(map);
  function showRaster() {
    imagery.clearLayers();
    const survey = rasters.find(candidate => candidate.id === picker.value);
    if (!survey) return;
    // geo_worker returns [lat, lon] bounds. Stored GeoJSON is already [lon, lat].
    const bounds = survey.preview.bounds.map(([lat, lon]) => [lon, lat]);
    const overlay = E.imageOverlay(new URL(survey.preview_url, location.origin).href, bounds, { opacity: 0.86 });
    imagery.addLayer(overlay);
    if (!item.polygon) map.fitBounds(bounds, { padding: 20, maxZoom: 19 });
  }
  for (const survey of rasters) picker.add(new Option(`${evidenceKinds[survey.kind]} · ${lfDate(survey.captured_on)}`, survey.id));
  if (rasters.length) picker.value = rasters[0].id;
  picker.disabled = !rasters.length;
  picker.addEventListener("change", showRaster);
  showRaster();
  if (item.cadastre) E.geoJSON({ type: "FeatureCollection", features: item.cadastre.parcels.map(parcel => ({ type: "Feature", geometry: parcel.geometry })) },
    { style: { color: "#2563eb", weight: 2, fillOpacity: 0.13 } }).addTo(map);
  let points = item.polygon?.coordinates[0].slice(0, -1) ?? [];
  let drawing = editable && points.length === 0;
  const line = E.polygon(points, { color: "#d9464d", fillOpacity: 0.17 }).addTo(map);
  if (points.length) map.fitBounds(E.LngLatBounds.fromLngLats(points), { padding: 30, maxZoom: 19 });
  if (!editable) return;
  const segment = E.polyline([], { color: "#d9464d" }).addTo(map);
  const markers = E.layerGroup().addTo(map);
  const hint = document.getElementById("landfill-draw-hint");
  const draw = document.getElementById("landfill-draw");
  const save = document.getElementById("landfill-save-contour");
  function updateLine() {
    line.setLngLats(points);
    segment.setLngLats(points.length === 2 ? points : []);
  }
  function refresh() {
    updateLine();
    markers.clearLayers();
    points.forEach((point, index) => {
      const icon = document.createElement("span");
      icon.className = "registry-vertex";
      icon.addEventListener("contextmenu", event => {
        event.preventDefault();
        event.stopPropagation();
        points.splice(index, 1);
        refresh();
      });
      const marker = E.marker(point, { icon, draggable: true, title: `Вершина ${index + 1}` });
      marker.on("drag", ({ lngLat }) => { points[index] = lngLat; updateLine(); });
      markers.addLayer(marker);
    });
    map.setDoubleClickZoom(!drawing);
    target.classList.toggle("is-drawing", drawing);
    hint.textContent = drawing ? `Нажимайте по краю свалки. Точек: ${points.length}. Нужно хотя бы три.` : `Точек: ${points.length}. Их можно перетащить или удалить правой кнопкой мыши.`;
    draw.textContent = drawing ? "Закончить рисование" : "Добавить точки";
    draw.setAttribute("aria-pressed", String(drawing));
    save.disabled = points.length < 3;
  }
  map.on("click", ({ lngLat }) => { if (drawing && points.length < 500) { points.push(lngLat); refresh(); } });
  draw.onclick = () => { drawing = !drawing; refresh(); };
  document.getElementById("landfill-undo").onclick = () => { points.pop(); refresh(); };
  document.getElementById("landfill-reset").onclick = () => { points = []; drawing = true; refresh(); };
  save.onclick = async () => {
    save.disabled = true;
    try {
      const next = await lfJSON(`${lfPath(item.id)}/contour`, "PUT", { geometry: { type: "Polygon", coordinates: [points] } });
      if (save.isConnected) { done(next); toast("Границы сохранены."); }
    } catch (error) { if (save.isConnected) { refresh(); toast(error.message, "error"); } }
  };
  bindLandfillForm("landfill-contour-file", async data => {
    const file = data.get("geometry");
    if (!file?.size || file.size > 1024 * 1024) throw new Error("Выберите GeoJSON до 1 МБ.");
    let value;
    try { value = JSON.parse(await file.text()); } catch { throw new Error("Не удалось прочитать GeoJSON."); }
    if (value?.type === "FeatureCollection" && value.features?.length === 1) value = value.features[0];
    if (value?.type === "Feature") value = value.geometry;
    return lfJSON(`${lfPath(item.id)}/contour`, "PUT", { geometry: value });
  }, "Границы загружены.", done);
  refresh();
}

async function openLandfill(id) {
  state.destroyCadastreMap?.();
  state.destroyCadastreMap = null;
  state.page = "landfills";
  state.context = { landfillId: id };
  document.querySelectorAll(".nav-item").forEach(b => b.classList.toggle("active", b.dataset.page === "landfills"));
  const view = ++state.view;
  const [item, layers, analyses] = await Promise.all([api(lfPath(id)), api("/api/cadastre/layers"), api("/api/analyses")]);
  if (view !== state.view) return;
  let rendered = false;
  const render = current => {
    if (view !== state.view) return;
    const expanded = rendered ? [...content.querySelectorAll("details[id][open]")].map(el => el.id) : [];
    rendered = true;
    window.destroyLandfillMap();
    breadcrumb.textContent = "КАРТОЧКА СВАЛКИ";
    const editable = !["resolved", "rejected"].includes(current.status);
    const endpoint = lfPath(current.id);
    content.innerHTML = `<div class="registry-simple"><div class="registry-back"><button class="btn" type="button" data-nav="landfills">← Все свалки</button><button class="btn" data-nav="landfills" data-object="${current.id}">Обновить</button></div>
      ${heading(escapeHtml(current.name), current.description ? escapeHtml(current.description) : "Фото, отчёты и ход уборки — в одной карточке.", `<div class="registry-actions">${lfStatus(current)}${current.confirmed_at ? `<a class="btn" href="${endpoint}/report.pdf">Скачать отчёт PDF</a>` : ""}</div>`)}
       ${registryWorkflow(current)}
       ${registrySurveys(current, editable)}
       <details class="card card-pad registry-section registry-fold" id="object-location"><summary>Место на карте <span class="registry-note">${current.polygon ? lfArea(current.area_m2) : "Место ещё не указано"}</span></summary><div class="registry-fields">
         <p class="registry-note">${current.status === "new" ? "Нажимайте по краю свалки, чтобы обвести её. Затем сохраните границы." : "На карте выделены сохранённые границы свалки."}</p>
        <label class="field" ${current.surveys.some(s => s.media_type === "orthophoto") ? "" : "hidden"}>Снимок на карте<select id="landfill-layer"><option value="">Обычная карта</option></select></label>
        <div class="registry-map" id="landfill-map" aria-label="Карта контура и ортофотопланов"></div>
        ${current.status === "new" ? `<div class="registry-actions"><button class="btn" type="button" id="landfill-draw">Рисовать</button>
          <button class="btn" type="button" id="landfill-undo">Убрать последнюю точку</button><button class="btn" type="button" id="landfill-reset">Начать заново</button>
          <button class="btn btn-primary" type="button" id="landfill-save-contour">Сохранить границы</button></div><p id="landfill-draw-hint" class="registry-note"></p>
          <details class="registry-fold"><summary>Загрузить готовые границы из файла</summary><form id="landfill-contour-file" class="registry-actions"><label class="field">Файл GeoJSON<input type="file" name="geometry" accept=".geojson,.json" required></label>
            <button class="btn" type="submit">Загрузить границы</button></form></details>` : ""}
        <button class="btn" type="button" data-nav="map" data-object="${current.id}">Открыть кадастровую карту</button>
      </div></details>
       ${registryStages(current, editable)}
       <details class="registry-section card card-pad registry-fold"><summary>Данные для специалистов <span class="registry-note">Кадастр, объём, GeoJSON</span></summary>${registryCalculations(current, layers, editable)}${current.confirmed_at ? `<a class="btn" href="${endpoint}/export.geojson">Скачать границы GeoJSON</a>` : ""}</details>
      <details class="card card-pad registry-section registry-fold"><summary>Сведения о свалке</summary><div class="registry-fields">
        ${editable ? `<form id="landfill-meta" class="registry-fields"><label class="field">Название<input name="name" maxlength="160" value="${escapeHtml(current.name)}" required></label>
          <label class="field">Тип отходов по оценке оператора<input name="waste_type" maxlength="160" value="${escapeHtml(current.waste_type)}"></label>
          <label class="field">Примечание<textarea name="description" maxlength="2000" rows="2">${escapeHtml(current.description)}</textarea></label>
          <button class="btn" type="submit">Сохранить</button></form>` : `<p>${escapeHtml(current.description || "Без примечаний")}</p><p>Тип отходов: ${escapeHtml(current.waste_type || "—")}</p>`}
      </div></details><details class="card card-pad registry-section registry-fold"><summary>История изменений</summary><ol class="registry-timeline">
        ${current.events.map(event => `<li><strong>${escapeHtml(event.message)}</strong><small>${formatDate(event.created_at)} · ${escapeHtml(event.actor_username ?? "Локальный оператор")}</small></li>`).join("")}</ol></details>
      <details class="registry-section registry-fold registry-other"><summary>Другие действия</summary><form id="landfill-alternative" class="registry-fields">
        <p class="registry-note">${current.status === "new" ? "Если карточка создана по ошибке, её можно отклонить." : "Возврат в черновик позволит изменить границы. Подтверждение, общий ответственный, срок и расчёты будут сброшены. Фото и план сохранятся."}</p>
        <label class="field">Причина<input name="note" required maxlength="600"></label><button class="btn" type="submit">${current.status === "new" ? "Отклонить карточку" : "Вернуть в черновик"}</button></form></details></div>`;
    const workflow = (form, action, message) => bindLandfillForm(form, data => lfJSON(`${endpoint}/workflow`, "POST", {
      action, ...Object.fromEntries(data),
    }), message, render);
    workflow("landfill-confirm", "confirm", "Объект подтверждён.");
    workflow("landfill-assign", "assign", "Назначение сохранено.");
    workflow("landfill-resolve", "resolve", "Ликвидация зафиксирована.");
    workflow("landfill-alternative", current.status === "new" ? "reject" : "reopen", "Статус обновлён.");
    bindLandfillForm("landfill-meta", data => lfJSON(endpoint, "PATCH", Object.fromEntries(data)), "Атрибуты сохранены.", render);
    document.getElementById("add-landfill-material")?.addEventListener("click", () => showLandfillMaterial(current, analyses, render));
    document.getElementById("add-control-material")?.addEventListener("click", () => {
      const hasBaseline = [...current.surveys, ...current.materials.filter(m => m.status === "completed")].some(m => m.kind === "baseline");
      showLandfillMaterial(current, analyses, render, hasBaseline ? "follow_up" : "baseline");
    });
    bindLandfillForm("landfill-stage", data => lfJSON(`${endpoint}/stages`, "POST", Object.fromEntries(data)), "Этап добавлен.", render);
    document.querySelectorAll(".stage-edit").forEach((form, index) => {
      form.id = `stage-edit-${index}`;
      bindLandfillForm(form.id, data => lfJSON(`${endpoint}/stages/${form.dataset.stageId}`, "PATCH", Object.fromEntries(data)), "Этап обновлён.", render);
    });
    bindLandfillForm("landfill-cadastre", data => lfJSON(`${endpoint}/cadastre`, "POST", data.get("layer_id")
      ? { layer_id: Number(data.get("layer_id")) } : {}), "Пересечения рассчитаны.", render);
    bindLandfillForm("landfill-volume", data => api(`${endpoint}/volume`, { method: "POST", body: data }), "Оценка объёма сохранена.", render);
    document.getElementById("landfill-method")?.addEventListener("change", event => {
      const label = document.getElementById("landfill-base");
      const input = label.querySelector("input");
      label.hidden = input.disabled = event.target.value !== "constant";
      input.required = !input.disabled;
    });
    const location = document.getElementById("object-location");
    let mapInitialized = false;
    location.addEventListener("toggle", () => {
      if (location.isConnected && location.open && !mapInitialized) { mapInitialized = true; initRegistryMap(current, render); }
    });
    document.getElementById("show-location")?.addEventListener("click", () => {
      location.open = true;
      location.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    for (const section of expanded) {
      const element = document.getElementById(section);
      if (element) element.open = true;
    }
  };
  render(item);
  window.scrollTo({ top: 0 });
}

window.renderLandfillRegistry = renderLandfillRegistry;
