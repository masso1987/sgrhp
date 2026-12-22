"use strict";
/*
 * Chemin d'un fichier stocké. Le nom (storedAs, generatedFile, clé de sauvegarde…) vient d'un
 * enregistrement que l'utilisateur ou une restauration de sauvegarde a pu remplir : il ne doit
 * jamais sortir de son dossier (« ../../data/db.json », « /proc/self/environ »…).
 * Renvoie le chemin absolu s'il reste dans `dir`, sinon null.
 */
const path = require("path");

function inside(dir, name) {
  if (typeof name !== "string" || !name || name.includes("\0")) return null;
  const base = path.resolve(dir);
  const full = path.resolve(base, name);
  return full.startsWith(base + path.sep) ? full : null;
}

/** Un nom de fichier simple : un seul composant, sans séparateur ni « .. ». */
function plainName(name) {
  return typeof name === "string" && !!name && name.length <= 200 && !/[\/\\\0]/.test(name) && name !== "." && name !== "..";
}

module.exports = { inside, plainName };
