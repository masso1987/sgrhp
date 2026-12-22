const router = require("express").Router();
const path = require("path");
const multer = require("multer");
const { db, save, id } = require("../store");
const { allow } = require("../rbac");
const { mine, stamp } = require("../store");
const { audit } = require("../audit");
const _phone = require("../phone");
const { isDormant, todayStr } = require("../empState");

/** Retire un employé de tous les sites de pointage (fin de contrat / sommeil). */
function removeFromAllSites(empId, tenantId) {
  const before = (db.siteAssignments || []).length;
  db.siteAssignments = (db.siteAssignments || []).filter(a => !(a.employeeId === empId && (a.tenantId || "t1") === (tenantId || "t1")));
  return before - db.siteAssignments.length;
}

const upload = multer({
  storage: multer.diskStorage({
    destination: path.join(__dirname, "..", "..", "uploads"),
    filename: (req, file, cb) => cb(null, `${Date.now()}-${file.originalname.replace(/[^\w.\-]/g, "_")}`),
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
});

// Capability check: ADM has all; GPF may edit by default; others need an admin grant.
function hasPerm(req, perm) {
  const role = req.user.role;
  if (role === "ADM") return true;
  if (perm === "employee.edit" && role === "GPF") return true;
  const u = db.users.find(x => x.id === req.user.id);
  return (((u && u.permissions) || []).includes(perm));
}

// GPF scope: only employees of their portfolios
const scoped = (req) => {
  let list = mine(db.employees, req);
  if (req.user.role === "GPF") {
    const u = db.users.find(x => x.id === req.user.id);
    list = list.filter(e => (u?.portfolioIds || []).includes(e.portfolioId));
  }
  return list;
};

router.get("/", allow("GPF", "CD", "RJ", "ADM"), (req, res) => {
  try { wf.reconcileTenant(req.user.tenantId || "t1"); } catch (e) {}
  let list = scoped(req);
  const q = String(req.query.q || "").toLowerCase().trim();
  if (q) list = list.filter(e => `${String(e.lastName||"").toUpperCase()} ${e.firstName||""} ${e.matricule || ""} ${e.cniNumber || ""} ${(e.contract && e.contract.category) || ""}`.toLowerCase().includes(q));
  if (req.query.portfolioId) list = list.filter(e => e.portfolioId === req.query.portfolioId);
  if (req.query.status) list = list.filter(e => (e.status || "DRAFT") === req.query.status);
  list = list.slice().sort((a, b) => `${a.lastName || ""} ${a.firstName || ""}`.localeCompare(`${b.lastName || ""} ${b.firstName || ""}`, "fr", { sensitivity: "base" }));
  if (req.query.dormant === "1") list = list.filter(e => isDormant(e));
  else if (req.query.dormant === "0") list = list.filter(e => !isDormant(e));
  const mapped = list.map(e => ({ ...e, dormant: isDormant(e), checklist: checklist(e), pendingStage: wf.pendingStageOf(e.id) }));
  const { paginate } = require("../paginate");
  const paged = paginate(mapped, req.query);
  res.json(paged || mapped);
});

router.get("/:id", allow("GPF", "CD", "RJ", "ADM"), (req, res) => {
  const emp = scoped(req).find(e => e.id === req.params.id);
  if (!emp) return res.status(404).json({ error: "Not found" });
  try { wf.reconcileTenant(req.user.tenantId || "t1"); } catch (e) {}
  res.json({ ...emp, dormant: isDormant(emp), checklist: checklist(emp), pendingStage: wf.pendingStageOf(emp.id), files: db.files.filter(f => f.employeeId === emp.id) });
});

router.post("/", allow("GPF", "ADM"), (req, res) => {
  const b = req.body;
  for (const f of ["firstName", "lastName", "portfolioId", "hireDate", "birthDate", "cniNumber", "cniExpiry"])
    if (!b[f]) return res.status(400).json({ error: `Missing field: ${f}` });
  if (!db.portfolios.find(p => p.id === b.portfolioId))
    return res.status(400).json({ error: "Unknown portfolio" });
  // GPF may only create employees inside portfolios linked to them
  if (req.user.role === "GPF") {
    const u = db.users.find(x => x.id === req.user.id);
    if (!(u?.portfolioIds || []).includes(b.portfolioId))
      return res.status(403).json({ error: "This portfolio is not linked to you. Ask the administrator." });
  }
  // No two employees can share a CNI or CNPS number
  if (mine(db.employees, req).find(e => e.cniNumber === b.cniNumber))
    return res.status(409).json({ error: `CNI number ${b.cniNumber} already belongs to another employee` });
  if (b.cnpsNumber && mine(db.employees, req).find(e => e.cnpsNumber && e.cnpsNumber === b.cnpsNumber))
    return res.status(409).json({ error: `CNPS number ${b.cnpsNumber} already belongs to another employee` });
  if (b.email && mine(db.employees, req).some(e => (e.email || "").toLowerCase() === String(b.email).toLowerCase()))
    return res.status(409).json({ error: "Cet email est déjà utilisé par un autre employé" });
  if (b.phone && !_phone.isCmPhone(b.phone))
    return res.status(400).json({ error: "Téléphone invalide : numéro camerounais attendu (mobile 6XX XX XX XX, ou fixe 2XX XX XX XX)." });
  if (b.emergencyPhone && !_phone.isCmPhone(b.emergencyPhone))
    return res.status(400).json({ error: "Téléphone du contact d'urgence invalide (numéro camerounais attendu)." });
  if (b.phone && mine(db.employees, req).some(e => (e.phone || "") === b.phone))
    return res.status(409).json({ error: "Ce numéro de téléphone est déjà utilisé par un autre employé" });
  if (String(b.matricule || "").trim() && mine(db.employees, req).some(e => (e.matricule || "") === String(b.matricule).trim()))
    return res.status(409).json({ error: "Ce matricule existe déjà" });
  // Matricule: auto-généré si non fourni (ancien salarié : le GPF peut le saisir). Unique par tenant.
  if (!String(b.matricule || "").trim()) {
    const nums = mine(db.employees, req).map(e => parseInt(String(e.matricule || "").replace(/\D/g, ""), 10)).filter(n => !isNaN(n));
    let n = (nums.length ? Math.max(...nums) : 0) + 1, mat;
    do { mat = "MAT" + String(n).padStart(4, "0"); n++; } while (mine(db.employees, req).some(e => e.matricule === mat));
    b.matricule = mat;
  } else b.matricule = String(b.matricule).trim();
  // Category must exist in the referential when provided
  // Category is driven by the selected collective agreement's grid (source of truth).
  if (b.contract?.category && b.contract.conventionId) {
    const cnv = db.conventions.find(x => x.id === b.contract.conventionId);
    if (cnv && Array.isArray(cnv.grid) && cnv.grid.length && !cnv.grid.some(g => g.category === b.contract.category))
      return res.status(400).json({ error: "Catégorie absente de la grille de la convention sélectionnée." });
  }
  if (b.contract) {
    const ct = db.contractTypes.find(t => t.name === b.contract.type);
    if (!ct) return res.status(400).json({ error: `Unknown contract type. Configured types: ${db.contractTypes.map(t => t.name).join(", ")}` });
    if (!ct.fixedTerm) b.contract.endDate = null;          // open-ended: end date unknown by definition
    else if (!b.contract.endDate)
      return res.status(400).json({ error: `A ${ct.name} contract requires an end date` });
  }
  if (b.salary) {
    const names = db.salaryElements.map(e => e.name);
    const bad = Object.keys(b.salary).filter(k => !names.includes(k));
    if (bad.length) return res.status(400).json({ error: `Unknown salary elements: ${bad.join(", ")}. Admin must create them first.` });
    for (const [k, v] of Object.entries(b.salary)) {
      if (!(Number(v) >= 0)) return res.status(400).json({ error: `Invalid amount for ${k}` });
      b.salary[k] = Number(v);
    }
  }
  // Régime de paie : choisi à la création, sinon celui par défaut du portefeuille (client), sinon de la société.
  {
    const rh = require("./payroll").regimeHelpers;
    if (b.payRegimeId && b.payRegimeId !== rh.PRINCIPAL) { if (!rh.regimeById(req, b.payRegimeId)) return res.status(400).json({ error: "Régime de paie inconnu" }); }
    else if (b.payRegimeId === undefined || b.payRegimeId === "") {
      const pf = mine(db.portfolios, req).find(p => p.id === b.portfolioId);
      const dflt = (pf && pf.defaultPayRegimeId) || rh.baseConfigOf(req).defaultPayRegimeId || null;
      b.payRegimeId = (dflt && dflt !== rh.PRINCIPAL && rh.regimeById(req, dflt)) ? dflt : null;
    }
    if (b.payRegimeId === rh.PRINCIPAL) b.payRegimeId = null;
  }
  const emp = stamp({ id: id("emp"), status: "DRAFT", createdBy: req.user.id, createdAt: new Date().toISOString(), ...b }, req);
  db.employees.push(emp); save();
  audit(req.user, "CREATED", "Employee", emp.id, { name: `${String(b.lastName||"").toUpperCase()} ${b.firstName||""}` });
  // Auto-entrée dans le circuit de validation CD -> RJ dès la création (documents ajoutables ensuite).
  let workflow = null;
  try { workflow = wf.submitEmployeeFile(emp.id, req.user, { skipGate: true }); } catch (e) { /* non bloquant */ }
  const _st = workflow ? ((workflow.steps || []).find(s => !s.decidedAt) || {}).stage || null : null;
  res.status(201).json({ ...emp, checklist: checklist(emp), workflow: workflow ? { status: workflow.status, stage: _st } : null });
});

/* Mettre fin au contrat : pose une date de fin sur le contrat courant (motif optionnel). */
router.post("/:id/end-contract", allow("GPF", "ADM", "CD", "RJ"), (req, res) => {
  const emp = scoped(req).find(e => e.id === req.params.id);
  if (!emp) return res.status(404).json({ error: "Not found" });
  const b = req.body || {};
  if (!b.endDate) return res.status(400).json({ error: "Date de fin obligatoire" });
  emp.contract = emp.contract || {};
  emp.contract.endDate = b.endDate;
  if (b.motif !== undefined) emp.contract.departureReason = b.motif;
  emp.contract.ended = true;
  // Mise en sommeil : si la date de fin est atteinte, verrouillage immédiat ;
  // sinon le balayage quotidien le fera à l'échéance. Retrait des sites de pointage.
  if (String(b.endDate).slice(0, 10) <= todayStr()) { emp.dormant = true; emp.dormantSince = emp.dormantSince || new Date().toISOString(); }
  const removed = removeFromAllSites(emp.id, emp.tenantId);
  save();
  audit(req.user, "END_CONTRACT", "Employee", emp.id, { endDate: b.endDate, motif: b.motif || null, sitesRemoved: removed });
  res.json({ ...emp, dormant: isDormant(emp), checklist: checklist(emp) });
});
/* Nouveau contrat : archive le contrat courant (avec sa date de fin) et démarre un nouveau. */
router.post("/:id/new-contract", allow("GPF", "ADM", "CD", "RJ"), (req, res) => {
  const emp = scoped(req).find(e => e.id === req.params.id);
  if (!emp) return res.status(404).json({ error: "Not found" });
  const b = req.body || {};
  const cur = emp.contract || {};
  if (!Array.isArray(emp.contractsHistory)) emp.contractsHistory = [];
  // On clôture l'ancien contrat à la date de fin fournie (ou aujourd'hui).
  const closeDate = b.previousEndDate || cur.endDate || new Date().toISOString().slice(0, 10);
  emp.contractsHistory.push(Object.assign({}, cur, { endDate: closeDate, archivedAt: new Date().toISOString() }));
  // Nouveau contrat courant.
  const nc = b.contract || {};
  emp.contract = Object.assign({ type: cur.type, category: cur.category, conventionId: cur.conventionId, conventionName: cur.conventionName, paymentMethod: cur.paymentMethod }, nc);
  if (!emp.contract.startDate) emp.contract.startDate = b.startDate || new Date().toISOString().slice(0, 10);
  // Réactivation : un nouveau contrat sort l'employé du sommeil.
  emp.contract.ended = false;
  emp.dormant = false; emp.dormantSince = null;
  save();
  audit(req.user, "NEW_CONTRACT", "Employee", emp.id, { start: emp.contract.startDate });
  res.json({ ...emp, checklist: checklist(emp) });
});
router.put("/:id", allow("GPF", "CD", "RJ", "UI", "ADM"), (req, res) => {
  if (!hasPerm(req, "employee.edit")) return res.status(403).json({ error: "Modification non autorisee - demandez le droit a l'administrateur" });
  const emp = scoped(req).find(e => e.id === req.params.id);
  if (!emp) return res.status(404).json({ error: "Not found" });
  // Employé en sommeil (contrat terminé) : fiche verrouillée. Seule l'ouverture
  // d'un nouveau contrat (réactivation) permet de modifier à nouveau ses données.
  if (isDormant(emp) && req.query.force !== "reactivate")
    return res.status(409).json({ error: "Employé en sommeil (contrat terminé) : sa fiche est verrouillée et ne peut pas être modifiée. Ouvrez un nouveau contrat pour le réactiver.", dormant: true });
  const before = { ...emp };
  if (req.body.cniNumber && mine(db.employees, req).find(e => e.id !== emp.id && e.cniNumber === req.body.cniNumber))
    return res.status(409).json({ error: "CNI number already belongs to another employee" });
  if (req.body.cnpsNumber && mine(db.employees, req).find(e => e.id !== emp.id && e.cnpsNumber === req.body.cnpsNumber))
    return res.status(409).json({ error: "CNPS number already belongs to another employee" });
  if (req.body.email && mine(db.employees, req).some(e => e.id !== emp.id && (e.email || "").toLowerCase() === String(req.body.email).toLowerCase()))
    return res.status(409).json({ error: "Cet email est déjà utilisé par un autre employé" });
  if (req.body.phone && !_phone.isCmPhone(req.body.phone))
    return res.status(400).json({ error: "Téléphone invalide : numéro camerounais attendu (mobile 6XX…, ou fixe 2XX…)." });
  if (req.body.emergencyPhone && !_phone.isCmPhone(req.body.emergencyPhone))
    return res.status(400).json({ error: "Téléphone du contact d'urgence invalide (numéro camerounais attendu)." });
  if (req.body.phone && mine(db.employees, req).some(e => e.id !== emp.id && (e.phone || "") === req.body.phone))
    return res.status(409).json({ error: "Ce téléphone est déjà utilisé par un autre employé" });
  if (req.body.matricule && mine(db.employees, req).some(e => e.id !== emp.id && (e.matricule || "") === String(req.body.matricule).trim()))
    return res.status(409).json({ error: "Ce matricule existe déjà" });
  // Le régime de paie se change uniquement via /api/payroll/regimes/:id/assign (contrôle de baisse du net).
  if (req.body && Object.prototype.hasOwnProperty.call(req.body, "payRegimeId")) delete req.body.payRegimeId;
  Object.assign(emp, req.body, { id: emp.id }); save();
  audit(req.user, "UPDATED", "Employee", emp.id, { changed: Object.keys(req.body) });
  res.json(emp);
});

// Upload a hiring document for an employee (§2.3) - local storage dev adapter;
// swapped for Azure Blob (Managed Identity + SSE) in M7.
router.post("/:id/files", allow("GPF", "ADM"), upload.single("file"), (req, res) => {
  const emp = scoped(req).find(e => e.id === req.params.id);
  if (!emp) return res.status(404).json({ error: "Not found" });
  const { docType, expiryDate } = req.body;
  if (!db.docTypes.find(d => d.code === docType))
    return res.status(400).json({ error: "Unknown docType" });
  if (docType === "V" && !expiryDate)
    return res.status(400).json({ error: "CNI requires a validity/expiry date (§2.3)" });
  const f = {
    id: id("file"), employeeId: emp.id, docType,
    fileName: req.file.originalname, storedAs: req.file.filename,
    contentType: req.file.mimetype, size: req.file.size,
    expiryDate: expiryDate || null,
    uploadedBy: req.user.id, uploadedAt: new Date().toISOString(),
  };
  stamp(f, req); db.files.push(f); save();
  audit(req.user, "UPLOADED", "DocFile", f.id, { employeeId: emp.id, docType, fileName: f.fileName });
  res.status(201).json(f);
});

router.get("/:id/files/:fileId/download", allow("GPF", "CD", "RJ", "ADM"), (req, res) => {
  const f = mine(db.files, req).find(x => x.id === req.params.fileId && x.employeeId === req.params.id);
  if (!f) return res.status(404).json({ error: "Not found" });
  audit(req.user, "DOWNLOADED", "DocFile", f.id, { fileName: f.fileName });
  const _p = require("../safePath").inside(path.join(__dirname, "..", "..", "uploads"), f.storedAs); if (!_p) return res.status(404).json({ error: "Fichier introuvable" });
  res.download(_p, f.fileName);
});

/** Required-document checklist inherited from the portfolio (§2.3.3). */
function checklist(emp) {
  const pf = db.portfolios.find(p => p.id === emp.portfolioId);
  const uploaded = new Set(db.files.filter(f => f.employeeId === emp.id).map(f => f.docType));
  const required = (pf && Array.isArray(pf.required) && pf.required.length) ? pf.required : ["V"];
  const rc = new Set((pf && pf.requiredCreation) || ["V"]);
  return required.map(code => {
    const dt = db.docTypes.find(d => d.code === code);
    return { code, label: dt?.label, labelFr: dt?.labelFr, formats: dt?.formats, uploaded: uploaded.has(code),
      locked: code === "V", atCreation: rc.has(code) };
  });
}

// Delete an employee (ADM). Blocked if referenced by generated documents or payroll,
// to protect payroll/audit integrity.
router.delete("/:id", allow("ADM"), (req, res) => {
  // Suppression réservée à l'administrateur.
  const emp = scoped(req).find(e => e.id === req.params.id);
  if (!emp) return res.status(404).json({ error: "Not found" });
  // Règle métier stricte : si une paie a été traitée pour cet employé, la
  // suppression est IMPOSSIBLE — ses données doivent rester dans le système
  // (aucun contournement « force »).
  const inPayroll = (db.payslips || []).some(s => s.employeeId === emp.id);
  if (inPayroll)
    return res.status(409).json({ error: `Suppression impossible : une paie a déjà été traitée pour ${String(emp.lastName||"").toUpperCase()} ${emp.firstName||""}. Ses données doivent être conservées. Mettez fin à son contrat (mise en sommeil) au lieu de le supprimer.`,
      blocked: true, reason: "PAYROLL_EXISTS" });
  // Documents générés seuls : avertissement (les pièces générées restent archivées).
  const inDocs = (db.documents || []).some(d => d.refId === emp.id && d.status === "GENERATED");
  if (inDocs && req.query.force !== "1")
    return res.status(409).json({ error: "Cet employé a des documents générés",
      requiresConfirmation: true,
      warning: `${String(emp.lastName||"").toUpperCase()} ${emp.firstName||""} possède des documents générés. ` +
        `La suppression retirera son dossier (les pièces déjà générées restent archivées). Confirmez pour supprimer.` });
  removeFromAllSites(emp.id, emp.tenantId);
  db.employees = db.employees.filter(e => e.id !== emp.id);
  db.files = (db.files || []).filter(f => f.employeeId !== emp.id);
  save();
  audit(req.user, "DELETED", "Employee", emp.id, { name: `${String(emp.lastName||"").toUpperCase()} ${emp.firstName||""}` });
  res.json({ ok: true });
});

module.exports = router;

// --- M2: submit employee file for validation (§5 step 1) ---
const wf = require("../workflow");
router.post("/:id/submit", allow("GPF", "ADM"), (req, res, next) => {
  try {
    const emp = scoped(req).find(e => e.id === req.params.id);
    if (!emp) return res.status(404).json({ error: "Not found" });
    res.json(wf.submitEmployeeFile(emp.id, req.user));
  } catch (e) { next(e); }
});
