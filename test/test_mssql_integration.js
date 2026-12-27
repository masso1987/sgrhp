/**
 * Test d'intégration SQL Server — ne tourne QUE si un SQL Server de TEST est fourni :
 *
 *   docker run -d --name mboka-mssql-test -e ACCEPT_EULA=Y -e MSSQL_SA_PASSWORD='<mot de passe>' -e MSSQL_PID=Express \
 *     -p 127.0.0.1:14333:1433 mcr.microsoft.com/mssql/server:2022-latest
 *   MSSQL_TEST_CONNECTION='{"server":"127.0.0.1","port":14333,"database":"mboka_test","user":"sa","password":"<mot de passe>"}' \
 *     node test/test_mssql_integration.js
 *
 * Garde-fous : le nom de base doit contenir « test » et le serveur doit être local (127.0.0.1 / localhost),
 * sauf MSSQL_TEST_ALLOW_REMOTE=1. Chaque exécution crée une NOUVELLE base (nom suffixé) ; aucune base
 * n'est jamais supprimée.
 *
 * Étapes : aller-retour de toutes les collections avec l'adaptateur réel ; verrou entre deux postes ;
 * serveur en mode fichier (données de démonstration) → migration db.json → SQL Server (fichier source
 * inchangé) ; serveur sur SQL Server : paie (ouverture + calcul) + bulletin PDF ; redémarrage : la paie
 * est toujours là ; export SQL Server → JSON identique.
 */
"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");

if (!process.env.MSSQL_TEST_CONNECTION) { console.log("SKIP: MSSQL_TEST_CONNECTION non défini (aucun SQL Server de test)\n0 passed, 0 failed"); process.exit(0); }
const base = JSON.parse(process.env.MSSQL_TEST_CONNECTION);
if (!/test/i.test(base.database || "")) { console.error("REFUS : le nom de base doit contenir « test »"); process.exit(1); }
if (!/^(127\.0\.0\.1|localhost|\(local\)|\.)$/i.test(base.server) && process.env.MSSQL_TEST_ALLOW_REMOTE !== "1") { console.error("REFUS : serveur non local"); process.exit(1); }
const CFG = { ...base, database: `${base.database}_${Date.now().toString(36)}` };
const ROOT = path.join(__dirname, "..");
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "mboka-mssql-it-"));
const PORT = 4590 + Math.floor(Math.random() * 300);

let pass = 0, fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log("PASS:", name); } catch (e) { fail++; console.log("FAIL:", name, "-", e.stack.split("\n").slice(0, 3).join(" | ")); } };
const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
const fresh = (holder, host) => {
  process.env.MSSQL_HOLDER = holder; if (host) process.env.MSSQL_HOST_NAME = host; else delete process.env.MSSQL_HOST_NAME;
  delete require.cache[require.resolve("../db/mssql")]; delete require.cache[require.resolve("../db/migrate-mssql")];
  return require("../db/mssql");
};

function startServer(env, label) {
  const log = fs.openSync(path.join(WORK, `serveur-${label}.log`), "a");
  const p = spawn(process.execPath, ["src/server.js"], { cwd: ROOT, stdio: ["ignore", log, log],
    env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1", JWT_SECRET: "test-" + crypto.randomBytes(8).toString("hex"),
      SADM_INITIAL_PASSWORD: "Superadmin2026", RATE_LIMIT_PER_MIN: "0", LOGIN_LIMIT: "0", NODE_ENV: "test", DATABASE_URL: "", MSSQL_CONNECTION: "", ...env } });
  return new Promise((resolve, reject) => {
    let n = 0;
    const tick = async () => {
      try { const r = await fetch(`http://127.0.0.1:${PORT}/health`); if (r.ok) return resolve(p); } catch (e) {}
      if (p.exitCode !== null || ++n > 240) return reject(new Error("serveur non démarré, voir " + path.join(WORK, `serveur-${label}.log`)));
      setTimeout(tick, 250);
    };
    tick();
  });
}
const stopServer = (p) => new Promise((r) => { if (!p || p.exitCode !== null) return r(); p.once("exit", r); p.kill(); setTimeout(r, 8000); });
async function api(tok, method, url, body) {
  const r = await fetch(`http://127.0.0.1:${PORT}/api${url}`, { method, headers: { "content-type": "application/json", ...(tok ? { authorization: "Bearer " + tok } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const ct = r.headers.get("content-type") || "";
  return { status: r.status, ct, body: ct.includes("json") ? await r.json() : Buffer.from(await r.arrayBuffer()) };
}
const login = async () => { const r = await api(null, "POST", "/login", { email: "admin@cible-rh.ci", password: "demo123" }); assert.ok(r.body.token, "connexion admin : " + JSON.stringify(r.body).slice(0, 200)); return r.body.token; };

(async () => {
  console.log("Base de test :", CFG.database, "— dossier :", WORK);
  const ALL = [...new Set([...fs.readFileSync(path.join(ROOT, "src", "store.js"), "utf8").matchAll(/for \(const k of \[([^\]]+)\]\)/g)]
    .flatMap(m => m[1].match(/"([A-Za-z0-9_]+)"/g).map(s => s.slice(1, -1))))];

  /* 1. Adaptateur réel : aller-retour de toutes les collections (base séparée) */
  const RT = { ...CFG, database: CFG.database + "_rt" };
  await t(`aller-retour réel de ${ALL.length} collections (contenu, ordre, Unicode, gros documents)`, async () => {
    let ms = fresh("it-A");
    await ms.init({ config: RT });
    const src = { seq: 777, settings: { a: "é" }, platform: { b: [1] } };
    ALL.forEach((k, i) => { src[k] = [{ id: k + "_1", tenantId: "t1", txt: "Ça marche — ünïcødé 🙂", i }, { id: k + "_2", nested: { deep: [null, true, 1.5] } }]; });
    src.payslips.push({ id: "big", blob: "x".repeat(2 * 1024 * 1024) });
    src.referentials = [{ key: "k1" }, { key: "k1" }];
    await ms.save(src); await ms.close();
    ms = fresh("it-A");
    await ms.init({ config: RT });
    const back = {}; await ms.load(back);
    for (const k of Object.keys(src)) assert.deepStrictEqual(back[k], src[k], k);
    assert.ok((await ms.verifyPersistence(src)).ok);
    src.employees[0].txt = "modifié";
    assert.deepStrictEqual(await ms.save(src), { upserts: 1, deletes: 0 });
    await ms.close();
  });

  await t("verrou : un 2e poste est refusé tant que le 1er est actif", async () => {
    const a = fresh("it-A", "POSTE-A"); await a.init({ config: RT });
    const b = fresh("it-B", "POSTE-B");
    await assert.rejects(b.init({ config: RT }), /déjà utilisée par le poste « POSTE-A »/);
    await a.close();                                     // libère le verrou
    const c = fresh("it-B", "POSTE-B"); await c.init({ config: RT }); await c.close();
  });

  /* 2. Serveur en mode fichier → db.json de démonstration */
  const jsonDir = path.join(WORK, "json-data"), sqlDir = path.join(WORK, "sql-data");
  let srv = null;
  await t("serveur en mode fichier : données de démonstration créées", async () => {
    srv = await startServer({ DATA_DIR: jsonDir, UPLOADS_DIR: path.join(WORK, "uploads") }, "json");
    await login();
    await stopServer(srv); srv = null;
    assert.ok(fs.existsSync(path.join(jsonDir, "db.json")));
    // module paie activé pour la société de test (fichier de TEST)
    const f = path.join(jsonDir, "db.json"); const d = JSON.parse(fs.readFileSync(f, "utf8"));
    const tn = d.tenants.find(x => x.id === "t1"); tn.modules = [...new Set([...(tn.modules || []), "payroll"])];
    fs.writeFileSync(f, JSON.stringify(d, null, 1));
  });

  /* 3. Migration db.json → SQL Server */
  const jsonFile = path.join(jsonDir, "db.json");
  let before = null;
  await t("migration db.json → SQL Server vérifiée ; fichier source inchangé", async () => {
    before = sha(jsonFile);
    fresh("it-mig");
    const { jsonToMssql } = require("../db/migrate-mssql");
    const r = await jsonToMssql(CFG, jsonFile, () => {});
    assert.ok(r.rows > 50, "lignes écrites : " + r.rows);
    assert.strictEqual(sha(jsonFile), before, "db.json modifié !");
  });
  await t("migration refusée vers une base déjà remplie (rien n'est écrasé)", async () => {
    fresh("it-mig");
    const { jsonToMssql } = require("../db/migrate-mssql");
    await assert.rejects(jsonToMssql(CFG, jsonFile, () => {}), /contient déjà/);
  });

  /* 4. Serveur sur SQL Server : paie + PDF */
  let runId = null, slips = 0;
  await t("serveur sur SQL Server : paie calculée et bulletin PDF", async () => {
    srv = await startServer({ DATA_DIR: sqlDir, UPLOADS_DIR: path.join(WORK, "uploads"), MSSQL_CONNECTION: JSON.stringify(CFG), MSSQL_HOLDER: "it-srv" }, "sql1");
    const h = await (await fetch(`http://127.0.0.1:${PORT}/health`)).json();
    assert.strictEqual(h.storage, "mssql");
    assert.ok(!fs.existsSync(path.join(sqlDir, "db.json")), "aucun db.json écrit en mode SQL Server");
    const tok = await login();
    const st = (await api(tok, "GET", "/payroll/runs/open-state")).body;
    let run;
    if (!st.hasRuns || st.canOpen) {
      const period = st.nextPeriod || "2026-11";
      const c = await api(tok, "POST", "/payroll/runs", { period });
      assert.strictEqual(c.status, 201, JSON.stringify(c.body)); run = c.body;
    } else run = st.blockedBy;
    runId = run.id;
    const comp = await api(tok, "POST", `/payroll/runs/${runId}/compute`, {});
    assert.strictEqual(comp.status, 200, JSON.stringify(comp.body).slice(0, 300));
    assert.ok(comp.body.computed > 0, "bulletins calculés : " + comp.body.computed);
    const detail = (await api(tok, "GET", `/payroll/runs/${runId}`)).body;
    slips = detail.payslips.length;
    const pdf = await api(tok, "GET", `/payroll/payslips/${detail.payslips[0].id}/pdf`);
    assert.strictEqual(pdf.status, 200); assert.ok(pdf.ct.includes("pdf"));
    assert.strictEqual(pdf.body.slice(0, 5).toString(), "%PDF-");
    const all = await api(tok, "GET", `/payroll/runs/${runId}/payslips.pdf`);
    assert.strictEqual(all.body.slice(0, 5).toString(), "%PDF-");
    const per = (await api(tok, "GET", "/health/persistence")).body;   // force l'écriture + auto-contrôle
    assert.strictEqual(per.backend, "mssql"); assert.ok(per.ok, JSON.stringify(per.warnings));
    await stopServer(srv); srv = null;
  });

  await t("redémarrage : la paie et ses bulletins sont relus depuis SQL Server", async () => {
    srv = await startServer({ DATA_DIR: sqlDir, UPLOADS_DIR: path.join(WORK, "uploads"), MSSQL_CONNECTION: JSON.stringify(CFG), MSSQL_HOLDER: "it-srv" }, "sql2");
    const tok = await login();
    const detail = await api(tok, "GET", `/payroll/runs/${runId}`);
    assert.strictEqual(detail.status, 200);
    assert.strictEqual(detail.body.run.status, "CALCULATED");
    assert.strictEqual(detail.body.payslips.length, slips);
    await stopServer(srv); srv = null;
  });

  await t("export SQL Server → JSON identique au contenu de la base ; fichier source toujours inchangé", async () => {
    const ms = fresh("it-exp");
    const { mssqlToJson, compare } = require("../db/migrate-mssql");
    const out = path.join(WORK, "export.json");
    await mssqlToJson(CFG, out);
    const exp = JSON.parse(fs.readFileSync(out, "utf8"));
    const snap = await ms.exportSnapshot(CFG);
    assert.deepStrictEqual(compare(snap, exp), []);
    assert.ok(exp.payRuns.some(r => r.id === runId));
    await assert.rejects(mssqlToJson(CFG, out), /existe déjà/);
    assert.strictEqual(sha(jsonFile), before);
  });

  await t("restauration d'une sauvegarde (export) dans SQL Server : état exact de la sauvegarde", async () => {
    const ms = fresh("it-rest");
    const { restoreJsonToMssql, compare } = require("../db/migrate-mssql");
    const out = path.join(WORK, "export.json");                     // sauvegarde prise à l'étape précédente
    const ms2 = fresh("it-chg"); await ms2.init({ config: CFG });   // modification après la sauvegarde
    const cur = {}; await ms2.load(cur); cur.payRuns = []; cur.audit.push({ id: "apres-sauvegarde" }); await ms2.save(cur); await ms2.close();
    fresh("it-rest");
    await restoreJsonToMssql(CFG, out);
    const back = await ms.exportSnapshot(CFG);
    assert.deepStrictEqual(compare(JSON.parse(fs.readFileSync(out, "utf8")), back), []);
    assert.ok(back.payRuns.some(r => r.id === runId));
  });

  if (srv) await stopServer(srv);
  console.log(`\n${pass} passed, ${fail} failed  (bases créées : ${CFG.database}, ${RT.database} — non supprimées)`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
