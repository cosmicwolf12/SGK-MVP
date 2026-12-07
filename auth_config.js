"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");

const DEFAULT_SUPERADMIN = "СуперАдмин";

function passwordDigest(password) {
  return crypto.createHash("sha256").update(password).digest();
}

function parseSettings(value, name) {
  try { return JSON.parse(value); } catch { throw new Error(`Некорректный JSON: ${name}.`); }
}

function loadAccounts(env, localPath) {
  const publicAccess = env.PUBLIC_ACCESS === "1";
  let local = {};
  if (!publicAccess && fs.existsSync(localPath)) {
    local = parseSettings(fs.readFileSync(localPath, "utf8").replace(/^\uFEFF/, ""), ".auth.local.json");
    if (!local || typeof local !== "object" || Array.isArray(local)) {
      throw new Error(".auth.local.json должен содержать объект настроек.");
    }
  }

  const accounts = new Map();
  function addAccount(username, password, role, setting) {
    if (typeof username !== "string" || !username || username.length > 64 || username !== username.trim()
      || /[:\p{Cc}]/u.test(username) || typeof password !== "string" || !password.trim() || password.length > 512) {
      throw new Error(`Некорректные имя пользователя или пароль: ${setting}.`);
    }
    if ((publicAccess || role === "superadmin") && password.length < 16) {
      throw new Error(`Пароль должен содержать не менее 16 символов: ${setting}.`);
    }
    if (accounts.has(username)) throw new Error(`Повторяющееся имя пользователя: ${setting}.`);
    const digest = passwordDigest(password);
    if (role === "superadmin" && [...accounts.values()].some(account => account.digest.equals(digest))) {
      throw new Error("Пароль СуперАдмина должен отличаться от паролей других пользователей.");
    }
    accounts.set(username, { user: { username, role }, digest });
  }

  const legacyFromEnv = env.APP_USERNAME !== undefined || env.APP_PASSWORD !== undefined;
  const username = legacyFromEnv ? env.APP_USERNAME : local.username;
  const password = legacyFromEnv ? env.APP_PASSWORD : local.password;
  if (legacyFromEnv || username !== undefined || password !== undefined) {
    addAccount(username, password, "operator", legacyFromEnv ? "APP_USERNAME / APP_PASSWORD" : "username / password");
  }

  const users = env.APP_USERS_JSON !== undefined
    ? parseSettings(env.APP_USERS_JSON, "APP_USERS_JSON") : local.users === undefined ? [] : local.users;
  if (!Array.isArray(users)) throw new Error("users / APP_USERS_JSON должен содержать массив учётных записей.");
  for (const entry of users) addAccount(entry?.username, entry?.password, "operator", "users / APP_USERS_JSON");

  const adminFromEnv = env.APP_SUPERADMIN_USERNAME !== undefined || env.APP_SUPERADMIN_PASSWORD !== undefined;
  const adminUsername = adminFromEnv ? env.APP_SUPERADMIN_USERNAME : local.superadminUsername;
  const adminPassword = adminFromEnv ? env.APP_SUPERADMIN_PASSWORD : local.superadminPassword;
  if (adminFromEnv || adminUsername !== undefined || adminPassword !== undefined) {
    addAccount(adminUsername === undefined ? DEFAULT_SUPERADMIN : adminUsername, adminPassword, "superadmin",
      "APP_SUPERADMIN_PASSWORD / superadminPassword");
  }
  if (publicAccess && !accounts.size) throw new Error("Для внешнего доступа настройте хотя бы одну учётную запись.");

  return {
    enabled: accounts.size > 0,
    authenticate(username, password) {
      const account = accounts.get(username);
      const matches = crypto.timingSafeEqual(passwordDigest(password), account?.digest ?? emptyDigest);
      return matches && account ? account.user : null;
    },
  };
}

const emptyDigest = passwordDigest("");

module.exports = { loadAccounts };
