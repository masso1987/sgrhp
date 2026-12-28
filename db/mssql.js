/**
 * Adaptateur de persistance Microsoft SQL Server (version Windows en priorité).
 *
 * Même contrat que db/postgres.js : init(), load(db), save(db), verifyPersistence(db), close().
 * L'application garde ses données en mémoire ; ce module les écrit dans une seule table
 * dbo.mboka_store (une ligne par élément de chaque collection, document JSON en NVARCHAR(MAX)).
 *
 * Différences voulues avec PostgreSQL :
 *  - écriture DIFFÉRENTIELLE : seules les lignes nouvelles, modifiées ou supprimées depuis la
 *    dernière écriture réussie sont envoyées (en lots, via OPENJSON + MERGE, dans une transaction) ;
 *  - l'ordre des éléments de chaque collection est conservé (colonne pos) ;
 *  - toutes les clés de premier niveau qui ne sont pas des listes (seq, settings, platform, …)
 *    sont conservées dans la collection « _meta » ;
 *  - VERROU D'ÉCRITURE (table dbo.mboka_lease) : une seule instance de l'application écrit dans
 *    une base donnée. Un deuxième poste qui pointerait sur la même base est refusé au démarrage,
 *    au lieu d'écraser les données de l'autre (l'état complet est en mémoire dans chaque instance).
 *
 * Configuration : MSSQL_CONNECTION (JSON) ou MSSQL_CONFIG_FILE (chemin d'un fichier JSON) :
 *   { "server": "localhost", "instance": "SQLEXPRESS", "port": 1433, "database": "MbokaMonRH",
 *     "auth": "sql" | "windows", "user": "...", "password": "...", "domain": "...",
 *     "encrypt": true, "trustServerCertificate": true }
 * « windows » = authentification Windows NTLM (DOMAINE + utilisateur + mot de passe Windows).
 * SQL Server 2016 ou plus récent (OPENJSON).
 */
"use strict";
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");

const TENANT = process.env.TENANT_ID || "t1";
const META = "_meta";
const LEASE_TTL_S = Number(process.env.MSSQL_LEASE_TTL || 90);
const BATCH_ROWS = 1000, BATCH_CHARS = 4 * 1024 * 1024;
const MAX_ID = 200;

let sql = null;               // module mssql, chargé à la demande (tests : injectable)
let pool = null, cfgUsed = null, heartbeat = null;
let persisted = new Map();    // "collection\0rowId" -> { pos, doc } : état écrit lors du dernier save réussi
const HOLDER = process.env.MSSQL_HOLDER || `${os.hostname()}|${process.env.MBOKA_ROOT_DIR || process.cwd()}`;
const HOST = process.env.MSSQL_HOST_NAME || os.hostname();   // surcharge : tests uniquement

function driver() { if (!sql) sql = require("mssql"); return sql; }
function _setDriver(d) { sql = d; }

/* ---------------- Configuration ---------------- */
function configFromEnv(env = process.env) {
  let raw = null;
  if (env.MSSQL_CONNECTION) raw = env.MSSQL_CONNECTION;
  else if (env.MSSQL_CONFIG_FILE) raw = fs.readFileSync(env.MSSQL_CONFIG_FILE, "utf8");
  if (!raw) return null;
  let c; try { c = JSON.parse(raw); } catch (e) { throw new Error("Configuration SQL Server illisible (JSON attendu) : " + e.message); }
  return normalize(c);
}
function normalize(c) {
  c = Object.assign({}, c || {});
  if (!c.server || !String(c.server).trim()) throw new Error("SQL Server : nom du serveur manquant");
  if (!c.database || !String(c.database).trim()) throw new Error("SQL Server : nom de la base manquant");
  if (!/^[\w\- ]{1,120}$/.test(c.database)) throw new Error("SQL Server : nom de base invalide (lettres, chiffres, espace, - et _)");
  c.auth = c.auth === "windows" ? "windows" : "sql";
  if (!c.user) throw new Error(c.auth === "windows" ? "Authentification Windows : utilisateur Windows manquant" : "SQL Server : identifiant manquant");
  c.encrypt = c.encrypt !== false;
  c.trustServerCertificate = c.trustServerCertificate !== false;
  return c;
}
/** Configuration du pilote mssql/tedious (le mot de passe n'est jamais journalisé). */
function driverConfig(c, database) {
  const d = {
    server: String(c.server).trim(), database: database === undefined ? c.database : database,
    user: c.user, password: c.password || "",
    options: { encrypt: !!c.encrypt, trustServerCertificate: !!c.trustServerCertificate, enableArithAbort: true, appName: "MBOKA Mon RH" },
    pool: { max: Number(c.poolMax || 4), min: 0, idleTimeoutMillis: 30000 },
    connectionTimeout: Number(c.connectionTimeout || 15000), requestTimeout: Number(c.requestTimeout || 180000),
  };
  if (c.instance) d.options.instanceName = String(c.instance).trim();
  else if (c.port) d.port = Number(c.port);
  if (c.auth === "windows") d.domain = c.domain || "";
  if (d.database === null) delete d.database;
  return d;
}
const describe = (c) => `${c.server}${c.instance ? "\\" + c.instance : c.port ? "," + c.port : ""} / ${c.database}`;

/* ---------------- Schéma ---------------- */
const DDL = [
  `IF OBJECT_ID(N'dbo.mboka_store', N'U') IS NULL
   CREATE TABLE dbo.mboka_store (
     tenant_id  NVARCHAR(64)  NOT NULL,
     collection NVARCHAR(128) NOT NULL,
     id         NVARCHAR(${MAX_ID}) NOT NULL,
     pos        INT           NOT NULL,
     doc        NVARCHAR(MAX) NOT NULL,
     updated_at DATETIME2(3)  NOT NULL CONSTRAINT DF_mboka_store_updated DEFAULT SYSUTCDATETIME(),
     CONSTRAINT PK_mboka_store PRIMARY KEY (tenant_id, collection, id))`,
  `IF OBJECT_ID(N'dbo.mboka_lease', N'U') IS NULL
   CREATE TABLE dbo.mboka_lease (
     tenant_id NVARCHAR(64)  NOT NULL CONSTRAINT PK_mboka_lease PRIMARY KEY,
     holder    NVARCHAR(400) NOT NULL,
     host      NVARCHAR(200) NOT NULL,
     heartbeat DATETIME2(3)  NOT NULL)`,
  `IF OBJECT_ID(N'dbo.mboka_info', N'U') IS NULL
   CREATE TABLE dbo.mboka_info (k NVARCHAR(64) NOT NULL CONSTRAINT PK_mboka_info PRIMARY KEY, v NVARCHAR(400) NOT NULL)`,
  `IF NOT EXISTS (SELECT 1 FROM dbo.mboka_info WHERE k = N'schema') INSERT INTO dbo.mboka_info (k, v) VALUES (N'schema', N'1')`,
];

async function connect(c, database) {
  const p = new (driver().ConnectionPool)(driverConfig(c, database));
  p.on && p.on("error", (e) => console.error("[store] connexion SQL Server perdue (le pool se reconnectera) :", e.message));
  await p.connect();
  return p;
}

/** Crée la base si elle n'existe pas (droit CREATE DATABASE requis ; sinon la créer dans SSMS). */
async function ensureDatabase(c) {
  const master = await connect(c, "master");
  try {
    const r = await master.request().input("n", driver().NVarChar(128), c.database).query("SELECT DB_ID(@n) AS id");
    if (r.recordset[0].id == null) {
      // Nom validé par normalize() ; QUOTENAME pour l'identifiant.
      await master.request().input("n", driver().NVarChar(128), c.database)
        .query("DECLARE @s NVARCHAR(400) = N'CREATE DATABASE ' + QUOTENAME(@n); EXEC (@s);");
      return true;
    }
    return false;
  } finally { await master.close().catch(() => {}); }
}

async function ensureSchema(p) {
  for (const s of DDL) await p.request().batch(s);
  const r = await p.request().query("SELECT CAST(SERVERPROPERTY('ProductMajorVersion') AS INT) AS major, compatibility_level AS compat FROM sys.databases WHERE name = DB_NAME()");
  const { major, compat } = r.recordset[0] || {};
  if ((major && major < 13) || (compat && compat < 130))
    throw new Error(`SQL Server 2016 (niveau de compatibilité 130) minimum requis — trouvé version ${major}, compatibilité ${compat}`);
}

/* ---------------- Verrou d'écriture (un seul poste écrit) ---------------- */
async function acquireLease(p) {
  const tx = new (driver().Transaction)(p);
  await tx.begin();
  try {
    const r = await new (driver().Request)(tx).input("t", TENANT)
      .query("SELECT holder, host, DATEDIFF(SECOND, heartbeat, SYSUTCDATETIME()) AS age FROM dbo.mboka_lease WITH (UPDLOCK, HOLDLOCK) WHERE tenant_id = @t");
    const cur = r.recordset[0];
    if (cur && cur.holder !== HOLDER && cur.host !== HOST && cur.age < LEASE_TTL_S) {
      throw Object.assign(new Error(`Cette base SQL Server est déjà utilisée par le poste « ${cur.host} » (activité il y a ${cur.age} s). ` +
        "Un seul poste peut l'utiliser à la fois : fermez MBOKA Mon RH sur l'autre poste ou choisissez une autre base."), { code: "MBOKA_LEASE" });
    }
    const q = new (driver().Request)(tx).input("t", TENANT).input("h", HOLDER).input("host", HOST);
    await q.query(cur ? "UPDATE dbo.mboka_lease SET holder=@h, host=@host, heartbeat=SYSUTCDATETIME() WHERE tenant_id=@t"
      : "INSERT INTO dbo.mboka_lease (tenant_id, holder, host, heartbeat) VALUES (@t, @h, @host, SYSUTCDATETIME())");
    await tx.commit();
  } catch (e) { await tx.rollback().catch(() => {}); throw e; }
}
async function beat() {
  if (!pool) return;
  try { await pool.request().input("t", TENANT).input("h", HOLDER).query("UPDATE dbo.mboka_lease SET heartbeat=SYSUTCDATETIME() WHERE tenant_id=@t AND holder=@h"); }
  catch (e) { console.error("[store] SQL Server : verrou non rafraîchi :", e.message); }
}
async function releaseLease() {
  if (!pool) return;
  try { await pool.request().input("t", TENANT).input("h", HOLDER).query("DELETE FROM dbo.mboka_lease WHERE tenant_id=@t AND holder=@h"); } catch (e) {}
}

/* ---------------- Contrat de stockage ---------------- */
async function init(opts = {}) {
  cfgUsed = opts.config ? normalize(opts.config) : configFromEnv();
  if (!cfgUsed) throw new Error("SQL Server non configuré (MSSQL_CONNECTION ou MSSQL_CONFIG_FILE)");
  const attempts = Number(process.env.DB_CONNECT_RETRIES || 10);
  for (let i = 1; ; i++) {
    try {
      if (opts.createDatabase !== false) await ensureDatabase(cfgUsed);
      pool = await connect(cfgUsed);
      break;
    } catch (e) {
      if (i >= attempts) throw new Error(`SQL Server injoignable (${describe(cfgUsed)}) après ${attempts} tentatives : ${e.message}`);
      console.log(`[store] SQL Server pas prêt (${e.code || e.message}), nouvel essai ${i}/${attempts}…`);
      await new Promise(r => setTimeout(r, 2000));
    }
  }
  try {
    await ensureSchema(pool);
    if (opts.lease !== false) await acquireLease(pool);
  } catch (e) { const p = pool; pool = null; await p.close().catch(() => {}); throw e; }
  if (opts.lease !== false) {
    heartbeat = setInterval(beat, Math.max(5, Math.floor(LEASE_TTL_S / 3)) * 1000);
    heartbeat.unref && heartbeat.unref();
  }
  persisted = new Map();
  return true;
}

/** Lit toutes les lignes du tenant dans db ; renvoie l'état persisté correspondant. */
async function readAll(p, db) {
  const r = await p.request().input("t", TENANT)
    .query("SELECT collection, id, pos, doc FROM dbo.mboka_store WHERE tenant_id = @t ORDER BY collection, pos");
  for (const k of Object.keys(db)) if (Array.isArray(db[k])) db[k] = [];
  const map = new Map();
  let seq = 1;
  for (const row of r.recordset) {
    map.set(row.collection + "\0" + row.id, { pos: row.pos, doc: row.doc });
    const v = JSON.parse(row.doc);
    if (row.collection === META) { if (row.id === "seq") seq = (v && v.v) || 1; else db[row.id] = v && v.v; continue; }
    (db[row.collection] = db[row.collection] || []).push(v);
  }
  db.seq = seq;
  return { map, n: r.recordset.length };
}
/** Charge toutes les collections dans l'objet db en mémoire (remplace ce qui y était). */
async function load(db) { const { map, n } = await readAll(pool, db); persisted = map; return n; }

const rowKey = (item) => item && typeof item === "object"
  ? (item.id != null ? item.id : item.key != null ? item.key : item.code != null ? item.code : item.category != null ? item.category : null) : null;
function shortId(s) { s = String(s); return s.length <= MAX_ID ? s : "h:" + crypto.createHash("sha256").update(s).digest("hex"); }

/** Lignes à persister pour l'état mémoire : Map "coll\0id" -> { collection, id, pos, doc }. */
function snapshot(db) {
  const out = new Map();
  const put = (collection, id, pos, value) => out.set(collection + "\0" + id, { collection, id, pos, doc: JSON.stringify(value === undefined ? null : value) });
  for (const key of Object.keys(db)) {
    const v = db[key];
    if (Array.isArray(v)) {
      if (key.length > 128) throw new Error("Nom de collection trop long : " + key.slice(0, 40) + "…");
      const seen = new Map();
      v.forEach((item, pos) => {
        const k = rowKey(item);
        let id = shortId(k != null ? k : "#" + pos);
        // Identifiant en double : on conserve les deux éléments (suffixe stable selon l'ordre).
        const n = seen.get(id) || 0; seen.set(id, n + 1);
        if (n) id = shortId(id + "#dup" + n);
        put(key, id, pos, item);
      });
    } else if (typeof v !== "function") put(META, key === "seq" ? "seq" : key, 0, { v: v });
  }
  return out;
}

/** Calcule les écritures nécessaires depuis le dernier état persisté. */
function diff(db, opts = {}) {
  const now = snapshot(db), upserts = [], deletes = [];
  for (const [k, r] of now) { const p = persisted.get(k); if (!p || p.doc !== r.doc || p.pos !== r.pos) upserts.push(r); }
  for (const [k] of persisted) if (!now.has(k)) {
    const [collection, id] = k.split("\0");
    if (collection === "audit" && !opts.pruneAudit) continue;           // journal d'audit : jamais purgé (comme PostgreSQL)
    deletes.push({ collection, id });
  }
  return { now, upserts, deletes };
}
function batches(rows) {
  const out = []; let cur = [], size = 0;
  for (const r of rows) {
    const s = (r.doc ? r.doc.length : 0) + 200;
    if (cur.length && (cur.length >= BATCH_ROWS || size + s > BATCH_CHARS)) { out.push(cur); cur = []; size = 0; }
    cur.push(r); size += s;
  }
  if (cur.length) out.push(cur);
  return out;
}

const MERGE = `MERGE dbo.mboka_store WITH (HOLDLOCK) AS t
  USING (SELECT collection, id, pos, doc FROM OPENJSON(@rows) WITH (collection NVARCHAR(128) '$.c', id NVARCHAR(${MAX_ID}) '$.i', pos INT '$.p', doc NVARCHAR(MAX) '$.d')) AS s
  ON t.tenant_id = @t AND t.collection = s.collection AND t.id = s.id
  WHEN MATCHED THEN UPDATE SET pos = s.pos, doc = s.doc, updated_at = SYSUTCDATETIME()
  WHEN NOT MATCHED THEN INSERT (tenant_id, collection, id, pos, doc) VALUES (@t, s.collection, s.id, s.pos, s.doc);`;
const DELETE = `DELETE t FROM dbo.mboka_store t
  JOIN OPENJSON(@rows) WITH (collection NVARCHAR(128) '$.c', id NVARCHAR(${MAX_ID}) '$.i') s ON t.collection = s.collection AND t.id = s.id
  WHERE t.tenant_id = @t`;

/** Écrit l'état mémoire (différentiel, transactionnel). Lève une erreur si le verrou a été perdu. */
let chain = Promise.resolve();
function save(db, opts) { const r = chain.then(() => saveNow(db, opts || {})); chain = r.catch(() => {}); return r; }
async function saveNow(db, opts) {
  const { now, upserts, deletes } = diff(db, opts);
  if (!upserts.length && !deletes.length) return { upserts: 0, deletes: 0 };
  const S = driver();
  const tx = new S.Transaction(pool);
  await tx.begin();
  try {
    if (heartbeat) {
      const r = await new S.Request(tx).input("t", TENANT).input("h", HOLDER)
        .query("UPDATE dbo.mboka_lease SET heartbeat=SYSUTCDATETIME() WHERE tenant_id=@t AND holder=@h");
      if (!r.rowsAffected || !r.rowsAffected[0]) throw Object.assign(new Error("Verrou SQL Server perdu : un autre poste utilise la base. Écriture refusée pour ne pas écraser ses données."), { code: "MBOKA_LEASE" });
    }
    for (const b of batches(upserts))
      await new S.Request(tx).input("t", TENANT).input("rows", S.NVarChar(S.MAX), JSON.stringify(b.map(r => ({ c: r.collection, i: r.id, p: r.pos, d: r.doc })))).query(MERGE);
    for (const b of batches(deletes))
      await new S.Request(tx).input("t", TENANT).input("rows", S.NVarChar(S.MAX), JSON.stringify(b.map(r => ({ c: r.collection, i: r.id })))).query(DELETE);
    await tx.commit();
  } catch (e) { await tx.rollback().catch(() => {}); throw e; }
  // Succès seulement : le cache reflète la base. (Le journal d'audit supprimé en mémoire reste en base.)
  const keep = new Map(now);
  if (!opts.pruneAudit) for (const [k, v] of persisted) if (!now.has(k) && k.startsWith("audit\0")) keep.set(k, v);
  persisted = keep;
  return { upserts: upserts.length, deletes: deletes.length };
}

/** Auto-contrôle : chaque collection en mémoire doit avoir exactement autant de lignes en base. */
async function verifyPersistence(db) {
  const r = await pool.request().input("t", TENANT)
    .query("SELECT collection, COUNT(*) AS n FROM dbo.mboka_store WHERE tenant_id=@t GROUP BY collection");
  const persistedN = {}; r.recordset.forEach(x => { persistedN[x.collection] = x.n; });
  const report = [], warnings = [];
  for (const key of Object.keys(db)) {
    if (!Array.isArray(db[key])) continue;
    const mem = db[key].length, pers = persistedN[key] || 0;
    const ok = key === "audit" ? pers >= mem : pers === mem;
    report.push({ collection: key, memory: mem, persisted: pers, ok });
    if (!ok) warnings.push(`${key}: ${mem} en mémoire, ${pers} en base`);
  }
  return { ok: warnings.length === 0, checked: report.length, warnings, report };
}

/** Nombre de lignes MBOKA déjà présentes pour ce tenant (0 = base vide). */
async function countRows() {
  const r = await pool.request().input("t", TENANT).query("SELECT COUNT(*) AS n FROM dbo.mboka_store WHERE tenant_id=@t AND collection <> N'_meta'");
  return r.recordset[0].n;
}

/** Informations pour la console système. */
async function health() {
  const t0 = Date.now();
  await pool.request().query("SELECT 1");
  const pingMs = Date.now() - t0;
  const info = (await pool.request().query(`SELECT @@VERSION AS version, DB_NAME() AS db, CAST(SERVERPROPERTY('Edition') AS NVARCHAR(200)) AS edition,
    (SELECT SUM(CAST(size AS BIGINT)) * 8192 FROM sys.database_files WHERE type = 0) AS dataBytes`)).recordset[0];
  const coll = (await pool.request().input("t", TENANT).query(`SELECT collection, COUNT(*) AS n, SUM(CAST(DATALENGTH(doc) AS BIGINT)) AS bytes, MAX(updated_at) AS updated
    FROM dbo.mboka_store WHERE tenant_id=@t GROUP BY collection ORDER BY bytes DESC`)).recordset;
  const lease = (await pool.request().input("t", TENANT).query("SELECT host, heartbeat FROM dbo.mboka_lease WHERE tenant_id=@t")).recordset[0] || null;
  return { pingMs, info, store: coll, lease, target: describe(cfgUsed) };
}

async function close() {
  if (heartbeat) { clearInterval(heartbeat); heartbeat = null; await releaseLease(); }
  if (pool) { const p = pool; pool = null; await p.close().catch(() => {}); }
}
async function reconnect() {
  const next = await connect(cfgUsed);
  const old = pool; pool = next;
  if (old) old.close().catch(() => {});
  return true;
}

/** Test de connexion (écran de configuration) : ne crée rien, ne prend pas le verrou. */
async function testConnection(config) {
  const c = normalize(config);
  const t0 = Date.now();
  const p = await connect(c, "master");
  try {
    const v = (await p.request().query(`SELECT CAST(SERVERPROPERTY('ProductVersion') AS NVARCHAR(50)) AS version, CAST(SERVERPROPERTY('Edition') AS NVARCHAR(200)) AS edition,
      CAST(SERVERPROPERTY('ProductMajorVersion') AS INT) AS major`)).recordset[0];
    const ex = (await p.request().input("n", driver().NVarChar(128), c.database).query("SELECT DB_ID(@n) AS id")).recordset[0].id != null;
    let rows = 0, lease = null;
    if (ex) {
      const d = await connect(c);
      try {
        const q = await d.request().input("t", TENANT).query(`IF OBJECT_ID(N'dbo.mboka_store', N'U') IS NOT NULL
          SELECT (SELECT COUNT(*) FROM dbo.mboka_store WHERE tenant_id=@t AND collection <> N'_meta') AS n,
                 (SELECT TOP 1 host FROM dbo.mboka_lease WHERE tenant_id=@t AND DATEDIFF(SECOND, heartbeat, SYSUTCDATETIME()) < ${LEASE_TTL_S}) AS host
          ELSE SELECT 0 AS n, NULL AS host`);
        rows = q.recordset[0].n; lease = q.recordset[0].host || null;
      } finally { await d.close().catch(() => {}); }
    }
    return { ok: true, ms: Date.now() - t0, version: v.version, edition: v.edition, supported: v.major >= 13, databaseExists: ex, rows: rows || 0, usedBy: lease && lease !== HOST ? lease : null };
  } finally { await p.close().catch(() => {}); }
}

/** Lecture seule de tout le contenu (sauvegarde depuis le lanceur, export vers db.json). */
async function exportSnapshot(config) {
  const p = await connect(normalize(config));
  try { const db = {}; await readAll(p, db); return db; } finally { await p.close().catch(() => {}); }
}

module.exports = { init, load, save, close, reconnect, verifyPersistence, countRows, health, testConnection, exportSnapshot,
  configFromEnv, normalize, driverConfig, describe, TENANT, HOLDER,
  _internal: { snapshot, diff, batches, setDriver: _setDriver, get persisted() { return persisted; } },
  get pool() { return pool; } };
