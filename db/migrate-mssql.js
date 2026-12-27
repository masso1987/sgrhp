#!/usr/bin/env node
/**
 * Transfert des données entre le fichier JSON (db.json) et SQL Server.
 * Le fichier source n'est JAMAIS modifié ni supprimé.
 *
 *   Fichier → SQL Server (la base cible doit être vide pour ce tenant) :
 *     MSSQL_CONNECTION='{"server":"localhost","instance":"SQLEXPRESS","database":"MbokaMonRH","user":"mboka","password":"…"}' \
 *       node db/migrate-mssql.js [chemin/vers/db.json]
 *   SQL Server → fichier (export, le fichier de sortie ne doit pas exister) :
 *     MSSQL_CONNECTION='…' node db/migrate-mssql.js --export chemin/vers/export.json
 *
 * MSSQL_CONFIG_FILE=chemin.json peut remplacer MSSQL_CONNECTION.
 */
"use strict";
const fs = require("fs");
const path = require("path");
const ms = require("./mssql");

/** Compare deux états collection par collection (contenu ET ordre). Renvoie la liste des écarts. */
function compare(src, back) {
  const diffs = [];
  for (const k of Object.keys(src)) {
    if (typeof src[k] === "function" || src[k] === undefined) continue;
    // Une collection vide n'a aucune ligne en base : relue absente, elle équivaut à [].
    const bv = back[k] === undefined && Array.isArray(src[k]) ? [] : back[k];
    const a = JSON.stringify(src[k]), b = JSON.stringify(bv === undefined ? null : bv);
    if (a !== b) diffs.push(Array.isArray(src[k]) ? `${k} (${src[k].length} dans la source, ${(back[k] || []).length} relus)` : k);
  }
  return diffs;
}

/** db.json → SQL Server. Refuse une base qui contient déjà des données MBOKA (rien n'est écrasé). */
async function jsonToMssql(config, file, log = console.log) {
  if (!fs.existsSync(file)) throw new Error(`Fichier introuvable : ${file}`);
  const src = JSON.parse(fs.readFileSync(file, "utf8"));
  await ms.init({ config });
  try {
    const existing = await ms.countRows();
    if (existing > 0) throw new Error(`La base cible contient déjà ${existing} enregistrement(s) MBOKA : transfert refusé pour ne rien écraser. Utilisez une base vide.`);
    const counts = Object.entries(src).filter(([, v]) => Array.isArray(v) && v.length).map(([k, v]) => `${k}: ${v.length}`);
    log("Transfert — " + (counts.join(", ") || "(aucune donnée)"));
    const empty = {}; await ms.load(empty);          // état persisté de départ (vide)
    const r = await ms.save(src);
    const back = {}; await ms.load(back);
    const diffs = compare(src, back);
    if (diffs.length) throw new Error("Vérification échouée, collections différentes après relecture : " + diffs.join(", "));
    const chk = await ms.verifyPersistence(src);
    if (!chk.ok) throw new Error("Auto-contrôle échoué : " + chk.warnings.join("; "));
    log(`Terminé : ${r.upserts} lignes écrites, ${chk.checked} collections vérifiées (contenu et ordre identiques). Fichier source conservé : ${file}`);
    return { rows: r.upserts, collections: chk.checked };
  } finally { await ms.close(); }
}

/** SQL Server → fichier JSON (lecture seule côté SQL Server). */
async function mssqlToJson(config, out, { overwrite = false } = {}) {
  if (fs.existsSync(out) && !overwrite) throw new Error(`Le fichier ${out} existe déjà : choisissez un autre nom (rien n'est écrasé).`);
  const db = await ms.exportSnapshot(config);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const tmp = out + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
  fs.renameSync(tmp, out);
  return { collections: Object.keys(db).filter(k => Array.isArray(db[k])).length, file: out };
}

/** Restauration d'une sauvegarde dans SQL Server : REMPLACE le contenu (appelant : sauvegarde préalable obligatoire). */
async function restoreJsonToMssql(config, file) {
  const src = JSON.parse(fs.readFileSync(file, "utf8"));
  await ms.init({ config });
  try {
    const cur = {}; await ms.load(cur);              // remplit l'état persisté → le différentiel supprime ce qui n'est pas dans la sauvegarde
    await ms.save(src, { pruneAudit: true });   // restauration = état exact de la sauvegarde, comme en mode fichier
    const back = {}; await ms.load(back);
    const diffs = compare(src, back);
    if (diffs.length) throw new Error("Vérification de la restauration échouée : " + diffs.join(", "));
    return true;
  } finally { await ms.close(); }
}

module.exports = { jsonToMssql, mssqlToJson, restoreJsonToMssql, compare };

if (require.main === module) {
  (async () => {
    const config = ms.configFromEnv();
    if (!config) { console.error("MSSQL_CONNECTION (JSON) ou MSSQL_CONFIG_FILE est requis."); process.exit(1); }
    console.log("SQL Server :", ms.describe(config));
    const i = process.argv.indexOf("--export");
    if (i > 0) {
      const out = process.argv[i + 1];
      if (!out) { console.error("Usage : node db/migrate-mssql.js --export chemin/export.json"); process.exit(1); }
      const r = await mssqlToJson(config, path.resolve(out));
      console.log(`Export terminé : ${r.collections} collections → ${r.file}`);
      return;
    }
    const file = process.argv[2] || path.join(require("../src/paths").DATA_DIR, "db.json");
    await jsonToMssql(config, path.resolve(file));
  })().catch(e => { console.error("Échec :", e.message); process.exit(1); });
}
