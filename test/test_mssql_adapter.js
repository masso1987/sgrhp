/**
 * Adaptateur SQL Server (db/mssql.js) sans serveur : un faux pilote « mssql » émule la table
 * dbo.mboka_store, le MERGE/DELETE via OPENJSON et le verrou d'écriture, pour vérifier :
 *  - aller-retour de toutes les collections de src/store.js (contenu + ordre + doublons + _meta),
 *  - écriture différentielle (seules les lignes modifiées partent),
 *  - suppressions, journal d'audit jamais purgé,
 *  - verrou : un 2e poste est refusé, une écriture sans verrou est refusée,
 *  - échec en cours de transaction : rollback et nouvel essai complet au save suivant,
 *  - configuration (validation, auth Windows NTLM, instance nommée).
 */
"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");

let pass = 0, fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log("PASS:", name); } catch (e) { fail++; console.log("FAIL:", name, "-", e.message); } };

/* ---------------- Faux serveur ---------------- */
const server = { rows: new Map(), lease: null, failNextMerge: false, queries: [] };
const key = (tn, c, i) => tn + "\0" + c + "\0" + i;
function exec(text, params, txBuf) {
  const q = String(text).replace(/\s+/g, " ").trim();
  server.queries.push(q);
  const rows = txBuf ? txBuf.rows : server.rows;
  const P = params;
  if (/^IF OBJECT_ID|^IF NOT EXISTS/.test(q) && !/SELECT \(SELECT COUNT/.test(q)) return { recordset: [], rowsAffected: [0] };
  if (/^SELECT DB_ID/.test(q)) return { recordset: [{ id: 5 }] };
  if (/ProductMajorVersion.*compatibility_level/.test(q)) return { recordset: [{ major: 16, compat: 160 }] };
  if (/^SELECT holder, host/.test(q)) {
    const l = server.lease; return { recordset: l ? [{ holder: l.holder, host: l.host, age: Math.round((Date.now() - l.at) / 1000) }] : [] };
  }
  if (/^INSERT INTO dbo.mboka_lease|^UPDATE dbo.mboka_lease SET holder/.test(q)) { server.lease = { holder: P.h, host: P.host, at: Date.now() }; return { rowsAffected: [1] }; }
  if (/^UPDATE dbo.mboka_lease SET heartbeat/.test(q)) {
    if (server.lease && server.lease.holder === P.h) { server.lease.at = Date.now(); return { rowsAffected: [1] }; }
    return { rowsAffected: [0] };
  }
  if (/^DELETE FROM dbo.mboka_lease/.test(q)) { if (server.lease && server.lease.holder === P.h) server.lease = null; return { rowsAffected: [1] }; }
  if (/^SELECT collection, id, pos, doc/.test(q)) {
    const out = [...rows.entries()].filter(([k]) => k.startsWith(P.t + "\0")).map(([k, v]) => { const [, c, i] = k.split("\0"); return { collection: c, id: i, pos: v.pos, doc: v.doc }; })
      .sort((a, b) => a.collection < b.collection ? -1 : a.collection > b.collection ? 1 : a.pos - b.pos);
    return { recordset: out };
  }
  if (/^MERGE dbo.mboka_store/.test(q)) {
    if (server.failNextMerge) { server.failNextMerge = false; throw new Error("panne simulée"); }
    for (const r of JSON.parse(P.rows)) {
      assert.strictEqual(typeof r.d, "string"); JSON.parse(r.d);
      assert.ok(r.i.length <= 200, "id trop long");
      rows.set(key(P.t, r.c, r.i), { pos: r.p, doc: r.d });
    }
    return { rowsAffected: [1] };
  }
  if (/^DELETE t FROM dbo.mboka_store/.test(q)) { for (const r of JSON.parse(P.rows)) rows.delete(key(P.t, r.c, r.i)); return { rowsAffected: [1] }; }
  if (/^SELECT collection, COUNT\(\*\) AS n FROM/.test(q)) {
    const n = {}; for (const k of rows.keys()) { const [tn, c] = k.split("\0"); if (tn === P.t) n[c] = (n[c] || 0) + 1; }
    return { recordset: Object.entries(n).map(([collection, n]) => ({ collection, n })) };
  }
  if (/^SELECT COUNT\(\*\) AS n FROM dbo.mboka_store/.test(q)) {
    let n = 0; for (const k of rows.keys()) { const [tn, c] = k.split("\0"); if (tn === P.t && c !== "_meta") n++; }
    return { recordset: [{ n }] };
  }
  if (/^SELECT 1/.test(q)) return { recordset: [{ x: 1 }] };
  throw new Error("requête non émulée : " + q.slice(0, 80));
}
class Request {
  constructor(owner) { this.owner = owner; this.params = {}; }
  input(n, a, b) { this.params[n] = b === undefined ? a : b; return this; }
  async query(text) { return exec(text, this.params, this.owner && this.owner.buf); }
  async batch(text) { return exec(text, this.params, this.owner && this.owner.buf); }
}
class Transaction {
  constructor(pool) { this.pool = pool; this.buf = null; }
  async begin() { this.buf = { rows: new Map(server.rows) }; }
  async commit() { server.rows = this.buf.rows; this.buf = null; }
  async rollback() { this.buf = null; }
}
const lastConfigs = [];
class ConnectionPool {
  constructor(cfg) { this.cfg = cfg; lastConfigs.push(cfg); }
  async connect() { return this; } on() { return this; } request() { return new Request(null); } async close() {}
}
const fake = { ConnectionPool, Request, Transaction, NVarChar: (n) => ({ type: "nvarchar", n }), MAX: -1 };

/* ---------------- Toutes les collections connues de src/store.js ---------------- */
const storeSrc = fs.readFileSync(path.join(__dirname, "..", "src", "store.js"), "utf8");
const ALL = [...new Set([...storeSrc.matchAll(/for \(const k of \[([^\]]+)\]\)/g)].flatMap(m => m[1].match(/"([A-Za-z0-9_]+)"/g).map(s => s.slice(1, -1))))];

function fixture() {
  const db = { seq: 4242, settings: { company: "Société Générale d'Électricité", theme: { primary: "#065f46" } }, platform: { name: "MBOKA", flags: [1, 2] } };
  ALL.forEach((k, i) => { db[k] = [{ id: `${k}_1`, tenantId: "t1", label: `Élément ${k} — ç àé 🙂`, n: i, nested: { a: [1, { b: null }] } }, { id: `${k}_2`, tenantId: "t1", n: i + 0.5 }]; });
  db.referentials = [{ key: "civilite", values: ["M.", "Mme"] }, { key: "pays", values: [] }];   // clé « key » au lieu de « id »
  db.payrollConfig = [{ code: "CM", tenantId: "t1", rates: { cnps: 0.042 } }];                 // clé « code »
  db.salaryGrid = [{ category: "I", echelons: [1, 2] }];                                       // clé « category »
  db.payslips = [{ id: "dup" , v: 1 }, { id: "dup", v: 2 }, { noId: true }, "chaine", 12, null];  // doublons, sans id, scalaires
  db.files = [{ id: "x".repeat(500), big: "y".repeat(3000) }];                                 // id trop long → haché
  db.newModuleNotInList = [{ id: "nm1" }];                                                     // collection inconnue : persistée quand même
  db.audit = [{ id: "a1", action: "CREATED" }, { id: "a2", action: "UPDATED" }];
  return db;
}
const freshAdapter = () => { delete require.cache[require.resolve("../db/mssql")]; const m = require("../db/mssql"); m._internal.setDriver(fake); return m; };
const CFG = { server: "localhost", instance: "SQLEXPRESS", database: "MbokaTest", auth: "sql", user: "mboka", password: "secret" };

(async () => {
  process.env.MSSQL_HOLDER = "posteA"; process.env.DB_CONNECT_RETRIES = "1";
  let ms = freshAdapter();

  await t("collections lues depuis src/store.js (> 100)", () => assert.ok(ALL.length > 100, ALL.length));

  await t("init crée le schéma et prend le verrou", async () => {
    await ms.init({ config: CFG });
    assert.ok(server.queries.some(q => q.includes("CREATE TABLE dbo.mboka_store")));
    assert.strictEqual(server.lease.holder, "posteA");
  });

  const src = fixture();
  await t("aller-retour complet : toutes les collections, ordre, doublons, _meta", async () => {
    await ms.save(src);
    const back = {}; await ms.load(back);
    for (const k of Object.keys(src)) assert.deepStrictEqual(back[k], src[k], "collection " + k);
    assert.strictEqual(back.seq, 4242);
    const chk = await ms.verifyPersistence(src);
    assert.ok(chk.ok, chk.warnings.join("; "));
  });

  await t("le module de migration confirme l'égalité (compare)", () => {
    const { compare } = require("../db/migrate-mssql");
    const back = JSON.parse(JSON.stringify(src));
    assert.deepStrictEqual(compare(src, back), []);
    back.employees.reverse(); assert.deepStrictEqual(compare(src, back).length, 1);
  });

  await t("écriture différentielle : une modification = une ligne", async () => {
    server.queries = [];
    src.employees[0].label = "modifié";
    const r = await ms.save(src);
    assert.deepStrictEqual(r, { upserts: 1, deletes: 0 });
    const r2 = await ms.save(src);
    assert.deepStrictEqual(r2, { upserts: 0, deletes: 0 });
  });

  await t("suppression en mémoire → supprimée en base ; audit jamais purgé", async () => {
    src.employees.splice(1, 1); src.audit.splice(0, 1);
    const r = await ms.save(src);
    assert.strictEqual(r.deletes, 1);
    const back = {}; await ms.load(back);
    assert.strictEqual(back.employees.length, 1);
    assert.strictEqual(back.audit.length, 2, "audit conservé");
    assert.ok((await ms.verifyPersistence(src)).ok);
  });

  await t("restauration (pruneAudit) : état exact", async () => {
    const r = await ms.save(src, { pruneAudit: true });
    assert.strictEqual(r.deletes, 1);
    const back = {}; await ms.load(back);
    assert.deepStrictEqual(back.audit, src.audit);
  });

  await t("panne au milieu d'une écriture : rollback puis nouvel essai complet", async () => {
    src.okrs.push({ id: "okr_new" }); src.employees[0].label = "v3";
    server.failNextMerge = true;
    await assert.rejects(ms.save(src), /panne simulée/);
    const mid = {}; await ms.load(mid);
    assert.ok(!mid.okrs.some(o => o.id === "okr_new"), "rien n'a été écrit");
    // load() a resynchronisé le cache : on remet l'état mémoire et on réessaie
    const r = await ms.save(src);
    assert.strictEqual(r.upserts, 2);
    const back = {}; await ms.load(back);
    assert.deepStrictEqual(back.okrs, src.okrs);
  });

  await t("insertion en tête de liste : ordre conservé", async () => {
    src.decisions.unshift({ id: "first" });
    await ms.save(src);
    const back = {}; await ms.load(back);
    assert.deepStrictEqual(back.decisions.map(d => d.id), src.decisions.map(d => d.id));
  });

  await t("écritures concurrentes sérialisées", async () => {
    src.users.push({ id: "u_c1" }); const p1 = ms.save(src);
    src.users.push({ id: "u_c2" }); const p2 = ms.save(src);
    await Promise.all([p1, p2]);
    const back = {}; await ms.load(back);
    assert.deepStrictEqual(back.users, src.users);
  });

  await t("un 2e poste est refusé tant que le verrou est actif", async () => {
    process.env.MSSQL_HOLDER = "posteB";
    const other = freshAdapter();
    // autre hôte : on simule en changeant le nom d'hôte enregistré du détenteur
    server.lease.host = "AUTRE-PC";
    await assert.rejects(other.init({ config: CFG }), /déjà utilisée par le poste « AUTRE-PC »/);
    process.env.MSSQL_HOLDER = "posteA";
  });

  await t("verrou perdu → écriture refusée (pas d'écrasement)", async () => {
    server.lease = { holder: "intrus", host: "AUTRE-PC", at: Date.now() };
    src.users.push({ id: "u_x" });
    await assert.rejects(ms.save(src), /Verrou SQL Server perdu/);
    const back = {}; await ms.load(back);
    assert.ok(!back.users.some(u => u.id === "u_x"));
    server.lease = { holder: "posteA", host: require("os").hostname(), at: Date.now() };
  });

  await t("verrou expiré : un autre poste peut reprendre la base", async () => {
    server.lease = { holder: "ancien", host: "AUTRE-PC", at: Date.now() - 10 * 60e3 };
    process.env.MSSQL_HOLDER = "posteC";
    const other = freshAdapter();
    await other.init({ config: CFG });
    assert.strictEqual(server.lease.holder, "posteC");
    await other.close();
    assert.strictEqual(server.lease, null, "verrou libéré à la fermeture");
    process.env.MSSQL_HOLDER = "posteA";
  });

  await t("lots : les grosses écritures sont découpées", () => {
    const { batches } = ms._internal;
    const rows = Array.from({ length: 2500 }, (_, i) => ({ collection: "c", id: String(i), pos: i, doc: "{}" }));
    assert.strictEqual(batches(rows).length, 3);
    const big = Array.from({ length: 3 }, (_, i) => ({ collection: "c", id: String(i), pos: i, doc: "x".repeat(3 * 1024 * 1024) }));
    assert.strictEqual(batches(big).length, 3);
  });

  await t("configuration : validation et options du pilote", () => {
    assert.throws(() => ms.normalize({ database: "x", user: "u" }), /serveur manquant/);
    assert.throws(() => ms.normalize({ server: "s", database: "x; DROP DATABASE y", user: "u" }), /nom de base invalide/);
    assert.throws(() => ms.normalize({ server: "s", database: "x" }), /identifiant manquant/);
    const n = ms.normalize({ server: "PC1", instance: "SQLEXPRESS", database: "Mboka", auth: "windows", domain: "BUREAU", user: "compta", password: "p" });
    const d = ms.driverConfig(n);
    assert.strictEqual(d.options.instanceName, "SQLEXPRESS");
    assert.strictEqual(d.domain, "BUREAU", "NTLM");
    assert.strictEqual(d.options.encrypt, true); assert.strictEqual(d.options.trustServerCertificate, true);
    const p = ms.driverConfig(ms.normalize({ server: "10.0.0.5", port: 1444, database: "M", user: "sa", encrypt: false, trustServerCertificate: false }));
    assert.strictEqual(p.port, 1444); assert.strictEqual(p.domain, undefined); assert.strictEqual(p.options.encrypt, false);
    assert.ok(!/secret/.test(ms.describe(CFG)), "le mot de passe n'apparaît pas dans la description");
  });

  await t("configFromEnv : MSSQL_CONNECTION et MSSQL_CONFIG_FILE", () => {
    assert.strictEqual(ms.configFromEnv({}), null);
    assert.strictEqual(ms.configFromEnv({ MSSQL_CONNECTION: JSON.stringify(CFG) }).database, "MbokaTest");
    const f = path.join(require("os").tmpdir(), "mboka-mssql-test.json"); fs.writeFileSync(f, JSON.stringify(CFG));
    assert.strictEqual(ms.configFromEnv({ MSSQL_CONFIG_FILE: f }).server, "localhost"); fs.unlinkSync(f);
    assert.throws(() => ms.configFromEnv({ MSSQL_CONNECTION: "{pas du json" }), /illisible/);
  });

  await t("store.js choisit SQL Server quand MSSQL_CONNECTION est défini", () => {
    const { execFileSync } = require("child_process");
    const out = execFileSync(process.execPath, ["-e", "const s=require('./src/store');console.log(s.BACKEND, s.USE_PG, s.USE_MSSQL)"],
      { cwd: path.join(__dirname, ".."), env: { ...process.env, MSSQL_CONNECTION: JSON.stringify(CFG), DATABASE_URL: "postgres://x", DATA_DIR: path.join(require("os").tmpdir(), "mboka-store-sel") } }).toString().trim();
    assert.strictEqual(out, "mssql false true");
  });

  await ms.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
