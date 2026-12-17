"use strict";

const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");
const crypto = require("node:crypto");
const dns = require("node:dns").promises;
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const Busboy = require("busboy");
const PDFDocument = require("pdfkit");
const yauzl = require("yauzl");
const { loadAccounts } = require("./auth_config");
const { insertRows, loadDatabaseSettings, openDatabase } = require("./db");
const { createLandfillApi } = require("./landfill_routes");
const { buildWasteReport, drawWasteReport, wasteTypeLabel } = require("./waste_reports");
const {
  CadastreInputError,
  geometryBounds,
  intersectContour,
  parseCadastreFile,
  toPolygons,
} = require("./cadastre_local");

const ROOT = __dirname;
const DATA_DIR = path.resolve(process.env.INSPECTION_DATA_DIR || path.join(ROOT, "inspection_data"));
const UPLOAD_DIR = path.join(DATA_DIR, "uploads");
const RESULT_DIR = path.join(DATA_DIR, "results");
const DB_PATH = path.join(DATA_DIR, "inspection.sqlite3");
const MODEL_PATH = path.resolve(process.env.YOLO_MODEL_PATH || path.join(ROOT, "models", "type_cls_v2", "best.pt"));
const SEGMENT_MODEL_PATH = process.env.YOLO_SEGMENT_MODEL_PATH
  ? path.resolve(process.env.YOLO_SEGMENT_MODEL_PATH)
  : ["waste_yolov8", "detector_strong"].map(name => path.join(ROOT, "models", name, "best.pt"))
    .find(file => fs.existsSync(file)) ?? null;
const WORKER_PATH = path.join(ROOT, "yolo_worker.py");
const PYTHON = process.env.PYTHON_EXECUTABLE || (process.platform === "win32" ? "py" : "python3");
const PYTHON_ARGS = process.platform === "win32" && /^py(?:\.exe)?$/i.test(path.basename(PYTHON)) ? ["-3"] : [];
const execFileAsync = promisify(execFile);
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".bmp", ".webp", ".tif", ".tiff"]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".avi", ".mov", ".mkv", ".webm", ".m4v"]);
const ARCHIVE_EXTENSIONS = new Set([".zip"]);
const ALLOWED_EXTENSIONS = new Set([...IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS, ...ARCHIVE_EXTENSIONS]);
const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
const MAX_ARCHIVE_UNPACKED_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_ARCHIVE_IMAGE_BYTES = 128 * 1024 * 1024;
const MAX_ARCHIVE_IMAGES = 5000;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_LOGIN_BODY_BYTES = 8 * 1024;
const SESSION_COOKIE = process.env.INSPECTION_PILOT === "1" ? "inspection_pilot_session" : "inspection_session";
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const ADMIN_LOG_PAGE_SIZE = 100;
const auth = loadAccounts(process.env, path.join(ROOT, ".auth.local.json"));
const sessions = new Map();
const loginAttempts = new Map();
const DRIVE_HOSTS = new Set([
  "drive.google.com",
  "drive.usercontent.google.com",
  "drive.googleusercontent.com",
]);
const FONT_PATHS = [
  "C:\\Windows\\Fonts\\arial.ttf",
  "C:\\Windows\\Fonts\\segoeui.ttf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
  "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
  "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
];

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(RESULT_DIR, { recursive: true });

let db;
let landfillApi;

async function moveFile(from, to) {
  try {
    await fsp.rename(from, to);
  } catch (error) {
    if (error.code !== "EXDEV") throw error;
    await fsp.copyFile(from, to);
    await fsp.unlink(from);
  }
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

function sessionCookieOptions(request, value, maxAge) {
  const forwardedHttps = request.socket.remoteAddress === "127.0.0.1"
    && request.headers["x-forwarded-proto"]?.split(",")[0].trim().toLowerCase() === "https";
  return [
    `${SESSION_COOKIE}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    ...(request.socket.encrypted || forwardedHttps ? ["Secure"] : []),
    `Max-Age=${maxAge}`,
  ];
}

function getSessionId(request) {
  const cookieHeader = request.headers.cookie || "";
  const match = cookieHeader.split(";").map(value => value.trim())
    .find(value => value.startsWith(`${SESSION_COOKIE}=`));
  const sessionId = match?.slice(SESSION_COOKIE.length + 1);
  return /^[a-f0-9]{64}$/.test(sessionId || "") ? sessionId : null;
}

function getSessionUser(request) {
  const sessionId = getSessionId(request);
  if (!sessionId) return null;
  const session = sessions.get(sessionId);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    sessions.delete(sessionId);
    return null;
  }
  return session.user;
}

function getLoginAddress(request) {
  const remoteAddress = request.socket.remoteAddress || "unknown";
  if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remoteAddress)) return remoteAddress;
  const forwardedAddress = request.headers["x-forwarded-for"]?.split(",")[0].trim();
  return forwardedAddress && net.isIP(forwardedAddress) ? forwardedAddress : remoteAddress;
}

function isLoginRateLimited(request) {
  const address = getLoginAddress(request);
  const attempt = loginAttempts.get(address);
  if (!attempt || attempt.resetAt <= Date.now()) {
    loginAttempts.delete(address);
    return false;
  }
  return attempt.count >= 10;
}

function recordLoginFailure(request) {
  const address = getLoginAddress(request);
  const now = Date.now();
  const attempt = loginAttempts.get(address);
  if (!attempt || attempt.resetAt <= now) {
    loginAttempts.set(address, { count: 1, resetAt: now + 15 * 60 * 1000 });
  } else {
    attempt.count += 1;
  }
}

function clearLoginFailures(request) {
  loginAttempts.delete(getLoginAddress(request));
}

function sendLoginPage(response, status = 200, message = "") {
  const templatePath = path.join(ROOT, "templates", "login.html");
  const html = fs.readFileSync(templatePath, "utf8")
    .replace("{{ERROR_MESSAGE}}", message ? `<p class="login-error" role="alert">${escapeHtml(message)}</p>` : "");
  const body = Buffer.from(html);
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

async function readLoginForm(request) {
  const contentType = (request.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (contentType !== "application/x-www-form-urlencoded") {
    throw new Error("Неверный формат формы входа.");
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > MAX_LOGIN_BODY_BYTES) throw new Error("Форма входа слишком большая.");
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

function nowIso() {
  return new Date().toISOString();
}

const selectActivity = `SELECT l.id,l.created_at,l.level,l.message,l.analysis_id,l.actor_username,a.source_name
  FROM activity_logs l LEFT JOIN analyses a ON a.id=l.analysis_id`;

function logActivity(actor, level, message, analysisId = null, connection = db) {
  return connection.run(`INSERT INTO activity_logs (created_at,level,message,analysis_id,actor_username) VALUES (?,?,?,?,?)`,
    nowIso(), level, message, analysisId, actor);
}

async function sendAdminLogs(response, params) {
  const actor = params.get("actor");
  const unassigned = params.get("unassigned");
  const before = params.get("before");
  if ((actor !== null && (!actor || actor.length > 64 || unassigned !== null))
    || (unassigned !== null && unassigned !== "1")
    || (before !== null && (!/^[1-9]\d{0,15}$/.test(before) || !Number.isSafeInteger(Number(before))))) {
    return jsonResponse(response, 400, { error: "Некорректные параметры журнала." });
  }
  const filters = [];
  const values = [];
  if (actor !== null) {
    filters.push("l.actor_username = ?");
    values.push(actor);
  } else if (unassigned === "1") filters.push("l.actor_username IS NULL");
  if (before !== null) {
    filters.push("l.id < ?");
    values.push(Number(before));
  }
  const where = filters.length ? ` WHERE ${filters.join(" AND ")}` : "";
  const items = await db.all(`${selectActivity}${where} ORDER BY l.id DESC LIMIT ?`, ...values, ADMIN_LOG_PAGE_SIZE + 1);
  const actors = before === null && actor === null && unassigned === null
    ? (await db.all(`SELECT DISTINCT actor_username FROM activity_logs
      WHERE actor_username IS NOT NULL ORDER BY actor_username`)).map(row => row.actor_username) : null;
  const hasMore = items.length > ADMIN_LOG_PAGE_SIZE;
  if (hasMore) items.pop();
  return jsonResponse(response, 200, {
    items,
    next_before: hasMore ? items.at(-1).id : null,
    ...(actors ? { actors } : {}),
  });
}

async function ensureReport(connection, analysisId) {
  const reportId = crypto.randomUUID().replaceAll("-", "");
  const reportNumber = `REP-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${analysisId.slice(0, 6).toUpperCase()}`;
  const inserted = await connection.get(`INSERT INTO reports(id,analysis_id,report_number,created_at) VALUES(?,?,?,?)
    ON CONFLICT (analysis_id) DO NOTHING RETURNING id`, reportId, analysisId, reportNumber, nowIso());
  if (inserted) return { id: reportId, created: true };
  const existing = await connection.get("SELECT id FROM reports WHERE analysis_id=?", analysisId);
  return { id: existing.id, created: false };
}

function jsonResponse(response, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": data.length,
    "Cache-Control": "no-store",
  });
  response.end(data);
}

function contentType(filePath) {
  return ({
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".mp4": "video/mp4",
    ".pdf": "application/pdf",
    ".json": "application/json; charset=utf-8",
  })[path.extname(filePath).toLowerCase()] || "application/octet-stream";
}

function safeFilename(value) {
  const basename = path.posix.basename(String(value || "").replaceAll("\\", "/"));
  const safe = basename.replace(/[^\p{L}\p{N}._-]+/gu, "_").replace(/^[._]+|[._]+$/g, "");
  return safe || `upload-${crypto.randomUUID()}`;
}

function parseNumber(form, key, fallback, integer = false) {
  const raw = form[key] || String(fallback);
  const value = integer ? Number.parseInt(raw, 10) : Number(raw);
  if (!Number.isFinite(value)) throw new Error(`Укажите корректное значение ${key}.`);
  return value;
}

function validateSettings(form) {
  const conf = parseNumber(form, "conf", 0.25);
  const imgsz = form.imgsz ? parseNumber(form, "imgsz", 640, true) : null;
  if (conf < 0 || conf > 1 || (imgsz !== null && (imgsz < 64 || imgsz > 2048))) {
    throw new Error("Confidence должен быть 0–1, imgsz — 64–2048.");
  }
  return {
    conf,
    imgsz,
    operator: String(form.operator || "Оператор").trim().slice(0, 100) || "Оператор",
    zone: String(form.zone || "Не указан").trim().slice(0, 100) || "Не указан",
  };
}

async function parseMultipart(request, destination, { maxFiles = 20, maxFileBytes = MAX_UPLOAD_BYTES } = {}) {
  await fsp.mkdir(destination, { recursive: true });
  return new Promise((resolve, reject) => {
    let parser;
    try {
      parser = Busboy({
        headers: request.headers,
        defParamCharset: "utf8",
        limits: { fileSize: maxFileBytes, files: maxFiles, fields: 20, parts: maxFiles + 21 },
      });
    } catch (error) {
      reject(new Error("Ожидалась multipart-загрузка файлов."));
      return;
    }
    const fields = Object.create(null);
    const files = [];
    const pending = [];
    let failure = null;
    const aborted = () => parser.destroy(new Error("Загрузка прервана."));
    request.once("aborted", aborted);
    parser.on("field", (name, value) => { fields[name] = value; });
    parser.on("file", (name, stream, info) => {
      if (name !== "files") {
        stream.resume();
        return;
      }
      const filename = safeFilename(info.filename);
      const filePath = path.join(destination, `${crypto.randomUUID()}-${filename}`);
      const record = { filename, path: filePath };
      files.push(record);
      stream.on("limit", () => { failure ||= new Error(`Файл слишком большой. Максимальный размер — ${Math.floor(maxFileBytes / 1024 ** 2)} МБ.`); });
      pending.push(pipeline(stream, fs.createWriteStream(filePath)).catch(error => { failure ||= error; }));
    });
    parser.on("filesLimit", () => { failure ||= new Error(maxFiles === 1 ? "Выберите ровно один файл." : `За один раз можно загрузить не более ${maxFiles} файлов.`); });
    parser.on("partsLimit", () => { failure ||= new Error("Слишком много частей в форме загрузки."); });
    parser.on("fieldsLimit", () => { failure ||= new Error("Слишком много полей в форме загрузки."); });
    parser.on("error", error => { failure ||= error; });
    parser.on("close", async () => {
      request.removeListener("aborted", aborted);
      try {
        await Promise.all(pending);
        if (failure) throw failure;
        resolve({ fields, files });
      } catch (error) {
        reject(error);
      }
    });
    if (request.destroyed) aborted();
    else request.pipe(parser);
  });
}

function isImageName(name) {
  return IMAGE_EXTENSIONS.has(path.extname(name).toLowerCase());
}

function extractPhotoArchive(archivePath, destination) {
  return new Promise((resolve, reject) => {
    const accepted = [];
    const seen = new Set();
    let totalBytes = 0;
    let settled = false;
    const fail = error => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    yauzl.open(archivePath, { lazyEntries: true }, (openError, zip) => {
      if (openError) return fail(new Error(`Не удалось прочитать ZIP-архив: ${openError.message}`));
      const entries = [];
      zip.on("error", error => fail(new Error(`Не удалось распаковать ZIP: ${error.message}`)));
      zip.on("end", () => {
        if (settled) return;
        settled = true;
        if (!accepted.length) {
          reject(new Error("В ZIP-архиве не найдены фотографии поддерживаемого формата."));
        } else resolve(accepted.length);
      });
      zip.on("entry", entry => {
        if (/\/$/.test(entry.fileName)) {
          zip.readEntry();
          return;
        }
        const normalized = entry.fileName.replaceAll("\\", "/");
        const parts = normalized.split("/");
        const mode = (entry.externalFileAttributes >>> 16) & 0xffff;
        const isSymlink = (mode & 0o170000) === 0o120000;
        if (path.posix.isAbsolute(normalized)
          || parts.some(part => !part || part === "." || part === ".." || part.includes(":"))
          || isSymlink) {
          fail(new Error(`Небезопасный путь в архиве: ${entry.fileName}`));
          zip.close();
          return;
        }
        if (!isImageName(normalized)) {
          zip.readEntry();
          return;
        }
        if (entry.isEncrypted()) {
          fail(new Error("Зашифрованные ZIP-архивы не поддерживаются."));
          zip.close();
          return;
        }
        if (entries.length >= MAX_ARCHIVE_IMAGES) {
          fail(new Error(`В архиве больше ${MAX_ARCHIVE_IMAGES} фотографий.`));
          zip.close();
          return;
        }
        if (entry.uncompressedSize > MAX_ARCHIVE_IMAGE_BYTES) {
          fail(new Error(`Файл внутри архива слишком большой: ${entry.fileName}`));
          zip.close();
          return;
        }
        totalBytes += entry.uncompressedSize;
        if (totalBytes > MAX_ARCHIVE_UNPACKED_BYTES) {
          fail(new Error("Распакованный архив превышает ограничение 2 ГБ."));
          zip.close();
          return;
        }
        const safeParts = parts.map(safeFilename);
        const relativeName = safeParts.join(path.sep);
        const key = relativeName.toLowerCase();
        if (seen.has(key)) {
          fail(new Error(`Повторяющийся путь файла в архиве: ${entry.fileName}`));
          zip.close();
          return;
        }
        seen.add(key);
        const target = path.join(destination, relativeName);
        const resolvedDestination = path.resolve(destination);
        if (!path.resolve(target).startsWith(`${resolvedDestination}${path.sep}`)) {
          fail(new Error(`Небезопасный путь в архиве: ${entry.fileName}`));
          zip.close();
          return;
        }
        entries.push(entry);
        fsp.mkdir(path.dirname(target), { recursive: true })
          .then(() => new Promise((entryResolve, entryReject) => {
            zip.openReadStream(entry, (streamError, stream) => {
              if (streamError) return entryReject(streamError);
              let written = 0;
              const limiter = new Transform({
                transform(chunk, _encoding, callback) {
                  written += chunk.length;
                  if (written > MAX_ARCHIVE_IMAGE_BYTES) {
                    callback(new Error(`Файл внутри архива слишком большой: ${entry.fileName}`));
                  } else callback(null, chunk);
                },
              });
              pipeline(stream, limiter, fs.createWriteStream(target))
                .then(() => {
                  if (written !== entry.uncompressedSize) {
                    entryReject(new Error(`Размер файла в архиве не совпадает: ${entry.fileName}`));
                  } else {
                    accepted.push(target);
                    entryResolve();
                  }
                }, entryReject);
            });
          }))
          .then(() => zip.readEntry(), error => {
            zip.close();
            fail(error);
          });
      });
      zip.readEntry();
    });
  });
}

function getGoogleDriveId(value) {
  const url = new URL(value);
  if (!["drive.google.com", "www.drive.google.com"].includes(url.hostname)) return null;
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("Для Google Drive используйте безопасную ссылку https без учётных данных.");
  }
  const match = url.pathname.match(/\/file\/d\/([A-Za-z0-9_-]+)/);
  const id = match ? match[1] : url.searchParams.get("id");
  if (!id || !/^[A-Za-z0-9_-]{10,200}$/.test(id)) {
    throw new Error("Не удалось распознать ссылку Google Drive.");
  }
  return id;
}

function parseDriveForm(html) {
  const form = html.match(/<form\b([^>]*)>([\s\S]*?)<\/form>/i);
  if (!form) return null;
  const action = form[1].match(/\baction=["']([^"']+)["']/i)?.[1];
  const fields = {};
  for (const input of form[2].matchAll(/<input\b([^>]*)>/gi)) {
    const name = input[1].match(/\bname=["']([^"']+)["']/i)?.[1];
    const value = input[1].match(/\bvalue=["']([^"']*)["']/i)?.[1];
    if (name && value !== undefined) fields[name] = value;
  }
  return action && fields.confirm ? { action, fields } : null;
}

async function fetchDriveResponse(initialUrl) {
  let url = initialUrl;
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    let response;
    let lastError;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        response = await fetch(url, {
          redirect: "manual",
          signal: AbortSignal.timeout(120_000),
          headers: { "User-Agent": "InspectionAI/1.0" },
        });
        break;
      } catch (error) {
        lastError = error;
        if (attempt < 2) await new Promise(resolve => setTimeout(resolve, (attempt + 1) * 2000));
      }
    }
    if (!response) {
      throw new Error(`Не удалось подключиться к Google Drive после 3 попыток: ${lastError.message}. Проверьте интернет-соединение и повторите попытку.`);
    }
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    if (!location) throw new Error("Google Drive вернул перенаправление без адреса.");
    const target = new URL(location, url);
    if (target.protocol !== "https:" || !DRIVE_HOSTS.has(target.hostname)) {
      throw new Error("Google Drive перенаправил загрузку на неподдерживаемый адрес.");
    }
    url = target.toString();
  }
  throw new Error("Google Drive выполнил слишком много перенаправлений.");
}

async function downloadDriveFile(fileId, destination) {
  const initialUrl = `https://drive.google.com/uc?${new URLSearchParams({ export: "download", id: fileId })}`;
  let response = await fetchDriveResponse(initialUrl);
  const contentTypeHeader = response.headers.get("content-type") || "";
  if (/text\/html|application\/xhtml\+xml/i.test(contentTypeHeader)) {
    const html = (await response.text()).slice(0, 2 * 1024 * 1024);
    const confirmation = parseDriveForm(html);
    if (!confirmation) {
      throw new Error("Google Drive вернул страницу доступа. Разрешите просмотр файла всем, у кого есть ссылка.");
    }
    const action = new URL(confirmation.action);
    if (action.protocol !== "https:" || !DRIVE_HOSTS.has(action.hostname)) {
      throw new Error("Google Drive вернул неподдерживаемый адрес подтверждения скачивания.");
    }
    action.search = new URLSearchParams(confirmation.fields).toString();
    response = await fetchDriveResponse(action.toString());
  }
  const mime = response.headers.get("content-type") || "";
  if (!response.ok) throw new Error(`Google Drive вернул HTTP ${response.status}. Проверьте доступ к файлу.`);
  if (/text\/html|application\/xhtml\+xml/i.test(mime)) {
    throw new Error("Google Drive не выдал файл. Проверьте, что файл открыт по ссылке и не требует входа.");
  }
  const disposition = response.headers.get("content-disposition") || "";
  const filenameMatch = disposition.match(/filename\*?=(?:UTF-8''|")?([^";]+)/i);
  let filename = filenameMatch?.[1]?.trim().replaceAll('"', "") || `${fileId}.mp4`;
  try { filename = decodeURIComponent(filename); } catch {}
  filename = safeFilename(filename);
  const extension = path.extname(filename).toLowerCase();
  if (!VIDEO_EXTENSIONS.has(extension) && !ARCHIVE_EXTENSIONS.has(extension)) {
    throw new Error("По ссылке Google Drive должен находиться видеофайл или ZIP-архив с фотографиями.");
  }
  const declaredBytes = Number(response.headers.get("content-length") || 0);
  if (declaredBytes > MAX_UPLOAD_BYTES) throw new Error("Файл превышает лимит 512 МБ.");
  await fsp.mkdir(destination, { recursive: true });
  const target = path.join(destination, filename);
  let received = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > MAX_UPLOAD_BYTES) callback(new Error("Файл превышает лимит 512 МБ."));
      else callback(null, chunk);
    },
  });
  try {
    await pipeline(
      require("node:stream").Readable.fromWeb(response.body),
      limiter,
      fs.createWriteStream(target),
    );
  } catch (error) {
    await fsp.rm(target, { force: true });
    throw new Error(`Ошибка сохранения файла из Google Drive: ${error.message}`);
  }
  if (!received) {
    await fsp.rm(target, { force: true });
    throw new Error("Google Drive вернул пустой файл.");
  }
  return target;
}

function isPublicAddress(address) {
  if (net.isIPv4(address)) {
    const octets = address.split(".").map(Number);
    const [a, b] = octets;
    return !(a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 198 && (b === 18 || b === 19)));
  }
  if (net.isIPv6(address)) {
    const value = address.toLowerCase();
    if (value.startsWith("::ffff:")) return isPublicAddress(value.slice(7));
    return value !== "::" && value !== "::1"
      && !value.startsWith("fc") && !value.startsWith("fd")
      && !value.startsWith("fe8") && !value.startsWith("fe9")
      && !value.startsWith("fea") && !value.startsWith("feb")
      && !value.startsWith("ff");
  }
  return false;
}

async function validateStreamUrl(value) {
  let url;
  try { url = new URL(value.trim()); } catch { throw new Error("Введите корректную ссылку на видеопоток."); }
  if (!["rtsp:", "rtsps:", "http:", "https:"].includes(url.protocol)) {
    throw new Error("Поддерживаются RTSP/RTSPS/HTTP/HTTPS URL видеопотоков.");
  }
  if (url.username || url.password) throw new Error("Не вставляйте пароль в URL.");
  const addresses = await dns.lookup(url.hostname, { all: true });
  if (!addresses.length || addresses.some(address => !isPublicAddress(address.address))) {
    throw new Error("Поток должен быть доступен по публичному IP-адресу.");
  }
  return url.toString();
}

const jobs = [];
const activeJobs = new Map();
let workerBusy = false;
let shuttingDown = false;
let jobInProgress = null;
let workerProcess = null;
let workerCurrentJob = null;
let workerStdoutBuffer = "";

function workerEnvironment() {
  const env = { ...process.env, PYTHONIOENCODING: "utf-8" };
  delete env.DATABASE_URL;
  return env;
}

function modelLabel(file) {
  if (!file || !fs.existsSync(file)) return null;
  const name = path.basename(file, path.extname(file));
  return name === "best" ? path.basename(path.dirname(file)) || name : name;
}

let deviceCheck = null;
let deviceResult = null;
async function getAnalysisDevice(refresh) {
  // Loading PyTorch is expensive. Share one probe across all users, including manual refreshes.
  if (deviceCheck) return deviceCheck;
  const ttl = refresh || !deviceResult?.device ? 5000 : 60000;
  if (deviceResult && Date.now() - deviceResult.checked_at < ttl) return deviceResult;
  deviceCheck = execFileAsync(PYTHON, [...PYTHON_ARGS, path.join(ROOT, "training_environment.py")], {
    cwd: ROOT, env: workerEnvironment(), windowsHide: true, timeout: 30000, maxBuffer: 65536,
  }).then(({ stdout }) => JSON.parse(stdout))
    .catch(() => ({ device: null }))
    .then(info => {
      deviceResult = { ...info, checked_at: Date.now() };
      return deviceResult;
    }).finally(() => { deviceCheck = null; });
  return deviceCheck;
}

function getWorkerProcess() {
  if (workerProcess && !workerProcess.killed) return workerProcess;
  const args = [...PYTHON_ARGS, WORKER_PATH];
  const env = workerEnvironment();
  const child = spawn(PYTHON, args, { cwd: ROOT, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  workerProcess = child;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    workerStdoutBuffer += chunk;
    let newline;
    while ((newline = workerStdoutBuffer.indexOf("\n")) >= 0) {
      const line = workerStdoutBuffer.slice(0, newline);
      workerStdoutBuffer = workerStdoutBuffer.slice(newline + 1);
      if (!line.trim()) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        console.error(`[YOLO worker] Non-protocol output: ${line.slice(0, 300)}`);
        continue;
      }
      const current = workerCurrentJob;
      if (event.type === "done") workerCurrentJob = null;
      current?.onEvent(event);
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => {
    if (workerCurrentJob) workerCurrentJob.onStderr(chunk);
    else console.error(`[YOLO worker] ${chunk.trimEnd()}`);
  });
  child.once("error", error => {
    workerCurrentJob?.onError(error);
  });
  child.once("close", code => {
    workerProcess = null;
    workerStdoutBuffer = "";
    const current = workerCurrentJob;
    workerCurrentJob = null;
    current?.onExit(code);
  });
  return child;
}

function runWorkerJob(config, handlers) {
  if (workerCurrentJob) throw new Error("YOLO worker уже выполняет другую задачу.");
  const child = getWorkerProcess();
  workerCurrentJob = handlers;
  child.stdin.write(`${JSON.stringify(config)}\n`, error => {
    if (error) handlers.onError(error);
  });
  return child;
}

function insertAnalysis(connection, { id, sourceName, kind, conf, operator, zone, actor, sourceFileCount = 1, status = "queued" }) {
  return connection.run(`INSERT INTO analyses
    (id,source_name,kind,status,created_at,operator,zone,confidence,source_file_count,created_by)
    VALUES(?,?,?,?,?,?,?,?,?,?)`, id, sourceName, kind, status, nowIso(), operator, zone, conf, sourceFileCount, actor);
}

function enqueueJob(job) {
  activeJobs.set(job.id, { cancelled: false, started: false, child: null });
  jobs.push(job);
  void processQueue();
}

async function processQueue() {
  if (workerBusy || shuttingDown) return;
  workerBusy = true;
  try {
    while (jobs.length && !shuttingDown) {
      const job = jobs.shift();
      if (job.cancelled) continue;
      activeJobs.get(job.id).started = true;
      // The row is created as "queued": flip it to "processing" only when the worker is free,
      // otherwise a waiting archive would look like a running job stuck at 0 processed photos.
      await db.run("UPDATE analyses SET status='processing' WHERE id=? AND status='queued'", job.id)
        .catch(error => console.error(`Could not mark analysis ${job.id} as processing:`, error.code || error.message));
      jobInProgress = processJob(job);
      await jobInProgress;
    }
  } catch (error) {
    console.error("Analysis queue stopped:", error.code || error.message);
  } finally {
    workerBusy = false;
    jobInProgress = null;
    if (jobs.length && !shuttingDown) void processQueue();
  }
}

const detectionColumns = ["analysis_id", "frame_index", "source_file", "time_seconds", "class_name",
  "confidence", "x1", "y1", "x2", "y2", "image_rel", "mask_polygon"];

function processJob(job) {
  return new Promise(resolve => {
    let source = job.source;
    let kind = job.kind;
    const folder = path.join(UPLOAD_DIR, job.id);
    const outputDir = path.join(RESULT_DIR, job.id);
    let frameCount = 0;
    let detectionCount = 0;
    let detectionFrameCount = 0;
    let classifiedFrameCount = 0;
    let modelTask = "detect";
    let durationSeconds = 0;
    let workerError = null;
    let stderr = "";
    let settled = false;
    let eventTail = Promise.resolve();
    let pendingEvents = 0;
    const stop = activeJobs.get(job.id);
    const complete = async code => {
      if (settled) return;
      settled = true;
      activeJobs.delete(job.id);
      try {
        await db.transaction(async tx => {
          if (!stop?.cancelled && (workerError || code !== 0)) {
            const message = workerError || stderr.trim().slice(-2000) || `YOLO worker завершился с кодом ${code}.`;
            await tx.run("UPDATE analyses SET status='failed',error=? WHERE id=?", message.slice(0, 1000), job.id);
            await logActivity(job.actor, "error", `Ошибка анализа: ${job.sourceName}`, job.id, tx);
            console.error(`Analysis ${job.id} failed:`, message);
            return;
          }
          await tx.run(`UPDATE analyses SET status='completed',frame_count=?,detection_count=?,
            detection_frame_count=?,classified_frame_count=?,duration_seconds=?,output_rel=? WHERE id=?`,
          frameCount, detectionCount, detectionFrameCount, classifiedFrameCount, durationSeconds, job.id, job.id);
          if (stop?.cancelled) await logActivity(job.actor, "info", `Анализ остановлен: ${frameCount} кадров обработано`, job.id, tx);
          else {
            if (kind === "archive") await ensureReport(tx, job.id);
            const results = modelTask === "classify"
              ? `кадров с типом мусора: ${classifiedFrameCount}` : `детекций: ${detectionCount}`;
            await logActivity(job.actor, "success", `Анализ завершён: ${job.sourceName}; кадров: ${frameCount}, ${results}`, job.id, tx);
          }
        });
      } catch (error) {
        console.error(`Could not save final state of analysis ${job.id}:`, error.code || error.message);
      } finally {
        resolve();
      }
    };

    const startWorker = async () => {
      try {
        if (job.kind === "drive") {
          source = await downloadDriveFile(getGoogleDriveId(job.source), folder);
          job.sourceName = path.basename(source);
          if (path.extname(source).toLowerCase() === ".zip") {
            source = path.join(folder, "extracted");
            const imageCount = await extractPhotoArchive(path.join(folder, job.sourceName), source);
            kind = "archive";
            job.sourceFileCount = imageCount;
            await db.run("UPDATE analyses SET source_name=?,kind='archive',source_file_count=? WHERE id=?",
              job.sourceName, imageCount, job.id);
          } else {
            await db.run("UPDATE analyses SET source_name=? WHERE id=?", job.sourceName, job.id);
          }
        }
        await fsp.mkdir(outputDir, { recursive: true });
        let workerSource = source;
        let workerSourceRoot = kind === "archive" ? source : (kind === "stream" ? ROOT : path.dirname(String(source)));
        if (kind === "archive") {
          workerSourceRoot = source;
          workerSource = [];
          const walk = async directory => {
            const entries = await fsp.readdir(directory, { withFileTypes: true });
            entries.sort((a, b) => a.name.localeCompare(b.name));
            for (const entry of entries) {
              const absolute = path.join(directory, entry.name);
              if (entry.isDirectory()) await walk(absolute);
              else if (entry.isFile() && isImageName(entry.name)) workerSource.push(absolute);
            }
          };
          await walk(source);
          if (!workerSource.length) throw new Error("В архиве не найдено фотографий.");
        }
        if (stop?.cancelled || shuttingDown) return await complete(shuttingDown ? 1 : 0);
        const child = runWorkerJob({
          source: workerSource,
          source_root: workerSourceRoot,
          output_dir: outputDir,
          model_path: MODEL_PATH,
          segment_model_path: SEGMENT_MODEL_PATH,
          kind,
          conf: job.conf,
          imgsz: job.imgsz,
        }, {
          onEvent: event => {
            pendingEvents += 1;
            child.stdout.pause();
            eventTail = eventTail.then(async () => {
              if (event.type === "done") {
                if (!workerError) {
                  frameCount = event.frame_count;
                  detectionCount = event.detection_count;
                  detectionFrameCount = event.detection_frame_count;
                  durationSeconds = event.duration_seconds;
                }
                await complete(workerError ? 1 : 0);
              } else if (event.type === "error") {
                workerError ||= event.error;
              } else if (!workerError && event.type === "model") {
                await db.run("UPDATE analyses SET model_task=?,model_name=?,region_model_name=? WHERE id=?",
                  event.task, event.name, event.region_model_name ?? null, job.id);
                modelTask = event.task;
              } else if (!workerError && event.type === "classification") {
                const [top] = event.predictions;
                const nextClassifiedCount = classifiedFrameCount + Number(top.confidence >= job.conf);
                await db.transaction(async tx => {
                  await tx.run(`INSERT INTO classifications(analysis_id,frame_index,source_file,time_seconds,
                    class_name,confidence,image_rel,predictions_json,regions_json) VALUES(?,?,?,?,?,?,?,?,?)`,
                  job.id, event.frame_index, event.source_file, event.time_seconds, top.class_name, top.confidence,
                  event.image_rel, JSON.stringify(event.predictions), event.regions == null ? null : JSON.stringify(event.regions));
                  await tx.run("UPDATE analyses SET frame_count=?,classified_frame_count=? WHERE id=?",
                    event.frame_count, nextClassifiedCount, job.id);
                });
                frameCount = event.frame_count;
                classifiedFrameCount = nextClassifiedCount;
              } else if (!workerError && event.type === "progress") {
                await db.run("UPDATE analyses SET frame_count=? WHERE id=?", event.frame_count, job.id);
                frameCount = event.frame_count;
              } else if (!workerError && event.type === "frame") {
                const nextDetectionCount = detectionCount + event.detections.length;
                await db.transaction(async tx => {
                  await insertRows(tx, "detections", detectionColumns, event.detections.map(detection => [
                    job.id, event.frame_index, event.source_file, event.time_seconds, detection.class_name,
                    detection.confidence, detection.x1, detection.y1, detection.x2, detection.y2, event.image_rel,
                    detection.mask_polygon ? JSON.stringify(detection.mask_polygon) : null,
                  ]));
                  await tx.run("UPDATE analyses SET frame_count=?,detection_count=?,detection_frame_count=? WHERE id=?",
                    event.frame_index, nextDetectionCount, detectionFrameCount + 1, job.id);
                });
                frameCount = event.frame_index;
                detectionFrameCount += 1;
                detectionCount = nextDetectionCount;
              }
            }).catch(error => {
              workerError ||= "Не удалось сохранить ход анализа.";
              console.error(`Could not save progress of analysis ${job.id}:`, error.code || error.message);
              if (workerCurrentJob) child.kill();
            }).finally(() => {
              pendingEvents -= 1;
              if (!pendingEvents) child.stdout.resume();
            });
          },
          onStderr: chunk => {
            stderr = (stderr + chunk).slice(-8000);
            console.error(`[YOLO ${job.id}] ${chunk.trimEnd()}`);
          },
          onError: error => {
            workerError = error.message;
            child.kill();
          },
          onExit: code => {
            void eventTail.then(() => {
              workerError ||= "YOLO worker завершился до завершения задачи.";
              return complete(code === 0 ? 1 : code ?? 1);
            });
          },
        });
        if (stop) stop.child = child;
      } catch (error) {
        workerError = error.databaseError ? "Не удалось сохранить ход анализа." : error.message;
        void complete(1);
      }
    };
    void startWorker();
  });
}

async function collectAnalysis(row) {
  if (!row) return null;
  if (row.model_task === "classify") {
    const classifications = await db.all("SELECT * FROM classifications WHERE analysis_id=? ORDER BY frame_index", row.id);
    return { ...row, detections: [], ...buildWasteReport(classifications, row.confidence) };
  }
  const detections = await db.all("SELECT * FROM detections WHERE analysis_id=? ORDER BY frame_index,id", row.id);
  return {
    ...row,
    detections: detections.map(detection => ({ ...detection, mask_polygon: detection.mask_polygon ? JSON.parse(detection.mask_polygon) : null })),
  };
}

async function reportData(reportId) {
  return collectAnalysis(await db.get(`SELECT r.id report_id,r.report_number,r.created_at report_created_at,a.*
    FROM reports r JOIN analyses a ON a.id=r.analysis_id WHERE r.id=?`, reportId));
}

function analysisListSql(limit = 200) {
  return db.all(`SELECT a.*,r.id report_id FROM analyses a
    LEFT JOIN reports r ON r.analysis_id=a.id
    ORDER BY a.created_at DESC LIMIT ?`, limit);
}

async function totalsDashboard() {
  const start = new Date();
  start.setUTCDate(start.getUTCDate() - 6);
  const [totals, recent, classes, wasteTypes, daily] = await Promise.all([
    db.get(`SELECT COUNT(*) analyses,
    SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) completed,
    SUM(CASE WHEN status IN ('queued','processing','stopping') THEN 1 ELSE 0 END) processing,
    SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) failed,
    COALESCE(SUM(detection_count),0) detections,COALESCE(SUM(frame_count),0) frames,
    SUM(CASE WHEN model_task='classify' THEN 1 ELSE 0 END) waste_analyses,
    SUM(CASE WHEN status='completed' THEN classified_frame_count ELSE 0 END) classified_frames
    FROM analyses`),
    db.all(`SELECT a.*,r.id report_id FROM analyses a
    LEFT JOIN reports r ON r.analysis_id=a.id ORDER BY a.created_at DESC LIMIT 8`),
    db.all(`SELECT d.class_name,COUNT(*) count FROM detections d
    JOIN analyses a ON a.id=d.analysis_id WHERE a.status='completed'
      GROUP BY d.class_name ORDER BY count DESC LIMIT 8`),
    db.all(`SELECT c.class_name,COUNT(*) count FROM classifications c
      JOIN analyses a ON a.id=c.analysis_id
      WHERE a.status='completed' AND c.confidence>=a.confidence
      GROUP BY c.class_name ORDER BY count DESC, c.class_name LIMIT 8`),
    db.all(`SELECT substr(created_at,1,10) AS day,COALESCE(SUM(detection_count),0) AS count,
      SUM(classified_frame_count) classified_frames
      FROM analyses WHERE status='completed' AND created_at>=?
      GROUP BY day ORDER BY day`, start.toISOString().slice(0, 10)),
  ]);
  return {
    totals: Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, value || 0])),
    recent, classes, daily,
    waste_types: wasteTypes.map(type => ({ ...type, class_label: wasteTypeLabel(type.class_name) })),
  };
}

async function readJson(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > MAX_JSON_BYTES) throw new Error("JSON-запрос слишком большой.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

async function readForm(request) {
  const contentTypeHeader = request.headers["content-type"] || "";
  if (contentTypeHeader.includes("application/json")) return readJson(request);
  if (contentTypeHeader.includes("application/x-www-form-urlencoded")) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    return Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
  }
  const temporaryDirectory = path.join(os.tmpdir(), `inspection-form-${crypto.randomUUID()}`);
  try {
    const parsed = await parseMultipart(request, temporaryDirectory);
    return parsed.fields;
  } finally {
    await fsp.rm(temporaryDirectory, { recursive: true, force: true });
  }
}

function makePdf(report, response) {
  const fontPath = FONT_PATHS.find(font => fs.existsSync(font));
  if (!fontPath) throw new Error("Не найден системный шрифт с поддержкой кириллицы для PDF.");
  const filename = `report-${report.report_number}.pdf`;
  response.writeHead(200, {
    "Content-Type": "application/pdf",
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Cache-Control": "no-store",
  });
  const doc = new PDFDocument({ size: "A4", layout: "landscape", margins: { top: 32, bottom: 32, left: 34, right: 34 }, info: { Title: report.report_number } });
  doc.pipe(response);
  doc.font(fontPath).fillColor("#172236");
  const left = 34;
  const pageWidth = 774;
  const classification = report.model_task === "classify";
  doc.fontSize(18).text(classification ? "Отчёт по типам мусора" : "Отчёт об инспекции", { align: "center" });
  doc.moveDown(0.7).fontSize(9).text(`${report.source_name} · ${report.report_number}`);
  doc.text(`Дата: ${report.report_created_at} · Участок: ${report.zone} · Оператор: ${report.operator}`);
  if (classification) {
    drawWasteReport(doc, report, path.resolve(RESULT_DIR, report.id));
    doc.end();
    return;
  }
  doc.text(`Обработано кадров: ${report.frame_count} · Детекций: ${report.detection_count} · Кадров с объектами: ${report.detection_frame_count}`);
  doc.moveDown(0.8);

  const columns = [
    { title: "№", width: 28 },
    { title: "Файл / кадр", width: 195 },
    { title: "Класс", width: 125 },
    { title: "Уверенность", width: 82 },
    { title: "Координаты (пиксели)", width: 180 },
    { title: "Статус", width: 130 },
  ];
  const rowHeight = 24;
  const drawHeader = () => {
    let x = left;
    const y = doc.y;
    doc.rect(left, y, pageWidth, rowHeight).fill("#172236");
    doc.font(fontPath).fontSize(8).fillColor("#ffffff");
    for (const column of columns) {
      doc.text(column.title, x + 5, y + 7, { width: column.width - 10, height: rowHeight, ellipsis: true });
      x += column.width;
    }
    doc.y = y + rowHeight;
  };
  const drawDetection = (item, index) => {
    if (doc.y + rowHeight > 555) {
      doc.addPage({ size: "A4", layout: "landscape", margins: { top: 32, bottom: 32, left: 34, right: 34 } });
      drawHeader();
    }
    let x = left;
    const y = doc.y;
    doc.rect(left, y, pageWidth, rowHeight).lineWidth(0.3).stroke("#dce3ed");
    const values = [
      String(index + 1),
      `${item.source_file || report.source_name} · кадр ${item.frame_index}`,
      item.class_name,
      `${(item.confidence * 100).toFixed(1)}%`,
      `${Math.round(item.x1)}, ${Math.round(item.y1)} – ${Math.round(item.x2)}, ${Math.round(item.y2)}`,
      item.review_status,
    ];
    doc.font(fontPath).fontSize(7).fillColor("#526178");
    values.forEach((value, position) => {
      doc.text(String(value), x + 5, y + 7, { width: columns[position].width - 10, height: rowHeight, ellipsis: true });
      x += columns[position].width;
    });
    doc.y = y + rowHeight;
  };
  drawHeader();
  if (!report.detections.length) {
    doc.font(fontPath).fontSize(9).fillColor("#526178").text("Детекций не обнаружено.", left, doc.y + 10);
  } else {
    report.detections.forEach(drawDetection);
  }

  const frames = new Map();
  for (const detection of report.detections) {
    if (!frames.has(detection.image_rel)) frames.set(detection.image_rel, []);
    frames.get(detection.image_rel).push(detection);
  }
  const frameItems = [...frames.entries()];
  const outputDir = path.resolve(RESULT_DIR, report.id);
  for (let start = 0; start < frameItems.length; start += 4) {
    doc.addPage({ size: "A4", layout: "landscape", margins: { top: 32, bottom: 32, left: 34, right: 34 } });
    doc.font(fontPath).fontSize(16).fillColor("#172236")
      .text(`Кадры с детекциями · ${start + 1}–${Math.min(start + 4, frameItems.length)} из ${frameItems.length}`, { align: "center" });
    const cellWidth = 365;
    const cellHeight = 245;
    const imageWidth = 350;
    const imageHeight = 205;
    for (let offset = 0; offset < 4; offset += 1) {
      const item = frameItems[start + offset];
      if (!item) continue;
      const [imageRel, detections] = item;
      const imagePath = path.resolve(outputDir, imageRel);
      if (!imagePath.startsWith(`${outputDir}${path.sep}`)) throw new Error("Некорректный путь кадра в отчёте.");
      if (!fs.existsSync(imagePath)) throw new Error(`Не найден сохранённый кадр: ${imageRel}`);
      const column = offset % 2;
      const row = Math.floor(offset / 2);
      const x = left + column * cellWidth;
      const y = 75 + row * cellHeight;
      doc.rect(x, y, cellWidth - 8, cellHeight - 12).lineWidth(0.5).stroke("#dce3ed");
      doc.image(imagePath, x + 7, y + 7, { fit: [imageWidth, imageHeight], align: "center", valign: "center" });
      const sourceName = detections[0].source_file || report.source_name;
      const classes = [...new Set(detections.map(detection => detection.class_name))].join(", ");
      doc.font(fontPath).fontSize(7).fillColor("#526178")
        .text(`${sourceName} · кадр ${detections[0].frame_index} · ${detections.length} детекц.: ${classes}`,
          x + 7, y + imageHeight + 14, { width: imageWidth, height: 22, ellipsis: true });
    }
  }
  doc.end();
}

async function serveFile(response, baseDirectory, relativePath, cacheControl = "no-cache") {
  const base = path.resolve(baseDirectory);
  const fullPath = path.resolve(base, relativePath);
  if (!fullPath.startsWith(`${base}${path.sep}`) && fullPath !== base) {
    jsonResponse(response, 404, { error: "Файл не найден." });
    return;
  }
  let stat;
  try { stat = await fsp.stat(fullPath); } catch {
    jsonResponse(response, 404, { error: "Файл не найден." });
    return;
  }
  if (!stat.isFile()) {
    jsonResponse(response, 404, { error: "Файл не найден." });
    return;
  }
  response.writeHead(200, {
    "Content-Type": contentType(fullPath),
    "Content-Length": stat.size,
    "Cache-Control": cacheControl,
  });
  await pipeline(fs.createReadStream(fullPath), response);
}

function parcelRowToFeature(row) {
  return {
    type: "Feature",
    properties: {
      id: row.id,
      cadastral_number: row.cadastral_number,
      category: row.category,
      vri: row.vri,
      declared_area: row.declared_area,
      layer_name: row.layer_name,
    },
    geometry: JSON.parse(row.geometry),
  };
}

async function importCadastreLayer(request, actor) {
  const temporaryDirectory = path.join(os.tmpdir(), `inspection-cadastre-${crypto.randomUUID()}`);
  try {
    const { fields, files } = await parseMultipart(request, temporaryDirectory);
    if (files.length !== 1) throw new CadastreInputError("Загрузите один файл КПТ (.xml) или GeoJSON.");
    const text = await fsp.readFile(files[0].path, "utf8");
    const parcels = parseCadastreFile(files[0].filename, text, fields.crs);
    const name = String(fields.name || "").trim().slice(0, 100) || files[0].filename;
    const extent = { west: Infinity, south: Infinity, east: -Infinity, north: -Infinity };
    return await db.transaction(async tx => {
      const { id: layerId } = await tx.get(
        "INSERT INTO cadastre_layers (name,source_name,created_at,parcel_count) VALUES (?,?,?,?) RETURNING id",
        name, files[0].filename, nowIso(), parcels.length,
      );
      const columns = ["layer_id", "cadastral_number", "category", "vri", "declared_area", "geometry", "west", "south", "east", "north"];
      let rows = [];
      for (const parcel of parcels) {
        const bounds = geometryBounds(toPolygons(parcel.geometry));
        extent.west = Math.min(extent.west, bounds.west); extent.east = Math.max(extent.east, bounds.east);
        extent.south = Math.min(extent.south, bounds.south); extent.north = Math.max(extent.north, bounds.north);
        rows.push([
          layerId, parcel.cadastral_number, parcel.category, parcel.vri, parcel.declared_area,
          JSON.stringify(parcel.geometry), bounds.west, bounds.south, bounds.east, bounds.north,
        ]);
        if (rows.length === 200) {
          await insertRows(tx, "cadastre_parcels", columns, rows);
          rows = [];
        }
      }
      await insertRows(tx, "cadastre_parcels", columns, rows);
      await logActivity(actor, "success", `Импортирован кадастровый слой «${name}» (#${layerId})`, null, tx);
      return { id: layerId, name, parcel_count: parcels.length, bounds: extent };
    });
  } finally {
    await fsp.rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function queryParcels(where, params, limit) {
  const rows = await db.all(`SELECT p.*, l.name AS layer_name FROM cadastre_parcels p
    JOIN cadastre_layers l ON l.id = p.layer_id WHERE ${where} LIMIT ?`, ...params, limit);
  return rows.map(parcelRowToFeature);
}

async function selectLandfillParcels(bounds, layerId) {
  const scoped = layerId === undefined ? "" : " AND p.layer_id=?";
  const params = [bounds.west, bounds.east, bounds.south, bounds.north];
  if (layerId !== undefined) params.push(layerId);
  return (await queryParcels(`p.east>=? AND p.west<=? AND p.north>=? AND p.south<=?${scoped}`, params, 5001))
    .map(feature => ({ ...feature.properties, geometry: feature.geometry }));
}

function cadastreError(response, error) {
  if (error instanceof CadastreInputError) {
    jsonResponse(response, 400, { error: error.message });
  } else {
    console.error("Cadastre request failed:", error.databaseError ? error.code || error.name : error);
    jsonResponse(response, 500, { error: "Не удалось обработать кадастровые данные." });
  }
}

async function handleRequest(request, response) {
  const url = new URL(request.url, "http://localhost");
  const pathname = decodeURIComponent(url.pathname);
  const method = request.method;
  const sessionUser = getSessionUser(request);
  if (method === "GET" && pathname === "/login") {
    if (!auth.enabled || sessionUser) {
      response.writeHead(303, { Location: "/", "Cache-Control": "no-store" });
      response.end();
    } else sendLoginPage(response);
    return;
  }
  if (method === "POST" && pathname === "/login") {
    if (!auth.enabled) {
      response.writeHead(303, { Location: "/", "Cache-Control": "no-store" });
      response.end();
      return;
    }
    if (isLoginRateLimited(request)) {
      sendLoginPage(response, 429, "Слишком много попыток. Попробуйте через 15 минут.");
      return;
    }
    let form;
    try {
      form = await readLoginForm(request);
    } catch (error) {
      sendLoginPage(response, 400, error.message);
      return;
    }
    const user = auth.authenticate(form.get("username") || "", form.get("password") || "");
    if (!user) {
      recordLoginFailure(request);
      sendLoginPage(response, 401, "Неверный логин или пароль.");
      return;
    }
    clearLoginFailures(request);
    await logActivity(user.username, "info", "Вход в систему");
    const previousSessionId = getSessionId(request);
    if (previousSessionId) sessions.delete(previousSessionId);
    const sessionId = crypto.randomBytes(32).toString("hex");
    sessions.set(sessionId, { user, expiresAt: Date.now() + SESSION_TTL_MS });
    response.writeHead(303, {
      Location: "/",
      "Set-Cookie": sessionCookieOptions(request, sessionId, SESSION_TTL_MS / 1000).join("; "),
      "Cache-Control": "no-store",
    });
    response.end();
    return;
  }
  if (["GET", "POST"].includes(method) && pathname === "/logout") {
    const sessionId = getSessionId(request);
    if (sessionId) sessions.delete(sessionId);
    if (sessionUser) await logActivity(sessionUser.username, "info", "Выход из системы");
    response.writeHead(303, {
      Location: "/login",
      "Set-Cookie": sessionCookieOptions(request, "", 0).join("; "),
      "Cache-Control": "no-store",
    });
    response.end();
    return;
  }
  if (method === "GET" && pathname === "/static/login.css") {
    await serveFile(response, path.join(ROOT, "static"), "login.css");
    return;
  }
  if (auth.enabled && !sessionUser) {
    if (pathname.startsWith("/api/") || pathname === "/auth-check") {
      jsonResponse(response, 401, { error: "Требуется вход в систему." });
    } else {
      response.writeHead(303, { Location: "/login", "Cache-Control": "no-store" });
      response.end();
    }
    return;
  }
  const actor = sessionUser?.username ?? null;
  if (method === "GET" && pathname === "/auth-check") {
    response.writeHead(204, { "Cache-Control": "no-store" });
    response.end();
    return;
  }
  if (method === "GET" && (pathname === "/training" || pathname === "/training/")) {
    // Behind nginx /training/ is proxied to Streamlit; locally fall back to its own port.
    response.writeHead(302, { Location: "http://127.0.0.1:8501", "Cache-Control": "no-store" });
    response.end();
    return;
  }
  if (method === "GET" && pathname === "/") {
    const template = await fsp.readFile(path.join(ROOT, "templates", "index.html"), "utf8");
    const isSuperadmin = sessionUser?.role === "superadmin";
    const slots = {
      ACCOUNT_LABEL: sessionUser
        ? `<span class="account-label" title="${escapeHtml(actor)}">${escapeHtml(actor)}${isSuperadmin && actor !== "СуперАдмин" ? " · СуперАдмин" : ""}</span>` : "",
      LOGOUT_FORM: sessionUser
        ? '<form method="post" action="/logout"><button class="btn logout-button" type="submit">Выйти</button></form>' : "",
      SUPERADMIN_NAV: isSuperadmin
        ? '<button class="nav-item" type="button" data-page="admin-logs" title="Логи пользователей"><span class="nav-icon" aria-hidden="true">☷</span>Логи пользователей</button>' : "",
    };
    const html = Buffer.from(template.replace(/\{\{(ACCOUNT_LABEL|LOGOUT_FORM|SUPERADMIN_NAV)\}\}/g, (_, name) => slots[name]));
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8", "Content-Length": html.length, "Cache-Control": "no-store",
    });
    response.end(html);
    return;
  }
  if (method === "GET" && pathname.startsWith("/static/")) {
    const name = pathname.slice("/static/".length);
    if (["app.js", "cadastre.js", "samara.js", "landfills.js", "style.css"].includes(name)) {
      await serveFile(response, path.join(ROOT, "static"), name);
      return;
    }
    const tileModules = new Map([
      ["vendor/point-geometry.js", "@mapbox/point-geometry"],
      ["vendor/vector-tile.js", "@mapbox/vector-tile"],
      ["vendor/pbf.js", "pbf"],
    ]);
    if (tileModules.has(name)) {
      await serveFile(response, path.join(ROOT, "node_modules", tileModules.get(name)), "index.js");
      return;
    }
    if (name === "vendor/evamaps.js" || name === "vendor/evamaps.css") {
      await serveFile(response, path.join(ROOT, "node_modules", "@evamaps", "sdk"), path.basename(name), "public, max-age=3600");
      return;
    }
    return jsonResponse(response, 404, { error: "Файл не найден." });
  }
  if (await landfillApi.handle(request, response, pathname, method, actor)) return;
  if (method === "GET" && pathname === "/api/cadastre/layers") {
    jsonResponse(response, 200, await db.all(
      "SELECT id,name,source_name,created_at,parcel_count FROM cadastre_layers ORDER BY id DESC",
    ));
    return;
  }
  if (method === "POST" && pathname === "/api/cadastre/layers") {
    try {
      jsonResponse(response, 201, await importCadastreLayer(request, actor));
    } catch (error) {
      cadastreError(response, error);
    }
    return;
  }
  const layerMatch = /^\/api\/cadastre\/layers\/(\d+)$/.exec(pathname);
  if (method === "DELETE" && layerMatch) {
    const id = Number(layerMatch[1]);
    const removed = Number.isSafeInteger(id) && await db.transaction(async tx => {
      const row = await tx.get("DELETE FROM cadastre_layers WHERE id=? RETURNING id,name", id);
      if (row) await logActivity(actor, "info", `Удалён кадастровый слой «${row.name}» (#${row.id})`, null, tx);
      return row;
    });
    if (!removed) return jsonResponse(response, 404, { error: "Слой не найден." });
    jsonResponse(response, 200, { ok: true });
    return;
  }
  if (method === "GET" && pathname === "/api/cadastre/parcels") {
    const bbox = (url.searchParams.get("bbox") || "").split(",").map(Number);
    if (bbox.length !== 4 || !bbox.every(Number.isFinite) || bbox[0] >= bbox[2] || bbox[1] >= bbox[3]) {
      jsonResponse(response, 400, { error: "Параметр bbox должен быть west,south,east,north." });
      return;
    }
    const features = await queryParcels(
      "p.east >= ? AND p.west <= ? AND p.north >= ? AND p.south <= ?",
      [bbox[0], bbox[2], bbox[1], bbox[3]], 2001,
    );
    jsonResponse(response, 200, {
      type: "FeatureCollection", features: features.slice(0, 2000), truncated: features.length > 2000,
    });
    return;
  }
  if (method === "GET" && pathname === "/api/cadastre/search") {
    const query = String(url.searchParams.get("query") || "").trim();
    if (query.length < 3 || query.length > 100) {
      jsonResponse(response, 400, { error: "Введите от 3 до 100 символов кадастрового номера." });
      return;
    }
    const escaped = query.replace(/[\\%_]/g, "\\$&");
    jsonResponse(response, 200, {
      type: "FeatureCollection",
      features: await queryParcels("p.cadastral_number LIKE ? ESCAPE '\\'", [`%${escaped}%`], 100),
    });
    return;
  }
  if (method === "POST" && pathname === "/api/cadastre/intersect") {
    try {
      const body = await readJson(request);
      const bounds = geometryBounds(toPolygons(body.geometry));
      const candidates = await queryParcels(
        "p.east >= ? AND p.west <= ? AND p.north >= ? AND p.south <= ?",
        [bounds.west, bounds.east, bounds.south, bounds.north], 5001,
      );
      if (candidates.length > 5000) {
        return jsonResponse(response, 422, { error: "Слишком много участков для расчёта. Уменьшите размер контура." });
      }
      jsonResponse(response, 200, intersectContour(body.geometry,
        candidates.map(feature => ({ ...feature.properties, geometry: feature.geometry }))));
    } catch (error) {
      if (error instanceof SyntaxError) jsonResponse(response, 400, { error: "Некорректный JSON." });
      else cadastreError(response, error);
    }
    return;
  }
  if (method === "GET" && pathname === "/api/dashboard") {
    jsonResponse(response, 200, await totalsDashboard());
    return;
  }
  if (method === "GET" && pathname === "/api/analysis-device") {
    const device = await getAnalysisDevice(url.searchParams.get("refresh") === "1");
    jsonResponse(response, 200, {
      ...device, model: modelLabel(MODEL_PATH), region_model: modelLabel(SEGMENT_MODEL_PATH),
    });
    return;
  }
  if (method === "GET" && pathname === "/api/analyses") {
    jsonResponse(response, 200, await analysisListSql());
    return;
  }
  if (method === "GET" && pathname === "/api/detections/recent") {
    const rows = await db.all(`WITH recent_analyses AS (
        SELECT id,source_name,created_at FROM analyses
        WHERE status='completed' ORDER BY created_at DESC LIMIT 4
      ), ranked_frames AS (
        SELECT a.id analysis_id,a.source_name,a.created_at,d.frame_index,d.image_rel,
          d.class_name,d.confidence,
          ROW_NUMBER() OVER (PARTITION BY a.id,d.image_rel ORDER BY d.id) frame_rank
        FROM recent_analyses a JOIN detections d ON d.analysis_id=a.id
      ), selected_frames AS (
        SELECT *,ROW_NUMBER() OVER (
          PARTITION BY analysis_id ORDER BY frame_index DESC,image_rel DESC
        ) position
        FROM ranked_frames WHERE frame_rank=1
      )
      SELECT analysis_id,source_name,frame_index,image_rel,class_name,confidence
      FROM selected_frames WHERE position<=4
      ORDER BY created_at DESC,frame_index DESC LIMIT 8`);
    jsonResponse(response, 200, rows);
    return;
  }
  if (method === "POST" && pathname === "/api/analyses") {
    const batchDirectory = await fsp.mkdtemp(path.join(UPLOAD_DIR, ".incoming-"));
    const batch = [];
    let committed = false;
    try {
      const upload = await parseMultipart(request, batchDirectory, { maxFiles: Infinity, maxFileBytes: Infinity });
      if (!upload.files.length) throw new Error("Выберите хотя бы одно фото или видео.");
      const settings = validateSettings(upload.fields);
      for (const file of upload.files) {
        const extension = path.extname(file.filename).toLowerCase();
        if (!ALLOWED_EXTENSIONS.has(extension)) throw new Error(`Неподдерживаемый тип файла: ${file.filename}`);
        const id = crypto.randomUUID().replaceAll("-", "");
        const folder = path.join(UPLOAD_DIR, id);
        const sourcePath = path.join(folder, file.filename);
        const isArchive = ARCHIVE_EXTENSIONS.has(extension);
        const job = {
          id, sourceName: file.filename, actor, conf: settings.conf, imgsz: settings.imgsz,
          kind: isArchive ? "archive" : IMAGE_EXTENSIONS.has(extension) ? "image" : "video",
          source: isArchive ? path.join(folder, "extracted") : sourcePath,
          sourceFileCount: 1,
        };
        await fsp.mkdir(folder);
        batch.push(job);
        await moveFile(file.path, sourcePath);
        if (isArchive) job.sourceFileCount = await extractPhotoArchive(sourcePath, job.source);
      }
      await db.transaction(async tx => {
        for (const job of batch) {
          await insertAnalysis(tx, { ...job, operator: settings.operator, zone: settings.zone });
          await landfillApi.linkSubmission(tx, job.id, upload.fields, actor);
          await logActivity(actor, "info", job.kind === "archive"
            ? `Запущен анализ ${job.sourceFileCount} фотографий из архива ${job.sourceName}`
            : `Запущен анализ файла ${job.sourceName}`, job.id, tx);
        }
      });
      committed = true;
      for (const job of batch) enqueueJob(job);
      jsonResponse(response, 202, { analyses: batch.map(job => ({
        id: job.id, source_name: job.sourceName, status: "queued", kind: job.kind,
        source_file_count: job.sourceFileCount,
      })) });
    } catch (error) {
      if (!committed) {
        for (const { id } of batch) await fsp.rm(path.join(UPLOAD_DIR, id), { recursive: true, force: true });
      }
      if (error.databaseError) throw error;
      jsonResponse(response, error.message.includes("слишком большой") ? 413 : 400, { error: error.message });
    } finally {
      await fsp.rm(batchDirectory, { recursive: true, force: true });
    }
    return;
  }
  if (method === "POST" && pathname === "/api/streams") {
    try {
      const form = await readForm(request);
      const driveId = getGoogleDriveId(form.url || "");
      const streamUrl = driveId ? form.url.trim() : await validateStreamUrl(form.url || "");
      const settings = validateSettings(form);
      const id = crypto.randomUUID().replaceAll("-", "");
      const kind = driveId ? "drive" : "stream";
      const sourceName = driveId ? `Google Drive · ${driveId}` : new URL(streamUrl).hostname || "stream";
      await db.transaction(async tx => {
        await insertAnalysis(tx, { id, sourceName, kind, conf: settings.conf, operator: settings.operator, zone: settings.zone, actor });
        await landfillApi.linkSubmission(tx, id, form, actor);
        await logActivity(actor, "info", driveId
          ? `Запущено скачивание и анализ файла Google Drive: ${sourceName}`
          : `Запущен анализ потока ${sourceName}`, id, tx);
      });
      enqueueJob({
        id, sourceName, kind, source: streamUrl, conf: settings.conf, imgsz: settings.imgsz,
        actor,
      });
      jsonResponse(response, 202, { analyses: [{ id, source_name: sourceName, status: "queued", kind }] });
    } catch (error) {
      if (error.databaseError) throw error;
      jsonResponse(response, 400, { error: error.message });
    }
    return;
  }
  let match = pathname.match(/^\/api\/analyses\/([a-f0-9]+)$/);
  if (method === "GET" && match) {
    const analysis = await collectAnalysis(await db.get(`SELECT a.*,r.id report_id FROM analyses a
      LEFT JOIN reports r ON r.analysis_id=a.id WHERE a.id=?`, match[1]));
    jsonResponse(response, analysis ? 200 : 404, analysis || { error: "Анализ не найден." });
    return;
  }
  match = pathname.match(/^\/api\/analyses\/([a-f0-9]+)\/stop$/);
  if (method === "POST" && match) {
    const analysis = await db.get("SELECT id FROM analyses WHERE id=?", match[1]);
    if (!analysis) return jsonResponse(response, 404, { error: "Анализ не найден." });
    const active = activeJobs.get(match[1]);
    if (!active || active.cancelled) return jsonResponse(response, 409, { error: "Анализ уже завершён или останавливается." });
    active.cancelled = true;
    const queuedStop = !active.started;
    if (queuedStop) {
      const queued = jobs.find(job => job.id === match[1]);
      if (queued) queued.cancelled = true;
      activeJobs.delete(match[1]);
    }
    await db.transaction(async tx => {
      if (queuedStop) await tx.run("UPDATE analyses SET status='failed',error='Анализ отменён до запуска.' WHERE id=?", match[1]);
      else await tx.run("UPDATE analyses SET status='stopping' WHERE id=? AND status IN ('queued','processing')", match[1]);
      await logActivity(actor, "info", "Запрошена остановка анализа", match[1], tx);
    });
    active.child?.kill();
    jsonResponse(response, 200, { status: "stopping" });
    return;
  }
  match = pathname.match(/^\/api\/detections\/(\d+)$/);
  if (method === "PATCH" && match) {
    try {
      const body = await readJson(request);
      const allowed = new Set(["Новая", "Проверена", "В плане ремонта", "Требует ремонта"]);
      if (!allowed.has(body.review_status)) return jsonResponse(response, 400, { error: "Недопустимый статус проверки." });
      const id = Number(match[1]);
      const found = Number.isSafeInteger(id) && await db.transaction(async tx => {
        const updated = await tx.get(`UPDATE detections SET review_status=? WHERE id=? AND review_status<>?
          RETURNING analysis_id`, body.review_status, id, body.review_status);
        if (!updated) return Boolean(await tx.get("SELECT id FROM detections WHERE id=?", id));
        await logActivity(actor, "info", `Изменён статус детекции #${id}: ${body.review_status}`, updated.analysis_id, tx);
        return true;
      });
      if (!found) return jsonResponse(response, 404, { error: "Детекция не найдена." });
      jsonResponse(response, 200, { id, review_status: body.review_status });
    } catch (error) {
      if (error.databaseError) throw error;
      jsonResponse(response, 400, { error: error.message });
    }
    return;
  }
  if (method === "GET" && pathname === "/api/logs") {
    const rows = actor === null
      ? await db.all(`${selectActivity} WHERE l.actor_username IS NULL ORDER BY l.id DESC LIMIT 300`)
      : await db.all(`${selectActivity} WHERE l.actor_username = ? ORDER BY l.id DESC LIMIT 300`, actor);
    jsonResponse(response, 200, rows);
    return;
  }
  if (method === "GET" && pathname === "/api/classifications/recent") {
    const rows = await db.all(`WITH recent_analyses AS (
        SELECT id,source_name,created_at,confidence FROM analyses
        WHERE status='completed' AND model_task='classify' AND classified_frame_count>0
        ORDER BY created_at DESC LIMIT 4
      ) SELECT c.analysis_id,a.source_name,c.frame_index,c.image_rel,c.class_name,c.confidence
        FROM recent_analyses a JOIN classifications c ON c.analysis_id=a.id
        WHERE c.confidence>=a.confidence ORDER BY a.created_at DESC,c.frame_index DESC LIMIT 8`);
    jsonResponse(response, 200, rows.map(frame => ({ ...frame, class_label: wasteTypeLabel(frame.class_name) })));
    return;
  }
  if (method === "GET" && pathname === "/api/admin/logs") {
    if (sessionUser?.role !== "superadmin") {
      return jsonResponse(response, 403, { error: "Журнал пользователей доступен только СуперАдмину." });
    }
    await sendAdminLogs(response, url.searchParams);
    return;
  }
  if (method === "GET" && pathname === "/api/reports") {
    const rows = await db.all(`SELECT r.id report_id,r.report_number,r.created_at report_created_at,a.*
      FROM reports r JOIN analyses a ON a.id=r.analysis_id ORDER BY r.created_at DESC LIMIT 200`);
    jsonResponse(response, 200, rows);
    return;
  }
  match = pathname.match(/^\/api\/analyses\/([a-f0-9]+)\/report$/);
  if (method === "POST" && match) {
    const analysis = await db.get("SELECT id,status,source_name FROM analyses WHERE id=?", match[1]);
    if (!analysis) return jsonResponse(response, 404, { error: "Анализ не найден." });
    if (analysis.status !== "completed") return jsonResponse(response, 409, { error: "Отчёт доступен после завершения анализа." });
    const report = await db.transaction(async tx => {
      const result = await ensureReport(tx, analysis.id);
      if (result.created) await logActivity(actor, "success", `Создан отчёт по анализу ${analysis.source_name}`, analysis.id, tx);
      return result;
    });
    jsonResponse(response, 200, { report_id: report.id });
    return;
  }
  match = pathname.match(/^\/api\/reports\/([a-f0-9]+)$/);
  if (method === "GET" && match) {
    const report = await reportData(match[1]);
    jsonResponse(response, report ? 200 : 404, report || { error: "Отчёт не найден." });
    return;
  }
  match = pathname.match(/^\/api\/reports\/([a-f0-9]+)\/export\.json$/);
  if (method === "GET" && match) {
    const report = await reportData(match[1]);
    if (!report) return jsonResponse(response, 404, { error: "Отчёт не найден." });
    const body = Buffer.from(JSON.stringify(report, null, 2));
    response.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="report-${report.report_number}.json"`,
      "Content-Length": body.length,
      "Cache-Control": "private, no-store",
    });
    response.end(body);
    return;
  }
  match = pathname.match(/^\/api\/reports\/([a-f0-9]+)\/pdf$/);
  if (method === "GET" && match) {
    const report = await reportData(match[1]);
    if (!report) return jsonResponse(response, 404, { error: "Отчёт не найден." });
    try { makePdf(report, response); } catch (error) {
      console.error("PDF export failed:", error);
      if (!response.headersSent) jsonResponse(response, 500, { error: error.message });
      else response.destroy(error);
    }
    return;
  }
  match = pathname.match(/^\/files\/([a-f0-9]+)\/(.+)$/);
  if (method === "GET" && match) {
    await serveFile(response, path.join(RESULT_DIR, match[1]), match[2], "private, no-store");
    return;
  }
  match = pathname.match(/^\/api\/analyses\/([a-f0-9]+)\/video$/);
  if (method === "GET" && match) {
    const analysis = await db.get("SELECT source_name,kind,status FROM analyses WHERE id=?", match[1]);
    if (!analysis) return jsonResponse(response, 404, { error: "Анализ не найден." });
    if (analysis.status !== "completed" || !["video", "stream", "drive"].includes(analysis.kind)) {
      return jsonResponse(response, 409, { error: "Размеченное видео ещё не готово." });
    }
    const videoDirectory = path.join(RESULT_DIR, match[1]);
    const candidates = (await fsp.readdir(videoDirectory, { withFileTypes: true }).catch(() => []))
      .filter(entry => entry.isFile() && VIDEO_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
      .map(entry => path.join(videoDirectory, entry.name));
    if (!candidates.length) return jsonResponse(response, 404, { error: "Размеченный видеофайл не был создан." });
    const candidate = candidates[0];
    const stat = await fsp.stat(candidate);
    response.writeHead(200, {
      "Content-Type": contentType(candidate),
      "Content-Disposition": `attachment; filename="annotated${path.extname(candidate)}"; filename*=UTF-8''${encodeURIComponent(`annotated-${path.parse(analysis.source_name).name}${path.extname(candidate)}`).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16)}`)}`,
      "Content-Length": stat.size,
      "Cache-Control": "private, no-store",
    });
    await pipeline(fs.createReadStream(candidate), response);
    return;
  }
  jsonResponse(response, 404, { error: "Маршрут не найден." });
}

async function startServer() {
  db = await openDatabase(loadDatabaseSettings(), DB_PATH);
  landfillApi = createLandfillApi({ db, root: ROOT, dataDir: DATA_DIR, python: PYTHON, parseMultipart, moveFile, readJson,
    jsonResponse, serveFile, fontPaths: FONT_PATHS, logActivity, selectParcels: selectLandfillParcels });
  let ready = false;
  let onLostDatabase;
  const port = Number(process.env.PORT || 5000);
  const server = http.createServer((request, response) => {
    if (!ready) return jsonResponse(response, 503, { error: "Сервер запускается или завершает работу." });
    void handleRequest(request, response).catch(error => {
      if (error.databaseError) console.error("Database request failed:", error.code || error.name);
      else console.error("Request failed:", error);
      if (!response.headersSent) {
        const status = !error.databaseError && error.message.includes("слишком большой") ? 413 : 500;
        const message = error.databaseError ? "Не удалось выполнить операцию с базой данных." : error.message;
        jsonResponse(response, status, { error: message || "Внутренняя ошибка сервера." });
      } else response.destroy(error);
    });
  });
  try {
    await db.acquireInstance?.(error => {
      console.error("Lost PostgreSQL instance lock:", error.code || error.name);
      if (onLostDatabase) onLostDatabase();
      else process.exit(1);
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    await db.transaction(async tx => {
      const stale = await tx.all(`UPDATE analyses SET status='failed',error='Сервер был перезапущен во время анализа.'
        WHERE status IN ('queued','processing','stopping') RETURNING id,created_by`);
      for (const row of stale) {
        await logActivity(row.created_by, "error", "Задача завершена: Node.js сервер перезапустился.", row.id, tx);
      }
    });
  } catch (error) {
    server.close();
    await db.close();
    throw error;
  }
  ready = true;
  const authCleanup = setInterval(() => {
    const now = Date.now();
    for (const [id, session] of sessions) if (session.expiresAt <= now) sessions.delete(id);
    for (const [address, attempt] of loginAttempts) if (attempt.resetAt <= now) loginAttempts.delete(address);
  }, 5 * 60 * 1000).unref();
  server.once("close", () => clearInterval(authCleanup));
  console.log(`Inspection AI Node.js server listening at http://127.0.0.1:${server.address().port}`);
  console.log(db.backend === "postgres" ? "Database: PostgreSQL" : `SQLite database: ${DB_PATH}`);
  console.log(`YOLO worker: ${PYTHON} ${WORKER_PATH}`);
  const shutdown = exitCode => {
    if (shuttingDown) return;
    shuttingDown = true;
    ready = false;
    server.close(() => {
      void (async () => {
        try { await jobInProgress; await db.close(); } catch { exitCode = 1; }
        process.exit(exitCode);
      })();
    });
    workerProcess?.kill();
    setTimeout(() => process.exit(1), 5000).unref();
  };
  onLostDatabase = () => shutdown(1);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => shutdown(0));
  }
  return server;
}

if (require.main === module) startServer().catch(error => {
  console.error("Startup failed:", error.databaseError || error.code ? (error.code || error.name) : error.message);
  process.exitCode = 1;
});

module.exports = {
  extractPhotoArchive,
  getGoogleDriveId,
  isPublicAddress,
  safeFilename,
  startServer,
};
