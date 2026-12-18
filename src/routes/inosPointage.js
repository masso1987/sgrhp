/**
 * Pointage INOS (feuilles de temps hebdomadaires → récap des pointages → récap pour la paie → paie).
 *
 * Réservé à la société INOS SARL et à son régime de paie interne (« INOS — État de paie interne ») :
 * toutes les routes répondent 404 pour toute autre société, et le menu n'apparaît que si /me renvoie
 * le drapeau « inosPointage ». Aucune autre société n'est concernée.
 *
 * Circuit : saisie des semaines (In/Out ou code du jour) → validation de chaque semaine par le client →
 * validation du récap des pointages → validation du récap pour la paie → transfert en éléments variables
 * de paie (rubriques 1083 / 1088 / 1092 / 1096 + jours payés au prorata des heures normales) via le même chemin que la saisie
 * manuelle des éléments (payroll.createPayElement). Le transfert peut être annulé tant que la paie n'est pas clôturée.
 */
const router = require("express").Router();
const { db, save, id, mine, stamp, tenantId } = require("../store");
const { allow } = require("../rbac");
const { audit } = require("../audit");
const H = require("../payroll/inosHours");
const { render, templateXlsx } = require("./inosDocs");

if (!db.inosTimesheets) db.inosTimesheets = [];
if (!db.inosLetterheads) db.inosLetterheads = [];   // papier à en-tête de la société (images, par tenant)
if (!db.inosHolidays) db.inosHolidays = [];         // corrections des jours fériés par la société : { added: [{date,label}], removed: [date] }
const CMH = require("../payroll/cmHolidays");

const REGIME_ID = "preg_cvej7c9";   // régime INOS en production
/* INOS paie à l'heure : le salaire de base (1000) est payé au prorata des heures payées, 176 h = mois complet
 * (comme l'état de paie INOS) : jours payés = min(30, heures payées × 30 ÷ 176).
 * Heures payées = heures normales + 8 h par jour C (congé) ou MJ (maladie justifiée) du lundi au vendredi, plafond 176 h.
 * Ces 8 h ne comptent pas dans les heures pointées (semaines, récap du mois). AB, SD, P, M (non justifié) : ni payés ni comptés. */
const FULL_MONTH_HOURS = 176;
const paidDays = (hours) => Math.round(Math.min(30, Math.max(0, Number(hours) || 0) * 30 / FULL_MONTH_HOURS) * 1e6) / 1e6;
/** Régime INOS du tenant connecté, ou null.
 * En production, INOS SARL est un portefeuille client du tenant gestionnaire (Cible RH) : c'est ce tenant qui porte
 * le régime « INOS — État de paie interne » et les salariés INOS. L'accès exige :
 *  - le module paie sur le tenant et le régime INOS (id preg_cvej7c9, ou régime dont le nom commence par « INOS ») ;
 *  - pour un gestionnaire de portefeuille (GPF sans rôle ADM/CD/RJ/RP), d'avoir le portefeuille des salariés INOS.
 * Aucune autre société ni aucun autre portefeuille ne voit le pointage. */
function inosRegime(req) {
  const t = (db.tenants || []).find(x => x.id === tenantId(req));
  if (!t || !((t.modules || []).includes("payroll"))) return null;
  const regs = mine(db.payRegimes, req);
  const reg = regs.find(r => r.id === REGIME_ID) || regs.find(r => /^\s*INOS\b/i.test(String(r.name || ""))) || null;
  if (!reg) return null;
  const u = (db.users || []).find(x => x.id === (req.user && req.user.id)) || req.user || {};
  const roles = require("../rbac").rolesOf(u);
  if (!roles.some(r => ["ADM", "CD", "RJ", "RP", "SADM"].includes(r))) {
    const pfs = new Set(mine(db.employees, req).filter(e => e.payRegimeId === reg.id).map(e => e.portfolioId).filter(Boolean));
    if (!((u.portfolioIds || []).some(p => pfs.has(p)))) return null;
  }
  return reg;
}

const READ = allow("ADM", "RP", "GPF", "CD", "RJ");
const WRITE = allow("ADM", "RP", "GPF");

// Garde : invisible (404) hors INOS.
router.use((req, res, next) => {
  const reg = inosRegime(req);
  if (!reg) return res.status(404).json({ error: "Introuvable" });
  req.inosRegime = reg; next();
});

const MONTHS = ["JANVIER", "FÉVRIER", "MARS", "AVRIL", "MAI", "JUIN", "JUILLET", "AOÛT", "SEPTEMBRE", "OCTOBRE", "NOVEMBRE", "DÉCEMBRE"];
const DAYS = ["LUNDI", "MARDI", "MERCREDI", "JEUDI", "VENDREDI", "SAMEDI", "DIMANCHE"];
const validPeriod = (p) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(p || ""));
const empName = (e) => `${String(e.lastName || "").toUpperCase()} ${e.firstName || ""}`.trim();
const nowIso = () => new Date().toISOString();
const who = (req) => ({ by: req.user.id, byName: req.user.fullName || req.user.email || "", at: nowIso() });

function employeesOf(req) {
  return mine(db.employees, req)
    .filter(e => e.payRegimeId === req.inosRegime.id && String(e.status || "").toUpperCase() !== "ARCHIVED")
    // Ordre de la feuille du client : matricule (ordre numérique), puis nom.
    .sort((a, b) => String(a.matricule || "~").localeCompare(String(b.matricule || "~"), "fr", { numeric: true }) || empName(a).localeCompare(empName(b), "fr"));
}
function sheetOf(req, period, create) {
  let s = mine(db.inosTimesheets, req).find(x => x.period === period);
  if (!s && create) {
    const pw = H.periodWeeks(period, 26);
    s = stamp({ id: id("ints"), period, regimeId: req.inosRegime.id, startDay: 26, start: pw.start, end: pw.end,
      weeks: pw.weeks.map(w => ({ n: w.n, status: "BROUILLON" })), cells: {}, recap: { status: "BROUILLON" }, pay: { status: "BROUILLON" },
      transfer: null, history: [], createdAt: nowIso() }, req);
    db.inosTimesheets.push(s);
  }
  return s;
}
const blankSheet = (req, period) => { const pw = H.periodWeeks(period, 26); return { period, start: pw.start, end: pw.end, weeks: pw.weeks.map(w => ({ n: w.n, status: "BROUILLON" })), cells: {}, recap: { status: "BROUILLON" }, pay: { status: "BROUILLON" }, transfer: null, history: [] }; };
const log = (s, req, action, extra) => { s.history.push(Object.assign({ action }, who(req), extra || {})); if (s.history.length > 300) s.history = s.history.slice(-300); };

/** Calcule tout : heures par jour, total par semaine, récap du mois, ventilation paie. */
const holidayOverrides = (req) => mine(db.inosHolidays, req)[0] || { added: [], removed: [] };
const holidaysOf = (req, start, end) => CMH.holidaysBetween(start, end, holidayOverrides(req));
function compute(req, s) {
  const pw = H.periodWeeks(s.period, s.startDay || 26);
  const holidays = holidaysOf(req, pw.start, pw.end); const hol = new Set(holidays.map(h => h.date));
  const emps = employeesOf(req);
  const rows = emps.map((e, i) => {
    const ec = s.cells[e.id] || {};
    const weeks = pw.weeks.map(w => {
      const days = w.days.map(d => { if (!d) return null; const cell = ec[d] || null; const dh = H.dayHours(cell); return { date: d, in: cell && cell.in || "", out: cell && cell.out || "", code: dh.code || "", hours: dh.hours || 0, error: dh.error || null }; });
      return { n: w.n, days, total: Math.round(days.reduce((a, d) => a + (d ? d.hours : 0), 0) * 100) / 100 };
    });
    const all = []; pw.weeks.forEach(w => w.days.forEach(d => { if (d) all.push({ date: d, cell: ec[d] || null }); }));
    const split = H.splitDays(all, hol);
    const missing = all.filter(x => H.dayHours(x.cell).empty && !hol.has(x.date)).length;
    // Salaire de base à l'heure : heures normales + 8 h par jour C ou MJ et par jour férié non travaillé, du lundi au vendredi, plafond 176 h.
    const paidLeaveDays = split.paidLeaveDays, holidayDays = split.holidayDays;
    const paidHours = Math.min(FULL_MONTH_HOURS, Math.round((split.normal + H.PAID_LEAVE_HOURS * (paidLeaveDays + holidayDays)) * 100) / 100);
    const pay = { paidLeaveDays, holidayDays, paidHours, paidDays: paidDays(paidHours) };
    return { n: i + 1, employeeId: e.id, matricule: e.matricule || "", name: empName(e), position: String(e.position || "").toUpperCase(), weeks, split, missing, pay };
  });
  return { pw, rows, holidays };
}

function view(req, s, saved) {
  const { pw, rows, holidays } = compute(req, s);
  return { saved, holidays, period: s.period, start: s.start, end: s.end, regime: { id: req.inosRegime.id, name: req.inosRegime.name },
    weeks: pw.weeks.map((w, i) => Object.assign({ n: w.n, from: w.from, to: w.to, days: w.days }, (s.weeks[i] || { status: "BROUILLON" }))),
    recap: s.recap, pay: s.pay, transfer: s.transfer, history: (s.history || []).slice(-30).reverse(), rows, codes: H.CODES, unpaidCodes: H.UNPAID };
}

/* ---- Papier à en-tête (images fournies par la société, jamais dans le dépôt) ----
 * full : page entière (fond des documents portrait, comme les modèles Word du client)
 * header / footer : bandes découpées dans le navigateur (documents paysage et Excel). */
const IMG_RE = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/;
const letterheadOf = (req) => mine(db.inosLetterheads, req)[0] || null;
router.get("/letterhead", READ, (req, res) => {
  const l = letterheadOf(req);
  res.json(l ? { header: l.header, footer: l.footer, hasFull: !!l.full, crop: l.crop || null, at: l.at, byName: l.byName } : null);
});
router.put("/letterhead", allow("ADM"), (req, res) => {
  const b = req.body || {};
  for (const k of ["full", "header", "footer"]) if (!IMG_RE.test(String(b[k] || ""))) return res.status(400).json({ error: "Image invalide (" + k + ") : JPEG ou PNG attendu" });
  if (String(b.full).length + String(b.header).length + String(b.footer).length > 6e6) return res.status(400).json({ error: "Images trop volumineuses (max ~4 Mo)" });
  let l = letterheadOf(req);
  if (!l) { l = stamp({ id: id("inlh") }, req); db.inosLetterheads.push(l); }
  Object.assign(l, { full: b.full, header: b.header, footer: b.footer, crop: b.crop || null }, { by: req.user.id, byName: req.user.fullName || "", at: nowIso() });
  save(); audit(req.user, "CONFIG_CHANGED", "InosLetterhead", l.id, { crop: l.crop });
  res.json({ ok: true, at: l.at });
});
router.delete("/letterhead", allow("ADM"), (req, res) => {
  const tid = tenantId(req); db.inosLetterheads = db.inosLetterheads.filter(x => (x.tenantId || "t1") !== tid); save();
  audit(req.user, "CONFIG_CHANGED", "InosLetterhead", tid, { removed: true }); res.json({ ok: true });
});

/* ---- Jours fériés (Cameroun) : liste légale + corrections de la société (fêtes musulmanes fixées par décret,
 * jour férié exceptionnel déclaré par le Président de la République…). */
router.get("/holidays", READ, (req, res) => {
  const y = Number(req.query.year) || new Date().getFullYear(); if (y < 2000 || y > 2100) return res.status(400).json({ error: "Année invalide" });
  const ov = holidayOverrides(req);
  res.json({ year: y, holidays: CMH.holidaysBetween(`${y}-01-01`, `${y}-12-31`, ov), legal: CMH.legalHolidays(y), removed: (ov.removed || []).filter(d => d.startsWith(y + "-")),
    overrides: { added: ov.added || [], removed: ov.removed || [] } });
});
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
router.put("/holidays", allow("ADM"), (req, res) => {
  const b = req.body || {};
  const added = (Array.isArray(b.added) ? b.added : []).filter(a => a && DATE_RE.test(a.date)).map(a => ({ date: a.date, label: String(a.label || "Jour férié").slice(0, 80) }));
  const removed = (Array.isArray(b.removed) ? b.removed : []).filter(d => DATE_RE.test(d));
  if (added.length > 100 || removed.length > 100) return res.status(400).json({ error: "Trop de dates" });
  let o = mine(db.inosHolidays, req)[0];
  if (!o) { o = stamp({ id: id("ihol") }, req); db.inosHolidays.push(o); }
  o.added = added; o.removed = removed; o.by = req.user.id; o.at = nowIso(); save();
  audit(req.user, "CONFIG_CHANGED", "InosHolidays", o.id, { added: added.length, removed: removed.length });
  res.json({ added: o.added, removed: o.removed });
});

router.get("/status", READ, (req, res) => {
  res.json({ regime: { id: req.inosRegime.id, name: req.inosRegime.name }, employees: employeesOf(req).length,
    sheets: mine(db.inosTimesheets, req).map(s => ({ period: s.period, weeks: s.weeks.map(w => w.status), recap: s.recap.status, pay: s.pay.status, transferred: !!s.transfer })).sort((a, b) => b.period.localeCompare(a.period)) });
});

router.get("/:period", READ, (req, res) => {
  const p = req.params.period; if (!validPeriod(p)) return res.status(400).json({ error: "Période invalide (AAAA-MM)" });
  const s = sheetOf(req, p, false);
  res.json(view(req, s || blankSheet(req, p), !!s));
});

/** Saisie : { cells: [{ employeeId, date, in, out, code }] } — une cellule vide efface le jour. */
/** Écrit des cellules saisies (écran ou import Excel). opts.dryRun : ne modifie rien, compte seulement. */
function applyCells(req, p, list, opts) {
  opts = opts || {};
  const empIds = new Set(employeesOf(req).map(e => e.id));
  const pw = H.periodWeeks(p, 26);
  const weekOf = {}; pw.weeks.forEach(w => w.days.forEach(d => { if (d) weekOf[d] = w.n; }));
  const s = opts.dryRun ? (sheetOf(req, p, false) || blankSheet(req, p)) : sheetOf(req, p, true);
  const errors = []; let applied = 0, changed = 0; const lockedWeeks = new Set();
  for (const c of list) {
    if (!empIds.has(c.employeeId)) { errors.push("Salarié hors régime INOS"); continue; }
    const wn = weekOf[c.date]; if (!wn) { errors.push(c.date + " hors période"); continue; }
    if ((s.weeks[wn - 1] || {}).status === "VALIDÉE") { if (!lockedWeeks.has(wn)) errors.push(`Semaine ${wn} validée : rouvrez-la pour la modifier`); lockedWeeks.add(wn); continue; }
    const code = String(c.code || "").trim().toUpperCase();
    const cell = code ? { code } : { in: String(c.in || "").trim(), out: String(c.out || "").trim() };
    const dh = H.dayHours(cell);
    if (dh.error && !(cell.in && !cell.out) && !(!cell.in && cell.out)) { errors.push(`${c.date} : ${dh.error}`); continue; }
    const prev = (s.cells[c.employeeId] || {})[c.date];
    if (JSON.stringify(prev || null) !== JSON.stringify(dh.empty ? null : cell)) changed++;
    applied++;
    if (opts.dryRun) continue;
    s.cells[c.employeeId] = s.cells[c.employeeId] || {};
    if (dh.empty) delete s.cells[c.employeeId][c.date]; else s.cells[c.employeeId][c.date] = cell;
  }
  if (!opts.dryRun) { s.updatedAt = nowIso(); save(); }
  return { s, errors, applied, changed, lockedWeeks: [...lockedWeeks] };
}
router.put("/:period/cells", WRITE, (req, res) => {
  const p = req.params.period; if (!validPeriod(p)) return res.status(400).json({ error: "Période invalide" });
  const list = Array.isArray(req.body && req.body.cells) ? req.body.cells : [];
  if (!list.length) return res.status(400).json({ error: "Aucune cellule" });
  const r = applyCells(req, p, list);
  res.json(Object.assign(view(req, r.s, true), { errors: r.errors }));
});

/* ---- Import Excel des feuilles de temps (disposition du client / de l'export Excel) ----
 * ?dryRun=1 : aperçu (rien n'est écrit). Les jours vides du fichier ne modifient pas la saisie existante. */
const xlsUpload = require("multer")({ storage: require("multer").memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });
router.post("/:period/import", WRITE, xlsUpload.single("file"), (req, res) => {
  const p = req.params.period; if (!validPeriod(p)) return res.status(400).json({ error: "Période invalide" });
  if (!req.file) return res.status(400).json({ error: "Fichier Excel manquant" });
  if (!/\.(xlsx|xlsm|xls)$/i.test(req.file.originalname || "")) return res.status(400).json({ error: "Format attendu : Excel (.xlsx ou .xls)" });
  const { start, end } = H.periodBounds(p, 26);
  let parsed;
  try { parsed = require("../payroll/inosImport").parseTimesheetWorkbook(req.file.buffer, employeesOf(req).map(e => ({ id: e.id, name: empName(e), matricule: e.matricule || "" })), (d) => d >= start && d <= end); }
  catch (e) { return res.status(400).json({ error: "Fichier illisible : " + e.message }); }
  if (!parsed.cells.length) return res.status(400).json({ error: "Aucune journée reconnue dans le fichier : vérifiez la ligne des jours (ex. « LUNDI 26/10/2026 ») et les noms des salariés.", unknown: parsed.unknown, outside: parsed.outside, sheets: parsed.sheets });
  const dry = req.query.dryRun === "1" || req.query.dryRun === "true";
  const r = applyCells(req, p, parsed.cells, { dryRun: dry });
  const summary = { file: req.file.originalname, days: parsed.cells.length, applied: r.applied, changed: r.changed, employees: new Set(parsed.cells.map(c => c.employeeId)).size,
    unknown: parsed.unknown, outside: parsed.outside, unreadable: parsed.bad.slice(0, 50), errors: r.errors.slice(0, 50), lockedWeeks: r.lockedWeeks, sheets: parsed.sheets };
  if (dry) return res.json({ dryRun: true, summary });
  log(r.s, req, `Import Excel « ${req.file.originalname} » : ${r.applied} journée(s), ${r.changed} modifiée(s)`); save();
  audit(req.user, "INOS_POINTAGE_IMPORT", "InosTimesheet", r.s.id, { period: p, file: req.file.originalname, applied: r.applied, changed: r.changed });
  res.json(Object.assign(view(req, r.s, true), { summary }));
});

/* ---- Circuit de validation ---- */
const locked = (s) => !!s.transfer;
router.post("/:period/weeks/:n/:action(validate|reopen)", WRITE, (req, res) => {
  const p = req.params.period; if (!validPeriod(p)) return res.status(400).json({ error: "Période invalide" });
  const s = sheetOf(req, p, true); const n = Number(req.params.n); const w = s.weeks[n - 1];
  if (!w) return res.status(404).json({ error: "Semaine inconnue" });
  if (req.params.action === "validate") {
    const { rows, holidays } = compute(req, s); const hol = new Set(holidays.map(h => h.date));
    const bad = rows.filter(r => r.weeks[n - 1].days.some(d => d && d.error)).map(r => r.name);
    if (bad.length) return res.status(400).json({ error: "Heures incomplètes pour : " + bad.join(", ") });
    // Jour vide = non renseigné, sauf un jour férié (vide = non travaillé, payé 8 h du lundi au vendredi).
    const miss = rows.filter(r => r.weeks[n - 1].days.some(d => d && !d.code && !d.hours && !d.in && !hol.has(d.date))).map(r => r.name);
    if (miss.length && !(req.body && req.body.force)) return res.status(409).json({ error: `Jours non renseignés pour ${miss.length} salarié(s) : ${miss.slice(0, 6).join(", ")}${miss.length > 6 ? "…" : ""}`, needForce: true });
    Object.assign(w, { status: "VALIDÉE", validated: who(req), signatory: String((req.body && req.body.signatory) || "").slice(0, 120) });
    log(s, req, "Semaine " + n + " validée");
  } else {
    if (locked(s)) return res.status(409).json({ error: "Déjà transféré en paie : annulez d'abord le transfert" });
    Object.assign(w, { status: "BROUILLON", validated: null });
    if (s.recap.status === "VALIDÉ") s.recap = { status: "BROUILLON" };
    if (s.pay.status === "VALIDÉ") s.pay = { status: "BROUILLON" };
    log(s, req, "Semaine " + n + " rouverte");
  }
  save(); audit(req.user, "INOS_POINTAGE", "InosTimesheet", s.id, { period: p, week: n, action: req.params.action });
  res.json(view(req, s, true));
});
router.post("/:period/:stage(recap|pay)/:action(validate|reopen)", WRITE, (req, res) => {
  const p = req.params.period; if (!validPeriod(p)) return res.status(400).json({ error: "Période invalide" });
  const s = sheetOf(req, p, true); const st = req.params.stage;
  if (req.params.action === "validate") {
    if (st === "recap" && s.weeks.some(w => w.status !== "VALIDÉE")) return res.status(409).json({ error: "Toutes les semaines doivent être validées avant le récap" });
    if (st === "pay" && s.recap.status !== "VALIDÉ") return res.status(409).json({ error: "Le récap des pointages doit être validé avant le récap pour la paie" });
    s[st] = { status: "VALIDÉ", validated: who(req), signatory: String((req.body && req.body.signatory) || "").slice(0, 120) };
    log(s, req, st === "recap" ? "Récap des pointages validé" : "Récap pour la paie validé");
  } else {
    if (locked(s)) return res.status(409).json({ error: "Déjà transféré en paie : annulez d'abord le transfert" });
    s[st] = { status: "BROUILLON" }; if (st === "recap") s.pay = { status: "BROUILLON" };
    log(s, req, st === "recap" ? "Récap des pointages rouvert" : "Récap pour la paie rouvert");
  }
  save(); audit(req.user, "INOS_POINTAGE", "InosTimesheet", s.id, { period: p, stage: st, action: req.params.action });
  res.json(view(req, s, true));
});

/* ---- Transfert en paie ---- */
const BANDS = [
  { key: "h120", type: "HS20", code: "1083", label: "HEURES SUP A 20 %" },
  { key: "h130", type: "HS30", code: "1088", label: "HEURES SUP A 30 %" },
  { key: "h140", type: "HS40", code: "1092", label: "HEURES SUP A 40 % (NUIT)" },
  { key: "h150", type: "HS50", code: "1096", label: "HEURES SUP A 50 % (DIMANCHE)" },
];
const MANAGED = ["HS20", "HS30", "HS40", "HS50", "NUIT", "ABSENCE", "JOURS"];

const P = () => require("./payroll").elementHelpers;

function transferPlan(req, s) {
  const { rows } = compute(req, s);
  const plan = [];
  for (const r of rows) {
    for (const b of BANDS) if (r.split[b.key] > 0) plan.push({ employeeId: r.employeeId, name: r.name, type: b.type, code: b.code, label: b.label, hours: r.split[b.key] });
    // Salarié sans aucune saisie du mois : pas d'élément (son salaire n'est pas mis à zéro par erreur).
    if (Object.keys((s.cells || {})[r.employeeId] || {}).length) plan.push({ employeeId: r.employeeId, name: r.name, type: "JOURS", code: "JOURS", label: `Jours payés (prorata heures) : ${r.pay.paidHours} h ÷ ${FULL_MONTH_HOURS}`, days: r.pay.paidDays });
  }
  return plan;
}
router.get("/:period/transfer-preview", READ, (req, res) => {
  const p = req.params.period; const s = sheetOf(req, p, false); if (!s) return res.json({ plan: [], conflicts: [] });
  const plan = transferPlan(req, s); const ids = new Set(employeesOf(req).map(e => e.id));
  const conflicts = mine(db.payElements, req).filter(e => e.period === p && ids.has(e.employeeId) && MANAGED.includes(e.type) && !e.fromInosPointage);
  res.json({ plan, conflicts: conflicts.map(e => ({ id: e.id, employeeId: e.employeeId, type: e.type, code: e.code, hours: e.hours, days: e.days })) });
});
router.post("/:period/transfer", WRITE, (req, res) => {
  const p = req.params.period; if (!validPeriod(p)) return res.status(400).json({ error: "Période invalide" });
  const s = sheetOf(req, p, false);
  if (!s || s.pay.status !== "VALIDÉ") return res.status(409).json({ error: "Le récap pour la paie doit être validé avant le transfert" });
  if (s.transfer) return res.status(409).json({ error: "Déjà transféré" });
  const E = P(); if (E.runLocked(p, req)) return res.status(409).json({ error: "Paie de la période clôturée" });
  const ids = new Set(employeesOf(req).map(e => e.id));
  const manual = mine(db.payElements, req).filter(e => e.period === p && ids.has(e.employeeId) && MANAGED.includes(e.type) && !e.fromInosPointage);
  if (manual.length && !(req.body && req.body.replaceManual)) return res.status(409).json({ error: `${manual.length} élément(s) d'heures sup., d'absence ou de jours payés saisis à la main existent déjà pour cette période.`, conflicts: manual.length, needReplace: true });
  const removed = [];
  if (manual.length) { const rm = new Set(manual.map(e => e.id)); db.payElements = db.payElements.filter(e => !rm.has(e.id)); removed.push(...manual.map(e => Object.assign({}, e))); }
  const created = [];
  for (const x of transferPlan(req, s)) {
    const r = E.createPayElement(req, { employeeId: x.employeeId, period: p, type: x.type, code: x.code, label: x.label, hours: x.hours, days: x.days, extra: { fromInosPointage: true, inosSheetId: s.id } }, { noSave: true });
    if (r.error) return res.status(r.status).json({ error: r.error });
    created.push(r.element.id);
  }
  s.transfer = Object.assign({ elementIds: created, replaced: removed }, who(req));
  log(s, req, `Transféré en paie (${created.length} élément(s)${removed.length ? `, ${removed.length} saisie(s) manuelle(s) remplacée(s)` : ""})`);
  save();
  let recomputed = 0; for (const eid of ids) { const rc = E.recomputeEmployeePayslip(req, eid, p); if (rc.recomputed) recomputed++; } if (recomputed) save();
  audit(req.user, "INOS_POINTAGE_TRANSFER", "InosTimesheet", s.id, { period: p, elements: created.length, replaced: removed.length, recomputed });
  res.json(Object.assign(view(req, s, true), { created: created.length, replaced: removed.length, recomputed }));
});
router.delete("/:period/transfer", WRITE, (req, res) => {
  const p = req.params.period; const s = sheetOf(req, p, false);
  if (!s || !s.transfer) return res.status(404).json({ error: "Aucun transfert" });
  const E = P(); if (E.runLocked(p, req)) return res.status(409).json({ error: "Paie de la période clôturée" });
  const tid = tenantId(req);
  const before = db.payElements.length;
  db.payElements = db.payElements.filter(e => !((e.tenantId || "t1") === tid && e.fromInosPointage && e.inosSheetId === s.id));
  const n = before - db.payElements.length;
  // Les saisies manuelles remplacées au transfert sont restaurées.
  const back = (s.transfer.replaced || []).filter(e => e && e.id && !db.payElements.some(x => x.id === e.id));
  db.payElements.push(...back);
  s.transfer = null; log(s, req, `Transfert annulé (${n} élément(s) retiré(s)${back.length ? `, ${back.length} saisie(s) manuelle(s) restaurée(s)` : ""})`); save();
  for (const e of employeesOf(req)) E.recomputeEmployeePayslip(req, e.id, p); save();
  audit(req.user, "INOS_POINTAGE_UNTRANSFER", "InosTimesheet", s.id, { period: p, removed: n });
  res.json(view(req, s, true));
});

/* ---- Documents (PDF / Word / Excel) ---- */
const dLong = (iso) => { const d = new Date(iso + "T00:00:00Z"); return `${String(d.getUTCDate()).padStart(2, "0")} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
const dShort = (iso) => { const d = new Date(iso + "T00:00:00Z"); return `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${d.getUTCFullYear()}`; };
const LEGEND = "R = Repos      AB = Absent      C = Congé      MJ = Malade justifié      M = Malade non justifié      P = Permission      SD = Sanction Disciplinaire";
const fH = (h) => H.fmtH(h);
/** Société cliente des documents : le portefeuille des salariés INOS (« INOS SARL »), jamais le tenant gestionnaire. */
function companyOf(req) {
  const emps = employeesOf(req);
  const pid = emps.map(e => e.portfolioId).find(Boolean);
  const pf = pid ? mine(db.portfolios, req).find(p => p.id === pid) : null;
  const t = (db.tenants || []).find(x => x.id === tenantId(req));
  const name = (pf && pf.name) || (t && /\bINOS\b/i.test(String(t.name || "")) ? t.name : "INOS SARL");
  const lh = letterheadOf(req);
  return { name, logo: "", letterhead: lh ? { full: lh.full, header: lh.header, footer: lh.footer } : null };
}
function weekSpec(req, s, n) {
  const { pw, rows, holidays } = compute(req, s); const w = pw.weeks[n - 1]; if (!w) return null;
  const hol = new Map(holidays.map(h => [h.date, h.label]));
  const co = companyOf(req); const nd = w.days.filter(Boolean).length;
  const title = `PERSONNEL PERMANENT INOS : heures de travail du ${dLong(w.from)} au ${dLong(w.to)} (${String(nd).padStart(2, "0")} jours)`;
  const head = [
    [{ t: "N", rs: 4 }, { t: "Nom du Personnel " + co.name, rs: 4 }, { t: title, cs: 21 }, { t: "Total Heures De Travail", rs: 4 }, { t: "Signature", cs: 3, rs: 2 }],
    w.days.map((d, i) => ({ t: d ? `${DAYS[i]} ${dShort(d)}${hol.has(d) ? " — FÉRIÉ" : ""}` : "", cs: 3, rs: 2 })),
    [{ t: "Personnel INOS", rs: 2 }, { t: "Superv INOS", rs: 2 }, { t: "DCC", rs: 2 }],
    [].concat(...w.days.map(() => [{ t: "In" }, { t: "Out" }, { t: "t" }])),
  ];
  const body = rows.map(r => {
    const wk = r.weeks[n - 1];
    const cells = [].concat(...wk.days.map(d => !d ? ["", "", ""] : d.code ? [d.code, d.code, "0H"] : (d.in || d.out) ? [up(d.in), up(d.out), fH(d.hours)] : ["", "", ""]));
    return [String(r.n), r.name].concat(cells, [fH(wk.total), "", "", ""]);
  });
  return { orientation: "landscape", company: co.name, logo: co.logo, letterhead: co.letterhead, title: `POINTAGE — SEMAINE ${n} (${dShort(w.from)} – ${dShort(w.to)})`, head, body,
    colW: [2.2, 12].concat(new Array(21).fill(2.6), [4.5, 4, 4, 3]), legend: [LEGEND], signatures: ["SUPERVISOR", "H.O.D", "H.R"], sheet: "Semaine " + n };
}
const up = (t) => { const m = H.parseTime(t); return m == null ? String(t || "") : H.fmtTime(m); };
function recapSpec(req, s) {
  const { pw, rows } = compute(req, s); const co = companyOf(req);
  const [y, m] = s.period.split("-").map(Number); const nw = pw.weeks.length;
  const head = [
    [{ t: "N°", rs: 2 }, { t: "NOM PERSONNEL PERMANENT", rs: 2 }, { t: "FONCTION", rs: 2 }, { t: "HEURES PAR SEMAINE", cs: nw }, { t: "TOTAL DU MOIS", rs: 2 }, { t: "SIGNATURE PERS. INOS", rs: 2 }, { t: "SIGNATURE SUP. INOS", rs: 2 }],
    pw.weeks.map(w => ({ t: "S" + w.n })),
  ];
  const body = rows.map(r => [String(r.n).padStart(2, "0"), r.name, r.position].concat(r.weeks.map(w => fH(w.total)), [fH(r.split.hours), "", ""]));
  const total = rows.reduce((a, r) => a + r.split.hours, 0);
  return { orientation: "portrait", company: co.name, logo: co.logo, letterhead: co.letterhead, title: `RECAP DES POINTAGES DU MOIS DE ${MONTHS[m - 1]} ${y} DES PERMANENTS`, head, body,
    total: [[{ t: "TOTAL", cs: 3 + nw }, { t: fH(total) }, { t: "", cs: 2 }]],
    colW: [3, 16, 8].concat(new Array(nw).fill(4), [6, 8, 8]), legend: [pw.weeks.map(w => `S${w.n} = Semaine ${w.n}`).join("    ")], signatures: ["D.C.C", "H.O.D", "H.R"], sheet: "Recap" };
}
function paySpec(req, s) {
  const { rows } = compute(req, s); const co = companyOf(req);
  const [y, m] = s.period.split("-").map(Number);
  const head = [
    [{ t: "N°", rs: 2 }, { t: "NOM PERSONNEL PERMANENT", rs: 2 }, { t: "FONCTION", rs: 2 }, { t: "TOTAL HEURES", rs: 2 }, { t: "HEURES NORMALES", rs: 2 }, { t: "HEURES SUPPLÉMENTAIRES", cs: 4 }, { t: "JOURS NON PAYÉS (AB/SD/P/M)", rs: 2 }, { t: "HEURES PAYÉES (normales + C/MJ/fériés lun.–ven. × 8 h)", rs: 2 }, { t: "JOURS PAYÉS (h payées × 30 ÷ 176)", rs: 2 }],
    [{ t: "120 % (1083)" }, { t: "130 % (1088)" }, { t: "140 % NUIT (1092)" }, { t: "150 % DIM. (1096)" }],
  ];
  const n = (x) => x ? String(x).replace(".", ",") : "";
  const body = rows.map(r => [String(r.n).padStart(2, "0"), r.name, r.position, fH(r.split.hours), fH(r.split.normal), n(r.split.h120), n(r.split.h130), n(r.split.h140), n(r.split.h150), n(r.split.absenceDays), fH(r.pay.paidHours), n(Math.round(r.pay.paidDays * 100) / 100)]);
  const sum = (k) => Math.round(rows.reduce((a, r) => a + r.split[k], 0) * 100) / 100;
  return { orientation: "landscape", company: co.name, logo: co.logo, letterhead: co.letterhead, title: `RECAP POUR LA PAIE — ${MONTHS[m - 1]} ${y} (du ${dShort(s.start)} au ${dShort(s.end)})`, head, body,
    total: [[{ t: "TOTAL", cs: 3 }, fH(sum("hours")), fH(sum("normal")), n(sum("h120")), n(sum("h130")), n(sum("h140")), n(sum("h150")), n(sum("absenceDays")), "", ""]],
    colW: [3, 16, 9, 7, 7, 7, 7, 8, 8, 7, 8, 8],
    legend: ["Lundi–vendredi : 8 h normales par jour, au-delà 120 %. Samedi : 8 premières heures 120 %, au-delà 130 %. Poste de nuit (début entre 18h et 06h) : 140 %. Dimanche : 150 %.",
      "Pause d'1 h déduite si le poste couvre 12h–13h. Non payés : AB, SD, P, M (maladie non justifiée). Salaire de base payé au prorata des heures payées (normales + 8 h par jour C, MJ ou férié non travaillé, du lundi au vendredi) : 176 h = mois complet (30 jours)."],
    signatures: ["D.C.C", "H.O.D", "H.R"], sheet: "Recap paie" };
}
/* Modèle Excel vierge de la période (une feuille par semaine), à remplir puis importer. */
router.get("/:period/template", READ, async (req, res) => {
  const p = req.params.period; if (!validPeriod(p)) return res.status(400).json({ error: "Période invalide" });
  const pw = H.periodWeeks(p, 26); const hol = new Map(holidaysOf(req, pw.start, pw.end).map(h => [h.date, h.label]));
  const co = companyOf(req); const [y, m] = p.split("-").map(Number);
  const t = {
    company: co.name, periodLabel: `Paie de ${MONTHS[m - 1].toLowerCase()} ${y} : du ${dLong(pw.start)} au ${dLong(pw.end)}`,
    weeks: pw.weeks.map(w => ({ n: w.n, title: `POINTAGE ${co.name} — SEMAINE ${w.n} : du ${dLong(w.from)} au ${dLong(w.to)}`,
      days: w.days.map((d, i) => d ? { date: d, label: `${DAYS[i]} ${dShort(d)}${hol.has(d) ? " — FÉRIÉ (" + hol.get(d) + ")" : ""}`, holiday: hol.has(d), sunday: i === 6 } : null) })),
    employees: employeesOf(req).map((e, i) => ({ n: i + 1, matricule: e.matricule || "", name: empName(e) })),
    codes: Object.entries(H.CODES),
    rules: ["Lundi–vendredi : 8 h normales par jour, au-delà 120 %. Samedi : 8 premières heures 120 %, au-delà 130 %.",
      "Poste de nuit (début entre 18h et 06h) : 140 % pour tout le poste. Dimanche : 150 %. Pause d'1 h déduite si le poste couvre 12h–13h.",
      "C (congé) et MJ (maladie justifiée) : 8 h payées du lundi au vendredi. Jour férié non travaillé du lundi au vendredi : 8 h payées.",
      "AB, SD, P et M (maladie non justifiée) : ni payés ni comptés. Salaire de base : heures payées ÷ 176 h × 30 jours (plafond 30 jours)."],
  };
  try {
    const buf = await templateXlsx(t);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="Modele_pointage_${p}.xlsx"`);
    res.send(buf);
  } catch (e) { res.status(500).json({ error: "Génération impossible : " + e.message }); }
});
router.get("/:period/export", READ, async (req, res) => {
  const p = req.params.period; if (!validPeriod(p)) return res.status(400).json({ error: "Période invalide" });
  const s = sheetOf(req, p, false) || blankSheet(req, p);
  const doc = String(req.query.doc || ""), fmt = String(req.query.format || "pdf");
  if (!["pdf", "docx", "xlsx"].includes(fmt)) return res.status(400).json({ error: "Format : pdf, docx ou xlsx" });
  const spec = doc === "week" ? weekSpec(req, s, Number(req.query.n)) : doc === "recap" ? recapSpec(req, s) : doc === "pay" ? paySpec(req, s) : null;
  if (!spec) return res.status(400).json({ error: "Document inconnu" });
  try {
    const out = await render(spec, fmt);
    const name = (doc === "week" ? `Pointage_S${req.query.n}` : doc === "recap" ? "Recap_des_pointages" : "Recap_pour_la_paie") + `_${p}.${out.ext}`;
    res.setHeader("Content-Type", out.mime); res.setHeader("Content-Disposition", `attachment; filename="${name}"`);
    res.send(out.buf);
  } catch (e) { res.status(500).json({ error: "Génération impossible : " + e.message }); }
});

module.exports = { router, inosRegime, _test: { compute, weekSpec, recapSpec, paySpec } };
