#!/usr/bin/env node
"use strict";
/*
 * Fabrique l'installateur Windows de MBOKA Mon RH à partir du même code que le serveur en ligne.
 *
 *   node build.js                 → desktop/dist/MBOKA-Mon-RH-Setup-<version>.exe
 *   node build.js --stage-only    → prépare seulement desktop/.stage/app (essai : npx electron .stage/app)
 *
 * Variables :
 *   LICENCE_SERVER        adresse du serveur Mboka Tech (défaut https://portal.mboketech.com)
 *   LICENCE_PUBLIC_KEY_FILE  clé publique des licences (défaut desktop/licence-public.pem)
 *   APP_VERSION           numéro de version (défaut : version de package.json racine)
 *   CSC_LINK / CSC_KEY_PASSWORD   certificat de signature de code (.pfx) — voir README.md
 *   NO_BYTECODE=1         n'compile pas en bytecode (diagnostic uniquement)
 *
 * Étapes : copie de src/, db/, public/, templates/ → compilation de tout le JavaScript serveur
 * en bytecode V8 (bytenode, même version d'Electron) → archive asar avec contrôle d'intégrité et
 * fusibles Electron (pas d'exécution en mode Node, pas d'inspecteur, archive seule) → NSIS.
 */
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const HERE = __dirname, REPO = path.resolve(HERE, ".."), STAGE = path.join(HERE, ".stage", "app");
const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8"));
const VERSION = process.env.APP_VERSION || (rootPkg.version.split(".").length === 3 ? rootPkg.version : "1.0.0");
const SERVER = (process.env.LICENCE_SERVER || "https://portal.mboketech.com").replace(/\/+$/, "");
const PUBKEY = process.env.LICENCE_PUBLIC_KEY_FILE || path.join(HERE, "licence-public.pem");
const SIGN = !!process.env.CSC_LINK;
const step = (m) => console.log("\n== " + m);

if (!fs.existsSync(PUBKEY)) { console.error("Clé publique des licences introuvable : " + PUBKEY + "\nVoir desktop/README.md (scripts/licence-keygen.js)."); process.exit(1); }
const publicKey = fs.readFileSync(PUBKEY, "utf8");
if (!/BEGIN PUBLIC KEY/.test(publicKey)) { console.error("Ce fichier n'est pas une clé publique PEM : " + PUBKEY); process.exit(1); }
if (/PRIVATE/.test(publicKey)) { console.error("Refusé : c'est une clé PRIVÉE. Seule la clé publique entre dans le programme."); process.exit(1); }

/* 1) Copie du code de l'application */
step("Préparation de " + STAGE);
// --reuse-deps : garde les dépendances déjà installées (fabrication plus rapide pendant les essais).
const REUSE = process.argv.includes("--reuse-deps") && fs.existsSync(path.join(STAGE, "node_modules"));
const KEPT = path.join(HERE, ".stage-node_modules");
if (REUSE) { fs.rmSync(KEPT, { recursive: true, force: true }); fs.renameSync(path.join(STAGE, "node_modules"), KEPT); }
fs.rmSync(path.join(HERE, ".stage"), { recursive: true, force: true });
fs.mkdirSync(STAGE, { recursive: true });
const skip = (src) => /\.test\.js$|[\\/]\.git|\.bak$|[\\/]node_modules([\\/]|$)/.test(src);
for (const d of ["src", "db", "public", "templates"]) fs.cpSync(path.join(REPO, d), path.join(STAGE, d), { recursive: true, filter: (s) => !skip(s) });
fs.copyFileSync(path.join(HERE, "main.js"), path.join(STAGE, "main.js"));
fs.copyFileSync(path.join(HERE, "preload.js"), path.join(STAGE, "preload.js"));   // reste en JavaScript (chargé dans la page, bac à sable)
fs.copyFileSync(path.join(HERE, "build", "icon.png"), path.join(STAGE, "desktop-icon.png"));
fs.writeFileSync(path.join(STAGE, "src", "desktop", "build-config.json"),
  JSON.stringify({ publicKey, licenceServer: SERVER, version: VERSION, builtAt: new Date().toISOString() }, null, 1));

const deps = { ...rootPkg.dependencies, ...(rootPkg.optionalDependencies || {}), "electron-updater": "6.8.11", bytenode: "2.3.0" };
fs.writeFileSync(path.join(STAGE, "package.json"), JSON.stringify({
  name: "mboka-mon-rh", productName: "MBOKA Mon RH", version: VERSION, description: "MBOKA Mon RH — RH, paie, comptabilité, facturation, stock et qualité",
  author: "Mboka Tech", main: "main.js", private: true, dependencies: deps, overrides: rootPkg.overrides || {} }, null, 2));

/* 2) Dépendances de production */
step("Installation des dépendances de production");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
if (REUSE) fs.renameSync(KEPT, path.join(STAGE, "node_modules"));
else execFileSync(npm, ["install", "--omit=dev", "--no-audit", "--no-fund", "--ignore-scripts"], { cwd: STAGE, stdio: "inherit", shell: true });

if (process.argv.includes("--stage-only")) { console.log("\nPréparé (sans bytecode) : " + STAGE); process.exit(0); }

/* 3) Bytecode V8 */
if (!process.env.NO_BYTECODE) {
  step("Compilation en bytecode V8");
  const electronExe = require("electron");   // chemin de l'exécutable Electron de desktop/node_modules
  execFileSync(electronExe, [path.join(HERE, "compile-bytecode.js"), STAGE], { stdio: "inherit", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
}

/* 4) Installateur */
step("Fabrication de l'installateur");
const builder = require("electron-builder");
const config = {
  appId: "com.mbokatech.monrh",
  productName: "MBOKA Mon RH",
  copyright: "© " + new Date().getFullYear() + " Mboka Tech",
  directories: { app: STAGE, output: path.join(HERE, "dist"), buildResources: path.join(HERE, "build") },
  asar: true,
  // Aucune dépendance native nécessaire (tout est en JavaScript) ; cpu-features, accélérateur
  // facultatif de ssh2, est ignoré : SFTP fonctionne sans lui.
  npmRebuild: false, nodeGypRebuild: false,
  files: ["**/*", "!**/*.map", "!**/README*", "!**/test/**", "!**/tests/**", "!**/docs/**"],
  electronFuses: {
    runAsNode: false, enableCookieEncryption: true, enableNodeOptionsEnvironmentVariable: false, enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true, onlyLoadAppFromAsar: true, loadBrowserProcessSpecificV8Snapshot: false, grantFileProtocolExtraPrivileges: false,
  },
  win: {
    target: [{ target: "nsis", arch: ["x64"] }],
    icon: path.join(HERE, "build", "icon.png"),
    executableName: "MBOKA Mon RH",
    legalTrademarks: "MBOKA Mon RH",
    // Vérification de l'éditeur des mises à jour : uniquement quand l'installateur est signé.
    ...(SIGN ? { signtoolOptions: { publisherName: ["Mboka Tech"], signingHashAlgorithms: ["sha256"], rfc3161TimeStampServer: process.env.SIGN_TIMESTAMP_URL || "http://timestamp.digicert.com" } } : {}),
  },
  nsis: {
    oneClick: false, perMachine: true, allowElevation: true, allowToChangeInstallationDirectory: true,
    license: path.join(HERE, "build", "eula.txt"),
    include: path.join(HERE, "build", "installer.nsh"),
    installerLanguages: ["fr_FR"], language: "1036", unicode: true,
    createDesktopShortcut: true, createStartMenuShortcut: true, shortcutName: "MBOKA Mon RH", menuCategory: false,
    uninstallDisplayName: "MBOKA Mon RH", deleteAppDataOnUninstall: false,
    artifactName: "MBOKA-Mon-RH-Setup-${version}.${ext}",
  },
  publish: [{ provider: "generic", url: SERVER + "/desktop/updates/" }],
  extraMetadata: { version: VERSION },
};
builder.build({ targets: builder.Platform.WINDOWS.createTarget(), config, publish: "never" })
  .then((files) => { console.log("\nInstallateur prêt :\n" + files.join("\n")); if (!SIGN) console.log("\nATTENTION : installateur NON signé (CSC_LINK absent). Voir desktop/README.md."); })
  .catch((e) => { console.error(e); process.exit(1); });
