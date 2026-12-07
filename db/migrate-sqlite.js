"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { DatabaseSync, backup } = require("node:sqlite");
const { identifier, insertRows, instanceLock, loadDatabaseSettings, openDatabase } = require(".");
const { identityTables, tables } = require("./schema");

async function createSnapshot(filename, destination) {
  if (path.resolve(filename) === path.resolve(destination)) throw new Error("Choose a separate SQLite backup path.");
  await fs.mkdir(path.dirname(destination), { recursive: true });
  const source = new DatabaseSync(filename, { readOnly: true });
  let created = false;
  try {
    // Refuse to overwrite even an existing, empty backup file.
    await fs.writeFile(destination, "", { flag: "wx", mode: 0o600 });
    created = true;
    await backup(source, destination);
  } catch (error) {
    if (created) await fs.rm(destination).catch(() => {});
    throw error;
  } finally { source.close(); }
}

async function migrateSnapshot(filename, destination) {
  if (destination.backend !== "postgres") throw new Error("Migration requires a PostgreSQL destination.");
  const source = new DatabaseSync(filename, { readOnly: true });
  try {
    if (source.prepare("PRAGMA integrity_check").all().some(row => row.integrity_check !== "ok")) {
      throw new Error("The SQLite backup failed its integrity check.");
    }
    const sourceTables = source.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'").all()
      .map(row => row.name);
    if (!sourceTables.includes("analyses") || sourceTables.some(table => !tables.includes(table))) {
      throw new Error("The SQLite file is not a recognized Inspection AI database.");
    }
    const hasSequence = source.prepare("SELECT 1 FROM sqlite_schema WHERE name='sqlite_sequence'").get();
    return await destination.transaction(async tx => {
      const { locked } = await tx.get("SELECT pg_try_advisory_xact_lock(?::bigint) AS locked", instanceLock);
      if (!locked) throw new Error("Stop the Inspection AI instance connected to the PostgreSQL destination first.");
      await tx.run(`LOCK TABLE ${tables.map(identifier).join(",")} IN ACCESS EXCLUSIVE MODE`);
      for (const table of tables) {
        if (await tx.get(`SELECT 1 FROM ${identifier(table)} LIMIT 1`)) {
          throw new Error("The PostgreSQL destination is not empty. No data was changed.");
        }
      }

      const counts = {};
      for (const table of tables) {
        counts[table] = 0;
        if (!sourceTables.includes(table)) continue;
        const name = identifier(table);
        const columns = source.prepare(`PRAGMA table_info(${name})`).all().map(row => row.name);
        const targetColumns = new Set((await tx.all(`SELECT column_name FROM information_schema.columns
          WHERE table_schema=current_schema() AND table_name=?`, table)).map(row => row.column_name));
        if (columns.some(column => !targetColumns.has(column))) throw new Error(`Unexpected SQLite column in ${table}.`);

        let pending = [];
        const rows = source.prepare(`SELECT ${columns.map(identifier).join(",")} FROM ${name} ORDER BY id`).iterate();
        for (const row of rows) {
          pending.push(columns.map(column => row[column]));
          if (pending.length === 200) {
            await insertRows(tx, table, columns, pending);
            counts[table] += pending.length;
            pending = [];
          }
        }
        await insertRows(tx, table, columns, pending);
        counts[table] += pending.length;
        const { n } = await tx.get(`SELECT count(*) AS n FROM ${name}`);
        if (n !== counts[table]) throw new Error(`Row-count mismatch in ${table}.`);
        if (identityTables.includes(table)) {
          const maxId = (await tx.get(`SELECT max(id) AS id FROM ${name}`)).id ?? 0;
          const sequence = hasSequence ? source.prepare("SELECT seq FROM sqlite_sequence WHERE name=?").get(table)?.seq : 0;
          const nextId = Math.max(maxId, sequence ?? 0, 0) + 1;
          if (!Number.isSafeInteger(nextId)) throw new Error(`Invalid sequence in ${table}.`);
          await tx.run(`ALTER TABLE ${name} ALTER COLUMN id RESTART WITH ${nextId}`);
        }
      }
      return counts;
    });
  } finally { source.close(); }
}

async function main() {
  const { values } = require("node:util").parseArgs({ options: {
    source: { type: "string" }, backup: { type: "string" }, config: { type: "string" },
  } });
  if (!values.source || !values.backup) {
    throw new Error("Usage: npm run db:migrate -- --source path/to/inspection.sqlite3 --backup path/to/new-backup.sqlite3 [--config path/to/connection.json]");
  }
  const settings = loadDatabaseSettings({
    ...process.env, INSPECTION_DB_BACKEND: "postgres", ...(values.config ? { DATABASE_URL: undefined } : {}),
  }, values.config);
  await createSnapshot(values.source, values.backup);
  console.log(`SQLite snapshot: ${path.resolve(values.backup)}`);
  const destination = await openDatabase(settings);
  try {
    const counts = await migrateSnapshot(values.backup, destination);
    console.table(counts);
  } finally { await destination.close(); }
}

if (require.main === module) main().catch(error => {
  console.error("Migration failed:", error.databaseError || error.code ? (error.code || error.name) : error.message);
  process.exitCode = 1;
});

module.exports = { createSnapshot, migrateSnapshot };
