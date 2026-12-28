"use strict";
/*
 * Licences de la version Windows — format commun au serveur Mboka Tech (qui signe) et à
 * l'application installée (qui vérifie). Signature Ed25519 : la clé privée reste sur le serveur
 * de Mboka Tech, l'application ne contient que la clé publique.
 *
 *   Clé de licence     : MBK1-<base64url(JSON)>.<base64url(signature)>   (typ "lic")
 *   Jeton d'activation : même format, typ "act", lié à l'empreinte de la machine
 *   Bulletin de taux   : même format, typ "rates" (taux CNPS/IRPP publiés par Mboka Tech)
 */
const crypto = require("crypto");

const PREFIX = "MBK1-";
const DAY = 24 * 3600 * 1000;
const CHECKIN_DAYS = 30;   // contrôle en ligne tous les 30 jours
const GRACE_DAYS = 60;     // puis 60 jours hors ligne avant le passage en lecture seule

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const unb64u = (s) => Buffer.from(String(s), "base64url");

/** JSON canonique : clés triées, pour que la signature ne dépende pas de l'ordre. */
function canonical(v) {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().filter(k => v[k] !== undefined)
    .map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
  return JSON.stringify(v === undefined ? null : v);
}

function sign(payload, privateKeyPem) {
  const body = Buffer.from(canonical(payload), "utf8");
  const sig = crypto.sign(null, body, crypto.createPrivateKey(privateKeyPem));
  return PREFIX + b64u(body) + "." + b64u(sig);
}

/** Renvoie le contenu signé, ou null si le texte est mal formé ou la signature fausse. */
function verify(text, publicKeyPem, typ) {
  try {
    const t = String(text || "").trim().replace(/\s+/g, "");
    if (!t.startsWith(PREFIX)) return null;
    const [b, s] = t.slice(PREFIX.length).split(".");
    if (!b || !s) return null;
    const body = unb64u(b);
    if (!crypto.verify(null, body, crypto.createPublicKey(publicKeyPem), unb64u(s))) return null;
    const p = JSON.parse(body.toString("utf8"));
    if (canonical(p) !== body.toString("utf8")) return null;
    if (typ && p.typ !== typ) return null;
    return p;
  } catch (e) { return null; }
}

/** Lecture sans vérification (affichage seulement — ne jamais s'y fier pour décider). */
function peek(text) {
  try { const t = String(text || "").trim().replace(/\s+/g, ""); return JSON.parse(unb64u(t.slice(PREFIX.length).split(".")[0]).toString("utf8")); }
  catch (e) { return null; }
}

/** Numéro de licence lisible : ML-XXXX-XXXX-XXXX. */
function newLicenceNumber() {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const r = crypto.randomBytes(12); let s = "";
  for (let i = 0; i < 12; i++) { s += A[r[i] % A.length]; if (i % 4 === 3 && i < 11) s += "-"; }
  return "ML-" + s;
}

/** Empreinte de machine : SHA-256 de l'identifiant Windows (MachineGuid), jamais l'identifiant brut. */
function machineFingerprint() {
  const os = require("os");
  let guid = "";
  if (process.platform === "win32") {
    try {
      const out = require("child_process").execFileSync("reg",
        ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"],
        { encoding: "utf8", windowsHide: true, timeout: 5000 });
      const m = out.match(/MachineGuid\s+REG_SZ\s+([0-9a-f-]+)/i); if (m) guid = m[1].toLowerCase();
    } catch (e) {}
  }
  if (!guid) guid = "host:" + os.hostname() + "|" + (os.cpus()[0] || {}).model;
  return crypto.createHash("sha256").update("MBOKA-RH|" + guid).digest("hex").slice(0, 32);
}

module.exports = { sign, verify, peek, canonical, newLicenceNumber, machineFingerprint, DAY, CHECKIN_DAYS, GRACE_DAYS, PREFIX };
