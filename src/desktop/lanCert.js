"use strict";
/*
 * Réseau local — outils partagés par le lanceur (desktop/main.js) et les tests :
 *  - certificat auto-signé du poste serveur (créé une fois, gardé dans le dossier des données),
 *  - empreinte SHA-256 au format d'Electron (« sha256/<base64> ») et code de jumelage lisible
 *    (12 caractères hexadécimaux, ex. « 3FA9-0C1D-77B2 ») affiché sur le poste serveur,
 *  - sonde d'un poste serveur depuis un poste client (certificat présenté + état de l'application).
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const https = require("https");

const DEFAULT_PORT = 47821;

function fingerprintOfDer(der) {
  const h = crypto.createHash("sha256").update(der).digest();
  const hex = h.toString("hex").toUpperCase();
  return { fingerprint: "sha256/" + h.toString("base64"), pairCode: `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}` };
}
const normalizeCode = (s) => String(s || "").toUpperCase().replace(/[^0-9A-F]/g, "");

/** Adresses IPv4 de ce PC sur le réseau local (pour les afficher aux postes clients). */
function addresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) for (const a of list || [])
    if ((a.family === "IPv4" || a.family === 4) && !a.internal && !/^169\.254\./.test(a.address)) out.push({ address: a.address, interface: name });
  return out;
}

/** Crée (une fois) puis relit le certificat du poste serveur. */
function ensureCert(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const certFile = path.join(dir, "certificat.pem"), keyFile = path.join(dir, "cle-privee.pem");
  if (!fs.existsSync(certFile) || !fs.existsSync(keyFile)) {
    const forge = require("node-forge");
    const keys = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = "01" + crypto.randomBytes(15).toString("hex");
    cert.validity.notBefore = new Date(Date.now() - 24 * 3600e3);
    cert.validity.notAfter = new Date(Date.now() + 20 * 365 * 24 * 3600e3);
    const attrs = [{ name: "commonName", value: "MBOKA Mon RH - " + os.hostname() }, { name: "organizationName", value: "MBOKA Mon RH (poste serveur)" }];
    cert.setSubject(attrs); cert.setIssuer(attrs);
    const alt = [{ type: 2, value: os.hostname() }, { type: 2, value: "localhost" }, { type: 7, ip: "127.0.0.1" }, ...addresses().map(a => ({ type: 7, ip: a.address }))];
    cert.setExtensions([{ name: "basicConstraints", cA: false }, { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
      { name: "extKeyUsage", serverAuth: true }, { name: "subjectAltName", altNames: alt }]);
    cert.sign(keys.privateKey, forge.md.sha256.create());
    fs.writeFileSync(keyFile, forge.pki.privateKeyToPem(keys.privateKey), { mode: 0o600 });
    fs.writeFileSync(certFile, forge.pki.certificateToPem(cert));
  }
  const pem = fs.readFileSync(certFile, "utf8");
  const der = Buffer.from(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""), "base64");
  return { certFile, keyFile, ...fingerprintOfDer(der) };
}

/** Requête HTTPS vers un poste serveur ; si `fingerprint` est donné, refuse tout autre certificat. */
function request(host, port, p, { fingerprint = null, timeout = 6000, method = "GET" } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({ host, port, path: p, method, rejectUnauthorized: false, timeout, agent: false,   // sans session TLS réutilisée : le certificat est toujours présenté
       servername: /^[\d.]+$/.test(host) ? undefined : host }, (res) => {
      const der = res.socket.getPeerCertificate && res.socket.getPeerCertificate().raw;
      const fp = der ? fingerprintOfDer(der) : null;
      if (fingerprint && (!fp || fp.fingerprint !== fingerprint)) { res.destroy(); return reject(Object.assign(new Error("Certificat du poste serveur différent de celui jumelé."), { code: "MBOKA_PIN" })); }
      let body = ""; res.setEncoding("utf8"); res.on("data", (c) => { body += c; if (body.length > 1e6) res.destroy(); });
      res.on("end", () => { let json = null; try { json = JSON.parse(body); } catch (e) {} resolve({ status: res.statusCode, json, ...(fp || {}) }); });
    });
    req.on("timeout", () => req.destroy(new Error("Délai dépassé : aucun poste serveur ne répond à cette adresse.")));
    req.on("error", (e) => reject(e.code === "ECONNREFUSED" ? new Error(`Connexion refusée sur ${host}:${port} (poste serveur éteint, application fermée ou pare-feu).`)
      : e.code === "ENOTFOUND" ? new Error(`Nom introuvable sur le réseau : ${host}`) : e));
    req.end();
  });
}

/** Sonde un poste serveur et vérifie le code de jumelage saisi sur le poste client. */
async function probe(host, port, code) {
  host = String(host || "").trim(); port = Number(port || DEFAULT_PORT);
  if (!/^[A-Za-z0-9.\-]{1,253}$/.test(host)) throw new Error("Adresse du poste serveur invalide.");
  const r = await request(host, port, "/api/desktop/state");
  if (!r.json || !r.json.licence) throw new Error("Ce n'est pas un poste serveur MBOKA Mon RH.");
  if (!r.json.lan || !r.json.lan.listening) throw new Error("Ce PC n'est pas configuré en poste serveur.");
  const ok = normalizeCode(code).length === 12 && normalizeCode(code) === normalizeCode(r.pairCode);
  return { host, port, fingerprint: r.fingerprint, pairCode: r.pairCode, codeOk: ok, company: r.json.company || null, setupDone: !!r.json.setupDone, version: r.json.version };
}

module.exports = { DEFAULT_PORT, ensureCert, fingerprintOfDer, normalizeCode, addresses, request, probe };
