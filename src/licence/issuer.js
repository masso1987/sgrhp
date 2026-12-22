"use strict";
/*
 * Côté serveur Mboka Tech (portal.mboketech.com) : émission des licences Windows, activations
 * liées à une machine, contrôles périodiques et bulletins de taux. Les données vivent dans des
 * collections de plateforme (tenantId "platform") — aucune donnée de société n'est lue ni modifiée.
 *
 * Clé privée : LICENCE_PRIVATE_KEY_FILE (chemin d'un fichier PEM hors du dépôt, ex.
 * /opt/sgrhp/secrets/licence-private.pem) ou LICENCE_PRIVATE_KEY (PEM, « \n » accepté).
 * Générer la paire une seule fois : node scripts/licence-keygen.js <dossier-hors-dépôt>
 */
const fs = require("fs");
const crypto = require("crypto");
const core = require("./core");
const { db, save, id } = require("../store");

const PLATFORM = "platform";
for (const k of ["licences", "licenceActivations", "licenceRates"]) if (!Array.isArray(db[k])) db[k] = [];

let _priv = null, _pub = null;
function keys() {
  if (_priv) return { priv: _priv, pub: _pub };
  let pem = null;
  if (process.env.LICENCE_PRIVATE_KEY_FILE) { try { pem = fs.readFileSync(process.env.LICENCE_PRIVATE_KEY_FILE, "utf8"); } catch (e) { console.error("[licence] clé privée illisible:", e.message); } }
  else if (process.env.LICENCE_PRIVATE_KEY) pem = process.env.LICENCE_PRIVATE_KEY.replace(/\\n/g, "\n");
  if (!pem) return null;
  try {
    const k = crypto.createPrivateKey(pem);
    if (k.asymmetricKeyType !== "ed25519") throw new Error("clé Ed25519 attendue");
    _priv = pem; _pub = crypto.createPublicKey(k).export({ type: "spki", format: "pem" });
    return { priv: _priv, pub: _pub };
  } catch (e) { console.error("[licence] clé privée invalide:", e.message); return null; }
}
const configured = () => !!keys();

const licences = () => db.licences;
const activations = () => db.licenceActivations;
const findLicence = (lid) => licences().find(l => l.lid === lid);
const activeActs = (lid) => activations().filter(a => a.lid === lid && a.status === "ACTIVE");

const TERM_FIELDS = ["holder", "niu", "maxEmployees", "maxUsers", "modules", "expiresAt", "maxActivations"];
function terms(l) { const t = {}; for (const f of TERM_FIELDS) t[f] = l[f]; t.lid = l.lid; return t; }

/** Clé de licence remise au client (texte signé). */
function licenceKey(l) {
  const k = keys(); if (!k) throw new Error("Clé de signature des licences non configurée sur le serveur");
  return core.sign({ typ: "lic", v: 1, issuedAt: l.createdAt, ...terms(l) }, k.priv);
}

/** Jeton d'activation : conditions à jour + échéances de contrôle, lié à l'empreinte de la machine. */
function activationToken(l, act, now = Date.now()) {
  const k = keys(); if (!k) throw new Error("Clé de signature des licences non configurée sur le serveur");
  return core.sign({
    typ: "act", v: 1, lid: l.lid, actId: act.id, fp: act.fp, issuedAt: new Date(now).toISOString(),
    checkinDue: new Date(now + core.CHECKIN_DAYS * core.DAY).toISOString(),
    graceUntil: new Date(now + (core.CHECKIN_DAYS + core.GRACE_DAYS) * core.DAY).toISOString(),
    revoked: l.status !== "ACTIVE" || act.status !== "ACTIVE", status: l.status, terms: terms(l),
    relayCode: l.relayCode || null,
  }, k.priv);
}

function cleanTerms(b, partial) {
  const out = {}, err = (m) => { throw Object.assign(new Error(m), { status: 400 }); };
  if (!partial || b.holder !== undefined) { if (!b.holder || !String(b.holder).trim()) err("Nom de la société obligatoire"); out.holder = String(b.holder).trim().slice(0, 160); }
  if (!partial || b.niu !== undefined) { const n = String(b.niu || "").trim().toUpperCase(); if (!/^[A-Z]\d{12}[A-Z]$/.test(n)) err("NIU invalide (1 lettre + 12 chiffres + 1 lettre)"); out.niu = n; }
  for (const [f, def, max] of [["maxEmployees", 50, 100000], ["maxUsers", 5, 10000], ["maxActivations", 2, 50]])
    if (!partial || b[f] !== undefined) { const v = Number(b[f] === undefined ? def : b[f]); if (!Number.isInteger(v) || v < 1 || v > max) err(`${f} invalide`); out[f] = v; }
  if (!partial || b.modules !== undefined) {
    const known = require("../routes/tenants").MODULES.map(m => m.key);
    const mods = Array.isArray(b.modules) ? b.modules.filter(k => known.includes(k)) : [];
    out.modules = [...new Set(["hr", "careers", ...mods])];
  }
  if (!partial || b.expiresAt !== undefined) {
    const d = new Date(b.expiresAt); if (!b.expiresAt || isNaN(d)) err("Date d'expiration invalide");
    out.expiresAt = d.toISOString().slice(0, 10) + "T23:59:59.000Z";
  }
  if (b.notes !== undefined) out.notes = String(b.notes || "").slice(0, 2000);
  return out;
}

function createLicence(b, actor) {
  if (!configured()) throw Object.assign(new Error("Clé de signature des licences non configurée sur le serveur (LICENCE_PRIVATE_KEY_FILE)"), { status: 503 });
  const t = cleanTerms(b || {}, false);
  let lid; do { lid = core.newLicenceNumber(); } while (findLicence(lid));
  const l = { id: id("lic"), tenantId: PLATFORM, lid, status: "ACTIVE", createdAt: new Date().toISOString(), createdBy: actor && actor.id, ...t,
    relayCode: crypto.randomBytes(9).toString("base64url") };
  licences().push(l); save();
  return l;
}
function updateLicence(l, b) { Object.assign(l, cleanTerms(b || {}, true)); l.updatedAt = new Date().toISOString(); save(); return l; }

/* ---------- Points d'entrée publics appelés par l'application installée ---------- */
function activate({ key, fp, machineName, appVersion }) {
  const k = keys(); if (!k) return { status: 503, error: "Service de licence indisponible" };
  const p = core.verify(key, k.pub, "lic");
  if (!p) return { status: 400, error: "Clé de licence invalide" };
  const l = findLicence(p.lid);
  if (!l) return { status: 404, error: "Licence inconnue" };
  if (l.status !== "ACTIVE") return { status: 403, error: "Licence révoquée — contactez Mboka Tech" };
  if (new Date(l.expiresAt) < new Date()) return { status: 403, error: "Licence expirée le " + l.expiresAt.slice(0, 10) };
  if (!/^[0-9a-f]{32}$/.test(String(fp || ""))) return { status: 400, error: "Empreinte de machine invalide" };
  let act = activeActs(l.lid).find(a => a.fp === fp);
  if (!act) {
    if (activeActs(l.lid).length >= l.maxActivations)
      return { status: 409, error: `Nombre maximal d'activations atteint (${l.maxActivations}). Libérez un poste depuis l'ancien ordinateur ou contactez Mboka Tech.` };
    act = { id: id("lact"), tenantId: PLATFORM, lid: l.lid, fp, status: "ACTIVE", activatedAt: new Date().toISOString() };
    activations().push(act);
  }
  act.machineName = String(machineName || "").slice(0, 80); act.appVersion = String(appVersion || "").slice(0, 30);
  act.lastCheckin = new Date().toISOString(); save();
  return { status: 200, token: activationToken(l, act), rates: latestRates() };
}

/** Contrôle périodique : la machine renvoie son jeton signé (preuve de son activation). */
function checkin({ token, appVersion }) {
  const k = keys(); if (!k) return { status: 503, error: "Service de licence indisponible" };
  const t = core.verify(token, k.pub, "act");
  if (!t) return { status: 400, error: "Jeton d'activation invalide" };
  const l = findLicence(t.lid), act = activations().find(a => a.id === t.actId && a.fp === t.fp);
  if (!l || !act) return { status: 404, error: "Activation inconnue" };
  act.lastCheckin = new Date().toISOString(); if (appVersion) act.appVersion = String(appVersion).slice(0, 30); save();
  return { status: 200, token: activationToken(l, act), rates: latestRates() };
}

/** Libère le poste (changement d'ordinateur) : ne compte plus dans les activations. */
function deactivate({ token }) {
  const k = keys(); if (!k) return { status: 503, error: "Service de licence indisponible" };
  const t = core.verify(token, k.pub, "act");
  if (!t) return { status: 400, error: "Jeton d'activation invalide" };
  const act = activations().find(a => a.id === t.actId && a.fp === t.fp);
  if (act && act.status === "ACTIVE") { act.status = "RELEASED"; act.releasedAt = new Date().toISOString(); save(); }
  return { status: 200, ok: true };
}

/* ---------- Bulletins de taux (CNPS / IRPP…) ---------- */
// Seules ces clés de la configuration de paie peuvent être proposées (jamais la classe accident du travail,
// propre à chaque société). L'administrateur de la société décide de les appliquer.
const RATE_KEYS = ["cnps.ceiling", "cnps.pvidEmployee", "cnps.pvidEmployer", "cnps.familyEmployer", "cnps.accidentCeiling",
  "cfc.employee", "cfc.employer", "fne.employer", "irpp.fraisProRate", "irpp.annualAbatement", "irpp.brackets", "irpp.cacRate",
  "transportExemptionCap"];
function publishRates(b, actor) {
  const k = keys(); if (!k) throw Object.assign(new Error("Clé de signature des licences non configurée"), { status: 503 });
  const changes = {};
  for (const [key, v] of Object.entries((b && b.changes) || {})) {
    if (!RATE_KEYS.includes(key)) throw Object.assign(new Error("Clé non autorisée : " + key), { status: 400 });
    if (key === "irpp.brackets") {
      if (!Array.isArray(v) || !v.length || v.some(x => !(Number(x.upTo) > 0) || !(Number(x.rate) >= 0 && Number(x.rate) < 1)))
        throw Object.assign(new Error("Barème IRPP invalide"), { status: 400 });
      changes[key] = v.map(x => ({ upTo: Number(x.upTo), rate: Number(x.rate) }));
    } else if (v === null && key === "cnps.accidentCeiling") changes[key] = null;
    else { const n = Number(v); if (!isFinite(n) || n < 0) throw Object.assign(new Error("Valeur invalide pour " + key), { status: 400 }); changes[key] = n; }
  }
  if (!Object.keys(changes).length) throw Object.assign(new Error("Aucun taux à publier"), { status: 400 });
  const prev = db.licenceRates.reduce((m, r) => Math.max(m, r.version || 0), 0);
  const r = { id: id("lrat"), tenantId: PLATFORM, version: prev + 1, title: String(b.title || "Mise à jour des taux").slice(0, 160),
    notes: String(b.notes || "").slice(0, 4000), effectiveFrom: b.effectiveFrom ? String(b.effectiveFrom).slice(0, 10) : null,
    changes, publishedAt: new Date().toISOString(), publishedBy: actor && actor.id };
  r.signed = core.sign({ typ: "rates", v: 1, version: r.version, title: r.title, notes: r.notes, effectiveFrom: r.effectiveFrom, changes, publishedAt: r.publishedAt }, k.priv);
  db.licenceRates.push(r); save();
  return r;
}
function latestRates() { const l = db.licenceRates.slice().sort((a, b) => b.version - a.version)[0]; return l ? l.signed : null; }

module.exports = { configured, keys, createLicence, updateLicence, licenceKey, findLicence, activeActs, activate, checkin, deactivate,
  publishRates, latestRates, RATE_KEYS, PLATFORM };
