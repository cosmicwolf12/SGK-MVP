"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { loadAccounts } = require("../auth_config");

test("loads local accounts without elevating operators and ignores the local file in public mode", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "inspection-auth-test-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "auth.json");
  assert.equal(loadAccounts({}, file).enabled, false);
  await fs.writeFile(file, "\uFEFF" + JSON.stringify({
    username: "Admin", password: "legacy-password",
    users: [{ username: "operator", password: "another-password", role: "superadmin" }],
    superadminPassword: "separate-admin-password",
  }));
  const local = loadAccounts({}, file);
  assert.equal(local.authenticate("Admin", "legacy-password").role, "operator");
  assert.equal(local.authenticate("operator", "another-password").role, "operator");
  assert.equal(local.authenticate("СуперАдмин", "separate-admin-password").role, "superadmin");
  assert.throws(() => loadAccounts({ PUBLIC_ACCESS: "1" }, file), /хотя бы одну учётную запись/);
  const publicAuth = loadAccounts({ PUBLIC_ACCESS: "1", APP_USERNAME: "public", APP_PASSWORD: "public-test-password" }, file);
  assert.equal(publicAuth.authenticate("СуперАдмин", "separate-admin-password"), null);
  assert.equal(publicAuth.authenticate("public", "public-test-password").role, "operator");
});

test("rejects partial credentials, duplicate logins and reused superadmin passwords", () => {
  const missingFile = path.join(os.tmpdir(), "unused-inspection-auth.json");
  assert.throws(() => loadAccounts({ APP_USERNAME: "only-name" }, missingFile), /APP_USERNAME/);
  assert.throws(() => loadAccounts({ APP_SUPERADMIN_PASSWORD: "short" }, missingFile), /16/);
  const env = { APP_USERNAME: "operator", APP_PASSWORD: "test-shared-password" };
  assert.throws(() => loadAccounts({ ...env, APP_SUPERADMIN_PASSWORD: env.APP_PASSWORD }, missingFile), /отличаться/);
  assert.throws(() => loadAccounts({
    ...env, APP_SUPERADMIN_USERNAME: env.APP_USERNAME, APP_SUPERADMIN_PASSWORD: "different-admin-password",
  }, missingFile), /Повторяющееся имя пользователя/);
  assert.throws(() => loadAccounts({ ...env, APP_USERS_JSON: "invalid-secret-fragment" }, missingFile), {
    message: "Некорректный JSON: APP_USERS_JSON.",
  });
});
