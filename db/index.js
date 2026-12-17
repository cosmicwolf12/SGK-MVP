"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { Pool, types } = require("pg");
const { createTables, indexes, initializeSqlite } = require("./schema");

// One application or importer per PostgreSQL database, even on different HTTP ports.
const instanceLock = 1784148261;

function loadDatabaseSettings(env = process.env, configPath = path.join(__dirname, "..", ".db.local.json")) {
  const backend = env.INSPECTION_DB_BACKEND;
  if (backend === "sqlite") return { backend };
  if (backend && backend !== "postgres") throw new Error("INSPECTION_DB_BACKEND должен быть sqlite или postgres.");
  let databaseUrl = env.DATABASE_URL;
  if (!databaseUrl && fs.existsSync(configPath)) {
    try {
      databaseUrl = JSON.parse(fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, "")).databaseUrl;
    } catch {
      throw new Error("Некорректный файл конфигурации PostgreSQL.");
    }
    if (!databaseUrl) throw new Error("В файле конфигурации PostgreSQL не задан databaseUrl.");
  }
  if (!databaseUrl && !backend) return { backend: "sqlite" };
  if (typeof databaseUrl !== "string" || !/^postgres(?:ql)?:\/\//.test(databaseUrl)) {
    throw new Error("Укажите строку подключения PostgreSQL в DATABASE_URL или .db.local.json.");
  }
  try { new URL(databaseUrl); } catch { throw new Error("Некорректная строка подключения PostgreSQL."); }
  return { backend: "postgres", databaseUrl };
}

function sqlForPostgres(sql) {
  let index = 0;
  // SQL templates are internal. Preserve question marks in string literals and quoted identifiers.
  return sql.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"|\?/g, token => token === "?" ? `$${++index}` : token);
}

function postgresQueries(connection) {
  const query = async (sql, args) => {
    try { return await connection.query(sqlForPostgres(sql), args); } catch (error) {
      error.databaseError = true;
      throw error;
    }
  };
  return {
    all: async (sql, ...args) => (await query(sql, args)).rows,
    get: async (sql, ...args) => (await query(sql, args)).rows[0],
    run: async (sql, ...args) => ({ changes: (await query(sql, args)).rowCount }),
  };
}

async function openPostgres(url) {
  const pool = new Pool({
    connectionString: url, max: 8, connectionTimeoutMillis: 5000,
    application_name: "inspection-ai",
    types: {
      getTypeParser(oid, format) {
        if (oid !== 20 || format === "binary") return types.getTypeParser(oid, format);
        return value => {
          const number = Number(value);
          if (!Number.isSafeInteger(number)) throw new RangeError("PostgreSQL bigint exceeds the application's safe integer range.");
          return number;
        };
      },
    },
  });
  pool.on("error", error => console.error("PostgreSQL idle connection failed:", error.code || error.name));
  let lockedClient;
  let lockErrorHandler;
  const transaction = async callback => {
    let client;
    let releaseError;
    try {
      client = await pool.connect();
      await client.query("BEGIN");
      const value = await callback(postgresQueries(client));
      await client.query("COMMIT");
      return value;
    } catch (error) {
      if (client) {
        try { await client.query("ROLLBACK"); } catch (rollbackError) { releaseError = rollbackError; }
      }
      if (!client || releaseError) error.databaseError = true;
      throw error;
    } finally {
      client?.release(releaseError);
    }
  };
  try {
    await transaction(async tx => {
      await tx.get("SELECT pg_advisory_xact_lock(?::bigint)", instanceLock + 1);
      await tx.run(createTables(true));
      await tx.run("ALTER TABLE detections ADD COLUMN IF NOT EXISTS mask_polygon TEXT");
      await tx.run(`ALTER TABLE analyses
        ADD COLUMN IF NOT EXISTS model_task TEXT NOT NULL DEFAULT 'detect',
        ADD COLUMN IF NOT EXISTS model_name TEXT,
        ADD COLUMN IF NOT EXISTS region_model_name TEXT,
        ADD COLUMN IF NOT EXISTS classified_frame_count INTEGER NOT NULL DEFAULT 0`);
      await tx.run("ALTER TABLE classifications ADD COLUMN IF NOT EXISTS regions_json TEXT");
      await tx.run("ALTER TABLE landfill_surveys ADD COLUMN IF NOT EXISTS stage_id TEXT REFERENCES landfill_stages(id) ON DELETE SET NULL");
      await tx.run("ALTER TABLE landfill_surveys ADD COLUMN IF NOT EXISTS evidence_role TEXT NOT NULL DEFAULT ''");
      await tx.run(indexes);
    });
  } catch (error) {
    await pool.end();
    throw error;
  }
  return {
    backend: "postgres",
    ...postgresQueries(pool),
    transaction,
    async acquireInstance(onLost) {
      const client = await pool.connect();
      try {
        const result = await client.query("SELECT pg_try_advisory_lock($1::bigint) AS locked", [instanceLock]);
        if (!result.rows[0].locked) throw new Error("Эта база PostgreSQL уже используется другим экземпляром приложения или миграцией.");
        lockedClient = client;
        lockErrorHandler = error => {
          lockedClient = null;
          client.release(error);
          onLost(error);
        };
        client.once("error", lockErrorHandler);
      } catch (error) {
        client.release(error);
        throw error;
      }
    },
    async close() {
      // Discarding the connection releases the advisory lock, never returning a locked client to the pool.
      if (lockedClient) {
        lockedClient.removeListener("error", lockErrorHandler);
        lockedClient.release(true);
        lockedClient = null;
      }
      await pool.end();
    },
  };
}

function openSqlite(filename) {
  const { DatabaseSync } = require("node:sqlite");
  const connection = new DatabaseSync(filename);
  try { initializeSqlite(connection); } catch (error) { connection.close(); throw error; }
  const statement = (method, sql, args) => {
    try { return connection.prepare(sql)[method](...args); } catch (error) {
      error.databaseError = true;
      throw error;
    }
  };
  const raw = {
    all: async (sql, ...args) => statement("all", sql, args),
    get: async (sql, ...args) => statement("get", sql, args),
    run: async (sql, ...args) => statement("run", sql, args),
  };
  let tail = Promise.resolve();
  function serialize(callback) {
    const result = tail.then(callback);
    tail = result.catch(() => {});
    return result;
  }
  return {
    backend: "sqlite",
    all: (...args) => serialize(() => raw.all(...args)),
    get: (...args) => serialize(() => raw.get(...args)),
    run: (...args) => serialize(() => raw.run(...args)),
    transaction: callback => serialize(async () => {
      connection.exec("BEGIN IMMEDIATE");
      try {
        const result = await callback(raw);
        connection.exec("COMMIT");
        return result;
      } catch (error) {
        connection.exec("ROLLBACK");
        throw error;
      }
    }),
    close: () => serialize(() => connection.close()),
  };
}

async function openDatabase(settings, sqlitePath) {
  return settings.backend === "postgres" ? openPostgres(settings.databaseUrl) : openSqlite(sqlitePath);
}

function identifier(value) {
  if (!/^[a-z_][a-z0-9_]*$/.test(value)) throw new Error("Неизвестное имя таблицы или поля.");
  return `"${value}"`;
}

async function insertRows(db, table, columns, rows) {
  if (!rows.length) return;
  const params = `(${columns.map(() => "?").join(",")})`;
  const sql = `INSERT INTO ${identifier(table)} (${columns.map(identifier).join(",")}) VALUES `;
  const batchSize = Math.min(200, Math.floor(30000 / columns.length));
  for (let start = 0; start < rows.length; start += batchSize) {
    const batch = rows.slice(start, start + batchSize);
    await db.run(sql + batch.map(() => params).join(","), ...batch.flat());
  }
}

module.exports = { loadDatabaseSettings, openDatabase, insertRows, identifier, instanceLock };
