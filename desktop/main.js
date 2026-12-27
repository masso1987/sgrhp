"use strict";
/*
 * MBOKA Mon RH — version Windows (processus principal Electron).
 * Lance le serveur habituel (src/server.js) dans un processus séparé, sur 127.0.0.1 uniquement,
 * avec les données dans C:\ProgramData\MBOKA Mon RH (jamais dans le dossier d'installation),
 * puis l'affiche dans sa propre fenêtre. Sauvegardes automatiques quotidiennes + restauration,
 * mises à jour signées depuis portal.mboketech.com.
 */
const { app, BrowserWindow, Menu, dialog, shell, utilityProcess, ipcMain, safeStorage } = require("electron");
const fs = require("fs");
const net = require("net");
const path = require("path");
const crypto = require("crypto");

const APP_NAME = "MBOKA Mon RH";
const PREFERRED_PORT = 47820;
const ROOT = path.join(process.env.PROGRAMDATA || app.getPath("userData"), APP_NAME);
const DIRS = { data: path.join(ROOT, "data"), uploads: path.join(ROOT, "uploads"), backups: path.join(ROOT, "sauvegardes"), logs: path.join(ROOT, "journaux") };
const KEEP_BACKUPS = 14;
const APP_DIR = app.getAppPath();          // …\resources\app.asar une fois installé

let win = null, server = null, port = 0, quitting = false, restarting = false, starting = false;
let buildCfg = {}; try { buildCfg = JSON.parse(fs.readFileSync(path.join(APP_DIR, "src", "desktop", "build-config.json"), "utf8")); } catch (e) {}

if (!app.requestSingleInstanceLock()) { app.quit(); }
app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

/* ---------------- Base de données : fichier local ou SQL Server ----------------
 * stockage.json (dans le dossier des données, jamais dans le dépôt) : { mode: "file" | "mssql", mssql: {…sans mot de passe},
 * password: mot de passe chiffré par Windows (safeStorage = DPAPI, lié au compte Windows qui l'a enregistré) }. */
const STORAGE_FILE = path.join(ROOT, "stockage.json");
const MSSQL_FIELDS = ["server", "instance", "port", "database", "auth", "domain", "user", "encrypt", "trustServerCertificate"];
function readStorage() { try { const s = JSON.parse(fs.readFileSync(STORAGE_FILE, "utf8")); return s && s.mode === "mssql" ? s : { mode: "file" }; } catch (e) { return { mode: "file" }; } }
function writeStorage(s) { const tmp = STORAGE_FILE + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(s, null, 1)); fs.renameSync(tmp, STORAGE_FILE); }
const pick = (o) => { const r = {}; for (const k of MSSQL_FIELDS) if (o && o[k] !== undefined && o[k] !== "") r[k] = o[k]; if (r.port) r.port = Number(r.port); return r; };
function decrypt(b64) {
  if (!b64) return "";
  try { return safeStorage.decryptString(Buffer.from(b64, "base64")); }
  catch (e) { throw new Error("Mot de passe SQL Server illisible sur ce compte Windows (il a été enregistré par un autre utilisateur). Saisissez-le à nouveau : Fichier › Base de données…"); }
}
function encrypt(pw) {
  if (!pw) return "";
  if (!safeStorage.isEncryptionAvailable()) throw new Error("Chiffrement Windows indisponible : le mot de passe ne peut pas être enregistré en sécurité.");
  return safeStorage.encryptString(pw).toString("base64");
}
/** Configuration SQL Server complète (mot de passe déchiffré) ou null en mode fichier. */
function mssqlConfig(s = readStorage()) { return s.mode === "mssql" ? { ...pick(s.mssql), password: decrypt(s.password) } : null; }
const dbMod = (n) => require(path.join(APP_DIR, "db", n));
const storageLabel = (s = readStorage()) => s.mode === "mssql" ? "SQL Server — " + dbMod("mssql").describe(pick(s.mssql)) : "Fichier local";

function ensureDirs() { for (const d of Object.values(DIRS)) fs.mkdirSync(d, { recursive: true }); }
function log(msg) { try { fs.appendFileSync(path.join(DIRS.logs, "application.log"), new Date().toISOString() + " " + msg + "\n"); } catch (e) {} }

/** Secrets propres à ce poste (jeton de session), créés au premier lancement. */
function secrets() {
  const f = path.join(ROOT, "poste.json");
  let s = {}; try { s = JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) {}
  if (!s.jwtSecret) { s.jwtSecret = crypto.randomBytes(48).toString("hex"); fs.writeFileSync(f, JSON.stringify(s, null, 1)); }
  return s;
}

function freePort(p) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => { const s2 = net.createServer(); s2.listen(0, "127.0.0.1", () => { const q = s2.address().port; s2.close(() => resolve(q)); }); });
    srv.listen(p, "127.0.0.1", () => srv.close(() => resolve(p)));
  });
}

async function startServer() {
  starting = true;
  try { await launchServer(); } finally { starting = false; }
}
async function launchServer() {
  port = await freePort(PREFERRED_PORT);
  const out = fs.createWriteStream(path.join(DIRS.logs, "serveur.log"), { flags: "a" });
  server = utilityProcess.fork(path.join(APP_DIR, "src", "server.js"), [], {
    serviceName: "MBOKA Mon RH — serveur", stdio: "pipe",
    env: { ...process.env, MBOKA_DESKTOP: "1", MBOKA_ROOT_DIR: ROOT, DATA_DIR: DIRS.data, UPLOADS_DIR: DIRS.uploads, PORT: String(port), HOST: "127.0.0.1",
      NODE_ENV: "production", JWT_SECRET: secrets().jwtSecret, TRUST_PROXY: "1", MBOKA_VERSION: app.getVersion(),
      DATABASE_URL: "", MSSQL_CONFIG_FILE: "", DB_CONNECT_RETRIES: "3", MSSQL_CONNECTION: (() => { const c = mssqlConfig(); return c ? JSON.stringify(c) : ""; })() },
  });
  server.stdout && server.stdout.pipe(out); server.stderr && server.stderr.pipe(out);
  server.on("exit", (code) => {
    log("serveur arrêté, code " + code);
    server = null;
    if (!quitting && !restarting && !starting) {
      dialog.showErrorBox(APP_NAME, "Le serveur de l'application s'est arrêté (code " + code + ").\nConsultez le journal : " + path.join(DIRS.logs, "serveur.log"));
      app.quit();
    }
  });
  // Attente de disponibilité (le chargement initial des données peut prendre quelques secondes).
  for (let i = 0; i < 240; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/api/desktop/state`); if (r.ok) return; } catch (e) {}
    if (!server) throw new Error("Le serveur n'a pas démarré. Journal : " + path.join(DIRS.logs, "serveur.log"));
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error("Le serveur ne répond pas (délai dépassé).");
}

function stopServer() {
  return new Promise((resolve) => {
    if (!server) return resolve();
    // Arrêt propre : le serveur termine ses écritures (SQL Server) et libère le verrou, sinon arrêt forcé.
    const s = server; s.once("exit", () => resolve());
    try { s.postMessage({ type: "shutdown" }); } catch (e) {}
    setTimeout(() => { try { s.kill(); } catch (e) {} }, 6000);
    setTimeout(resolve, 9000);
  });
}

/* ---------------- Intégrité ----------------
 * Electron vérifie l'empreinte de chaque bloc de app.asar lu par CE processus (fusible
 * EnableEmbeddedAsarIntegrityValidation), mais pas les lectures du processus serveur. On relit donc
 * ici, avant de lancer le serveur, tous les fichiers de l'archive (code, interface, clé publique,
 * modules) : un seul octet modifié et Electron arrête le programme (« ASAR Integrity Violation »). */
function verifyIntegrity() {
  if (!app.isPackaged) return;
  const t0 = Date.now(); let n = 0;
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p); else { fs.readFileSync(p); n++; } } };
  walk(APP_DIR);
  log(`intégrité : ${n} fichiers vérifiés en ${Date.now() - t0} ms`);
}

/* ---------------- Sauvegardes ---------------- */
const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
function listBackups() {
  try { return fs.readdirSync(DIRS.backups, { withFileTypes: true }).filter(d => d.isDirectory() && fs.existsSync(path.join(DIRS.backups, d.name, "data", "db.json")))
    .map(d => d.name).sort().reverse(); } catch (e) { return []; }
}
/* En mode SQL Server, la sauvegarde contient un export complet de la base (data\db.json, même format qu'en mode
 * fichier) : elle se restaure dans SQL Server ou dans un fichier local. Les sauvegardes SQL Server natives (.bak)
 * restent conseillées en plus : voir desktop/README.md. */
async function backupNow(label) {
  const dest = path.join(DIRS.backups, stamp() + (label ? "_" + label : ""));
  fs.mkdirSync(dest, { recursive: true });
  const st = readStorage();
  if (st.mode === "mssql") {
    await dbMod("migrate-mssql").mssqlToJson(mssqlConfig(st), path.join(dest, "data", "db.json"));
    // Clé qui chiffre les secrets enregistrés (SMTP, destinations de sauvegarde…) : elle reste sur le poste, pas dans SQL Server.
    const key = path.join(DIRS.data, ".masterkey"); if (fs.existsSync(key)) fs.copyFileSync(key, path.join(dest, "data", ".masterkey"));
  }
  else fs.cpSync(DIRS.data, path.join(dest, "data"), { recursive: true });
  fs.cpSync(DIRS.uploads, path.join(dest, "uploads"), { recursive: true });
  fs.writeFileSync(path.join(dest, "sauvegarde.json"), JSON.stringify({ app: APP_NAME, version: app.getVersion(), at: new Date().toISOString(), storage: st.mode }, null, 1));
  // On ne garde que les plus récentes sauvegardes automatiques ; les manuelles et « avant-restauration » restent.
  const autos = listBackups().filter(n => !n.includes("_"));
  for (const old of autos.slice(KEEP_BACKUPS)) fs.rmSync(path.join(DIRS.backups, old), { recursive: true, force: true });
  log("sauvegarde " + dest);
  return dest;
}
async function autoBackup() {
  try {
    const last = listBackups().filter(n => !n.includes("_"))[0];
    const lastAt = last ? fs.statSync(path.join(DIRS.backups, last)).mtimeMs : 0;
    if (Date.now() - lastAt > 20 * 3600e3 && (readStorage().mode === "mssql" || fs.existsSync(path.join(DIRS.data, "db.json")))) await backupNow();
  } catch (e) { log("sauvegarde automatique échouée : " + e.message); }
}
async function restoreBackup() {
  const r = await dialog.showOpenDialog(win, { title: "Restaurer une sauvegarde", defaultPath: DIRS.backups, properties: ["openDirectory"] });
  if (r.canceled || !r.filePaths[0]) return;
  const src = r.filePaths[0];
  if (!fs.existsSync(path.join(src, "data", "db.json"))) return dialog.showErrorBox(APP_NAME, "Ce dossier n'est pas une sauvegarde de MBOKA Mon RH (data\\db.json introuvable).");
  const ok = await dialog.showMessageBox(win, { type: "warning", buttons: ["Restaurer", "Annuler"], defaultId: 1, cancelId: 1, title: "Restaurer une sauvegarde",
    message: "Remplacer toutes les données actuelles par la sauvegarde « " + path.basename(src) + " » ?",
    detail: "Une copie des données actuelles est d'abord enregistrée (sauvegarde « avant-restauration »). L'application redémarre ensuite." +
      (readStorage().mode === "mssql" ? "\nBase utilisée : " + storageLabel() + " — son contenu sera remplacé par celui de la sauvegarde." : "") });
  if (ok.response !== 0) return;
  restarting = true;
  try {
    await stopServer();
    await backupNow("avant-restauration");
    const st = readStorage();
    if (st.mode === "mssql") {
      await dbMod("migrate-mssql").restoreJsonToMssql(mssqlConfig(st), path.join(src, "data", "db.json"));
      const key = path.join(src, "data", ".masterkey"); if (fs.existsSync(key)) fs.copyFileSync(key, path.join(DIRS.data, ".masterkey"));
      fs.rmSync(DIRS.uploads, { recursive: true, force: true }); fs.cpSync(path.join(src, "uploads"), DIRS.uploads, { recursive: true });
    } else
    for (const k of ["data", "uploads"]) { fs.rmSync(DIRS[k], { recursive: true, force: true }); fs.cpSync(path.join(src, k), DIRS[k], { recursive: true }); }
    log("restauration depuis " + src);
    await startServer();
    win.loadURL(`http://127.0.0.1:${port}/`);
    dialog.showMessageBox(win, { type: "info", message: "Sauvegarde restaurée." });
  } catch (e) {
    dialog.showErrorBox(APP_NAME, "Restauration impossible : " + e.message);
    if (!server) try { await startServer(); win && win.loadURL(`http://127.0.0.1:${port}/`); } catch (x) { log("redémarrage après échec : " + x.message); }
  }
  finally { restarting = false; }
}

/* ---------------- Mises à jour ---------------- */
let updater = null;
function setupUpdates() {
  if (!app.isPackaged) return;
  try {
    ({ autoUpdater: updater } = require("electron-updater"));
    updater.autoDownload = true; updater.autoInstallOnAppQuit = true;
    updater.on("update-downloaded", (i) => {
      dialog.showMessageBox(win, { type: "info", buttons: ["Redémarrer maintenant", "Plus tard"], defaultId: 0, cancelId: 1,
        message: "La version " + i.version + " de MBOKA Mon RH est prête.", detail: "Une sauvegarde est faite avant l'installation." })
        .then(async (r) => { if (r.response === 0) { try { await backupNow("avant-mise-a-jour"); } catch (e) { log("sauvegarde avant mise à jour : " + e.message); } quitting = true; updater.quitAndInstall(); } });
    });
    updater.on("error", (e) => log("mise à jour : " + (e && e.message)));
    const check = () => updater.checkForUpdates().catch(e => log("mise à jour : " + e.message));
    setTimeout(check, 30000); setInterval(check, 12 * 3600e3);
  } catch (e) { log("module de mise à jour indisponible : " + e.message); }
}
async function checkUpdatesManually() {
  if (!updater) return dialog.showMessageBox(win, { message: "Mises à jour indisponibles dans cette version." });
  try { const r = await updater.checkForUpdates();
    const v = r && r.updateInfo && r.updateInfo.version;
    dialog.showMessageBox(win, { message: v && v !== app.getVersion() ? "Version " + v + " en cours de téléchargement." : "MBOKA Mon RH est à jour (version " + app.getVersion() + ")." }); }
  catch (e) { dialog.showErrorBox(APP_NAME, "Vérification impossible : " + e.message); }
}

/* ---------------- Écran « Base de données » (src/desktop/ui/stockage.html, via preload.js) ----------------
 * Le mot de passe ne passe jamais par le serveur HTTP : la page parle au lanceur par IPC, le lanceur le
 * chiffre (safeStorage) et le transmet au serveur au démarrage. Après la première configuration, seul un
 * administrateur connecté peut changer de base (contrôle de sa session auprès du serveur). */
let recovery = false;      // SQL Server injoignable au démarrage : écran ouvert sans serveur
function trustedSender(e) {
  const u = (e.senderFrame && e.senderFrame.url) || "";
  if (port && u.startsWith(`http://127.0.0.1:${port}/desktop/stockage.html`)) return true;
  return recovery && u.startsWith("file:") && /stockage\.html(\?|$)/.test(u);
}
async function authorize(e, token) {
  if (!trustedSender(e)) throw new Error("Origine non autorisée");
  if (recovery) return;
  const r = await fetch(`http://127.0.0.1:${port}/api/desktop/storage-auth`, { headers: token ? { authorization: "Bearer " + token } : {} });
  if (!r.ok) { let j = {}; try { j = await r.json(); } catch (x) {} throw new Error(j.error || "Réservé à l'administrateur"); }
}
function localInfo() {
  try { const d = JSON.parse(fs.readFileSync(path.join(DIRS.data, "db.json"), "utf8"));
    const n = (d.employees || []).length + (d.users || []).length + (d.tenants || []).length;
    return n ? { employees: (d.employees || []).length, users: (d.users || []).length } : null; } catch (e) { return null; }
}
/** Paramètres saisis + mot de passe : un mot de passe vide garde celui enregistré (même serveur, même compte). */
function fullConfig(input) {
  const st = readStorage(), c = pick(input);
  let pw = input.password || "";
  if (!pw && st.mode === "mssql" && st.password && st.mssql && st.mssql.server === c.server && st.mssql.user === c.user) pw = decrypt(st.password);
  return dbMod("mssql").normalize({ ...c, password: pw });
}
async function confirm(message, detail) {
  const r = await dialog.showMessageBox(win, { type: "warning", buttons: ["Continuer", "Annuler"], defaultId: 0, cancelId: 1, title: "Base de données", message, detail });
  return r.response === 0;
}
async function applyStorage(input) {
  const prev = readStorage();
  const dbFile = path.join(DIRS.data, "db.json");
  let next, work;
  if (input.mode === "mssql") {
    const c = fullConfig({ ...(input.mssql || {}), password: input.password });
    const t = await dbMod("mssql").testConnection(c);
    if (!t.supported) throw new Error(`SQL Server ${t.version} : version 2016 ou plus récente requise.`);
    if (t.usedBy) throw new Error(`Cette base est en cours d'utilisation par le poste « ${t.usedBy} ».`);
    const local = localInfo();
    const transfer = !!input.transfer && t.rows === 0 && !!local;
    const detail = t.rows > 0
      ? `La base contient déjà ${t.rows} enregistrement(s) MBOKA : ils seront utilisés. Les données du fichier local restent sur ce poste, sans être transférées.`
      : transfer ? `Les données de ce poste (${local.employees} employé(s), ${local.users} utilisateur(s)) seront copiées dans SQL Server puis vérifiées. Le fichier local est conservé tel quel.`
      : "La base est vide : l'application démarrera sans données (configuration de la société à refaire).";
    if (!(await confirm("Utiliser SQL Server : " + dbMod("mssql").describe(c) + " ?", detail + "\nUne sauvegarde est faite avant le changement. L'application redémarre."))) return { ok: false, canceled: true };
    next = { mode: "mssql", mssql: pick(c), password: encrypt(c.password), changedAt: new Date().toISOString() };
    work = async () => { if (transfer) await dbMod("migrate-mssql").jsonToMssql(c, dbFile, log); };
  } else {
    if (prev.mode !== "mssql") return { ok: true, unchanged: true };
    if (!(await confirm("Revenir au fichier local ?", "Les données de SQL Server sont copiées dans le fichier local de ce poste (l'ancien fichier est d'abord sauvegardé). La base SQL Server n'est pas modifiée. L'application redémarre."))) return { ok: false, canceled: true };
    next = { mode: "file", changedAt: new Date().toISOString() };
    work = async () => {
      if (fs.existsSync(dbFile)) { const keep = path.join(DIRS.backups, stamp() + "_ancien-fichier-local"); fs.mkdirSync(keep, { recursive: true }); fs.cpSync(DIRS.data, path.join(keep, "data"), { recursive: true }); }
      await dbMod("migrate-mssql").mssqlToJson(mssqlConfig(prev), dbFile, { overwrite: true });
    };
  }
  restarting = true;
  try {
    if (server) await stopServer();
    if (!recovery) await backupNow("avant-changement-de-base");
    await work();
    writeStorage(next);
    log("base de données : " + storageLabel(next));
  } catch (e) {
    log("changement de base échoué : " + e.message);
    if (!recovery) { try { await startServer(); win && win.loadURL(`http://127.0.0.1:${port}/`); } catch (x) { log("redémarrage : " + x.message); } }
    restarting = false;
    throw e;
  }
  restarting = false;
  setTimeout(() => restartApp().catch(e => { dialog.showErrorBox(APP_NAME, "Redémarrage impossible : " + e.message); }), 200);
  return { ok: true };
}
async function restartApp() {
  const wasRecovery = recovery; recovery = false;
  await startServer();
  if (wasRecovery) { const old = win; createWindow(); if (old) old.destroy(); }
  else if (win) win.loadURL(`http://127.0.0.1:${port}/`);
}
function setupStorageIpc() {
  const wrap = (fn) => async (e, ...a) => { try { return await fn(e, ...a); } catch (x) { return { ok: false, error: x.message }; } };
  ipcMain.handle("storage:get", wrap(async (e, token) => { await authorize(e, token); const s = readStorage();
    return { ok: true, mode: s.mode, mssql: pick(s.mssql), hasPassword: !!s.password, encryption: safeStorage.isEncryptionAvailable(), local: localInfo(), recovery, label: storageLabel(s) }; }));
  ipcMain.handle("storage:test", wrap(async (e, token, input) => { await authorize(e, token);
    return { ...(await dbMod("mssql").testConnection(fullConfig(input || {}))), local: localInfo() }; }));
  ipcMain.handle("storage:apply", wrap(async (e, token, input) => { await authorize(e, token); return applyStorage(input || {}); }));
}
function openRecovery() {
  recovery = true;
  win = new BrowserWindow({ width: 760, height: 820, title: APP_NAME + " — Base de données", backgroundColor: "#f5f8f7", icon: path.join(APP_DIR, "desktop-icon.png"),
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, devTools: !app.isPackaged, preload: path.join(APP_DIR, "preload.js") } });
  Menu.setApplicationMenu(null);
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.on("closed", () => { if (recovery) app.quit(); });
  win.loadFile(path.join(APP_DIR, "src", "desktop", "ui", "stockage.html"), { query: { recovery: "1" } });
}
/** Dernière cause d'échec écrite par le serveur dans son journal. */
function serverFailReason() {
  try { const t = fs.readFileSync(path.join(DIRS.logs, "serveur.log"), "utf8").slice(-6000); const m = t.match(/Reason :([^\n]*)\n(?![\s\S]*Reason :)/); return m ? m[1].trim() : ""; } catch (e) { return ""; }
}

/* ---------------- Fenêtre et menu ---------------- */
function menu() {
  const go = (p) => win && win.loadURL(`http://127.0.0.1:${port}${p}`);
  return Menu.buildFromTemplate([
    { label: "Fichier", submenu: [
      { label: "Sauvegarder maintenant", click: async () => { try { const d = await backupNow("manuelle"); dialog.showMessageBox(win, { message: "Sauvegarde enregistrée :", detail: d }); } catch (e) { dialog.showErrorBox(APP_NAME, e.message); } } },
      { label: "Restaurer une sauvegarde…", click: restoreBackup },
      { label: "Ouvrir le dossier des sauvegardes", click: () => shell.openPath(DIRS.backups) },
      { label: "Base de données…", click: () => go("/desktop/stockage.html") },
      { type: "separator" }, { label: "Imprimer…", accelerator: "Ctrl+P", click: () => win && win.webContents.print() },
      { type: "separator" }, { label: "Quitter", role: "quit" } ] },
    { label: "Affichage", submenu: [ { label: "Accueil", click: () => go("/") }, { role: "reload", label: "Actualiser" },
      { type: "separator" }, { role: "zoomIn", label: "Zoom avant" }, { role: "zoomOut", label: "Zoom arrière" }, { role: "resetZoom", label: "Taille réelle" },
      { role: "togglefullscreen", label: "Plein écran" } ] },
    { label: "Aide", submenu: [
      { label: "Licence", click: () => go("/desktop/licence.html") },
      { label: "Rechercher des mises à jour", click: checkUpdatesManually },
      { label: "Dossier des données", click: () => shell.openPath(ROOT) },
      { label: "Journaux", click: () => shell.openPath(DIRS.logs) },
      { type: "separator" },
      { label: "À propos", click: () => dialog.showMessageBox(win, { title: "À propos", message: APP_NAME + " " + app.getVersion(),
        detail: "© Mboka Tech — logiciel sous licence.\nDonnées : " + ROOT + "\nBase de données : " + storageLabel() + "\nServeur de licence : " + (buildCfg.licenceServer || "-") }) } ] },
  ]);
}

function createWindow() {
  win = new BrowserWindow({ width: 1366, height: 860, minWidth: 1024, minHeight: 640, title: APP_NAME, show: false, backgroundColor: "#f5f8f7",
    icon: path.join(APP_DIR, "desktop-icon.png"),
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false, devTools: !app.isPackaged, preload: path.join(APP_DIR, "preload.js") } });
  Menu.setApplicationMenu(menu());
  const local = (u) => u.startsWith(`http://127.0.0.1:${port}/`);
  // Fenêtres d'impression/aperçu de l'application : autorisées ; liens externes : navigateur.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url === "about:blank" || local(url)) return { action: "allow", overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences: { sandbox: true, contextIsolation: true } } };
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => { if (!local(url)) { e.preventDefault(); if (/^https?:\/\//.test(url)) shell.openExternal(url); } });
  win.once("ready-to-show", () => win.show());
  win.on("closed", () => { win = null; });
  win.loadURL(`http://127.0.0.1:${port}/`);
}

async function boot() {
  try {
    await autoBackup();
    await startServer();
    createWindow();
  } catch (e) {
    log("échec du démarrage : " + e.stack);
    if (server) await stopServer();
    if (readStorage().mode === "mssql") {
      // SQL Server injoignable ou refusé : réessayer, corriger la connexion, ou quitter.
      const r = dialog.showMessageBoxSync({ type: "error", title: APP_NAME, buttons: ["Réessayer", "Modifier la connexion", "Quitter"], defaultId: 0, cancelId: 2,
        message: "Connexion à la base de données impossible", detail: storageLabel() + "\n\n" + (serverFailReason() || e.message) });
      if (r === 0) return boot();
      if (r === 1) return openRecovery();
    } else dialog.showErrorBox(APP_NAME, "Démarrage impossible : " + (serverFailReason() || e.message));
    app.quit();
  }
}
app.whenReady().then(async () => {
  try {
    ensureDirs();
    log("démarrage " + app.getVersion() + " — données " + ROOT + " — base : " + storageLabel());
    verifyIntegrity();
    setupStorageIpc();
  } catch (e) {
    log("échec du démarrage : " + e.stack);
    dialog.showErrorBox(APP_NAME, "Démarrage impossible : " + e.message);
    return app.quit();
  }
  await boot();
  setInterval(autoBackup, 3600e3);
  setupUpdates();
});
app.on("window-all-closed", () => app.quit());
app.on("before-quit", () => { quitting = true; });
app.on("will-quit", (e) => { if (server) { e.preventDefault(); stopServer().then(() => app.exit(0)); } });
