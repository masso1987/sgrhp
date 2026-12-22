/**
 * SGRHP — Mobile admin API (staff side). Under /api (staff JWT). Lets HR provision
 * employee app accounts, configure work sites & geofences, assign employees to sites,
 * and review GPS attendance & exceptions from the mobile app.
 */
const router = require("express").Router();
const crypto = require("crypto");
const { db, save, id, mine, stamp } = require("../store");
const { allow } = require("../rbac");
const { audit } = require("../audit");
const { hash } = require("../auth");
const path = require("path");
const now = () => new Date().toISOString();
const REQ_DIR = path.join(__dirname, "..", "..", "uploads", "requests");
const ATT_DIR = path.join(__dirname, "..", "..", "uploads", "attendance");

/* ---- Work schedule (per portefeuille) + pointage treatment ---- */
const DEFAULT_SCHEDULE = { startTime: "08:00", endTime: "17:30", breakMinutes: 90, dailyHours: 8, paysOvertime: false };
const TZ_OFFSET_MIN = Number(process.env.TZ_OFFSET_MIN || 60); // WAT (UTC+1) by default
function hmToMin(s) { const m = /^(\d{1,2}):(\d{2})/.exec(String(s || "")); return m ? (Number(m[1]) * 60 + Number(m[2])) : 0; }
function localMinOfDay(iso) { const d = new Date(new Date(iso).getTime() + TZ_OFFSET_MIN * 60000); return d.getUTCHours() * 60 + d.getUTCMinutes(); }
function schedOf(pf) {
  const w = (pf && pf.workSchedule) || {};
  return {
    startTime: w.startTime || DEFAULT_SCHEDULE.startTime,
    endTime: w.endTime || DEFAULT_SCHEDULE.endTime,
    breakMinutes: w.breakMinutes != null ? w.breakMinutes : DEFAULT_SCHEDULE.breakMinutes,
    dailyHours: w.dailyHours != null ? w.dailyHours : DEFAULT_SCHEDULE.dailyHours,
    paysOvertime: !!w.paysOvertime,
  };
}

/* ---------------- Employee app-account provisioning ---------------- */
router.get("/employees/:eid/app-account", allow("GPF", "ADM", "CD", "RJ"), (req, res) => {
  const acc = mine(db.empAccounts, req).find(a => a.employeeId === req.params.eid);
  if (!acc) return res.json({ provisioned: false });
  res.json({ provisioned: true, login: acc.login, active: acc.active !== false, mustChangePwd: !!acc.mustChangePwd, createdAt: acc.createdAt });
});
router.post("/employees/:eid/app-account", allow("GPF", "ADM"), (req, res) => {
  const emp = mine(db.employees, req).find(e => e.id === req.params.eid);
  if (!emp) return res.status(404).json({ error: "Employé introuvable" });
  if (mine(db.empAccounts, req).some(a => a.employeeId === emp.id)) return res.status(409).json({ error: "Compte déjà provisionné" });
  const login = (req.body && req.body.login) || emp.matricule || emp.email || ("EMP" + emp.id.slice(-5));
  if (mine(db.empAccounts, req).some(a => String(a.login).toLowerCase() === String(login).toLowerCase())) return res.status(409).json({ error: "Cet identifiant existe déjà" });
  const tempPwd = (req.body && req.body.password) || crypto.randomBytes(4).toString("hex"); // 8 hex chars
  const acc = stamp({ id: id("acc"), employeeId: emp.id, login: String(login), password: hash(tempPwd), mustChangePwd: true, active: true, createdBy: req.user.id, createdAt: now() }, req);
  db.empAccounts.push(acc); save();
  audit(req.user, "PROVISIONED", "EmpAccount", acc.id, { employeeId: emp.id, login: acc.login });
  res.status(201).json({ ok: true, login: acc.login, temporary_password: tempPwd, note: "Communiquez ces identifiants à l'employé. Il devra changer le mot de passe à la première connexion." });
});
router.post("/employees/:eid/app-account/reset", allow("GPF", "ADM"), (req, res) => {
  const acc = mine(db.empAccounts, req).find(a => a.employeeId === req.params.eid);
  if (!acc) return res.status(404).json({ error: "Compte non provisionné" });
  const tempPwd = crypto.randomBytes(4).toString("hex");
  acc.password = hash(tempPwd); acc.mustChangePwd = true; acc.active = true;
  for (const s of (db.empSessions || [])) if (s.accountId === acc.id) s.revoked = true; // revoke sessions
  save(); audit(req.user, "RESET_PWD", "EmpAccount", acc.id, {});
  res.json({ ok: true, login: acc.login, temporary_password: tempPwd });
});
router.delete("/employees/:eid/app-account", allow("GPF", "ADM"), (req, res) => {
  const acc = mine(db.empAccounts, req).find(a => a.employeeId === req.params.eid);
  if (!acc) return res.status(404).json({ error: "Compte non provisionné" });
  acc.active = false; for (const s of (db.empSessions || [])) if (s.accountId === acc.id) s.revoked = true;
  save(); audit(req.user, "DEACTIVATED", "EmpAccount", acc.id, {});
  res.json({ ok: true });
});

/* ---------------- Sites & geofences ---------------- */
router.get("/sites", allow("ADM"), (req, res) => {
  res.json(mine(db.sites, req).slice().sort((a, b) => String(a.name).localeCompare(String(b.name))).map(s => Object.assign({}, s,
    { assigned: mine(db.siteAssignments, req).filter(x => x.siteId === s.id).length })));
});
router.post("/sites", allow("ADM"), (req, res) => {
  const b = req.body || {};
  if (!b.name || !Number.isFinite(Number(b.lat)) || !Number.isFinite(Number(b.lng))) return res.status(400).json({ error: "Nom, latitude et longitude requis" });
  const s = stamp({ id: id("site"), name: String(b.name), lat: Number(b.lat), lng: Number(b.lng), radiusM: Number(b.radiusM) || 100, active: b.active !== false, createdAt: now() }, req);
  db.sites.push(s); save(); audit(req.user, "CREATED", "Site", s.id, { name: s.name });
  res.status(201).json(s);
});
router.put("/sites/:id", allow("ADM"), (req, res) => {
  const s = mine(db.sites, req).find(x => x.id === req.params.id); if (!s) return res.status(404).json({ error: "Site introuvable" });
  const b = req.body || {};
  if (b.name != null) s.name = String(b.name);
  if (b.lat != null && Number.isFinite(Number(b.lat))) s.lat = Number(b.lat);
  if (b.lng != null && Number.isFinite(Number(b.lng))) s.lng = Number(b.lng);
  if (b.radiusM != null) s.radiusM = Number(b.radiusM) || 100;
  if (b.active != null) s.active = !!b.active;
  save(); res.json(s);
});
router.delete("/sites/:id", allow("ADM"), (req, res) => {
  const s = mine(db.sites, req).find(x => x.id === req.params.id); if (!s) return res.status(404).json({ error: "Introuvable" });
  db.sites.splice(db.sites.indexOf(s), 1);
  db.siteAssignments = db.siteAssignments.filter(a => a.siteId !== s.id);
  save(); res.json({ ok: true });
});
router.post("/sites/:id/assign", allow("ADM"), (req, res) => {
  const s = mine(db.sites, req).find(x => x.id === req.params.id); if (!s) return res.status(404).json({ error: "Site introuvable" });
  const eid = req.body && req.body.employeeId; if (!eid) return res.status(400).json({ error: "employeeId requis" });
  if (mine(db.siteAssignments, req).some(a => a.siteId === s.id && a.employeeId === eid)) return res.json({ ok: true });
  db.siteAssignments.push(stamp({ id: id("sasg"), siteId: s.id, employeeId: eid, createdAt: now() }, req)); save();
  res.json({ ok: true });
});
/* Affecter TOUT un portefeuille à un site : tous les employés (non archivés, non
 * en sommeil) du portefeuille sont liés au site. Les retraits individuels restent
 * possibles ensuite via /sites/:id/assign/:eid. */
router.post("/sites/:id/assign-portfolio", allow("ADM"), (req, res) => {
  const s = mine(db.sites, req).find(x => x.id === req.params.id); if (!s) return res.status(404).json({ error: "Site introuvable" });
  const pf = req.body && req.body.portfolioId; if (!pf) return res.status(400).json({ error: "portfolioId requis" });
  const { isDormant } = require("../empState");
  const emps = mine(db.employees, req).filter(e => e.portfolioId === pf
    && String(e.status || "").toUpperCase() !== "ARCHIVED" && !isDormant(e));
  const already = new Set(mine(db.siteAssignments, req).filter(a => a.siteId === s.id).map(a => a.employeeId));
  let added = 0;
  for (const e of emps) { if (already.has(e.id)) continue; db.siteAssignments.push(stamp({ id: id("sasg"), siteId: s.id, employeeId: e.id, createdAt: now() }, req)); added++; }
  if (added) save();
  audit(req.user, "SITE_ASSIGN_PORTFOLIO", "Site", s.id, { portfolioId: pf, added });
  res.json({ ok: true, added, total: emps.length });
});
router.delete("/sites/:id/assign/:eid", allow("ADM"), (req, res) => {
  db.siteAssignments = db.siteAssignments.filter(a => !((a.tenantId || "t1") === (req.user.tenantId || "t1") && a.siteId === req.params.id && a.employeeId === req.params.eid));
  save(); res.json({ ok: true });
});
/* Employees assigned to a site (for the web assignment manager). */
router.get("/sites/:id/assignments", allow("ADM"), (req, res) => {
  const empById = {}; mine(db.employees, req).forEach(e => { empById[e.id] = e; });
  const list = mine(db.siteAssignments, req).filter(a => a.siteId === req.params.id).map(a => {
    const e = empById[a.employeeId] || {};
    return { employeeId: a.employeeId, name: `${String(e.lastName||"").toUpperCase()} ${e.firstName||""}`.trim(), matricule: e.matricule || "" };
  });
  res.json(list);
});

/* ---------------- Attendance selfie config + photo ---------------- */
router.get("/attendance-config", allow("GPF", "ADM", "CD", "RJ"), (req, res) => {
  const t = (db.tenants || []).find(x => x.id === (req.user.tenantId || "t1"));
  res.json({ selfieRequired: !!(t && t.attSelfieRequired) });
});
router.put("/attendance-config", allow("ADM"), (req, res) => {
  const t = (db.tenants || []).find(x => x.id === (req.user.tenantId || "t1"));
  if (!t) return res.status(404).json({ error: "Organisation introuvable" });
  t.attSelfieRequired = !!(req.body && req.body.selfieRequired); save();
  audit(req.user, "CONFIG_CHANGED", "Tenant", t.id, { attSelfieRequired: t.attSelfieRequired });
  res.json({ selfieRequired: t.attSelfieRequired });
});
router.get("/attendance/:id/photo", allow("GPF", "ADM", "CD", "RJ"), (req, res) => {
  const a = mine(db.attendance, req).find(x => x.id === req.params.id);
  if (!a || !a.photo) return res.status(404).json({ error: "Aucune photo" });
  res.sendFile(path.join(ATT_DIR, a.photo));
});

/* ---------------- Attendance review ---------------- */
router.get("/attendance/review", allow("GPF", "ADM", "CD", "RJ"), (req, res) => {
  const { from, to, status } = req.query;
  const empById = {}; mine(db.employees, req).forEach(e => { empById[e.id] = e; });
  const siteById = {}; mine(db.sites, req).forEach(s => { siteById[s.id] = s; });
  const pfById = {}; mine(db.portfolios, req).forEach(p => { pfById[p.id] = p; });
  let list = mine(db.attendance, req);
  if (from) list = list.filter(a => (a.serverTs || "") >= from);
  if (to) list = list.filter(a => (a.serverTs || "") <= to + "T23:59:59");
  if (status) list = list.filter(a => a.status === status);
  // Tri groupé : portefeuille, puis employé (ordre alphabétique), puis date décroissante.
  list = list.sort((a, b) => {
    const ea = empById[a.employeeId] || {}, eb = empById[b.employeeId] || {};
    const pa = (pfById[ea.portfolioId] || {}).name || "~", pb = (pfById[eb.portfolioId] || {}).name || "~";
    return pa.localeCompare(pb, "fr", { sensitivity: "base" })
      || `${ea.lastName || ""} ${ea.firstName || ""}`.localeCompare(`${eb.lastName || ""} ${eb.firstName || ""}`, "fr", { sensitivity: "base" })
      || (b.serverTs || "").localeCompare(a.serverTs || "");
  }).slice(0, 1000);
  res.json(list.map(a => { const e = empById[a.employeeId] || {}; const s = siteById[a.siteId] || {};
    return { id: a.id, employee: `${String(e.lastName||"").toUpperCase()} ${e.firstName||""}`.trim(), matricule: e.matricule || "", type: a.type,
      portfolio: (pfById[e.portfolioId] || {}).name || "", portfolioId: e.portfolioId || "",
      server_ts: a.serverTs, received_ts: a.receivedTs || a.serverTs, client_ts: a.clientTs,
      time_source: a.timeSource || "SERVER", time_flag: a.timeFlag || null,
      site: s.name || "", lat: a.lat, lng: a.lng, accuracy: a.accuracy, distance_m: a.distanceM,
      status: a.status, exception_reason: a.exceptionReason || null, resolved: !!a.resolved, has_photo: !!a.photo,
      // pointage fait par un superviseur (GPF ou chef d'équipe) pour ce salarié : « pointé par … »
      by_supervisor: a.source === "SUPERVISOR" ? (`${String((empById[a.onBehalfOf] || {}).lastName || "").toUpperCase()} ${(empById[a.onBehalfOf] || {}).firstName || ""}`.trim() || "superviseur") : null }; }));
});
router.post("/attendance/:id/resolve", allow("GPF", "ADM", "CD"), (req, res) => {
  const a = mine(db.attendance, req).find(x => x.id === req.params.id); if (!a) return res.status(404).json({ error: "Introuvable" });
  a.resolved = true; a.resolvedBy = req.user.id; a.resolvedAt = now(); a.resolveNote = String((req.body && req.body.note) || "").slice(0, 240);
  if (req.body && req.body.markNormal) a.status = "NORMAL";
  save(); audit(req.user, "RESOLVED", "Attendance", a.id, { reason: a.exceptionReason });
  res.json({ ok: true });
});
/* Edit / delete a raw pointage (GPF/ADM) — traced in the audit log. */
router.put("/attendance/:id", allow("GPF", "ADM", "CD"), (req, res) => {
  const a = mine(db.attendance, req).find(x => x.id === req.params.id);
  if (!a) return res.status(404).json({ error: "Pointage introuvable" });
  const b = req.body || {};
  if (b.serverTs) { const d = new Date(b.serverTs); if (isNaN(d)) return res.status(400).json({ error: "Horodatage invalide" }); a.serverTs = d.toISOString(); }
  if (b.type && ["IN", "OUT"].includes(b.type)) a.type = b.type;
  if (b.status && ["NORMAL", "EXCEPTION"].includes(b.status)) a.status = b.status;
  a.editedBy = req.user.id; a.editedAt = now();
  save(); audit(req.user, "EDITED", "Attendance", a.id, { serverTs: a.serverTs, type: a.type });
  res.json({ ok: true });
});
router.delete("/attendance/:id", allow("GPF", "ADM", "CD"), (req, res) => {
  const a = mine(db.attendance, req).find(x => x.id === req.params.id);
  if (!a) return res.status(404).json({ error: "Pointage introuvable" });
  db.attendance = db.attendance.filter(x => !((x.tenantId || "t1") === (req.user.tenantId || "t1") && x.id === req.params.id));
  save(); audit(req.user, "DELETED", "Attendance", a.id, {});
  res.json({ ok: true });
});

/* ---------------- Employee requests (AVI / acompte) from the mobile app ---------------- */
router.get("/emp-requests", allow("GPF", "ADM", "CD", "RJ"), (req, res) => {
  const empById = {}; mine(db.employees, req).forEach(e => { empById[e.id] = e; });
  const status = req.query.status;
  let list = (db.empRequests || []).filter(r => (r.tenantId || "t1") === (req.user.tenantId || "t1"));
  if (status) list = list.filter(r => r.status === status);
  if (req.query.type) list = list.filter(r => r.type === req.query.type);
  list = list.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  res.json(list.map(r => { const e = empById[r.employeeId] || {};
    return { id: r.id, type: r.type, status: r.status, amount: r.amount || null, reason: r.reason || "", bankName: r.bankName || "",
      decisionNote: r.decisionNote || "", createdAt: r.createdAt, hasAttachment: !!r.attachment,
      employee: `${String(e.lastName||"").toUpperCase()} ${e.firstName||""}`.trim(), matricule: e.matricule || "" }; }));
});
router.get("/emp-requests/:id/attachment", allow("GPF", "ADM", "CD", "RJ"), (req, res) => {
  const r = (db.empRequests || []).find(x => (x.tenantId || "t1") === (req.user.tenantId || "t1") && x.id === req.params.id);
  if (!r || !r.attachment) return res.status(404).json({ error: "Pièce introuvable" });
  const _p = require("../safePath").inside(REQ_DIR, r.attachment.storedAs); if (!_p) return res.status(404).json({ error: "Fichier introuvable" });
  res.download(_p, r.attachment.fileName);
});
router.post("/emp-requests/:id/handle", allow("GPF", "ADM", "CD"), (req, res) => {
  const r = (db.empRequests || []).find(x => (x.tenantId || "t1") === (req.user.tenantId || "t1") && x.id === req.params.id);
  if (!r) return res.status(404).json({ error: "Introuvable" });
  r.status = "HANDLED"; r.handledBy = req.user.id; r.handledAt = now(); r.decisionNote = String((req.body && req.body.note) || "").slice(0, 300);
  save(); audit(req.user, "HANDLED", "EmpRequest", r.id, { type: r.type });
  try { require("../push").send(db, req.user.tenantId, [r.employeeId], "Demande traitée", `Votre demande (${r.type === "AVI" ? "AVI" : "acompte"}) a été traitée.`, { type: "request", id: r.id }).catch(() => {}); } catch (e) {}
  res.json({ ok: true });
});
router.post("/emp-requests/:id/reject", allow("GPF", "ADM", "CD"), (req, res) => {
  const r = (db.empRequests || []).find(x => (x.tenantId || "t1") === (req.user.tenantId || "t1") && x.id === req.params.id);
  if (!r) return res.status(404).json({ error: "Introuvable" });
  r.status = "REJECTED"; r.handledBy = req.user.id; r.handledAt = now(); r.decisionNote = String((req.body && req.body.note) || "").slice(0, 300);
  save(); audit(req.user, "REJECTED", "EmpRequest", r.id, { type: r.type });
  try { require("../push").send(db, req.user.tenantId, [r.employeeId], "Demande rejetée", `Votre demande (${r.type === "AVI" ? "AVI" : "acompte"}) a été rejetée.`, { type: "request", id: r.id }).catch(() => {}); } catch (e) {}
  res.json({ ok: true });
});

/* ---------------- Astuces RH (HR tips feed for the mobile app) ---------------- */
router.get("/hr-tips", allow("GPF", "ADM", "CD", "RJ", "RQ", "UI"), (req, res) => {
  db.hrTips = db.hrTips || [];
  const readsByTip = {}; (db.hrTipReads || []).filter(r => (r.tenantId || "t1") === (req.user.tenantId || "t1")).forEach(r => { readsByTip[r.tipId] = (readsByTip[r.tipId] || 0) + 1; });
  res.json(mine(db.hrTips, req).slice().sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))
    .map(t => Object.assign({}, t, { readCount: readsByTip[t.id] || 0 })));
});
/* Who has opened a given astuce (GPF/RQ/ADM). */
router.get("/hr-tips/:id/reads", allow("GPF", "ADM", "RQ"), (req, res) => {
  const empById = {}; mine(db.employees, req).forEach(e => { empById[e.id] = e; });
  const list = (db.hrTipReads || []).filter(r => (r.tenantId || "t1") === (req.user.tenantId || "t1") && r.tipId === req.params.id)
    .sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")));
  res.json(list.map(r => { const e = empById[r.employeeId] || {}; return { employee: `${String(e.lastName||"").toUpperCase()} ${e.firstName||""}`.trim(), matricule: e.matricule || "", at: r.at }; }));
});
/* Acompte window (deadline day of month) — per tenant, admin-configurable. */
router.get("/acompte-config", allow("GPF", "ADM", "CD", "RJ"), (req, res) => {
  const t = (db.tenants || []).find(x => x.id === (req.user.tenantId || "t1"));
  const d = t && parseInt(t.acompteDeadlineDay, 10);
  res.json({ deadlineDay: (d >= 1 && d <= 28) ? d : 12 });
});
router.put("/acompte-config", allow("ADM"), (req, res) => {
  const t = (db.tenants || []).find(x => x.id === (req.user.tenantId || "t1"));
  if (!t) return res.status(404).json({ error: "Organisation introuvable" });
  const d = parseInt(req.body && req.body.deadlineDay, 10);
  if (!(d >= 1 && d <= 28)) return res.status(400).json({ error: "Le jour limite doit être compris entre 1 et 28." });
  t.acompteDeadlineDay = d; save(); audit(req.user, "CONFIG_CHANGED", "Tenant", t.id, { acompteDeadlineDay: d });
  res.json({ deadlineDay: d });
});
router.post("/hr-tips", allow("GPF", "ADM", "RQ"), (req, res) => {
  db.hrTips = db.hrTips || [];
  const b = req.body || {};
  if (!b.title || !b.body) return res.status(400).json({ error: "Titre et contenu requis." });
  const t = stamp({ id: id("tip"), title: String(b.title).slice(0, 160), body: String(b.body).slice(0, 8000), active: b.active !== false, author: req.user.fullName || req.user.email || "", createdAt: now() }, req);
  db.hrTips.push(t); save(); audit(req.user, "CREATED", "HrTip", t.id, {});
  if (t.active) try { require("../push").send(db, req.user.tenantId, null, "Nouvelle astuce RH", t.title, { type: "tip", id: t.id }).catch(() => {}); } catch (e) {}
  res.status(201).json(t);
});
router.put("/hr-tips/:id", allow("GPF", "ADM", "RQ"), (req, res) => {
  const t = mine(db.hrTips, req).find(x => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: "Introuvable" });
  const b = req.body || {};
  if (b.title != null) t.title = String(b.title).slice(0, 160);
  if (b.body != null) t.body = String(b.body).slice(0, 8000);
  if (b.active != null) t.active = !!b.active;
  save(); res.json(t);
});
router.delete("/hr-tips/:id", allow("GPF", "ADM", "RQ"), (req, res) => {
  db.hrTips = (db.hrTips || []).filter(x => !((x.tenantId || "t1") === (req.user.tenantId || "t1") && x.id === req.params.id));
  save(); res.json({ ok: true });
});

/* ---------------- Work schedules (per portefeuille) ---------------- */
router.get("/work-schedules", allow("GPF", "ADM", "CD", "RJ"), (req, res) => {
  res.json(mine(db.portfolios, req).slice().sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "fr"))
    .map(p => Object.assign({ portfolioId: p.id, portfolioName: p.name }, schedOf(p))));
});
router.put("/work-schedules/:pid", allow("ADM"), (req, res) => {
  const p = mine(db.portfolios, req).find(x => x.id === req.params.pid);
  if (!p) return res.status(404).json({ error: "Portefeuille introuvable" });
  const b = req.body || {}; const w = p.workSchedule || {};
  if (b.startTime != null) w.startTime = String(b.startTime).slice(0, 5);
  if (b.endTime != null) w.endTime = String(b.endTime).slice(0, 5);
  if (b.breakMinutes != null) w.breakMinutes = Math.max(0, parseInt(b.breakMinutes, 10) || 0);
  if (b.dailyHours != null) w.dailyHours = Math.max(1, Math.min(24, Number(b.dailyHours) || 8));
  if (b.paysOvertime != null) w.paysOvertime = !!b.paysOvertime;
  p.workSchedule = w; save(); audit(req.user, "CONFIG_CHANGED", "Portfolio", p.id, { workSchedule: w });
  res.json(Object.assign({ portfolioId: p.id, portfolioName: p.name }, schedOf(p)));
});

/* ---------------- Pointage treatment: monthly presence per employee ----------------
 * A day counts as present only with a check-IN and a check-OUT. Early arrival adds no
 * hours (clamped to scheduled start); the break is deducted; overtime = hours past the
 * scheduled end, counted only for portefeuilles flagged paysOvertime. Read-only report
 * (GPF reviews/exports for the bordereau); does NOT write payroll. */
router.get("/attendance/treatment", allow("GPF", "ADM", "CD", "RJ"), (req, res) => {
  const period = String(req.query.period || "").slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(period)) return res.status(400).json({ error: "Période requise (AAAA-MM)." });
  const pfById = {}; mine(db.portfolios, req).forEach(p => { pfById[p.id] = p; });
  const empById = {}; mine(db.employees, req).forEach(e => { empById[e.id] = e; });
  const list = mine(db.attendance, req).filter(a => (a.serverTs || "").slice(0, 7) === period);
  const byEmp = {};
  for (const a of list) { const d = (a.serverTs || "").slice(0, 10); byEmp[a.employeeId] = byEmp[a.employeeId] || {}; (byEmp[a.employeeId][d] = byEmp[a.employeeId][d] || []).push(a); }
  const out = [];
  for (const eid of Object.keys(byEmp)) {
    const e = empById[eid] || {}; const sch = schedOf(pfById[e.portfolioId]);
    const sStart = hmToMin(sch.startTime), sEnd = hmToMin(sch.endTime);
    let presentDays = 0, incompleteDays = 0, exceptionDays = 0, workedMin = 0, otMin = 0;
    const days = byEmp[eid];
    for (const d of Object.keys(days)) {
      const punches = days[d].sort((x, y) => (x.serverTs || "").localeCompare(y.serverTs || ""));
      const cin = punches.find(p => p.type === "IN"); const cout = [...punches].reverse().find(p => p.type === "OUT");
      if (punches.some(p => p.status === "EXCEPTION" && !p.resolved)) exceptionDays++;
      if (cin && cout) {
        presentDays++;
        const inMin = localMinOfDay(cin.serverTs), outMin = localMinOfDay(cout.serverTs);
        const effStart = Math.max(inMin, sStart);
        if (sch.paysOvertime) {
          const net = Math.max(0, outMin - effStart - sch.breakMinutes);
          const reg = Math.min(net, sch.dailyHours * 60); const ot = Math.max(0, net - sch.dailyHours * 60);
          workedMin += reg + ot; otMin += ot;
        } else {
          const effEnd = Math.min(outMin, sEnd);
          workedMin += Math.max(0, effEnd - effStart - sch.breakMinutes);
        }
      } else { incompleteDays++; }
    }
    out.push({ employeeId: eid, employee: `${String(e.lastName||"").toUpperCase()} ${e.firstName||""}`.trim(), matricule: e.matricule || "",
      portfolio: (pfById[e.portfolioId] || {}).name || "", paysOvertime: sch.paysOvertime,
      presentDays, incompleteDays, exceptionDays,
      workedHours: Math.round(workedMin / 6) / 10, otHours: Math.round(otMin / 6) / 10 });
  }
  out.sort((a, b) => String(a.employee).localeCompare(String(b.employee), "fr"));
  res.json({ period, scheduleDefault: DEFAULT_SCHEDULE, items: out });
});

/* ---------------- Generic Excel export (from a displayed table) ---------------- */
router.post("/export-xlsx", allow("GPF", "ADM", "CD", "RJ", "RQ", "UI", "SADM"), (req, res) => {
  const XLSX = require("xlsx");
  const b = req.body || {};
  const headers = Array.isArray(b.headers) ? b.headers : [];
  const rows = Array.isArray(b.rows) ? b.rows : [];
  const name = String(b.filename || "export").replace(/[^\w.\-]/g, "_").slice(0, 60) || "export";
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([headers, ...rows]), String(b.sheet || "Données").replace(/[^\w ]/g, "").slice(0, 28) || "Donnees");
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  res.setHeader("Content-Disposition", `attachment; filename="${name}.xlsx"`);
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.send(buf);
});

/* ---------------- Superviseurs mobiles (un employé pointe pour son équipe) ---------------- */
// Affecte un superviseur (employé) à un employé. Le superviseur voit alors cet employé dans « Mon équipe ».
router.put("/employees/:eid/supervisor", allow("GPF", "ADM"), (req, res) => {
  const e = mine(db.employees, req).find(x => x.id === req.params.eid);
  if (!e) return res.status(404).json({ error: "Employé introuvable" });
  const sid = (req.body && req.body.supervisorEmpId) || null;
  if (sid) { const sup = mine(db.employees, req).find(x => x.id === sid); if (!sup) return res.status(400).json({ error: "Superviseur introuvable" });
    if (sid === e.id) return res.status(400).json({ error: "Un employé ne peut pas être son propre superviseur." }); }
  e.supervisorEmpId = sid; save();
  audit(req.user, "CONFIG_CHANGED", "Employee", e.id, { supervisorEmpId: sid });
  res.json({ ok: true, supervisorEmpId: sid });
});
// Membres de l'équipe d'un superviseur (direct + portefeuilles + employés rattachés).
router.get("/employees/:eid/team", allow("GPF", "ADM", "CD", "RJ"), (req, res) => {
  const list = require("../empState").supervisedEmployees(db, req.user.tenantId || "t1", req.params.eid);
  res.json(list.map(x => ({ id: x.id, matricule: x.matricule || "", name: `${String(x.lastName||"").toUpperCase()} ${x.firstName||""}`.trim() })));
});
// Marquer / démarquer un employé comme « superviseur terrain » (voit l'écran équipe sur mobile).
router.put("/employees/:eid/field-supervisor", allow("GPF", "ADM"), (req, res) => {
  const e = mine(db.employees, req).find(x => x.id === req.params.eid);
  if (!e) return res.status(404).json({ error: "Employé introuvable" });
  e.fieldSupervisor = !!(req.body && req.body.enabled);
  save(); audit(req.user, "CONFIG_CHANGED", "Employee", e.id, { fieldSupervisor: e.fieldSupervisor });
  res.json({ ok: true, fieldSupervisor: e.fieldSupervisor });
});
/* ---------------- Liens de supervision (portefeuille OU employé → superviseur) ---------------- */
router.get("/supervisions", allow("GPF", "ADM", "CD", "RJ"), (req, res) => {
  const pfById = {}; mine(db.portfolios, req).forEach(p => { pfById[p.id] = p; });
  const empById = {}; mine(db.employees, req).forEach(e => { empById[e.id] = e; });
  const nm = e => e ? `${String(e.lastName||"").toUpperCase()} ${e.firstName||""}`.trim() : "";
  const filt = req.query.supervisorEmpId;
  let list = mine(db.supervisions, req);
  if (filt) list = list.filter(s => s.supervisorEmpId === filt);
  res.json(list.map(s => ({ id: s.id, supervisorEmpId: s.supervisorEmpId, supervisor: nm(empById[s.supervisorEmpId]),
    scope: s.scope, targetId: s.targetId,
    targetLabel: s.scope === "PORTFOLIO" ? ((pfById[s.targetId] || {}).name || s.targetId) : nm(empById[s.targetId]) })));
});
/* Liste des superviseurs : comptes web GPF (liés ou non à leur fiche employé) + chefs d'équipe (employés). */
router.get("/supervisors", allow("GPF", "ADM", "CD", "RJ"), (req, res) => {
  const empById = {}; mine(db.employees, req).forEach(e => { empById[e.id] = e; });
  const pfById = {}; mine(db.portfolios, req).forEach(p => { pfById[p.id] = p; });
  const nm = e => e ? `${String(e.lastName||"").toUpperCase()} ${e.firstName||""}`.trim() : "";
  const st = require("../empState"); const tid = req.user.tenantId || "t1";
  const gpfs = mine(db.users, req).filter(u => (u.role === "GPF" || (u.extraRoles || []).includes("GPF")) && u.active !== false).map(u => ({ kind: "GPF", userId: u.id, name: u.fullName || u.email, email: u.email,
    employeeId: u.employeeId && empById[u.employeeId] ? u.employeeId : null, employeeName: u.employeeId ? nm(empById[u.employeeId]) : "",
    portfolios: (u.portfolioIds || []).map(id => (pfById[id] || {}).name).filter(Boolean),
    teamSize: u.employeeId ? st.supervisedEmployees(db, tid, u.employeeId).length : 0 }));
  const linked = new Set(gpfs.map(g => g.employeeId).filter(Boolean));
  const leaders = mine(db.employees, req).filter(e => !linked.has(e.id) && String(e.status || "").toUpperCase() !== "ARCHIVED"
    && (e.fieldSupervisor === true || mine(db.supervisions, req).some(s => s.supervisorEmpId === e.id) || mine(db.employees, req).some(x => x.supervisorEmpId === e.id)))
    .map(e => ({ kind: "LEADER", employeeId: e.id, name: nm(e), matricule: e.matricule || "", teamSize: st.supervisedEmployees(db, tid, e.id).length }));
  res.json({ gpf: gpfs.sort((a, b) => a.name.localeCompare(b.name, "fr")), leaders: leaders.sort((a, b) => a.name.localeCompare(b.name, "fr")) });
});
/* Lier un compte web GPF à sa fiche employé : il se connecte alors à l'application mobile avec son email et
 * son mot de passe web, pointe pour lui-même et pour son équipe (portefeuilles gérés + périmètres). ADM seulement. */
router.put("/supervisors/gpf/:uid/employee", allow("ADM"), (req, res) => {
  const u = mine(db.users, req).find(x => x.id === req.params.uid && (x.role === "GPF" || (x.extraRoles || []).includes("GPF")));
  if (!u) return res.status(404).json({ error: "Compte GPF introuvable" });
  const eid = (req.body || {}).employeeId || null;
  if (eid) {
    const e = mine(db.employees, req).find(x => x.id === eid);
    if (!e) return res.status(400).json({ error: "Fiche employé introuvable" });
    const other = mine(db.users, req).find(x => x.id !== u.id && x.employeeId === eid);
    if (other) return res.status(409).json({ error: "Cette fiche employé est déjà liée au compte de " + (other.fullName || other.email) });
  }
  const before = u.employeeId || null; u.employeeId = eid; save();
  audit(req.user, "UPDATED", "User", u.id, { employeeLink: { before, after: eid } });
  res.json({ ok: true, userId: u.id, employeeId: eid });
});
router.post("/supervisions", allow("GPF", "ADM"), (req, res) => {
  const b = req.body || {};
  const sup = mine(db.employees, req).find(x => x.id === b.supervisorEmpId);
  if (!sup) return res.status(400).json({ error: "Superviseur (employé) introuvable" });
  // EXCLUDE : retirer un employé de l'équipe (par ex. d'un portefeuille géré par le GPF).
  const scope = b.scope === "PORTFOLIO" ? "PORTFOLIO" : b.scope === "EXCLUDE" ? "EXCLUDE" : "EMPLOYEE";
  if (!b.targetId) return res.status(400).json({ error: "Cible requise" });
  if (scope === "PORTFOLIO" && !mine(db.portfolios, req).some(p => p.id === b.targetId)) return res.status(400).json({ error: "Portefeuille introuvable" });
  if (scope === "EMPLOYEE" || scope === "EXCLUDE") {
    if (b.targetId === sup.id) return res.status(400).json({ error: "Un superviseur ne se supervise pas lui-même." });
    if (!mine(db.employees, req).some(e => e.id === b.targetId)) return res.status(400).json({ error: "Employé cible introuvable" });
  }
  if (mine(db.supervisions, req).some(s => s.supervisorEmpId === sup.id && s.scope === scope && s.targetId === b.targetId))
    return res.json({ ok: true, duplicate: true });
  const rec = stamp({ id: id("sup"), supervisorEmpId: sup.id, scope, targetId: b.targetId, createdAt: now() }, req);
  db.supervisions.push(rec); sup.fieldSupervisor = true; save();
  audit(req.user, "CREATED", "Supervision", rec.id, { supervisorEmpId: sup.id, scope, targetId: b.targetId });
  res.status(201).json(rec);
});
router.delete("/supervisions/:id", allow("GPF", "ADM"), (req, res) => {
  const s = mine(db.supervisions, req).find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: "Introuvable" });
  db.supervisions.splice(db.supervisions.indexOf(s), 1); save();
  res.json({ ok: true });
});

/* ---------------- Terminaux de pointage (bornes sur site) ---------------- */
const _rnd = (n) => crypto.randomBytes(n).toString("hex");
const _termCode = () => String(Math.floor(100000 + Math.random() * 900000)); // code à 6 chiffres
router.get("/terminals", allow("ADM", "GPF", "CD", "RJ"), (req, res) => {
  const sites = mine(db.sites, req);
  res.json(mine(db.terminals, req).map(t => Object.assign({}, t, { siteName: (sites.find(s => s.id === t.siteId) || {}).name || "" })));
});
router.post("/terminals", allow("ADM"), (req, res) => {
  const b = req.body || {};
  const site = mine(db.sites, req).find(s => s.id === b.siteId);
  if (!site) return res.status(400).json({ error: "Site requis" });
  const t = stamp({ id: id("term"), siteId: site.id, label: String(b.label || site.name || "Borne").slice(0, 60),
    code: _termCode(), token: _rnd(24), active: true, createdAt: now() }, req);
  db.terminals.push(t); save();
  audit(req.user, "CREATED", "Terminal", t.id, { siteId: site.id, label: t.label });
  res.status(201).json(t);
});
router.put("/terminals/:id", allow("ADM"), (req, res) => {
  const t = mine(db.terminals, req).find(x => x.id === req.params.id); if (!t) return res.status(404).json({ error: "Introuvable" });
  const b = req.body || {};
  if (b.label != null) t.label = String(b.label).slice(0, 60);
  if (b.siteId && mine(db.sites, req).some(s => s.id === b.siteId)) t.siteId = b.siteId;
  if (b.active != null) t.active = !!b.active;
  if (b.regenerateCode) t.code = _termCode();
  if (b.regenerateToken) t.token = _rnd(24);
  save(); res.json(t);
});
router.delete("/terminals/:id", allow("ADM"), (req, res) => {
  const t = mine(db.terminals, req).find(x => x.id === req.params.id); if (!t) return res.status(404).json({ error: "Introuvable" });
  db.terminals.splice(db.terminals.indexOf(t), 1); save(); res.json({ ok: true });
});

/* ---------------- Types de permission (admin définit libellé + champs) ---------------- */
router.get("/permission-types", allow("ADM", "GPF", "CD", "RJ"), (req, res) => {
  try { require("../seed").ensureLegalPermissionTypes(req.user.tenantId || "t1"); } catch (e) {}
  res.json(mine(db.permissionTypes, req));
});
router.post("/permission-types", allow("ADM"), (req, res) => {
  const b = req.body || {};
  if (!b.label) return res.status(400).json({ error: "Libellé requis" });
  const p = stamp({ id: id("pty"), label: String(b.label).slice(0, 80), deductible: !!b.deductible,
    fields: sanitizeFields(b.fields), active: b.active !== false, createdAt: now() }, req);
  db.permissionTypes.push(p); save();
  audit(req.user, "CREATED", "PermissionType", p.id, { label: p.label });
  res.status(201).json(p);
});
router.put("/permission-types/:id", allow("ADM"), (req, res) => {
  const p = mine(db.permissionTypes, req).find(x => x.id === req.params.id); if (!p) return res.status(404).json({ error: "Introuvable" });
  const b = req.body || {};
  if (b.label != null) p.label = String(b.label).slice(0, 80);
  if (b.deductible != null) p.deductible = !!b.deductible;
  if (b.active != null) p.active = !!b.active;
  if (b.fields != null) p.fields = sanitizeFields(b.fields);
  save(); res.json(p);
});
router.delete("/permission-types/:id", allow("ADM"), (req, res) => {
  const p = mine(db.permissionTypes, req).find(x => x.id === req.params.id); if (!p) return res.status(404).json({ error: "Introuvable" });
  db.permissionTypes.splice(db.permissionTypes.indexOf(p), 1); save(); res.json({ ok: true });
});
/* ---------------- Digest e-mail des demandes en attente (GPF) ---------------- */
// Aperçu pour l'utilisateur connecté : combien de demandes mobiles l'attendent.
router.get("/digest/preview", allow("GPF", "ADM", "CD", "RJ"), (req, res) => {
  const d = require("../digest").digestForUser(req.user);
  res.json({ total: d.total, avis: d.avis.length, acomptes: d.acomptes.length, permissions: d.permissions.length, dependents: d.dependents.length });
});
// Envoi immédiat du digest à tous les GPF/ADM concernés (réservé ADM).
router.post("/digest/send", allow("ADM"), async (req, res) => {
  try { const r = await require("../digest").sendDigests({ force: !!(req.body && req.body.force) });
    audit(req.user, "DIGEST_SENT", "Digest", "manual", r);
    res.json(r); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

function sanitizeFields(f) {
  if (!Array.isArray(f)) return [];
  return f.filter(x => x && x.label).slice(0, 12).map(x => ({
    key: String(x.key || x.label).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32),
    label: String(x.label).slice(0, 60), type: ["text", "number", "date", "select"].includes(x.type) ? x.type : "text",
    required: !!x.required, options: Array.isArray(x.options) ? x.options.map(o => String(o).slice(0, 40)).slice(0, 20) : [],
  }));
}

module.exports = router;
