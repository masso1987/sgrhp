"use strict";
/*
 * Licence côté application Windows : clé + jeton d'activation signés par Mboka Tech, vérifiés
 * avec la clé publique intégrée au programme (build-config.json, protégé par le contrôle
 * d'intégrité de l'exécutable). État conservé dans <dossier de données>\licence.json.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const core = require("../licence/core");
const cfg = require("./config");

const FILE = path.join(cfg.ROOT_DIR, "licence.json");
let state = null;      // { key, token, lastSeen, rates, appliedRates }
let fp = null;
const fingerprint = () => fp || (fp = core.machineFingerprint());

function load() {
  if (state) return state;
  try { state = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch (e) { state = {}; }
  return state;
}
function persist() {
  const tmp = FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state, null, 1)); fs.renameSync(tmp, FILE);
}

/** Calcule l'état : ok | grace | none | inactive | invalid | expired | revoked | offline | clock. */
function status(now = Date.now()) {
  const s = load();
  const out = { state: "none", readOnly: true, fingerprint: fingerprint(), server: cfg.LICENCE_SERVER };
  if (!s.key) return out;
  const lic = core.verify(s.key, cfg.PUBLIC_KEY, "lic");
  if (!lic) return { ...out, state: "invalid", message: "Clé de licence invalide pour ce programme." };
  out.licence = lic;
  if (!s.token) return { ...out, state: "inactive", message: "Licence pas encore activée sur cet ordinateur." };
  const t = core.verify(s.token, cfg.PUBLIC_KEY, "act");
  if (!t || t.lid !== lic.lid || t.fp !== fingerprint())
    return { ...out, state: "inactive", message: "Activation non valable sur cet ordinateur : réactivez la licence." };
  const terms = t.terms || lic;
  Object.assign(out, { terms, lid: t.lid, holder: terms.holder, niu: terms.niu, checkinDue: t.checkinDue, graceUntil: t.graceUntil,
    expiresAt: terms.expiresAt, lastCheckin: t.issuedAt, relayCode: t.relayCode });
  // Retour en arrière de l'horloge (pour prolonger la période hors ligne) : lecture seule jusqu'au prochain contrôle.
  if (s.lastSeen && now < new Date(s.lastSeen).getTime() - core.DAY)
    return { ...out, state: "clock", message: "La date de l'ordinateur est antérieure à la dernière utilisation. Corrigez la date puis connectez-vous à Internet." };
  if (t.revoked) return { ...out, state: "revoked", message: "Licence révoquée par Mboka Tech : consultation seule." };
  if (now > new Date(terms.expiresAt).getTime()) return { ...out, state: "expired", message: "Licence expirée le " + String(terms.expiresAt).slice(0, 10) + " : consultation seule. Renouvelez-la auprès de Mboka Tech." };
  if (now > new Date(t.graceUntil).getTime()) return { ...out, state: "offline", message: "Aucun contrôle de licence depuis plus de 90 jours : connectez l'ordinateur à Internet. Consultation seule en attendant." };
  if (now > new Date(t.checkinDue).getTime()) {
    const left = Math.ceil((new Date(t.graceUntil).getTime() - now) / core.DAY);
    return { ...out, state: "grace", readOnly: false, daysLeft: left, message: `Contrôle de licence en retard : connectez l'ordinateur à Internet (encore ${left} jour(s) avant la consultation seule).` };
  }
  return { ...out, state: "ok", readOnly: false };
}

function touch() {
  const s = load(); const now = new Date().toISOString();
  if (!s.lastSeen || now > s.lastSeen) { s.lastSeen = now; try { persist(); } catch (e) {} }
}

async function call(pathname, body) {
  const r = await fetch(cfg.LICENCE_SERVER.replace(/\/+$/, "") + pathname, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
  let j = {}; try { j = await r.json(); } catch (e) {}
  if (!r.ok) throw Object.assign(new Error(j.error || ("Serveur de licence : erreur " + r.status)), { status: r.status });
  return j;
}

function acceptToken(j) {
  const t = core.verify(j.token, cfg.PUBLIC_KEY, "act");
  if (!t || t.fp !== fingerprint()) throw new Error("Réponse du serveur de licence invalide");
  state.token = j.token;
  if (j.rates && core.verify(j.rates, cfg.PUBLIC_KEY, "rates")) state.rates = j.rates;
  state.lastSeen = new Date().toISOString();
  persist();
}

async function activate(key) {
  const lic = core.verify(key, cfg.PUBLIC_KEY, "lic");
  if (!lic) throw Object.assign(new Error("Clé de licence invalide : vérifiez qu'elle a été copiée en entier."), { status: 400 });
  const j = await call("/api/licence/activate", { key: String(key).trim(), fp: fingerprint(), machineName: os.hostname(), appVersion: cfg.VERSION });
  load(); state.key = String(key).trim(); acceptToken(j);
  return status();
}
async function checkin() {
  const s = load(); if (!s.token) throw new Error("Licence non activée");
  const j = await call("/api/licence/checkin", { token: s.token, appVersion: cfg.VERSION });
  acceptToken(j); s.lastCheckinAttempt = new Date().toISOString(); s.lastCheckinError = null; persist();
  return status();
}
async function deactivate() {
  const s = load(); if (!s.token) return status();
  await call("/api/licence/deactivate", { token: s.token });
  delete s.token; persist();
  return status();
}
function noteCheckinError(msg) { const s = load(); s.lastCheckinAttempt = new Date().toISOString(); s.lastCheckinError = msg; try { persist(); } catch (e) {} }

function ratesBulletin() { const s = load(); return s.rates ? core.verify(s.rates, cfg.PUBLIC_KEY, "rates") : null; }
function markRatesApplied(version) { const s = load(); s.appliedRates = version; persist(); }
function appliedRates() { return load().appliedRates || 0; }
function lastCheckinInfo() { const s = load(); return { at: s.lastCheckinAttempt || null, error: s.lastCheckinError || null }; }

function token() { return load().token || null; }

module.exports = { token, status, activate, checkin, deactivate, touch, fingerprint, ratesBulletin, markRatesApplied, appliedRates, noteCheckinError, lastCheckinInfo };
