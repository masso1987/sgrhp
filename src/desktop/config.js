"use strict";
/*
 * Configuration de la version Windows. build-config.json est écrit au moment de la fabrication
 * de l'installateur (desktop/build.js) : clé publique des licences, adresse du serveur Mboka
 * Tech, version. Il est dans l'archive protégée par le contrôle d'intégrité : on ne peut pas le
 * remplacer par sa propre clé. Hors installateur (développement), les variables
 * LICENCE_PUBLIC_KEY_FILE / LICENCE_SERVER servent à la place.
 */
const fs = require("fs");
const path = require("path");

let built = null;
try { built = JSON.parse(fs.readFileSync(path.join(__dirname, "build-config.json"), "utf8")); } catch (e) {}

const PUBLIC_KEY = built ? built.publicKey
  : (process.env.LICENCE_PUBLIC_KEY_FILE ? fs.readFileSync(process.env.LICENCE_PUBLIC_KEY_FILE, "utf8") : null);
if (!PUBLIC_KEY) throw new Error("Clé publique des licences absente (build-config.json ou LICENCE_PUBLIC_KEY_FILE)");

module.exports = {
  PUBLIC_KEY,
  LICENCE_SERVER: (built && built.licenceServer) || process.env.LICENCE_SERVER || "https://portal.mboketech.com",
  VERSION: (built && built.version) || process.env.MBOKA_VERSION || "dev",
  PACKAGED: !!built,
  // Dossier racine des données (contient data\, uploads\, licence.json…) ; fixé par le lanceur Electron.
  ROOT_DIR: process.env.MBOKA_ROOT_DIR || path.resolve(require("../paths").DATA_DIR, ".."),
  TENANT: "t1",
};
