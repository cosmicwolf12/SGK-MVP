"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { after, before, test } = require("node:test");
const { Pool } = require("pg");
const { openDatabase } = require("../db");
const { createSnapshot, migrateSnapshot } = require("../db/migrate-sqlite");
const { initializeSqlite } = require("../db/schema");

let serverProcess;
let baseUrl;
let dataDirectory;
let stderr = "";
let sessionCookie = "";
let postgresAdmin;
let postgresSchema;
let testDbSettings = { backend: "sqlite" };
const adminUsername = "СуперАдмин";
const adminPassword = "test-superadmin-password";
const otherUsername = "Второй оператор";
const otherPassword = "test-second-operator-password";

function loginFor(username, password) {
  return fetch(`${baseUrl}/login`, {
    method: "POST", body: new URLSearchParams({ username, password }), redirect: "manual",
  });
}

function cookieFrom(response) {
  assert.equal(response.status, 303);
  return response.headers.get("set-cookie").split(";")[0];
}

function fetchAuthorized(url, options = {}) {
  return fetch(url, {
    ...options,
    headers: { ...options.headers, Cookie: sessionCookie },
  });
}

before(async () => {
  dataDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "inspection-node-test-"));
  const sqlitePath = path.join(dataDirectory, "inspection.sqlite3");
  const legacy = new DatabaseSync(sqlitePath);
  legacy.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE analyses (
      id TEXT PRIMARY KEY,source_name TEXT NOT NULL,kind TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL,
      operator TEXT NOT NULL,zone TEXT NOT NULL,confidence REAL NOT NULL,frame_count INTEGER DEFAULT 0,
      detection_count INTEGER DEFAULT 0,detection_frame_count INTEGER DEFAULT 0,duration_seconds REAL DEFAULT 0,output_rel TEXT,error TEXT
    );
    CREATE TABLE activity_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL,
    level TEXT NOT NULL, message TEXT NOT NULL, analysis_id TEXT
  )`);
  const seed = legacy.prepare("INSERT INTO activity_logs(created_at,level,message) VALUES(?,?,?)");
  for (let index = 0; index < 105; index += 1) seed.run("2025-01-01T00:00:00.000Z", "info", `Старое событие ${index}`);
  legacy.exec("UPDATE sqlite_sequence SET seq=150 WHERE name='activity_logs'");
  try {
    if (process.env.TEST_DATABASE_URL) {
      initializeSqlite(legacy);
      legacy.exec(`
        INSERT INTO analyses(id,source_name,kind,status,created_at,operator,zone,confidence,created_by)
          VALUES('aabb','Кадр.jpg','image','completed','2025-01-01T00:00:00.000Z','Имя','Участок',0.25,'operator');
        INSERT INTO detections(id,analysis_id,frame_index,time_seconds,class_name,confidence,x1,y1,x2,y2,image_rel)
          VALUES(27,'aabb',1,0.125,'Объект',0.9,1,1,2,2,'detection_frames/Кадр.jpg');
        INSERT INTO reports(id,analysis_id,report_number,created_at)
          VALUES('ccdd','aabb','REP-TEST','2025-01-01T00:00:00.000Z');
        INSERT INTO cadastre_layers(id,name,source_name,created_at,parcel_count)
          VALUES(7,'Слой','source.geojson','2025-01-01T00:00:00.000Z',1);
        INSERT INTO cadastre_parcels(id,layer_id,cadastral_number,geometry,west,south,east,north)
          VALUES(10,7,'63:00:00:1','{"type":"Polygon","coordinates":[]}',49.301,53,50,54);
      `);
      postgresSchema = `inspection_test_${crypto.randomBytes(8).toString("hex")}`;
      postgresAdmin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
      await postgresAdmin.query(`CREATE SCHEMA ${postgresSchema}`);
      const url = new URL(process.env.TEST_DATABASE_URL);
      url.searchParams.set("options", `-c search_path=${postgresSchema}`);
      testDbSettings = { backend: "postgres", databaseUrl: url.toString() };
      const snapshot = path.join(dataDirectory, "migration.sqlite3");
      await createSnapshot(sqlitePath, snapshot);
      const destination = await openDatabase(testDbSettings);
      try {
        assert.deepEqual(await migrateSnapshot(snapshot, destination), {
          analyses: 1, detections: 1, classifications: 0, activity_logs: 105, reports: 1, cadastre_layers: 1, cadastre_parcels: 1,
          landfills: 0, landfill_stages: 0, landfill_materials: 0, landfill_surveys: 0, landfill_events: 0,
        });
        await assert.rejects(migrateSnapshot(snapshot, destination), /not empty/);
        assert.equal((await destination.get("SELECT count(*) n FROM activity_logs")).n, 105);
        assert.deepEqual(await destination.get(`SELECT a.source_name, a.created_by, d.id, d.image_rel, d.time_seconds
          FROM reports r JOIN analyses a ON a.id=r.analysis_id JOIN detections d ON d.analysis_id=a.id WHERE r.id=?`, "ccdd"), {
          source_name: "Кадр.jpg", created_by: "operator", id: 27, image_rel: "detection_frames/Кадр.jpg", time_seconds: 0.125,
        });
        assert.deepEqual(await destination.get(`SELECT p.id, p.geometry, p.west, l.name
          FROM cadastre_parcels p JOIN cadastre_layers l ON l.id=p.layer_id WHERE l.id=?`, 7), {
          id: 10, geometry: '{"type":"Polygon","coordinates":[]}', west: 49.301, name: "Слой",
        });
        // Leave the migrated audit history in the disposable test schema for the HTTP tests.
        await destination.transaction(async tx => {
          await tx.run("DELETE FROM analyses WHERE id=?", "aabb");
          await tx.run("DELETE FROM cadastre_layers WHERE id=?", 7);
          await tx.run("ALTER TABLE cadastre_layers ALTER COLUMN id RESTART WITH 1");
        });
      } finally { await destination.close(); }
    }
  } finally { legacy.close(); }
  const portProbe = net.createServer();
  await new Promise(resolve => portProbe.listen(0, "127.0.0.1", resolve));
  const { port } = portProbe.address();
  await new Promise(resolve => portProbe.close(resolve));
  baseUrl = `http://127.0.0.1:${port}`;
  serverProcess = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      PORT: String(port),
      INSPECTION_DATA_DIR: dataDirectory,
      INSPECTION_DB_BACKEND: testDbSettings.backend,
      INSPECTION_PILOT: "0",
      ...(process.env.TEST_GEO_PYTHON ? { PYTHON_EXECUTABLE: process.env.TEST_GEO_PYTHON } : {}),
      ...(testDbSettings.databaseUrl ? { DATABASE_URL: testDbSettings.databaseUrl } : {}),
      ...(process.env.TEST_YOLO_MODEL_PATH ? { YOLO_MODEL_PATH: process.env.TEST_YOLO_MODEL_PATH } : {}),
      PUBLIC_ACCESS: "1",
      APP_USERNAME: "test-user",
      APP_PASSWORD: "test-password-for-integration-tests",
      APP_USERS_JSON: JSON.stringify([{ username: otherUsername, password: otherPassword, role: "superadmin" }]),
      APP_SUPERADMIN_USERNAME: adminUsername,
      APP_SUPERADMIN_PASSWORD: adminPassword,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  serverProcess.stderr.setEncoding("utf8");
  serverProcess.stderr.on("data", chunk => { stderr += chunk; });
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/api/dashboard`, { redirect: "manual" });
      if (response.status === 401) return;
    } catch {}
    if (serverProcess.exitCode !== null) throw new Error(`Node server exited: ${stderr}`);
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error(`Node server did not start: ${stderr}`);
});

after(async () => {
  if (serverProcess && serverProcess.exitCode === null) {
    serverProcess.kill();
    await new Promise(resolve => serverProcess.once("exit", resolve));
  }
  try {
    if (postgresAdmin) await postgresAdmin.query(`DROP SCHEMA IF EXISTS ${postgresSchema} CASCADE`);
  } finally {
    if (postgresAdmin) await postgresAdmin.end();
    if (dataDirectory) await fs.rm(dataDirectory, { recursive: true, force: true });
  }
});

test("shows a login page and creates a cookie session for valid credentials", async () => {
  const page = await fetch(baseUrl, { redirect: "manual" });
  assert.equal(page.status, 303);
  assert.equal(page.headers.get("location"), "/login");
  assert.equal(page.headers.get("www-authenticate"), null);

  const loginPage = await fetch(`${baseUrl}/login`);
  assert.equal(loginPage.status, 200);
  assert.match(await loginPage.text(), /Вход в Inspection AI/);

  const wrongLogin = await fetch(`${baseUrl}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username: "test-user", password: "wrong-password" }),
    redirect: "manual",
  });
  assert.equal(wrongLogin.status, 401);
  assert.match(await wrongLogin.text(), /Неверный логин или пароль/);

  const failedLoginOptions = {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Forwarded-For": "192.0.2.10",
    },
    body: new URLSearchParams({ username: "test-user", password: "wrong-password" }),
    redirect: "manual",
  };
  for (let attempt = 0; attempt < 10; attempt += 1) {
    assert.equal((await fetch(`${baseUrl}/login`, failedLoginOptions)).status, 401);
  }
  assert.equal((await fetch(`${baseUrl}/login`, failedLoginOptions)).status, 429);
  const otherClient = await fetch(`${baseUrl}/login`, {
    ...failedLoginOptions,
    headers: { ...failedLoginOptions.headers, "X-Forwarded-For": "192.0.2.11" },
  });
  assert.equal(otherClient.status, 401);

  const acceptedLogin = await fetch(`${baseUrl}/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Forwarded-Proto": "https",
    },
    body: new URLSearchParams({
      username: "test-user",
      password: "test-password-for-integration-tests",
    }),
    redirect: "manual",
  });
  assert.equal(acceptedLogin.status, 303);
  const setCookie = acceptedLogin.headers.get("set-cookie");
  assert.match(setCookie, /^inspection_session=[a-f0-9]{64};/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Secure/);
  sessionCookie = setCookie.split(";")[0];
  const accepted = await fetchAuthorized(`${baseUrl}/api/dashboard`);
  assert.equal(accepted.status, 200);
});

test("rejects API access without a session cookie", async () => {
  const response = await fetch(`${baseUrl}/api/dashboard`);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "Требуется вход в систему." });
});

test("the analysis device probe is private and shared across simultaneous requests", async () => {
  const url = `${baseUrl}/api/analysis-device`;
  assert.equal((await fetch(url)).status, 401);
  const requests = await Promise.all([fetchAuthorized(url), fetchAuthorized(`${url}?refresh=1`)]);
  const [first, second] = await Promise.all(requests.map(response => response.json()));
  assert.equal(requests[0].status, 200);
  assert.ok(Number.isFinite(first.checked_at));
  assert.deepEqual(first, second);
  assert.ok(["cpu", "cuda:0", null].includes(first.device));
  if (first.device) assert.equal(first.cuda_available, first.device === "cuda:0");
});

test("serves the existing website and frontend assets", async () => {
  const page = await fetchAuthorized(baseUrl);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /\/static\/app\.js/);
  assert.match(html, /Кадастровая карта/);
  assert.match(html, /\/static\/vendor\/evamaps\.css/);
  assert.match(html, /\/static\/vendor\/evamaps\.js/);
  assert.doesNotMatch(html, /url_for/);
  assert.match(html, /href="\/training\/"/);
  assert.match(html, /Дообучение модели/);
  assert.doesNotMatch(html, /Логи пользователей/);
  assert.equal(page.headers.get("cache-control"), "no-store");

  const script = await fetchAuthorized(`${baseUrl}/static/app.js`);
  assert.equal(script.status, 200);
  assert.match(await script.text(), /function renderStatistics/);

  const styles = await fetchAuthorized(`${baseUrl}/static/style.css`);
  assert.equal(styles.status, 200);

  const loginStyles = await fetch(`${baseUrl}/static/login.css`);
  assert.equal(loginStyles.status, 200);

  const cadastre = await fetchAuthorized(`${baseUrl}/static/cadastre.js`);
  assert.equal(cadastre.status, 200);
  assert.match(await cadastre.text(), /renderCadastreMap/);

  for (const asset of ["evamaps.js", "evamaps.css", "vector-tile.js", "point-geometry.js", "pbf.js"]) {
    const response = await fetchAuthorized(`${baseUrl}/static/vendor/${asset}`);
    assert.equal(response.status, 200, `expected map asset ${asset}`);
    assert.match(response.headers.get("content-type"), asset.endsWith(".js") ? /javascript/ : /text\/css/);
  }
  const samara = await fetchAuthorized(`${baseUrl}/static/samara.js`);
  assert.equal(samara.status, 200);
  assert.match(samara.headers.get("content-type"), /javascript/);
});

test("imports a cadastre layer, searches it and intersects a contour", async () => {
  const geojson = await fs.readFile(path.join(__dirname, "fixtures", "parcels_sample.geojson"));
  const form = new FormData();
  form.append("name", "Тестовый слой");
  form.append("crs", "EPSG:4326");
  form.append("files", new Blob([geojson]), "parcels_sample.geojson");
  const imported = await fetchAuthorized(`${baseUrl}/api/cadastre/layers`, { method: "POST", body: form });
  assert.equal(imported.status, 201);
  const layer = await imported.json();
  assert.equal(layer.parcel_count, 4);

  const shortQuery = await fetchAuthorized(`${baseUrl}/api/cadastre/search?query=63`);
  assert.equal(shortQuery.status, 400);
  const found = await fetchAuthorized(`${baseUrl}/api/cadastre/search?query=9002`).then(response => response.json());
  assert.equal(found.features.length, 1);

  const { west, south, east, north } = layer.bounds;
  const parcels = await fetchAuthorized(`${baseUrl}/api/cadastre/parcels?bbox=${west},${south},${east},${north}`)
    .then(response => response.json());
  assert.equal(parcels.features.length, 4);
  const badBbox = await fetchAuthorized(`${baseUrl}/api/cadastre/parcels?bbox=1,2`);
  assert.equal(badBbox.status, 400);

  const contour = {
    type: "Polygon",
    coordinates: [[[49.3045, 53.5195], [49.3075, 53.5195], [49.3075, 53.5212], [49.3045, 53.5212], [49.3045, 53.5195]]],
  };
  const result = await fetchAuthorized(`${baseUrl}/api/cadastre/intersect`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ geometry: contour }),
  }).then(response => response.json());
  assert.ok(Math.abs(result.area_m2 - 37630) < 150);
  assert.equal(result.parcels.length, 3);

  const invalid = await fetchAuthorized(`${baseUrl}/api/cadastre/intersect`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ geometry: { type: "Point", coordinates: [1, 1] } }),
  });
  assert.equal(invalid.status, 400);

  const removed = await fetchAuthorized(`${baseUrl}/api/cadastre/layers/${layer.id}`, { method: "DELETE" });
  assert.equal(removed.status, 200);
  const afterDelete = await fetchAuthorized(`${baseUrl}/api/cadastre/search?query=9002`).then(response => response.json());
  assert.equal(afterDelete.features.length, 0);
});

test("exposes dashboard, analysis, log and report APIs", async () => {
  const dashboard = await fetchAuthorized(`${baseUrl}/api/dashboard`).then(response => response.json());
  assert.deepEqual(Object.keys(dashboard).sort(), ["classes", "daily", "recent", "totals", "waste_types"]);
  assert.equal(dashboard.totals.analyses, 0);
  for (const endpoint of ["/api/analyses", "/api/classifications/recent", "/api/detections/recent", "/api/reports"]) {
    const response = await fetchAuthorized(`${baseUrl}${endpoint}`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), []);
  }
  const logs = await fetchAuthorized(`${baseUrl}/api/logs`).then(response => response.json());
  assert.equal(logs.at(-1).id, 151);
  assert.deepEqual(logs.map(log => log.actor_username), ["test-user", "test-user", "test-user"]);
  assert.deepEqual(logs.map(log => log.message), [
    "Удалён кадастровый слой «Тестовый слой» (#1)",
    "Импортирован кадастровый слой «Тестовый слой» (#1)",
    "Вход в систему",
  ]);
});

test("only the superadmin can browse, filter and paginate user logs", async () => {
  const endpoint = `${baseUrl}/api/admin/logs`;
  assert.equal((await fetch(endpoint)).status, 401);
  assert.equal((await fetchAuthorized(endpoint, { headers: { "X-Role": "superadmin" } })).status, 403);

  const otherCookie = cookieFrom(await loginFor(otherUsername, otherPassword));
  const otherAuth = { headers: { Cookie: otherCookie } };
  assert.equal((await fetch(endpoint, otherAuth)).status, 403);
  const othersOwn = await fetch(`${baseUrl}/api/logs?actor=test-user`, otherAuth).then(response => response.json());
  assert.deepEqual(othersOwn.map(log => log.actor_username), [otherUsername]);

  assert.equal((await loginFor(adminUsername, otherPassword)).status, 401);
  const adminCookie = cookieFrom(await loginFor(adminUsername, adminPassword));
  const adminAuth = { headers: { Cookie: adminCookie } };
  const page = await fetch(baseUrl, adminAuth);
  assert.match(await page.text(), /data-page="admin-logs"[^>]*>.*Логи пользователей/);
  assert.equal(page.headers.get("cache-control"), "no-store");

  const response = await fetch(endpoint, adminAuth);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const first = await response.json();
  assert.equal(first.items.length, 100);
  assert.deepEqual(new Set(first.actors), new Set(["test-user", otherUsername, adminUsername]));
  assert.equal(first.next_before, first.items.at(-1).id);
  const next = await fetch(`${endpoint}?before=${first.next_before}`, adminAuth).then(res => res.json());
  assert.ok(next.items.length > 0 && next.items.every(item => item.id < first.next_before));
  assert.equal(next.next_before, null);

  const filtered = await fetch(`${endpoint}?actor=${encodeURIComponent(otherUsername)}`, adminAuth).then(res => res.json());
  assert.deepEqual(filtered.items.map(item => item.actor_username), [otherUsername]);
  const unassigned = await fetch(`${endpoint}?unassigned=1`, adminAuth).then(res => res.json());
  assert.ok(unassigned.items.every(item => item.actor_username === null));
  assert.equal(unassigned.items[0].message, "Старое событие 104");
  assert.equal((await fetch(`${endpoint}?before=nope`, adminAuth)).status, 400);

  const logout = await fetch(`${baseUrl}/logout`, { ...adminAuth, method: "POST", redirect: "manual" });
  assert.equal(logout.status, 303);
  assert.equal((await fetch(endpoint, adminAuth)).status, 401);
});

test("attributes report creation and review edits to the current account, once per change", async () => {
  const id = crypto.randomUUID().replaceAll("-", "");
  const database = await openDatabase(testDbSettings, path.join(dataDirectory, "inspection.sqlite3"));
  let detectionId;
  try {
    await database.run(`INSERT INTO analyses(id,source_name,kind,status,created_at,operator,zone,confidence,created_by)
      VALUES(?,?,'image','completed',?,'Произвольная подпись','Участок',0.25,?)`, id, "sample.jpg", new Date().toISOString(), otherUsername);
    const inserted = await database.get(`INSERT INTO detections (analysis_id,frame_index,time_seconds,class_name,confidence,
      x1,y1,x2,y2,image_rel) VALUES(?,1,0,'test',0.9,1,1,2,2,'frame.jpg') RETURNING id`, id);
    detectionId = inserted.id;
  } finally { await database.close(); }

  const folder = path.join(dataDirectory, "results", id);
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, "frame.jpg"), "fixture");
  const media = await fetchAuthorized(`${baseUrl}/files/${id}/frame.jpg`);
  assert.equal(await media.text(), "fixture");
  assert.equal(media.headers.get("cache-control"), "private, no-store");

  const reviews = await Promise.all([0, 1].map(() => fetchAuthorized(`${baseUrl}/api/detections/${detectionId}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ review_status: "Проверена" }),
  })));
  for (const review of reviews) assert.equal(review.status, 200);
  const reports = await Promise.all([0, 1].map(() => fetchAuthorized(`${baseUrl}/api/analyses/${id}/report`, { method: "POST" })));
  for (const report of reports) assert.equal(report.status, 200);
  const [firstReport, secondReport] = await Promise.all(reports.map(report => report.json()));
  assert.ok(firstReport.report_id);
  assert.equal(firstReport.report_id, secondReport.report_id);
  const exported = await fetchAuthorized(`${baseUrl}/api/reports/${firstReport.report_id}/export.json`).then(response => response.json());
  assert.equal(exported.model_task, "detect");
  assert.equal(exported.detections[0].id, detectionId);
  assert.equal(exported.detections[0].review_status, "Проверена");
  const own = await fetchAuthorized(`${baseUrl}/api/logs`).then(response => response.json());
  const events = own.filter(item => item.analysis_id === id);
  assert.deepEqual(events.map(item => item.actor_username), ["test-user", "test-user"]);
  assert.deepEqual(events.map(item => item.message), ["Создан отчёт по анализу sample.jpg", `Изменён статус детекции #${detectionId}: Проверена`]);
});

test("creates a waste report with one primary type per frame, alternatives and uncertain frames", async () => {
  const id = crypto.randomUUID().replaceAll("-", "");
  const database = await openDatabase(testDbSettings, path.join(dataDirectory, "inspection.sqlite3"));
  try {
    await database.transaction(async tx => {
      await tx.run(`INSERT INTO analyses(id,source_name,kind,status,created_at,operator,zone,confidence,
        frame_count,classified_frame_count,model_task,model_name,region_model_name) VALUES(?,'archive.zip','archive','completed',?,
        'Оператор','Участок',0.5,4,3,'classify','type_cls_v2/best.pt','detector_strong/best.pt')`, id, new Date().toISOString());
      const results = [["Tyres", 0.8], ["Tyres", 0.9], ["Wood", 0.5], ["Plastic", 0.28]];
      for (const [index, [className, confidence]] of results.entries()) {
        const predictions = [{ class_name: className, confidence }, { class_name: "Textile", confidence: 0.1 }];
        const regions = index === 0 ? [{ number: 1, class_name: "Wood", confidence: 0.4, localization_confidence: 0.8,
          box: [0.1, 0.2, 0.3, 0.4], mask_polygon: [[0.1, 0.2], [0.3, 0.2], [0.3, 0.4]] }] : [];
        await tx.run(`INSERT INTO classifications(analysis_id,frame_index,source_file,time_seconds,class_name,
          confidence,image_rel,predictions_json,regions_json) VALUES(?,?,?,0,?,?,?,?,?)`, id, index + 1,
        `photo-${index + 1}.jpg`, className, confidence, `frame-${index + 1}.jpg`, JSON.stringify(predictions), JSON.stringify(regions));
      }
    });
  } finally { await database.close(); }

  const creation = await fetchAuthorized(`${baseUrl}/api/analyses/${id}/report`, { method: "POST" });
  assert.equal(creation.status, 200);
  const { report_id: reportId } = await creation.json();
  const endpoint = `${baseUrl}/api/reports/${reportId}`;
  const report = await fetchAuthorized(endpoint).then(response => response.json());
  assert.equal(report.waste_summary.total_frames, 4);
  assert.equal(report.waste_summary.classified_frames, 3);
  assert.equal(report.waste_summary.uncertain_frames, 1);
  assert.equal(report.waste_summary.annotated_frames, 1);
  assert.equal(report.waste_summary.region_count, 1);
  assert.equal(report.waste_summary.uncertain_example_frame_index, 4);
  assert.deepEqual(report.waste_summary.types.map(type => [
    type.class_label, type.frame_count, type.frame_share, type.example_frame_index,
  ]), [["Шины", 2, 0.5, 1], ["Древесина", 1, 0.25, 3]]);
  const [area] = report.classifications[0].regions;
  assert.equal(area.class_label, "Древесина");
  assert.equal(area.meets_threshold, false);
  assert.equal(area.localization_confidence, 0.8);
  assert.equal(area.mask_polygon.length, 3);
  assert.deepEqual(report.classifications[1].regions, []);
  assert.equal(report.classifications[3].meets_threshold, false);
  assert.equal(report.classifications[3].predictions[1].class_label, "Текстиль");
  assert.deepEqual(report.detections, []);
  const exported = await fetchAuthorized(`${endpoint}/export.json`).then(response => response.json());
  assert.deepEqual(exported, report);
  const pdf = await fetchAuthorized(`${endpoint}/pdf`);
  assert.equal(pdf.status, 200);
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 4).toString(), "%PDF");
});

test("persists ordered YOLO worker events and attributes completion to the uploader", {
  skip: !process.env.TEST_YOLO_MODEL_PATH || !process.env.TEST_YOLO_IMAGE_PATH,
  timeout: 45000,
}, async () => {
  const form = new FormData();
  const filename = "образец.jpg";
  form.set("files", new Blob([await fs.readFile(process.env.TEST_YOLO_IMAGE_PATH)]), filename);
  form.set("conf", "0");
  form.set("operator", "Отображаемая подпись, не учётная запись");
  const submission = await fetchAuthorized(`${baseUrl}/api/analyses`, { method: "POST", body: form });
  assert.equal(submission.status, 202);
  const { id } = (await submission.json()).analyses[0];
  let analysis;
  const deadline = Date.now() + 35000;
  do {
    analysis = await fetchAuthorized(`${baseUrl}/api/analyses/${id}`).then(response => response.json());
    if (!["queued", "processing"].includes(analysis.status)) break;
    await new Promise(resolve => setTimeout(resolve, 250));
  } while (Date.now() < deadline);
  assert.equal(analysis.status, "completed", analysis.error || stderr);
  assert.equal(analysis.source_name, filename);
  assert.equal(analysis.frame_count, 1);
  assert.equal(analysis.detection_count, analysis.detections.length);
  const events = (await fetchAuthorized(`${baseUrl}/api/logs`).then(response => response.json()))
    .filter(row => row.analysis_id === id);
  assert.deepEqual(events.map(row => [row.level, row.actor_username]), [["success", "test-user"], ["info", "test-user"]]);
  if (analysis.model_task === "classify") {
    const device = await fetchAuthorized(`${baseUrl}/api/analysis-device`).then(response => response.json());
    const modelLabel = name => name?.replace(/\/best\.pt$|\.pt$/i, "") ?? null;
    assert.equal(device.model, modelLabel(analysis.model_name));
    assert.equal(device.region_model, modelLabel(analysis.region_model_name));
    assert.equal(analysis.waste_summary.classified_frames, 1);
    const [frame] = analysis.classifications;
    assert.equal(frame.source_file, filename);
    assert.ok(frame.predictions.length >= 1 && frame.predictions.length <= 5);
    assert.equal(frame.class_name, frame.predictions[0].class_name);
    if (analysis.region_model_name) {
      assert.ok(Array.isArray(frame.regions));
      assert.equal(analysis.waste_summary.region_count, frame.regions.length);
    } else assert.equal(frame.regions, null);
    const preview = await fetchAuthorized(`${baseUrl}/files/${id}/${frame.image_rel}`);
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get("content-type"), "image/jpeg");
    const created = await fetchAuthorized(`${baseUrl}/api/analyses/${id}/report`, { method: "POST" });
    const { report_id: reportId } = await created.json();
    const pdf = await fetchAuthorized(`${baseUrl}/api/reports/${reportId}/pdf`);
    assert.equal(pdf.status, 200);
    assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 4).toString(), "%PDF");
  }
});

test("rejects unsupported stream URLs without scheduling a YOLO job", async () => {
  const form = new FormData();
  form.set("url", "ftp://example.com/video.mp4");
  form.set("conf", "0.25");
  form.set("imgsz", "640");
  const response = await fetchAuthorized(`${baseUrl}/api/streams`, { method: "POST", body: form });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /RTSP\/RTSPS\/HTTP\/HTTPS/);
});

function landfillRequest(endpoint, method, body) {
  return fetchAuthorized(`${baseUrl}${endpoint}`, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

const registryContour = { type: "Polygon", coordinates: [[[49.3, 53.52], [49.301, 53.52], [49.301, 53.521], [49.3, 53.521], [49.3, 53.52]]] };

test("keeps draft areas separate and counts overlapping official cadastral polygons only once", async () => {
  assert.equal((await fetch(`${baseUrl}/api/landfills`)).status, 401);
  assert.match(await (await fetchAuthorized(baseUrl)).text(), /Реестр свалок/);
  assert.equal((await fetchAuthorized(`${baseUrl}/static/landfills.js`)).status, 200);
  const created = await landfillRequest("/api/landfills", "POST", { name: "Испытательная карточка" });
  assert.equal(created.status, 201);
  const id = (await created.json()).id;
  const url = `/api/landfills/${id}`;
  const action = (action, fields = {}) => landfillRequest(`${url}/workflow`, "POST", { ...fields, action });
  assert.equal((await action("confirm")).status, 409);
  assert.equal((await action("assign", { assignee: "Отдел", due_on: "2026-12-15" })).status, 409);
  const invalid = { ...registryContour, coordinates: [[[49.3, 53.52], [49.301, 53.521], [49.301, 53.52], [49.3, 53.521]]] };
  assert.equal((await landfillRequest(`${url}/contour`, "PUT", { geometry: invalid })).status, 400);
  const draft = await landfillRequest(`${url}/contour`, "PUT", { geometry: registryContour });
  assert.equal(draft.status, 200);
  assert.equal((await draft.json()).confirmed_at, null);
  assert.equal((await fetchAuthorized(`${baseUrl}${url}/export.geojson`)).status, 409);
  assert.equal((await action("confirm")).status, 200);
  assert.equal((await landfillRequest(`${url}/contour`, "PUT", { geometry: registryContour })).status, 409);
  assert.equal((await action("assign", { assignee: "Отдел работ", due_on: "2026-02-31" })).status, 400);
  assert.equal((await action("assign", { assignee: "Отдел работ", due_on: "2026-12-15" })).status, 200);
  assert.equal((await action("resolve", { note: "Выполнено" })).status, 409);

  const importForm = new FormData();
  importForm.set("name", "Официальный тестовый слой");
  importForm.set("files", new Blob([JSON.stringify({ type: "FeatureCollection", features: [1, 2].map(n => ({ type: "Feature",
    properties: { cadastral_number: `TEST-${n}` }, geometry: registryContour })) })]), "parcels.geojson");
  const imported = await fetchAuthorized(`${baseUrl}/api/cadastre/layers`, { method: "POST", body: importForm });
  assert.equal(imported.status, 201);
  const layerId = (await imported.json()).id;
  const intersect = await landfillRequest(`${url}/cadastre`, "POST", { layer_id: layerId });
  assert.equal(intersect.status, 200);
  const card = await intersect.json();
  assert.equal(card.cadastre.parcels.length, 2);
  assert.equal(card.cadastre.covered_m2, Math.round(card.area_m2));
  assert.equal(card.cadastre.uncovered_m2, 0);
  assert.ok(card.events.every(event => event.actor_username === "test-user"));
  const exported = await fetchAuthorized(`${baseUrl}${url}/export.geojson`).then(response => response.json());
  assert.equal(exported.features.length, 3);
  assert.equal(exported.features[0].properties.covered_m2, card.cadastre.covered_m2);
  const pdf = await fetchAuthorized(`${baseUrl}${url}/report.pdf`);
  assert.equal(pdf.status, 200);
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 4).toString(), "%PDF");
  await fetchAuthorized(`${baseUrl}/api/cadastre/layers/${layerId}`, { method: "DELETE" });
  const logs = await fetchAuthorized(`${baseUrl}/api/logs`).then(response => response.json());
  assert.ok(logs.some(item => item.message.startsWith(`Реестр свалок №${id.slice(0, 8)}:`)));
});

test("links completed results without files, keeps custom multi-year stages and requires final evidence for closure", async () => {
  const create = name => landfillRequest('/api/landfills', 'POST', { name }).then(r => r.json());
  const object = await create('План на несколько лет');
  const other = await create('Другой объект');
  const url = `/api/landfills/${object.id}`;
  const stageBody = { name: 'Согласования на 2028–2029 годы', start_on: '2028-01-01', due_on: '2029-12-31', assignee: 'Отдел', notes: 'Подготовить документы' };
  const stageResponse = await landfillRequest(`${url}/stages`, 'POST', stageBody);
  assert.equal(stageResponse.status, 200);
  const [stage] = (await stageResponse.json()).stages;
  assert.equal(stage.name, stageBody.name);
  const beforeRejected = await fetchAuthorized(`${baseUrl}/api/analyses`).then(r => r.json());
  const rejectedUpload = new FormData();
  rejectedUpload.set('files', new Blob(['test']), 'wrong-object.jpg');
  rejectedUpload.set('landfill_id', other.id);
  rejectedUpload.set('stage_id', stage.id);
  rejectedUpload.set('captured_on', '2026-01-01');
  rejectedUpload.set('evidence_kind', 'baseline');
  assert.equal((await fetchAuthorized(`${baseUrl}/api/analyses`, { method: 'POST', body: rejectedUpload })).status, 400);
  assert.equal((await fetchAuthorized(`${baseUrl}/api/analyses`).then(r => r.json())).length, beforeRejected.length, 'invalid association rolls back the analysis upload');
  assert.equal((await landfillRequest(`${url}/stages/${stage.id}`, 'PATCH', { ...stageBody, status: 'completed' })).status, 200);
  assert.equal((await fetchAuthorized(`${baseUrl}${url}`).then(r => r.json())).status, 'new', 'a completed stage must not close the object');
  assert.equal((await landfillRequest(`${url}/stages`, 'POST', { ...stageBody, start_on: '2030-01-01' })).status, 400);
  const ids = Array.from({ length: 4 }, () => crypto.randomUUID().replaceAll('-', ''));
  const database = await openDatabase(testDbSettings, path.join(dataDirectory, 'inspection.sqlite3'));
  try {
    for (const [i, id] of ids.entries()) await database.run(`INSERT INTO analyses(id,source_name,kind,status,created_at,operator,zone,confidence)
      VALUES(?,?,'archive',?,'2026-01-01T00:00:00Z','Оператор','Участок',0.25)`, id, `Обследование ${i}.zip`, i === 3 ? 'failed' : 'completed');
  } finally { await database.close(); }
  const attach = (analysisId, kind, captured, stageId = stage.id) => landfillRequest(`${url}/materials`, 'POST', {
    analysis_id: analysisId, kind, captured_on: captured, stage_id: stageId,
  });
  assert.equal((await attach(ids[0], 'baseline', '2026-01-01')).status, 200);
  assert.equal((await attach(ids[0], 'baseline', '2026-01-01')).status, 409, 'duplicate association');
  assert.equal((await attach(ids[3], 'follow_up', '2026-01-02')).status, 400, 'failed analysis is not evidence');
  assert.equal((await landfillRequest(`/api/landfills/${other.id}/materials`, 'POST', { analysis_id: ids[1], kind: 'intermediate', captured_on: '2026-01-02', stage_id: stage.id })).status, 400, 'stage must belong to the object');
  assert.equal((await attach(ids[1], 'intermediate', '2026-01-02')).status, 200);
  assert.equal((await fetch(`${baseUrl}/api/landfill-materials`)).status, 401);
  const links = await fetchAuthorized(`${baseUrl}/api/landfill-materials`).then(r => r.json());
  assert.ok(links.some(l => l.analysis_id === ids[0] && l.stage_name === stageBody.name && l.landfill_id === object.id));
  await landfillRequest(`${url}/contour`, 'PUT', { geometry: registryContour });
  const action = (action, fields = {}) => landfillRequest(`${url}/workflow`, 'POST', { action, ...fields });
  await action('confirm'); await action('assign', { assignee: 'Отдел', due_on: '2029-12-31' });
  assert.equal((await action('resolve', { note: 'Промежуточный выезд' })).status, 409);
  assert.equal((await attach(ids[2], 'follow_up', '2026-01-03')).status, 200);
  const closed = await action('resolve', { note: 'Контроль подтвердил результат' });
  assert.equal(closed.status, 200);
  assert.equal((await closed.json()).status, 'resolved');
  assert.equal((await landfillRequest(`${url}/stages`, 'POST', stageBody)).status, 409);
  const pdf = await fetchAuthorized(`${baseUrl}${url}/report.pdf`);
  assert.equal(pdf.status, 200);
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 4).toString(), '%PDF');
});

test("processes GeoTIFF and DSM, then closes the case only after a later documented survey", {
  skip: !process.env.TEST_GEO_PYTHON, timeout: 35000,
}, async () => {
  const { execFile } = require("node:child_process");
  const { promisify } = require("node:util");
  const demo = path.join(dataDirectory, "synthetic-landfill");
  await promisify(execFile)(process.env.TEST_GEO_PYTHON, [path.join(__dirname, "..", "scripts", "create_pilot_demo.py"), demo]);
  const row = await landfillRequest("/api/landfills", "POST", { name: "Проверка съёмок" }).then(response => response.json());
  const url = `/api/landfills/${row.id}`;
  const status = (action, fields = {}) => landfillRequest(`${url}/workflow`, "POST", { ...fields, action });
  const upload = async (route, name, fields) => {
    const form = new FormData();
    form.set("files", new Blob([await fs.readFile(path.join(demo, name))]), name);
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    return fetchAuthorized(`${baseUrl}${url}/${route}`, { method: "POST", body: form });
  };
  assert.equal((await upload("surveys", "contour.geojson", { kind: "baseline", captured_on: "2026-01-01" })).status, 400);
  const baseline = await upload("surveys", "before.tif", { kind: "baseline", captured_on: "2026-01-01" });
  const baselineData = await baseline.json();
  assert.equal(baseline.status, 201, JSON.stringify(baselineData));
  assert.equal(baselineData.surveys[0].media_type, "orthophoto");
  assert.ok(baselineData.surveys[0].preview.bounds[0][0] < baselineData.surveys[0].preview.bounds[1][0]);
  const image = `${baseUrl}${baselineData.surveys[0].preview_url}`;
  assert.equal((await fetch(image, { redirect: "manual" })).status, 401);
  assert.equal((await fetchAuthorized(image)).headers.get("cache-control"), "private, no-store");
  const geometry = JSON.parse(await fs.readFile(path.join(demo, "contour.geojson"), "utf8"));
  assert.equal((await landfillRequest(`${url}/contour`, "PUT", { geometry })).status, 200);
  assert.equal((await status("confirm")).status, 200);
  const volume = await upload("volume", "dsm.tif", { method: "constant", base_elevation: "100", vertical_reference: "Условные метры" });
  const calculated = await volume.json();
  assert.equal(volume.status, 200, JSON.stringify(calculated));
  assert.equal(calculated.volume.volume_m3, 1200);
  assert.ok(calculated.volume.coverage_percent > 99);
  assert.equal((await status("assign", { assignee: "Бригада", due_on: "2026-01-15" })).status, 200);
  assert.equal((await upload("surveys", "after.png", { kind: "follow_up", captured_on: "2026-01-01" })).status, 201);
  assert.equal((await status("resolve", { note: "Та же дата не подходит" })).status, 409);
  assert.equal((await upload("surveys", "after.tif", { kind: "follow_up", captured_on: "2026-01-02" })).status, 201);
  const closed = await status("resolve", { note: "Повторная съёмка подтвердила ликвидацию" });
  assert.equal(closed.status, 200);
  const finished = await closed.json();
  assert.equal(finished.status, "resolved");
  assert.equal(finished.resolved_survey_id, finished.surveys.find(survey => survey.captured_on === "2026-01-02").id);
  const pdf = await fetchAuthorized(`${baseUrl}${url}/report.pdf`);
  assert.equal(pdf.status, 200);
  assert.ok((await pdf.arrayBuffer()).byteLength > 5000);
  assert.equal((await status("reopen", { note: "Перепроверка" })).status, 200);
  const reopened = await fetchAuthorized(`${baseUrl}${url}`).then(response => response.json());
  assert.equal(reopened.confirmed_at, null);
  assert.equal(reopened.volume, null);
  assert.equal(reopened.surveys.length, 3);
});

test("requires a media file for upload", async () => {
  const form = new FormData();
  form.set("conf", "0.25");
  form.set("imgsz", "640");
  const response = await fetchAuthorized(`${baseUrl}/api/analyses`, { method: "POST", body: form });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /Выберите хотя бы одно фото или видео/);
});

test("does not queue a partial batch if an uploaded archive is invalid", async () => {
  const form = new FormData();
  form.append("files", new Blob(["photo fixture"]), "partial-batch.jpg");
  form.append("files", new Blob(["broken archive"]), "broken.zip");
  const response = await fetchAuthorized(`${baseUrl}/api/analyses`, { method: "POST", body: form });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /Не удалось прочитать ZIP-архив/);
  const analyses = await fetchAuthorized(`${baseUrl}/api/analyses`).then(result => result.json());
  assert.ok(!analyses.some(analysis => analysis.source_name === "partial-batch.jpg"));
});

test("queues all files in a media upload of more than 20 files", async () => {
  const form = new FormData();
  form.set("conf", "0.3");
  const names = Array.from({ length: 25 }, (_, index) => `photo-${index + 1}.jpg`);
  for (const name of names) form.append("files", new Blob([name]), name);
  const response = await fetchAuthorized(`${baseUrl}/api/analyses`, { method: "POST", body: form });
  const result = await response.json();
  assert.equal(response.status, 202, JSON.stringify(result));
  assert.deepEqual(result.analyses.map(analysis => analysis.source_name), names);
  assert.ok(result.analyses.every(analysis => analysis.status === "queued"), "fresh uploads must report the queued state");
  const last = result.analyses.at(-1);
  assert.equal(await fs.readFile(path.join(dataDirectory, "uploads", last.id, last.source_name), "utf8"), names.at(-1));
});

test("reports queued analyses as active work in the dashboard", async () => {
  const id = crypto.randomUUID().replaceAll("-", "");
  const database = await openDatabase(testDbSettings, path.join(dataDirectory, "inspection.sqlite3"));
  try {
    await database.run(`INSERT INTO analyses(id,source_name,kind,status,created_at,operator,zone,confidence,created_by)
      VALUES(?,?,'archive','queued',?,'Оператор','Участок',0.25,?)`,
    id, "waiting-archive.zip", new Date().toISOString(), otherUsername);
  } finally { await database.close(); }

  const queued = await fetchAuthorized(`${baseUrl}/api/analyses`).then(result => result.json());
  assert.equal(queued.find(analysis => analysis.id === id).status, "queued");
  const dashboard = await fetchAuthorized(`${baseUrl}/api/dashboard`).then(result => result.json());
  assert.ok(dashboard.totals.processing >= 1, "queued analyses must be counted as active work");
  const recent = dashboard.recent.find(analysis => analysis.id === id);
  assert.equal(recent.status, "queued");
});

test("auth-check returns 204 with a session and 401 without", async () => {
  const allowed = await fetchAuthorized(`${baseUrl}/auth-check`);
  assert.equal(allowed.status, 204);
  const denied = await fetch(`${baseUrl}/auth-check`, { redirect: "manual" });
  assert.equal(denied.status, 401);
});

test("logs out and invalidates the session cookie", async () => {
  const response = await fetchAuthorized(`${baseUrl}/logout`, {
    method: "POST",
    redirect: "manual",
  });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/login");
  assert.match(response.headers.get("set-cookie"), /Max-Age=0/);
  const rejected = await fetch(`${baseUrl}/api/dashboard`, {
    headers: { Cookie: sessionCookie },
  });
  assert.equal(rejected.status, 401);
});

test("direct navigation to logout redirects to login and clears the session", async () => {
  const login = await fetch(`${baseUrl}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      username: "test-user",
      password: "test-password-for-integration-tests",
    }),
    redirect: "manual",
  });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const logout = await fetch(`${baseUrl}/logout`, {
    headers: { Cookie: cookie },
    redirect: "manual",
  });
  assert.equal(logout.status, 303);
  assert.equal(logout.headers.get("location"), "/login");
  assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
  const rejected = await fetch(`${baseUrl}/api/dashboard`, {
    headers: { Cookie: cookie },
  });
  assert.equal(rejected.status, 401);
});
