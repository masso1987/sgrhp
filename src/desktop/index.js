"use strict";
/*
 * Mode « version Windows » du serveur (MBOKA_DESKTOP=1, lancé par le programme Electron).
 * Le même serveur et la même application que portal.mboketech.com, plus :
 *  - écrans d'activation de licence et de première configuration (société + 1er administrateur),
 *  - lecture seule quand la licence est expirée, révoquée ou sans contrôle depuis trop longtemps,
 *  - limites de la licence (employés, utilisateurs, modules),
 *  - mention de licence sur les documents, relais mobile, bulletins de taux.
 * Aucune donnée de démonstration, aucun compte super-administrateur.
 */
const fs = require("fs");
const path = require("path");
const express = require("express");
const cfg = require("./config");
const lic = require("./licence");
const { db, save, id } = require("../store");

const T = cfg.TENANT;
const tenant = () => (db.tenants || []).find(t => t.id === T);
const setupDone = () => !!tenant() && db.users.some(u => u.tenantId === T && u.role === "ADM");
const fmtDate = (s) => String(s || "").slice(0, 10).split("-").reverse().join("/");

function stampText() {
  const s = lic.status();
  return s.lid ? `MBOKA Mon RH — logiciel sous licence n° ${s.lid} délivrée à ${s.holder}` : "";
}

/** Applique les conditions de la licence (modules) à la société. */
function syncTerms() {
  const s = lic.status(), t = tenant();
  if (!t || !s.terms) return;
  const mods = [...new Set(["hr", "careers", ...(s.terms.modules || [])])];
  if (JSON.stringify(t.modules || []) !== JSON.stringify(mods)) { t.modules = mods; save(); }
}

/* ---------------- Garde : lecture seule + limites ---------------- */
const ALWAYS = [/^\/api\/login$/, /^\/api\/logout$/, /^\/api\/forgot-password$/, /^\/api\/password\/first-change$/, /^\/api\/2fa\//,
  /^\/api\/me\/password$/, /^\/api\/desktop\//, /^\/api\/v1\/auth\//];
const activeEmployees = () => db.employees.filter(e => (e.tenantId || "t1") === T && !e.deletedAt && !require("../empState").isDormant(e)).length;
const activeUsers = () => db.users.filter(u => u.tenantId === T && u.active !== false).length;

function guard(req, res, next) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  const p = req.path.startsWith("/api") ? req.path : "/api" + req.path;
  if (ALWAYS.some(r => r.test(p))) return next();
  const s = lic.status();
  if (s.readOnly) return res.status(403).json({ error: s.message || "Licence non valable : consultation seule.", licence: s.state, readOnly: true });
  const t = s.terms || {};
  if (req.method === "POST" && p === "/api/employees" && t.maxEmployees && activeEmployees() >= t.maxEmployees)
    return res.status(403).json({ error: `Limite de la licence atteinte : ${t.maxEmployees} employés actifs. Contactez Mboka Tech pour l'étendre.` });
  if (req.method === "POST" && p === "/api/users" && t.maxUsers && activeUsers() >= t.maxUsers)
    return res.status(403).json({ error: `Limite de la licence atteinte : ${t.maxUsers} utilisateurs. Contactez Mboka Tech pour l'étendre.` });
  if (req.method === "POST" && /^\/api\/data\/import/.test(p) && t.maxEmployees && activeEmployees() >= t.maxEmployees)
    return res.status(403).json({ error: `Limite de la licence atteinte : ${t.maxEmployees} employés actifs.` });
  next();
}

/* ---------------- Routes /api/desktop ---------------- */
function adminOnly(req, res, next) {
  require("../auth").authenticate(req, res, () => {
    if (!req.user || !(req.user.role === "ADM" || (req.user.extraRoles || []).includes("ADM"))) return res.status(403).json({ error: "Réservé à l'administrateur" });
    next();
  });
}

function getPath(o, k) { return k.split(".").reduce((x, p) => (x == null ? undefined : x[p]), o); }
function setPath(o, k, v) { const ps = k.split("."); let x = o; for (const p of ps.slice(0, -1)) { if (!x[p] || typeof x[p] !== "object") x[p] = {}; x = x[p]; } x[ps[ps.length - 1]] = v; }
const RATE_KEYS = require("../licence/issuer").RATE_KEYS;

function router() {
  const r = express.Router();
  r.get("/state", (req, res) => {
    const s = lic.status(), t = tenant();
    res.json({ licence: { state: s.state, readOnly: s.readOnly, message: s.message || null, lid: s.lid || null, holder: s.holder || null, niu: s.niu || null,
      fingerprint: s.fingerprint, lastCheckinOk: s.lastCheckin || null,
      expiresAt: s.expiresAt || null, checkinDue: s.checkinDue || null, graceUntil: s.graceUntil || null, daysLeft: s.daysLeft,
      terms: s.terms ? { maxEmployees: s.terms.maxEmployees, maxUsers: s.terms.maxUsers, modules: s.terms.modules } : null,
      pendingKey: s.licence && !s.lid ? { lid: s.licence.lid, holder: s.licence.holder } : null },
      setupDone: setupDone(), company: t ? { name: t.name, niu: t.niu } : null, version: cfg.VERSION, server: cfg.LICENCE_SERVER,
      lastCheckin: lic.lastCheckinInfo(), usage: { employees: activeEmployees(), users: activeUsers() }, storage: require("../store").BACKEND,
      lan: require("./lan").status() });
  });
  // Écran « Base de données » : le lanceur vérifie ici la session avant tout changement (libre avant la 1re configuration).
  r.get("/storage-auth", (req, res, next) => setupDone() ? adminOnly(req, res, next) : next(),
    (req, res) => res.json({ ok: true, backend: require("../store").BACKEND }));
  // Activation : libre tant qu'aucune société n'est configurée (premier lancement) ; ensuite réservée à l'administrateur.
  r.post("/activate", (req, res, next) => setupDone() ? adminOnly(req, res, next) : next(), async (req, res) => {
    try {
      const before = lic.status();
      const after = await lic.activate((req.body || {}).key);
      if (setupDone() && before.niu && after.niu && before.niu !== after.niu) {
        return res.status(400).json({ error: "Cette licence a été délivrée à une autre société (NIU différent)." });
      }
      syncTerms(); restartRelay();
      res.json({ ok: true, state: after.state });
    } catch (e) { res.status(e.status && e.status < 500 ? e.status : 502).json({ error: e.message }); }
  });
  r.post("/checkin", adminOnly, async (req, res) => {
    try { await lic.checkin(); syncTerms(); restartRelay(); res.json({ ok: true, state: lic.status().state }); }
    catch (e) { lic.noteCheckinError(e.message); res.status(502).json({ error: e.message }); }
  });
  r.post("/deactivate", adminOnly, async (req, res) => {
    try { await lic.deactivate(); require("./relayClient").stop(); res.json({ ok: true }); }
    catch (e) { res.status(502).json({ error: e.message }); }
  });
  r.post("/setup", (req, res) => {
    if (setupDone()) return res.status(409).json({ error: "La société est déjà configurée." });
    const s = lic.status();
    if (s.readOnly) return res.status(403).json({ error: "Activez d'abord la licence." });
    const b = req.body || {};
    const { hash, passwordPolicy } = require("../auth");
    const req_ = ["legalForm", "hqCity", "legalRep", "email", "adminName", "adminEmail", "adminPassword"];
    for (const f of req_) if (!b[f] || !String(b[f]).trim()) return res.status(400).json({ error: "Champ obligatoire manquant : " + f });
    const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
    if (!EMAIL.test(b.email) || !EMAIL.test(b.adminEmail)) return res.status(400).json({ error: "Adresse e-mail invalide" });
    const pwErr = passwordPolicy(String(b.adminPassword)); if (pwErr) return res.status(400).json({ error: pwErr });
    if (b.adminPassword !== b.adminPassword2) return res.status(400).json({ error: "Les deux mots de passe ne sont pas identiques" });
    let t = tenant();
    if (!t) { t = { id: T, status: "ACTIVE", createdAt: new Date().toISOString(), createdBy: "desktop-setup" }; db.tenants.push(t); }
    Object.assign(t, { name: s.holder, niu: s.niu, legalForm: String(b.legalForm).slice(0, 40), rccm: String(b.rccm || "").slice(0, 60),
      cnpsEmployer: String(b.cnpsEmployer || "").slice(0, 40), hqAddress: String(b.hqAddress || "").slice(0, 200), hqCity: String(b.hqCity).slice(0, 80),
      bp: String(b.bp || "").slice(0, 20), phone: String(b.phone || "").slice(0, 40), email: String(b.email).trim().toLowerCase(),
      legalRep: String(b.legalRep).slice(0, 120), legalRepTitle: String(b.legalRepTitle || "Directeur Général").slice(0, 80), sector: String(b.sector || "").slice(0, 120),
      acronym: String(b.acronym || "").slice(0, 20), shareCapital: String(b.shareCapital || ""), website: "", logo: "" });
    syncTerms();
    require("../seed").seedTenantData(T);
    try { require("../seed").ensureLegalPermissionTypes(T); } catch (e) {}
    db.users.push({ id: id("usr"), tenantId: T, email: String(b.adminEmail).trim().toLowerCase(), fullName: String(b.adminName).trim(), role: "ADM",
      portfolioIds: [], active: true, confirmed: true, password: hash(String(b.adminPassword)), createdAt: new Date().toISOString() });
    save();
    try { require("../audit").audit({ id: "desktop-setup", role: "SYSTEM", tenantId: T }, "CREATED", "Tenant", T, { name: t.name, desktop: true }); } catch (e) {}
    res.status(201).json({ ok: true });
  });
  // Bulletins de taux publiés par Mboka Tech : affichés, appliqués seulement sur décision de l'administrateur.
  r.get("/rates", adminOnly, (req, res) => {
    const b = lic.ratesBulletin();
    if (!b) return res.json({ bulletin: null });
    const c = (db.payrollConfig || []).find(x => (x.tenantId || "t1") === T) || {};
    const rows = Object.entries(b.changes || {}).filter(([k]) => RATE_KEYS.includes(k)).map(([k, v]) => ({ key: k, current: getPath(c, k), proposed: v }));
    res.json({ bulletin: { version: b.version, title: b.title, notes: b.notes, effectiveFrom: b.effectiveFrom, publishedAt: b.publishedAt },
      applied: lic.appliedRates() >= b.version, rows });
  });
  r.post("/rates/apply", adminOnly, (req, res) => {
    const b = lic.ratesBulletin(); if (!b) return res.status(404).json({ error: "Aucun bulletin de taux" });
    if (Number((req.body || {}).version) !== b.version) return res.status(409).json({ error: "Le bulletin a changé, rechargez la page." });
    const c = (db.payrollConfig || []).find(x => (x.tenantId || "t1") === T);
    if (!c) return res.status(404).json({ error: "Configuration de paie introuvable (module Paie non activé ?)" });
    const before = {};
    for (const [k, v] of Object.entries(b.changes || {})) if (RATE_KEYS.includes(k)) { before[k] = getPath(c, k); setPath(c, k, JSON.parse(JSON.stringify(v))); }
    c.ratesBulletinVersion = b.version; save(); lic.markRatesApplied(b.version);
    try { require("../audit").audit(req.user, "CONFIG_CHANGED", "PayrollConfig", c.id, { ratesBulletin: b.version, before, after: b.changes }); } catch (e) {}
    res.json({ ok: true });
  });
  r.get("/relay", adminOnly, (req, res) => {
    const s = lic.status();
    res.json({ ...require("./relayClient").info(), mobileUrl: s.relayCode ? cfg.LICENCE_SERVER.replace(/\/+$/, "") + "/relay/" + s.relayCode : null });
  });
  return r;
}

/* ---------------- Montage dans server.js ---------------- */
let indexHtml = null;
function mount(app) {
  app.use("/desktop", express.static(path.join(__dirname, "ui"), { index: false }));
  app.use("/api/desktop", router());
  app.use("/api", guard);
  // Page d'accueil : licence → configuration → application (index.html + bandeau de licence).
  app.get(["/", "/index.html"], (req, res) => {
    const s = lic.status();
    if (["none", "invalid", "inactive"].includes(s.state)) return res.redirect("/desktop/licence.html");
    if (!setupDone()) return res.redirect("/desktop/setup.html");
    if (!indexHtml) {
      // Dernier </body> du fichier : les scripts de l'application contiennent aussi « </body> » dans des chaînes.
      const h = fs.readFileSync(path.join(require("../paths").ROOT, "public", "index.html"), "utf8"), i = h.lastIndexOf("</body>");
      indexHtml = h.slice(0, i) + '<script src="/desktop/banner.js"></script>' + h.slice(i);
    }
    res.setHeader("Cache-Control", "no-cache"); res.type("html").send(indexHtml);
  });
}

/* ---------------- Démarrage ---------------- */
let port = 0;
function restartRelay() {
  const rc = require("./relayClient"); const s = lic.status();
  if (s.readOnly || !s.relayCode) return rc.stop();
  rc.start(port, () => (lic.status().readOnly ? null : lic.token()));
}
async function tryCheckin() {
  const s = lic.status();
  if (!s.lid || s.state === "inactive") return;
  // Contrôle quand l'échéance approche (7 jours avant) ou est dépassée, ou en état clock/offline/revoked.
  const due = s.checkinDue ? new Date(s.checkinDue).getTime() - 7 * 24 * 3600e3 : 0;
  if (Date.now() < due && s.state === "ok") return;
  try { await lic.checkin(); syncTerms(); restartRelay(); console.log("[licence] contrôle en ligne OK"); }
  catch (e) { lic.noteCheckinError(e.message); console.warn("[licence] contrôle en ligne impossible :", e.message); }
}

function boot(listenPort) {
  port = listenPort;
  require("./stamp").install(stampText);
  if (tenant()) { require("../seed").seedTenantData(T); syncTerms(); }
  lic.touch(); setInterval(() => lic.touch(), 3600e3).unref();
  setTimeout(tryCheckin, 5000).unref(); setInterval(tryCheckin, 6 * 3600e3).unref();
  restartRelay();
  console.log(`[desktop] licence : ${lic.status().state} — données : ${cfg.ROOT_DIR}`);
}

module.exports = { mount, boot, guard, stampText };
