"use strict";

const landfillLabels = { new: "Новая", confirmed: "Подтверждена", in_progress: "В работе", resolved: "Ликвидирована", rejected: "Отклонена" };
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
const repeatPair = item => item.surveys.some(repeat => repeat.kind === "follow_up" &&
  item.surveys.some(base => base.kind === "baseline" && base.captured_on < repeat.captured_on));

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
    ${heading("Реестр свалок", "Карточка объекта, подтверждение контура, назначение работ и проверка результата по повторной съёмке.")}
    <div class="registry-layout">
      <form class="card card-pad registry-fields" id="landfill-create">
        <div class="section-title"><h2>Новый объект</h2></div>
        <label class="field">Название / адрес<input name="name" maxlength="160" required placeholder="Например, участок у дороги"></label>
        <label class="field">Примечание<textarea name="description" maxlength="2000" rows="2" placeholder="Ориентир или причина выезда"></textarea></label>
        <button class="btn btn-primary" type="submit">Создать карточку</button>
      </form>
      <div class="card card-pad"><div class="section-title"><h2>Как вести объект</h2></div>
        <ol class="registry-steps"><li>Добавьте исходную съёмку и сохраните контур.</li><li>Проверьте площадь и подтвердите объект.</li><li>Назначьте ответственного и срок.</li><li>После работ приложите повторную съёмку и закройте карточку.</li></ol>
      </div>
    </div>
    <section class="card card-pad registry-section"><div class="section-title"><h2>Объекты</h2></div>
      <div class="filter-row"><input type="search" id="landfill-search" aria-label="Поиск по названию или ответственному" placeholder="Название или ответственный">
        <select id="landfill-filter" aria-label="Статус объекта"><option value="">Все статусы</option>
          ${Object.entries(landfillLabels).map(([status, label]) => `<option value="${status}">${label}</option>`).join("")}</select></div>
      <div id="landfill-rows"></div></section>`;
  const search = document.getElementById("landfill-search");
  const filter = document.getElementById("landfill-filter");
  const render = () => {
    const needle = search.value.trim().toLocaleLowerCase("ru-RU");
    const visible = rows.filter(row => (!filter.value || row.status === filter.value)
      && `${row.name} ${row.assignee || ""}`.toLocaleLowerCase("ru-RU").includes(needle));
    const today = lfToday();
    document.getElementById("landfill-rows").innerHTML = visible.length ? `<div class="table-wrap"><table><thead>
      <tr><th>Объект</th><th>Статус</th><th>Площадь</th><th>Съёмки</th><th>Ответственный · срок</th></tr></thead><tbody>${visible.map(row => `<tr>
        <td><button class="btn registry-open" type="button" data-landfill="${row.id}">${escapeHtml(row.name)}</button></td>
        <td>${lfStatus(row)}</td><td>${row.confirmed_at ? lfArea(row.area_m2) : "—"}</td><td>${row.survey_count}</td>
        <td>${escapeHtml(row.assignee || "—")}${row.due_on ? ` · ${lfDate(row.due_on)}` : ""}
        ${row.status === "in_progress" && row.due_on < today ? `<span class="badge badge-red">Просрочено</span>` : ""}</td></tr>`).join("")}</tbody></table></div>`
      : `<div class="empty-inline">${rows.length ? "Подходящих объектов нет." : "Создайте первую карточку объекта."}</div>`;
  };
  search.addEventListener("input", render);
  filter.addEventListener("change", render);
  document.getElementById("landfill-rows").addEventListener("click", event => {
    const button = event.target.closest("[data-landfill]");
    if (button) openLandfill(button.dataset.landfill).catch(error => toast(error.message, "error"));
  });
  render();
  bindLandfillForm("landfill-create", data => lfJSON("/api/landfills", "POST", Object.fromEntries(data)), "Карточка создана.",
    next => openLandfill(next.id));
}

function registryWorkflow(item) {
  const status = item.status;
  return `<section class="card card-pad registry-fields"><div class="section-title"><h2>Ход работ</h2>${lfStatus(item)}</div>
    ${item.assignee ? `<p class="registry-note">Ответственный: <strong>${escapeHtml(item.assignee)}</strong> · срок: ${lfDate(item.due_on)}</p>` : ""}
    ${status === "new" ? `<form id="landfill-confirm" class="registry-fields">
      <p class="registry-note">${item.polygon ? "Сверьте контур с ортофотопланом и нажмите «Подтвердить объект»." : "Сначала сохраните контур на карте или загрузите его из GeoJSON."}</p>
      <button class="btn btn-primary" type="submit" ${item.polygon ? "" : "disabled"}>Подтвердить объект</button></form>` : ""}
    ${["confirmed", "in_progress"].includes(status) ? `<form id="landfill-assign" class="registry-fields">
      <label class="field">Ответственный<input name="assignee" required maxlength="120" value="${escapeHtml(item.assignee || "")}" placeholder="ФИО или подразделение"></label>
      <label class="field">Срок выполнения<input name="due_on" type="date" required value="${escapeHtml(item.due_on || "")}"></label>
      <button class="btn btn-primary" type="submit">${status === "confirmed" ? "Назначить работу" : "Обновить назначение"}</button></form>` : ""}
    ${status === "in_progress" ? `<form id="landfill-resolve" class="registry-fields">
      <label class="field">Результат повторного выезда<textarea name="note" rows="2" maxlength="600" required></textarea></label>
      ${repeatPair(item) ? "" : '<p class="registry-note">Для закрытия нужна исходная и более поздняя повторная съёмка.</p>'}
      <button class="btn" type="submit" ${repeatPair(item) ? "" : "disabled"}>Зафиксировать ликвидацию</button></form>` : ""}
    <details><summary>${status === "new" ? "Отклонить объект" : "Вернуть в черновик"}</summary>
      <form id="landfill-alternative" class="registry-fields"><label class="field">Причина<input name="note" required maxlength="600"></label>
        <button class="btn" type="submit">${status === "new" ? "Отклонить" : "Вернуть в черновик"}</button></form></details></section>`;
}

function registrySurveys(item, analyses, editable) {
  const today = lfToday();
  return `<section class="card card-pad registry-section"><div class="section-title"><h2>Съёмки объекта</h2><small>${item.surveys.length} материалов</small></div>
    ${item.surveys.length ? `<div class="registry-gallery">${item.surveys.map(survey => `<article class="registry-evidence">
      <a href="${escapeHtml(survey.preview_url)}" target="_blank" rel="noopener noreferrer"><img loading="lazy" src="${escapeHtml(survey.preview_url)}" alt="${escapeHtml(survey.source_name)}"></a>
      <div><strong>${survey.kind === "baseline" ? "До работ" : "После работ"} · ${lfDate(survey.captured_on)}</strong>
        <p class="registry-note">${escapeHtml(survey.source_name)}${survey.media_type === "orthophoto" ? " · GeoTIFF" : " · фото"}</p>
        ${survey.notes ? `<p class="registry-note">${escapeHtml(survey.notes)}</p>` : ""}
        ${survey.analysis_id ? `<button class="btn" type="button" data-details="${survey.analysis_id}">Анализ YOLO</button>` : ""}
      </div></article>`).join("")}</div>` : `<div class="empty-inline">Исходных и повторных съёмок ещё нет.</div>`}
    ${editable ? `<form id="landfill-survey" class="registry-form-grid">
      <label class="field">Тип съёмки<select name="kind"><option value="baseline">Исходная — до работ</option><option value="follow_up">Повторная — после работ</option></select></label>
      <label class="field">Дата съёмки<input name="captured_on" type="date" value="${today}" max="${today}" required></label>
      <label class="field">GeoTIFF или фото JPG / PNG<input name="files" type="file" accept=".tif,.tiff,.jpg,.jpeg,.png" required></label>
      <label class="field">Связать с анализом YOLO<select name="analysis_id"><option value="">Не связывать</option>${analyses.map(a => `<option value="${a.id}">${escapeHtml(a.source_name)}</option>`).join("")}</select></label>
      <label class="field full-width">Комментарий к съёмке<textarea name="notes" rows="2" maxlength="1000"></textarea></label>
      <div class="full-width"><button class="btn btn-primary" type="submit">Добавить съёмку</button> <span class="registry-note">GeoTIFF до 128 МБ, фото до 16 МБ</span></div>
    </form>` : ""}</section>`;
}

function registryCalculations(item, layers, editable) {
  const cadastral = item.cadastre;
  const volume = item.volume;
  const active = item.confirmed_at && editable;
  return `<div class="registry-layout registry-section"><section class="card card-pad registry-fields">
    <div class="section-title"><h2>Кадастровые пересечения</h2><button class="btn" type="button" data-nav="map">Кадастровая карта</button></div>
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
  for (const survey of rasters) picker.add(new Option(`${survey.kind === "baseline" ? "До работ" : "После работ"} · ${lfDate(survey.captured_on)}`, survey.id));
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
    hint.textContent = drawing ? `Рисование включено: нажимайте по краю объекта. Вершин: ${points.length}.` : `Вершин: ${points.length}. Их можно перетащить или удалить правым кликом.`;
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
      if (save.isConnected) { done(next); toast("Контур сохранён как черновик."); }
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
  }, "Контур импортирован как черновик.", done);
  refresh();
}

async function openLandfill(id) {
  const view = ++state.view;
  const [item, layers, analyses] = await Promise.all([api(lfPath(id)), api("/api/cadastre/layers"), api("/api/analyses")]);
  if (view !== state.view) return;
  const render = current => {
    if (view !== state.view) return;
    window.destroyLandfillMap();
    breadcrumb.textContent = "КАРТОЧКА СВАЛКИ";
    const editable = !["resolved", "rejected"].includes(current.status);
    const endpoint = lfPath(current.id);
    content.innerHTML = `<div class="registry-fields"><div><button class="btn" type="button" data-nav="landfills">← Все объекты</button></div>
      ${heading(escapeHtml(current.name), "Контур, материалы съёмок и ход работ", current.confirmed_at ? `<div class="detail-actions">
        <a class="btn" href="${endpoint}/export.geojson">GeoJSON</a><a class="btn btn-primary" href="${endpoint}/report.pdf">PDF-карточка</a></div>` : "")}</div>
      <div class="registry-layout registry-map-layout"><section class="card card-pad registry-fields">
        <div class="section-title"><h2>Геопривязанный контур</h2><span class="badge ${current.confirmed_at ? "badge-green" : "badge-amber"}">${current.confirmed_at ? "Подтверждён" : "Черновик"}</span></div>
        <p class="registry-note">Площадь: <strong>${lfArea(current.area_m2)}</strong>${current.calculation_crs ? ` · ${escapeHtml(current.calculation_crs)}` : ""}
          ${current.center_lat == null ? "" : ` · WGS 84: ${Number(current.center_lat).toFixed(6)}, ${Number(current.center_lon).toFixed(6)}`}</p>
        <label class="field">Ортофотоплан на карте<select id="landfill-layer"><option value="">Только базовая карта</option></select></label>
        <div class="registry-map" id="landfill-map" aria-label="Карта контура и ортофотопланов"></div>
        ${current.status === "new" ? `<div class="registry-actions"><button class="btn" type="button" id="landfill-draw">Рисовать</button>
          <button class="btn" type="button" id="landfill-undo">Убрать последнюю точку</button><button class="btn" type="button" id="landfill-reset">Начать заново</button>
          <button class="btn btn-primary" type="button" id="landfill-save-contour">Сохранить контур</button></div><p id="landfill-draw-hint" class="registry-note"></p>
          <form id="landfill-contour-file" class="registry-actions"><label class="field">Или импортируйте один Polygon WGS 84<input type="file" name="geometry" accept=".geojson,.json" required></label>
            <button class="btn" type="submit">Импортировать контур</button></form>` : ""}
      </section>${registryWorkflow(current)}</div>
      ${registrySurveys(current, analyses.filter(a => a.status === "completed"), editable)}
      ${registryCalculations(current, layers, editable)}
      <div class="registry-layout registry-section"><section class="card card-pad registry-fields"><div class="section-title"><h2>Атрибуты объекта</h2></div>
        ${editable ? `<form id="landfill-meta" class="registry-fields"><label class="field">Название<input name="name" maxlength="160" value="${escapeHtml(current.name)}" required></label>
          <label class="field">Тип отходов по оценке оператора<input name="waste_type" maxlength="160" value="${escapeHtml(current.waste_type)}"></label>
          <label class="field">Примечание<textarea name="description" maxlength="2000" rows="2">${escapeHtml(current.description)}</textarea></label>
          <button class="btn" type="submit">Сохранить атрибуты</button></form>` : `<p>${escapeHtml(current.description || "Без примечаний")}</p><p>Тип отходов: ${escapeHtml(current.waste_type || "—")}</p>`}
      </section><section class="card card-pad registry-fields"><div class="section-title"><h2>История карточки</h2></div><ol class="registry-timeline">
        ${current.events.map(event => `<li><strong>${escapeHtml(event.message)}</strong><small>${formatDate(event.created_at)} · ${escapeHtml(event.actor_username ?? "Локальный оператор")}</small></li>`).join("")}</ol></section></div>`;
    const workflow = (form, action, message) => bindLandfillForm(form, data => lfJSON(`${endpoint}/workflow`, "POST", {
      action, ...Object.fromEntries(data),
    }), message, render);
    workflow("landfill-confirm", "confirm", "Объект подтверждён.");
    workflow("landfill-assign", "assign", "Назначение сохранено.");
    workflow("landfill-resolve", "resolve", "Ликвидация зафиксирована.");
    workflow("landfill-alternative", current.status === "new" ? "reject" : "reopen", "Статус обновлён.");
    bindLandfillForm("landfill-meta", data => lfJSON(endpoint, "PATCH", Object.fromEntries(data)), "Атрибуты сохранены.", render);
    bindLandfillForm("landfill-cadastre", data => lfJSON(`${endpoint}/cadastre`, "POST", data.get("layer_id")
      ? { layer_id: Number(data.get("layer_id")) } : {}), "Пересечения рассчитаны.", render);
    for (const [form, route, message] of [["landfill-survey", "surveys", "Съёмка добавлена."], ["landfill-volume", "volume", "Оценка объёма сохранена."]]) {
      bindLandfillForm(form, data => api(`${endpoint}/${route}`, { method: "POST", body: data }), message, render);
    }
    document.getElementById("landfill-method")?.addEventListener("change", event => {
      const label = document.getElementById("landfill-base");
      const input = label.querySelector("input");
      label.hidden = input.disabled = event.target.value !== "constant";
      input.required = !input.disabled;
    });
    initRegistryMap(current, render);
  };
  render(item);
}

window.renderLandfillRegistry = renderLandfillRegistry;
