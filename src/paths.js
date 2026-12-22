"use strict";
/*
 * Dossiers de données de l'application. Par défaut ceux du dépôt (data/, uploads/) : rien ne
 * change pour le serveur en ligne ni pour Docker. La version Windows (desktop/) les place hors
 * du dossier d'installation via DATA_DIR / UPLOADS_DIR (ex. C:\ProgramData\MBOKA Mon RH).
 */
const path = require("path");

const ROOT = path.join(__dirname, "..");
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, "data");
const UPLOADS_DIR = process.env.UPLOADS_DIR ? path.resolve(process.env.UPLOADS_DIR) : path.join(ROOT, "uploads");

module.exports = { ROOT, DATA_DIR, UPLOADS_DIR };
