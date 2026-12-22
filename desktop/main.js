"use strict";
/*
 * MBOKA Mon RH — version Windows (processus principal Electron).
 * Lance le serveur habituel (src/server.js) dans un processus séparé, sur 127.0.0.1 uniquement,
 * avec les données dans C:\ProgramData\MBOKA Mon RH (jamais dans le dossier d'installation),
 * puis l'affiche dans sa propre fenêtre. Sauvegardes automatiques quotidiennes + restauration,
 * mises à jour signées depuis portal.mboketech.com.
 */
const { app, BrowserWindow, Menu, dialog, shell, utilityProcess } = require("electron");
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

let win = null, server = null, port = 0, quitting = false, restarting = false;
let buildCfg = {}; try { buildCfg = JSON.parse(fs.readFileSync(path.join(APP_DIR, "src", "desktop", "build-config.json"), "utf8")); } catch (e) {}

if (!app.requestSingleInstanceLock()) { app.quit(); }
app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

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
  port = await freePort(PREFERRED_PORT);
  const out = fs.createWriteStream(path.join(DIRS.logs, "serveur.log"), { flags: "a" });
  server = utilityProcess.fork(path.join(APP_DIR, "src", "server.js"), [], {
    serviceName: "MBOKA Mon RH — serveur", stdio: "pipe",
    env: { ...process.env, MBOKA_DESKTOP: "1", MBOKA_ROOT_DIR: ROOT, DATA_DIR: DIRS.data, UPLOADS_DIR: DIRS.uploads, PORT: String(port), HOST: "127.0.0.1",
      NODE_ENV: "production", JWT_SECRET: secrets().jwtSecret, ENFORCE_2FA: "false", TRUST_PROXY: "1", MBOKA_VERSION: app.getVersion() },
  });
  server.stdout && server.stdout.pipe(out); server.stderr && server.stderr.pipe(out);
  server.on("exit", (code) => {
    log("serveur arrêté, code " + code);
    server = null;
    if (!quitting && !restarting) {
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
    const s = server; s.once("exit", () => resolve()); s.kill();
    setTimeout(resolve, 8000);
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
function backupNow(label) {
  const dest = path.join(DIRS.backups, stamp() + (label ? "_" + label : ""));
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(DIRS.data, path.join(dest, "data"), { recursive: true });
  fs.cpSync(DIRS.uploads, path.join(dest, "uploads"), { recursive: true });
  fs.writeFileSync(path.join(dest, "sauvegarde.json"), JSON.stringify({ app: APP_NAME, version: app.getVersion(), at: new Date().toISOString() }, null, 1));
  // On ne garde que les plus récentes sauvegardes automatiques ; les manuelles et « avant-restauration » restent.
  const autos = listBackups().filter(n => !n.includes("_"));
  for (const old of autos.slice(KEEP_BACKUPS)) fs.rmSync(path.join(DIRS.backups, old), { recursive: true, force: true });
  log("sauvegarde " + dest);
  return dest;
}
function autoBackup() {
  try {
    const last = listBackups().filter(n => !n.includes("_"))[0];
    const lastAt = last ? fs.statSync(path.join(DIRS.backups, last)).mtimeMs : 0;
    if (Date.now() - lastAt > 20 * 3600e3 && fs.existsSync(path.join(DIRS.data, "db.json"))) backupNow();
  } catch (e) { log("sauvegarde automatique échouée : " + e.message); }
}
async function restoreBackup() {
  const r = await dialog.showOpenDialog(win, { title: "Restaurer une sauvegarde", defaultPath: DIRS.backups, properties: ["openDirectory"] });
  if (r.canceled || !r.filePaths[0]) return;
  const src = r.filePaths[0];
  if (!fs.existsSync(path.join(src, "data", "db.json"))) return dialog.showErrorBox(APP_NAME, "Ce dossier n'est pas une sauvegarde de MBOKA Mon RH (data\\db.json introuvable).");
  const ok = await dialog.showMessageBox(win, { type: "warning", buttons: ["Restaurer", "Annuler"], defaultId: 1, cancelId: 1, title: "Restaurer une sauvegarde",
    message: "Remplacer toutes les données actuelles par la sauvegarde « " + path.basename(src) + " » ?",
    detail: "Une copie des données actuelles est d'abord enregistrée (sauvegarde « avant-restauration »). L'application redémarre ensuite." });
  if (ok.response !== 0) return;
  restarting = true;
  try {
    await stopServer();
    backupNow("avant-restauration");
    for (const k of ["data", "uploads"]) { fs.rmSync(DIRS[k], { recursive: true, force: true }); fs.cpSync(path.join(src, k), DIRS[k], { recursive: true }); }
    log("restauration depuis " + src);
    await startServer();
    win.loadURL(`http://127.0.0.1:${port}/`);
    dialog.showMessageBox(win, { type: "info", message: "Sauvegarde restaurée." });
  } catch (e) { dialog.showErrorBox(APP_NAME, "Restauration impossible : " + e.message); }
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
        .then(r => { if (r.response === 0) { try { backupNow("avant-mise-a-jour"); } catch (e) {} quitting = true; updater.quitAndInstall(); } });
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

/* ---------------- Fenêtre et menu ---------------- */
function menu() {
  const go = (p) => win && win.loadURL(`http://127.0.0.1:${port}${p}`);
  return Menu.buildFromTemplate([
    { label: "Fichier", submenu: [
      { label: "Sauvegarder maintenant", click: () => { try { const d = backupNow("manuelle"); dialog.showMessageBox(win, { message: "Sauvegarde enregistrée :", detail: d }); } catch (e) { dialog.showErrorBox(APP_NAME, e.message); } } },
      { label: "Restaurer une sauvegarde…", click: restoreBackup },
      { label: "Ouvrir le dossier des sauvegardes", click: () => shell.openPath(DIRS.backups) },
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
        detail: "© Mboka Tech — logiciel sous licence.\nDonnées : " + ROOT + "\nServeur de licence : " + (buildCfg.licenceServer || "-") }) } ] },
  ]);
}

function createWindow() {
  win = new BrowserWindow({ width: 1366, height: 860, minWidth: 1024, minHeight: 640, title: APP_NAME, show: false, backgroundColor: "#f5f8f7",
    icon: path.join(APP_DIR, "desktop-icon.png"),
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false, devTools: !app.isPackaged } });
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

app.whenReady().then(async () => {
  try {
    ensureDirs();
    log("démarrage " + app.getVersion() + " — données " + ROOT);
    verifyIntegrity();
    autoBackup();
    await startServer();
    createWindow();
    setInterval(autoBackup, 3600e3);
    setupUpdates();
  } catch (e) {
    log("échec du démarrage : " + e.stack);
    dialog.showErrorBox(APP_NAME, "Démarrage impossible : " + e.message);
    app.quit();
  }
});
app.on("window-all-closed", () => app.quit());
app.on("before-quit", () => { quitting = true; });
app.on("will-quit", (e) => { if (server) { e.preventDefault(); stopServer().then(() => app.exit(0)); } });
