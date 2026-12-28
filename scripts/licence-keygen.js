#!/usr/bin/env node
/*
 * Génère UNE FOIS la paire de clés Ed25519 des licences Windows.
 *   node scripts/licence-keygen.js <dossier-hors-dépôt>
 * Écrit <dossier>/licence-private.pem (à garder secret, sur le serveur seulement : variable
 * LICENCE_PRIVATE_KEY_FILE) et <dossier>/licence-public.pem (à copier dans desktop/licence-public.pem
 * avant de fabriquer l'installateur). Ne remplace jamais une clé existante : la changer rendrait
 * invalides toutes les licences déjà remises.
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const dir = process.argv[2];
if (!dir) { console.error("Usage : node scripts/licence-keygen.js <dossier-hors-dépôt>"); process.exit(1); }
const repo = path.resolve(__dirname, "..");
if (path.resolve(dir).startsWith(repo + path.sep) || path.resolve(dir) === repo) {
  console.error("Refusé : le dossier doit être HORS du dépôt (la clé privée ne doit jamais être commitée)."); process.exit(1);
}
const priv = path.join(dir, "licence-private.pem"), pub = path.join(dir, "licence-public.pem");
if (fs.existsSync(priv)) { console.error("Une clé privée existe déjà : " + priv + " (non remplacée)."); process.exit(1); }
fs.mkdirSync(dir, { recursive: true });
const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
fs.writeFileSync(priv, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
fs.writeFileSync(pub, publicKey.export({ type: "spki", format: "pem" }));
console.log("Clé privée : " + priv + "  (secrète — LICENCE_PRIVATE_KEY_FILE sur le serveur)");
console.log("Clé publique : " + pub + "  (à copier dans desktop/licence-public.pem)");
