/**
 * SGRHP - Facturation module routes (Module Facturation).
 * Contracts (per-client config) + components catalogue + monthly sheets (annexes)
 * with the parameterizable engine, and the consolidated monthly recap.
 * A client = configuration (no per-client code).
 */
const router = require("express").Router();
const { db, save, id, mine, stamp } = require("../store");
const { allow } = require("../rbac");
const { audit } = require("../audit");
const { computeSheet, DEFAULT_RATES } = require("../billing/engine");
const { computeAnnexe } = require("../billing/annexe");
// Compte de vente par défaut : celui que la société possède (701100 chez les anciennes, 7061 dans le plan SYSCOHADA générique).
function _salesAccount(req) { const have = new Set(mine(db.acctAccounts || [], req).map(a => String(a.number))); return ["701100", "7061", "706"].find(n => have.has(n)) || "7061"; }
const PDFDocument = require("pdfkit");

for (const k of ["billingContracts", "billingComponents", "billingSheets"]) if (!db[k]) db[k] = [];

/* ---- montant en toutes lettres (français, francs CFA) ---- */
function enLettres(n) {
  n = Math.round(Number(n) || 0);
  if (n === 0) return "zéro";
  const u = ["", "un", "deux", "trois", "quatre", "cinq", "six", "sept", "huit", "neuf", "dix", "onze", "douze", "treize", "quatorze", "quinze", "seize", "dix-sept", "dix-huit", "dix-neuf"];
  const d = ["", "", "vingt", "trente", "quarante", "cinquante", "soixante", "soixante", "quatre-vingt", "quatre-vingt"];
  const deux = (x) => {
    if (x < 20) return u[x];
    const t = Math.floor(x / 10), r = x % 10; let s = "";
    if (t === 7 || t === 9) s = d[t] + "-" + u[10 + r];
    else { s = d[t]; if (r === 1 && t < 8) s += " et un"; else if (r > 0) s += "-" + u[r]; }
    if (t === 8 && r === 0) s += "s";
    return s;
  };
  const tri = (x) => {
    const c = Math.floor(x / 100), r = x % 100; let s = "";
    if (c > 0) s += (c > 1 ? u[c] + " " : "") + "cent" + (c > 1 && r === 0 ? "s" : "");
    if (r > 0) s += (s ? " " : "") + deux(r);
    return s;
  };
  const groups = []; let x = n; while (x > 0) { groups.push(x % 1000); x = Math.floor(x / 1000); }
  const out = [];
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i]; if (g === 0) continue;
    if (i === 1) out.push(g === 1 ? "mille" : tri(g) + " mille");
    else if (i >= 2) out.push(tri(g) + " " + (i === 2 ? "million" : "milliard") + (g > 1 ? "s" : ""));
    else out.push(tri(g));
  }
  return out.join(" ");
}

const contractOf = (req, cid) => mine(db.billingContracts, req).find(c => c.id === cid);
function withCompute(sheet, req) {
  const contract = contractOf(req, sheet.contractId) || { billingType: "MAD", rates: {} };
  const computed = computeSheet(sheet, contract);
  const isRate = contract.isEnabled ? Number(contract.isRate || (contract.rates || {}).is || 0) : 0;
  const t = computed.totals;
  t.IS = Math.round((t.HT || 0) * isRate);       // retenue à la source
  t.netAPerc = (t.HT || 0) - t.IS;               // net à percevoir (HT - IS)
  t.totalDu = (t.HT || 0) + (t.TVA || 0) - t.IS; // montant dû = HT + TVA - IS
  return Object.assign({}, sheet, { computed, contract });
}

/* ============================ COMPONENTS ============================ */
const _STAGE_ORDER = { PRIME: 1, HORS_CHARGE: 2, PRESTATION: 3, RETENUE: 4 };
router.get("/components", allow("ADM", "CD", "RJ", "GPF", "UI"), (req, res) => res.json(
  mine(db.billingComponents, req).slice().sort((a, b) =>
    (_STAGE_ORDER[a.stage] || 9) - (_STAGE_ORDER[b.stage] || 9) ||
    ((a.order || 99) - (b.order || 99)) ||
    String(a.code || "").localeCompare(String(b.code || ""), "fr", { numeric: true }))));
router.post("/components", allow("ADM"), (req, res) => {
  const b = req.body || {};
  if (!b.code || !b.label) return res.status(400).json({ error: "Code et libellé obligatoires" });
  if (mine(db.billingComponents, req).some(c => c.code === b.code)) return res.status(409).json({ error: "Ce code existe déjà" });
  const c = stamp({ id: id("bcmp"), code: b.code, label: b.label, inputMode: b.inputMode || "montant",
    formula: b.formula || "FIXE", stage: b.stage || "PRIME", taux: b.taux != null ? Number(b.taux) : null,
    diviseur: b.diviseur != null ? Number(b.diviseur) : null, forfait: b.forfait != null ? Number(b.forfait) : null,
    order: b.order || 99, active: true, createdAt: new Date().toISOString() }, req);
  db.billingComponents.push(c); save();
  audit(req.user, "CREATED", "BillingComponent", c.id, { code: c.code });
  res.status(201).json(c);
});
router.put("/components/:id", allow("ADM"), (req, res) => {
  const c = mine(db.billingComponents, req).find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ error: "Introuvable" });
  for (const k of ["label", "inputMode", "formula", "stage", "order", "active"]) if (req.body[k] !== undefined) c[k] = req.body[k];
  for (const k of ["taux", "diviseur", "forfait"]) if (req.body[k] !== undefined) c[k] = req.body[k] === null || req.body[k] === "" ? null : Number(req.body[k]);
  save(); audit(req.user, "UPDATED", "BillingComponent", c.id, {}); res.json(c);
});
router.delete("/components/:id", allow("ADM"), (req, res) => {
  const c = mine(db.billingComponents, req).find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ error: "Introuvable" });
  db.billingComponents.splice(db.billingComponents.indexOf(c), 1); save(); res.json({ ok: true });
});
// Import en masse (export Odoo / collage CSV). Upsert par code.
router.post("/components/import", allow("ADM"), (req, res) => {
  const items = Array.isArray(req.body.items) ? req.body.items : (Array.isArray(req.body) ? req.body : []);
  if (!items.length) return res.status(400).json({ error: "Aucun composant à importer" });
  let created = 0, updated = 0; const errors = [];
  for (const it of items) {
    const code = String(it.code || "").trim().toUpperCase().replace(/[^A-Z0-9_]/g, "_");
    if (!code) { errors.push("ligne sans code"); continue; }
    const rec = { label: it.label || code, inputMode: it.inputMode || "montant", formula: it.formula || "FIXE",
      stage: String(it.stage || "PRIME").toUpperCase(),
      taux: it.taux != null && it.taux !== "" ? Number(it.taux) : null,
      diviseur: it.diviseur != null && it.diviseur !== "" ? Number(it.diviseur) : null,
      forfait: it.forfait != null && it.forfait !== "" ? Number(it.forfait) : null,
      order: it.order != null && it.order !== "" ? Number(it.order) : 99 };
    const existing = mine(db.billingComponents, req).find(c => c.code === code);
    if (existing) { Object.assign(existing, rec); updated++; }
    else { db.billingComponents.push(stamp(Object.assign({ id: id("bcmp"), code: code, active: true, createdAt: new Date().toISOString() }, rec), req)); created++; }
  }
  save(); audit(req.user, "IMPORTED", "BillingComponent", "-", { created, updated });
  res.json({ ok: true, created, updated, errors });
});

/* ==================== CATALOGUE DES CHAMPS DE LIGNE ==================== */
const DEFAULT_LINE_FIELDS = [
  { key: "poste", label: "Poste occupé", type: "text" },
  { key: "matricule", label: "Matricule", type: "text" },
  { key: "categorie", label: "Catégorie", type: "text" },
  { key: "dateNaissance", label: "Date de naissance", type: "date" },
  { key: "dateEmbauche", label: "Date d'embauche", type: "date" },
  { key: "dateFin", label: "Date de fin", type: "date" },
  { key: "cnps", label: "N° CNPS", type: "text" },
  { key: "ref", label: "Référence", type: "text" },
];
router.get("/line-fields", allow("ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  let list = mine(db.billingLineFields, req);
  if (!list.length) { for (const f of DEFAULT_LINE_FIELDS) db.billingLineFields.push(stamp({ id: id("blf"), key: f.key, label: f.label, type: f.type, createdAt: new Date().toISOString() }, req)); save(); list = mine(db.billingLineFields, req); }
  res.json(list.slice().sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || "")));
});
router.post("/line-fields", allow("ADM"), (req, res) => {
  const b = req.body || {}; const key = String(b.key || "").trim().toLowerCase().replace(/[^a-z0-9_]/g, "_");
  if (!key || !b.label) return res.status(400).json({ error: "Clé et libellé obligatoires" });
  if (mine(db.billingLineFields, req).some(f => f.key === key)) return res.status(409).json({ error: "Cette clé existe déjà" });
  const f = stamp({ id: id("blf"), key, label: b.label, type: ["text", "date", "number"].includes(b.type) ? b.type : "text", createdAt: new Date().toISOString() }, req);
  db.billingLineFields.push(f); save(); audit(req.user, "CREATED", "BillingLineField", f.id, { key }); res.status(201).json(f);
});
router.put("/line-fields/:id", allow("ADM"), (req, res) => {
  const f = mine(db.billingLineFields, req).find(x => x.id === req.params.id); if (!f) return res.status(404).json({ error: "Introuvable" });
  for (const k of ["label", "type"]) if (req.body[k] !== undefined) f[k] = req.body[k];
  save(); res.json(f);
});
router.delete("/line-fields/:id", allow("ADM"), (req, res) => {
  const f = mine(db.billingLineFields, req).find(x => x.id === req.params.id); if (!f) return res.status(404).json({ error: "Introuvable" });
  db.billingLineFields.splice(db.billingLineFields.indexOf(f), 1); save(); res.json({ ok: true });
});

/* ============================ CONTRACTS ============================ */
router.get("/contracts", allow("ADM", "CD", "RJ", "GPF", "UI"), (req, res) =>
  res.json(mine(db.billingContracts, req).slice().sort((a, b) => (a.clientName || "").localeCompare(b.clientName || ""))));
router.get("/contracts/:id", allow("ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  const c = contractOf(req, req.params.id); if (!c) return res.status(404).json({ error: "Introuvable" }); res.json(c);
});
router.post("/contracts", allow("ADM"), (req, res) => {
  const b = req.body || {};
  if (!b.clientName) return res.status(400).json({ error: "Nom du client obligatoire" });
  const c = stamp({ id: id("bctr"), clientCode: b.clientCode || b.clientName.slice(0, 8).toUpperCase().replace(/[^A-Z0-9]/g, ""),
    clientName: b.clientName, billingType: b.billingType || "MAD",
    clientBlock: b.clientBlock || {}, bankBlock: b.bankBlock || {},
    numberFormat: b.numberFormat || "CLIENT/AAAA/MM/####", invoiceStyle: b.invoiceStyle || "lines",
    lineFields: Array.isArray(b.lineFields) ? b.lineFields : [],
    isEnabled: !!b.isEnabled, isRate: b.isRate != null ? Number(b.isRate) : 0.022, invoiceSeqPrefix: b.invoiceSeqPrefix || "029",
    journalId: b.journalId || "", defaultAccount: b.defaultAccount || _salesAccount(req), conditionsPaiement: b.conditionsPaiement || "Immédiat", vendeur: b.vendeur || "", paymentTermDays: b.paymentTermDays != null ? Number(b.paymentTermDays) : 30,
    prorate: b.prorate || "base", anciennete: b.anciennete !== false, tvaExonere: !!b.tvaExonere, tvaWithheld: !!b.tvaWithheld,
    rates: Object.assign({}, DEFAULT_RATES, b.rates || {}),
    components: Array.isArray(b.components) ? b.components : [],
    columnMapping: b.columnMapping || {}, createdAt: new Date().toISOString() }, req);
  db.billingContracts.push(c); save();
  audit(req.user, "CREATED", "BillingContract", c.id, { client: c.clientName });
  res.status(201).json(c);
});
router.put("/contracts/:id", allow("ADM"), (req, res) => {
  const c = contractOf(req, req.params.id); if (!c) return res.status(404).json({ error: "Introuvable" });
  const b = req.body || {};
  for (const k of ["clientCode", "clientName", "billingType", "numberFormat", "invoiceStyle", "prorate", "anciennete", "tvaExonere", "clientBlock", "bankBlock", "components", "columnMapping", "isEnabled", "isRate", "tvaWithheld", "invoiceSeqPrefix", "journalId", "defaultAccount", "conditionsPaiement", "vendeur", "lineFields", "paymentTermDays"])
    if (b[k] !== undefined) c[k] = b[k];
  if (b.rates) c.rates = Object.assign({}, DEFAULT_RATES, c.rates || {}, b.rates);
  save(); audit(req.user, "UPDATED", "BillingContract", c.id, {}); res.json(c);
});
router.delete("/contracts/:id", allow("ADM"), (req, res) => {
  const c = contractOf(req, req.params.id); if (!c) return res.status(404).json({ error: "Introuvable" });
  if (mine(db.billingSheets, req).some(s => s.contractId === c.id)) return res.status(409).json({ error: "Des fiches existent pour ce client - supprimez-les d'abord" });
  db.billingContracts.splice(db.billingContracts.indexOf(c), 1); save(); res.json({ ok: true });
});

/* ============================ SHEETS (annexes) ============================ */
router.get("/sheets", allow("ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  let list = mine(db.billingSheets, req);
  if (req.query.period) list = list.filter(s => s.period === req.query.period);
  if (req.query.contractId) list = list.filter(s => s.contractId === req.query.contractId);
  const byId = {}; mine(db.billingContracts, req).forEach(c => byId[c.id] = c);
  res.json(list.map(s => { const t = withCompute(s, req).computed.totals;
    return { id: s.id, contractId: s.contractId, client: (byId[s.contractId] || {}).clientName || "", period: s.period,
      number: s.number, status: s.status, HT: t.HT, TVA: t.TVA, TTC: t.TTC, count: t.count }; })
    .sort((a, b) => (b.period || "").localeCompare(a.period) || (a.client || "").localeCompare(b.client)));
});
router.get("/sheets/:id", allow("ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  const s = mine(db.billingSheets, req).find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: "Fiche introuvable" });
  res.json(withCompute(s, req));
});
router.post("/sheets", allow("ADM", "CD", "RJ", "GPF"), (req, res) => {
  const b = req.body || {};
  const contract = contractOf(req, b.contractId);
  if (!contract) return res.status(400).json({ error: "Contrat client introuvable" });
  if (!/^\d{4}-\d{2}$/.test(b.period || "")) return res.status(400).json({ error: "Période AAAA-MM obligatoire" });
  if (mine(db.billingSheets, req).some(s => s.contractId === contract.id && s.period === b.period))
    return res.status(409).json({ error: "Une fiche existe déjà pour ce client et cette période" });
  const [yy, mm] = b.period.split("-");
  const seq = mine(db.billingSheets, req).filter(s => s.period === b.period).length + 1;
  const number = (contract.numberFormat || "CLIENT/AAAA/MM/####")
    .replace("CLIENT", contract.clientCode || "CLI").replace("AAAA", yy).replace("MM", mm).replace(/#+/, String(seq).padStart(4, "0"));
  const sheet = stamp({ id: id("bsht"), contractId: contract.id, period: b.period, number,
    status: "draft", stage: "devis", objet: b.objet || "", bonCommande: b.bonCommande || "", vendeur: b.vendeur || "",
    conditionsPaiement: b.conditionsPaiement || (contract.conditionsPaiement || "Immédiat"), dateEcheance: b.dateEcheance || "",
    lines: Array.isArray(b.lines) ? b.lines : [], createdAt: new Date().toISOString() }, req);
  db.billingSheets.push(sheet); save();
  audit(req.user, "CREATED", "BillingSheet", sheet.id, { client: contract.clientName, period: b.period });
  res.status(201).json(withCompute(sheet, req));
});
router.put("/sheets/:id", allow("ADM", "CD", "RJ", "GPF"), (req, res) => {
  const s = mine(db.billingSheets, req).find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: "Fiche introuvable" });
  if (s.status === "validated") return res.status(409).json({ error: "Fiche validée - lecture seule" });
  if (Array.isArray(req.body.lines)) s.lines = req.body.lines.map(l => Object.assign({ id: l.id || id("bln") }, l));
  for (const k of ["objet", "bonCommande", "conditionsPaiement", "vendeur", "dateEcheance"]) if (req.body[k] !== undefined) s[k] = req.body[k];
  save(); audit(req.user, "UPDATED", "BillingSheet", s.id, { lines: s.lines.length }); res.json(withCompute(s, req));
});
router.post("/sheets/:id/validate", allow("ADM", "CD", "RJ", "GPF", "RC"), (req, res) => {
  const s = mine(db.billingSheets, req).find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: "Fiche introuvable" });
  const C = require("../circuits");
  if (s.status === "validated") {
    if (!require("../rbac").hasRole(req.user, "ADM", "CD")) return res.status(403).json({ error: "Seuls l'administrateur et le CD peuvent dévalider une annexe." });
    C.resetApprovals(s); s.status = "draft"; save();
    audit(req.user, "VALIDATED", "BillingSheet", s.id, { status: s.status }); return res.json({ ok: true, status: s.status });
  }
  // Circuit « Facturation - Annexe mensuelle » de la société ; sans circuit : ADM / CD comme avant.
  if (!C.circuitRoles(req, "billing_sheet").length && !require("../rbac").hasRole(req.user, "ADM", "CD")) return res.status(403).json({ error: "Validation réservée à l'administrateur et au CD." });
  const ap = C.approveStep(req, s, "billing_sheet", "Annexe de facturation " + (s.period || ""));
  if (ap.error) return res.status(ap.status).json({ error: ap.error });
  if (!ap.done) { save(); audit(req.user, "APPROVED", "BillingSheet", s.id, { step: req.user.role, next: ap.next });
    return res.json({ ok: true, status: s.status, pending: true, nextRole: ap.next, message: "Approbation enregistrée. Étape suivante : " + C.roleLabel(ap.next) + "." }); }
  s.status = "validated"; save();
  audit(req.user, "VALIDATED", "BillingSheet", s.id, { status: s.status }); res.json({ ok: true, status: s.status });
});
router.delete("/sheets/:id", allow("ADM"), (req, res) => {
  const s = mine(db.billingSheets, req).find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: "Fiche introuvable" });
  db.billingSheets.splice(db.billingSheets.indexOf(s), 1); save(); res.json({ ok: true });
});

/* ---- Reprise du mois précédent (F3) : duplique les ressources ---- */
router.post("/sheets/:id/carry-forward", allow("ADM", "CD", "RJ", "GPF"), (req, res) => {
  const s = mine(db.billingSheets, req).find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: "Fiche introuvable" });
  const [yy, mm] = s.period.split("-").map(Number);
  const prevD = new Date(yy, mm - 2, 1); const prev = `${prevD.getFullYear()}-${String(prevD.getMonth() + 1).padStart(2, "0")}`;
  const src = mine(db.billingSheets, req).find(x => x.contractId === s.contractId && x.period === prev);
  if (!src) return res.status(404).json({ error: "Aucune fiche le mois précédent (" + prev + ")" });
  s.lines = (src.lines || []).map(l => Object.assign({}, l, { id: id("bln") }));
  save(); res.json(withCompute(s, req));
});

/* ---- Import depuis la Paie (lien RH) : pré-remplit les lignes MAD ---- */
router.post("/sheets/:id/import-payroll", allow("ADM", "CD", "RJ", "GPF"), (req, res) => {
  const s = mine(db.billingSheets, req).find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: "Fiche introuvable" });
  const pfId = (req.body || {}).portfolioId || null;
  const emps = mine(db.employees, req).filter(e => (e.status || "").toUpperCase() !== "ARCHIVED" && (!pfId || e.portfolioId === pfId));
  const baseOf = (e) => { const sal = e.salary || {}; return Number(sal["Salaire de base"] || sal["SALAIRE DE BASE"] || e.baseSalary || 0); };
  const yearsOf = (e) => { if (!e.hireDate) return 0; const h = new Date(e.hireDate), d = new Date(s.period + "-01"); let m = (d.getFullYear() - h.getFullYear()) * 12 + (d.getMonth() - h.getMonth()); return m < 0 ? 0 : Math.floor(m / 12); };
  s.lines = emps.map(e => ({ id: id("bln"), employeeId: e.id, name: `${e.lastName || ""} ${e.firstName || ""}`.trim(),
    poste: (e.contract && e.contract.position) || e.position || "", salaireBase: baseOf(e), jours: 30, years: yearsOf(e), primes: 0, horsCharges: 0, components: {} }));
  save(); audit(req.user, "IMPORTED", "BillingSheet", s.id, { from: "payroll", lines: s.lines.length });
  res.json(withCompute(s, req));
});

/* ============================ RÉCAP MENSUEL (F12) ============================ */
router.get("/recap", allow("ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  const period = req.query.period;
  const byId = {}; mine(db.billingContracts, req).forEach(c => byId[c.id] = c);
  const list = mine(db.billingSheets, req).filter(s => !period || s.period === period);
  const rows = list.map(s => { const t = withCompute(s, req).computed.totals; const c = byId[s.contractId] || {};
    return { source: c.clientName || "", number: s.number, date: s.period, HT: t.HT, TVA: t.TVA, TTC: t.TTC, status: s.status }; })
    .sort((a, b) => (a.source || "").localeCompare(b.source));
  const tot = rows.reduce((o, r) => { o.HT += r.HT; o.TVA += r.TVA; o.TTC += r.TTC; return o; }, { HT: 0, TVA: 0, TTC: 0 });
  res.json({ period: period || "toutes", rows, totals: { HT: tot.HT, TVA: tot.TVA, TTC: tot.TTC, count: rows.length } });
});

/* ---- defaults (rates + montant en lettres util) ---- */
router.get("/defaults", allow("ADM", "CD", "RJ", "GPF", "UI"), (req, res) => res.json({ rates: DEFAULT_RATES }));

/* ============================ IMPORT EXCEL (F1) ============================ */
function _wb(base64) { const XLSX = require("xlsx"); return XLSX.read(Buffer.from(base64, "base64"), { type: "buffer", cellDates: true }); }
function _matrix(wb, name) { const XLSX = require("xlsx"); const ws = wb.Sheets[name] || wb.Sheets[wb.SheetNames[0]]; return XLSX.utils.sheet_to_json(ws, { header: 1, blankrows: false, defval: "" }); }
function _detectHeader(m) { let best = 0, bs = -1; for (let i = 0; i < Math.min(m.length, 20); i++) { const sc = (m[i] || []).filter(c => typeof c === "string" && c.trim().length > 1).length; if (sc > bs) { bs = sc; best = i; } } return best; }
const _n = (v) => typeof v === "number" ? v : Number(String(v == null ? "" : v).replace(/[^0-9.\-]/g, "")) || 0;

router.post("/import/parse", allow("ADM", "CD", "RJ", "GPF"), (req, res) => {
  try {
    const { data, sheet } = req.body || {};
    if (!data) return res.status(400).json({ error: "Fichier manquant" });
    const wb = _wb(data); const name = sheet || wb.SheetNames[0];
    const m = _matrix(wb, name); const hr = _detectHeader(m);
    const headers = (m[hr] || []).map((h, i) => ({ index: i, label: String(h == null ? "" : h).trim() || ("Col " + (i + 1)) }));
    res.json({ sheets: wb.SheetNames, sheet: name, headerRow: hr, headers, sample: m.slice(hr + 1, hr + 4), rowCount: Math.max(0, m.length - hr - 1) });
  } catch (e) { res.status(400).json({ error: "Lecture du fichier Excel impossible : " + e.message }); }
});

router.post("/sheets/:id/import-excel", allow("ADM", "CD", "RJ", "GPF"), (req, res) => {
  const s = mine(db.billingSheets, req).find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: "Fiche introuvable" });
  if (s.status === "validated") return res.status(409).json({ error: "Fiche validée - lecture seule" });
  const contract = contractOf(req, s.contractId) || {};
  try {
    const { data, sheet, headerRow, mapping, mode, preview } = req.body || {};
    if (!data || !mapping) return res.status(400).json({ error: "Fichier ou mapping manquant" });
    const wb = _wb(data); const m = _matrix(wb, sheet || wb.SheetNames[0]); const hr = Number(headerRow) || 0;
    const at = (row, key) => { const c = mapping[key]; return (c === null || c === "" || c === undefined) ? undefined : row[Number(c)]; };
    const compMap = mapping.components || {};
    const compDef = {}; for (const c of (contract.components || [])) compDef[c.code] = c;
    const fieldMap = mapping.fields || {};
    const fieldDef = {}; for (const f of (contract.lineFields || [])) fieldDef[f.key] = f;
    const fmtDate = (v) => { if (v == null || v === "") return ""; if (v instanceof Date && !isNaN(v)) return v.toISOString().slice(0, 10); const d = new Date(v); return (!isNaN(d) && /\d{4}/.test(String(v))) ? d.toISOString().slice(0, 10) : String(v).trim(); };
    const out = [];
    for (let i = hr + 1; i < m.length; i++) {
      const row = m[i]; if (!row || row.every(c => c === "" || c == null)) continue;
      const name = String(at(row, "name") == null ? "" : at(row, "name")).trim();
      const sal = _n(at(row, "salaireBase"));
      if (!name && !sal) continue;
      const components = {};
      for (const [code, ci] of Object.entries(compMap)) {
        if (ci === "" || ci == null) continue;
        const val = _n(row[Number(ci)]); if (!val) continue;
        const im = (compDef[code] || {}).inputMode;
        const key = im === "heures" ? "heures" : (im === "quantite" ? "quantite" : "montant");
        components[code] = { [key]: val };
      }
      let years = _n(at(row, "years"));
      const hv = at(row, "hireDate");
      if (hv) { const hd = hv instanceof Date ? hv : (/\d{4}/.test(String(hv)) ? new Date(hv) : null);
        if (hd && !isNaN(hd)) { const d = new Date(s.period + "-01"); let mo = (d.getFullYear() - hd.getFullYear()) * 12 + (d.getMonth() - hd.getMonth()); years = mo < 0 ? 0 : Math.floor(mo / 12); } }
      const rec = { id: id("bln"), name, poste: String(at(row, "poste") == null ? "" : at(row, "poste")).trim(),
        salaireBase: sal, jours: _n(at(row, "jours")) || 30, years, primes: _n(at(row, "primes")), horsCharges: _n(at(row, "horsCharges")),
        montantHT: _n(at(row, "montantHT")), quantite: _n(at(row, "quantite")), pu: _n(at(row, "pu")), components };
      for (const [key, ci] of Object.entries(fieldMap)) {
        if (ci === "" || ci == null) continue;
        const raw = row[Number(ci)]; const ty = (fieldDef[key] || {}).type;
        rec[key] = ty === "number" ? _n(raw) : (ty === "date" ? fmtDate(raw) : (raw == null ? "" : String(raw).trim()));
      }
      out.push(rec);
    }
    if (preview) { return res.json({ preview: true, count: out.length, lines: out }); }
    s.lines = (mode === "append") ? (s.lines || []).concat(out) : out;
    if (contract.id) {
      contract.columnMapping = { sheet, headerRow: hr, mapping };
      const active = new Set((contract.components || []).map(c => c.code));
      const cat = {}; for (const c of (db.billingComponents || [])) if ((c.tenantId || "t1") === (contract.tenantId || "t1")) cat[c.code] = c;
      for (const code of Object.keys(compMap)) { if (compMap[code] === "" || compMap[code] == null) continue; if (!active.has(code) && cat[code]) { contract.components = contract.components || []; contract.components.push(Object.assign({}, cat[code], { active: true })); active.add(code); } }
      const KNOWN = { poste: ["Poste occupé", "text"], matricule: ["Matricule", "text"], categorie: ["Catégorie", "text"], dateNaissance: ["Date de naissance", "date"], dateEmbauche: ["Date d'embauche", "date"], dateFin: ["Date de fin", "date"], cnps: ["N° CNPS", "text"], ref: ["Référence", "text"] };
      const lfset = new Set((contract.lineFields || []).map(f => f.key));
      for (const key of Object.keys(fieldMap)) { if (fieldMap[key] === "" || fieldMap[key] == null) continue; if (!lfset.has(key) && KNOWN[key]) { contract.lineFields = contract.lineFields || []; contract.lineFields.push({ key, label: KNOWN[key][0], type: KNOWN[key][1] }); lfset.add(key); } }
    }
    save();
    audit(req.user, "IMPORTED", "BillingSheet", s.id, { from: "excel", lines: out.length });
    res.json(withCompute(s, req));
  } catch (e) { res.status(400).json({ error: "Import Excel : " + e.message }); }
});

/* ==================== ANNEXE & FACTURE (PDF / Excel) ==================== */
const _NF = (n) => String(Math.round(n || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
function _company(scope) { const b = require("./settings").settings(scope).branding || {}; const c = Object.assign({}, b.company || {}); if (!c.name) c.name = require("./settings").companyName(scope); return c; }
function _lh(scope) { const b = require("./settings").settings(scope).branding || {}; const lh = b.letterhead || {}; return Object.assign({ mode: "fields", headerHeight: 80, footerHeight: 50, showPage: true, legal: "", qtyDec: "", priceDec: "" }, lh, { company: Object.assign({}, b.company || {}, lh.company || {}), bank: Object.assign({}, lh.bank || {}) }); }
function _dataBuf(d) { try { const i = String(d).indexOf(","); return Buffer.from(String(d).slice(i + 1), "base64"); } catch (e) { return null; } }
function _fixEnc(x) { const s = x == null ? "" : String(x); if (/[ÃÂ][\x80-\xBF\u0080-\u00BF]/.test(s)) { try { const r = Buffer.from(s, "latin1").toString("utf8"); if (!/\uFFFD/.test(r)) return r; } catch (e) {} } return s; }
function _drawFooter(doc, pageNo, pageCount) {
  const lh = _lh(doc._tid); const pw = doc.page.width, ph = doc.page.height;
  if (lh.mode === "image" && lh.footerImage) { const buf = _dataBuf(lh.footerImage); if (buf) { try { doc.image(buf, 0, ph - (lh.footerHeight || 50), { width: pw, height: lh.footerHeight || 50 }); } catch (e) {} } return; }
  const c = lh.company || {};
  const line1 = [c.address, c.city].filter(Boolean).map(_fixEnc).join(" - ");
  const line2 = [c.phone ? "Tél : " + c.phone : "", c.email ? "Email : " + c.email : "", c.website || ""].filter(Boolean).join("     ");
  const y = ph - 48;
  doc.save(); doc.lineWidth(0.5).strokeColor("#cfcfcf").moveTo(40, y).lineTo(pw - 40, y).stroke();
  doc.font("Helvetica").fontSize(7.5).fillColor("#555");
  let fy = y + 5;
  if (line1) { doc.text(line1, 40, fy, { width: pw - 80, align: "center", lineBreak: false }); fy += 11; }
  if (line2) { doc.text(line2, 40, fy, { width: pw - 80, align: "center", lineBreak: false }); fy += 11; }
  if (lh.legal) { doc.font("Helvetica-Oblique").fontSize(7).text(_fixEnc(lh.legal), 40, fy, { width: pw - 80, align: "center", lineBreak: false }); }
  if (lh.showPage !== false && pageCount) doc.font("Helvetica").fontSize(7.5).fillColor("#777").text("Page " + pageNo + " / " + pageCount, 40, ph - 16, { width: pw - 80, align: "center", lineBreak: false });
  doc.fillColor("#000"); doc.restore();
}
function _paintFooters(doc) { try { const r = doc.bufferedPageRange(); for (let i = 0; i < r.count; i++) { doc.switchToPage(r.start + i); doc.page.margins.bottom = 0; _drawFooter(doc, i + 1, r.count); } } catch (e) {} }
function _proformaLines(s, computed, contract) {
  const L = computed.lines; const sum = (k) => L.reduce((a, l) => a + (l.raw[k] || 0), 0);
  const out = [["SALAIRES BRUTS", Math.round(sum("brut"))], ["PROVISION CONGÉS", Math.round(sum("conges"))]];
  if (sum("fin") > 0) out.push(["PROVISION FIN DE CONTRAT", Math.round(sum("fin"))]);
  out.push(["CHARGES PATRONALES", Math.round(sum("charges"))]);
  for (const c of (contract.components || []).filter(c => c.stage === "HORS_CHARGE" && c.active)) {
    let t = 0; for (const ln of s.lines) t += Number(((ln.components || {})[c.code] || {}).montant || 0);
    if (t) out.push([String(c.label).toUpperCase(), Math.round(t)]);
  }
  out.push(["FRAIS DE GESTION", Math.round(sum("fraisGestion"))]);
  return out;
}
function _drawHeader(doc, co, client, title) {
  const lh = _lh(doc._tid); const cb = client || {}; const pw = doc.page.width; let top = 104, clientTop = 46;
  if (lh.mode === "image" && lh.headerImage) {
    const h = lh.headerHeight || 80; const buf = _dataBuf(lh.headerImage);
    if (buf) { try { doc.image(buf, 0, 0, { width: pw, height: h }); } catch (e) {} }
    if (title) doc.fillColor("#000").font("Helvetica-Bold").fontSize(13).text(title, 24, h + 4);
    clientTop = h + 4; top = h + 58;
  } else {
    const c = Object.assign({}, co, lh.company || {});
    const logo = (require("./settings").settings(doc._tid).branding.logo) || "";
    let ly = 20;
    if (logo) { const lb = _dataBuf(logo); if (lb) { try { doc.image(lb, 24, 18, { height: 34 }); ly = 56; } catch (e) {} } }
    if (lh.tagline) { doc.font("Helvetica-Oblique").fontSize(8).fillColor("#b3261e").text(_fixEnc(lh.tagline), 24, ly, { width: pw / 2 - 24 }); ly += 12; }
    doc.fillColor("#000");
    // company block - right aligned
    const cw = 250, cx = pw - 24 - cw; let ry = 20;
    doc.font("Helvetica-Bold").fontSize(11).text(_fixEnc(c.name || co.name || require("./settings").companyName(doc._tid)), cx, ry, { width: cw, align: "right" }); ry += 15;
    doc.font("Helvetica").fontSize(8);
    if (c.address) { doc.text(_fixEnc(c.address), cx, ry, { width: cw, align: "right" }); ry += 11; }
    if (c.city) { doc.text(_fixEnc(c.city), cx, ry, { width: cw, align: "right" }); ry += 11; }
    if (c.niu) { doc.text("N° CONTRIBUABLE : " + c.niu, cx, ry, { width: cw, align: "right" }); ry += 11; }
    if (c.rccm) { doc.text("RCCM : " + c.rccm, cx, ry, { width: cw, align: "right" }); ry += 11; }
    if (c.phone) { doc.text("Tél : " + c.phone, cx, ry, { width: cw, align: "right" }); ry += 11; }
    if (title) { doc.fillColor("#000").font("Helvetica-Bold").fontSize(14).text(title, 24, ly + 4, { width: pw / 2 }); ly += 24; }
    clientTop = Math.max(ly, ry) + 4; top = Math.max(104, clientTop);
  }
  if (client) {
    doc.font("Helvetica-Bold").fontSize(9).fillColor("#000").text("ADRESSÉE À :", 24, clientTop);
    doc.font("Helvetica").fontSize(9); let yy = clientTop + 13;
    const cl2 = (v) => { if (v) { doc.text(_fixEnc(String(v)), 24, yy, { width: 300 }); yy += 11; } };
    cl2(cb.name); cl2(cb.name2); cl2(cb.adresse);
    cl2([cb.ville || cb.city, cb.pays].filter(Boolean).join(" - ")); cl2(cb.bp ? "B.P. : " + cb.bp : "");
    cl2(cb.nTva ? "N° TVA : " + cb.nTva : (cb.rccm ? "RCCM : " + cb.rccm : "")); cl2(cb.niu ? "NIU : " + cb.niu : "");
    top = Math.max(top, yy + 4);
  }
  return top;
}

const MONTHS_FR = ["Janvier","Février","Mars","Avril","Mai","Juin","Juillet","Août","Septembre","Octobre","Novembre","Décembre"];
function _periodFR(period) { const [y, m] = String(period).split("-"); const mi = (parseInt(m, 10) || 1) - 1; return { month: MONTHS_FR[mi] || "", year: y, first: `01/${String(mi+1).padStart(2,"0")}/${y}`, last: `${new Date(y, mi+1, 0).getDate()}/${String(mi+1).padStart(2,"0")}/${y}` }; }
function _annexeFonts(doc) {
  const p = require("path"), fs = require("fs");
  const base = p.join(__dirname, "..", "assets", "fonts");
  let reg = "Helvetica", bold = "Helvetica-Bold";
  try { if (fs.existsSync(p.join(base, "DejaVuSans.ttf"))) { doc.registerFont("DV", p.join(base, "DejaVuSans.ttf")); reg = "DV"; } } catch (e) {}
  try { if (fs.existsSync(p.join(base, "DejaVuSans-Bold.ttf"))) { doc.registerFont("DV-Bold", p.join(base, "DejaVuSans-Bold.ttf")); bold = "DV-Bold"; } } catch (e) {}
  return { reg, bold };
}

router.get("/sheets/:id/annexe/pdf", allow("ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  const s = mine(db.billingSheets, req).find(x => x.id === req.params.id); if (!s) return res.status(404).json({ error: "Fiche introuvable" });
  const D = withCompute(s, req); const client = D.contract.clientName || "CLIENT";
  const per = _periodFR(s.period);
  // Regroupement par poste : si demandé (?group=poste) ou configuré sur le contrat, sinon liste à plat triée par nom.
  const groupByPoste = String(req.query.group || (D.contract.annexeGroupBy || "")).toLowerCase() === "poste";

  const doc = new PDFDocument({ margin: 20, size: "A4", layout: "landscape", bufferPages: true }); doc._tid = req.user.tenantId;
  const F = _annexeFonts(doc);
  res.setHeader("Content-Type", "application/pdf");
  const fname = `Annexe Mensuelle - ${client} ${per.month} ${per.year}.pdf`.replace(/[\/:*?"<>|]/g, " ").replace(/\s+/g, " ").trim();
  res.setHeader("Content-Disposition", `attachment; filename="${fname}"; filename*=UTF-8''${encodeURIComponent(fname)}`);
  doc.pipe(res);

  const pw = doc.page.width, x0 = 20, right = pw - 20, usable = right - x0;
  // ---- En-tête (style Odoo) ----
  const co = _company(req); const logo = (require("./settings").settings(req).branding.logo) || "";
  let hy = 22;
  if (logo) { const lb = _dataBuf(logo); if (lb) { try { doc.image(lb, x0, 18, { height: 30 }); } catch (e) {} } }
  doc.font(F.bold).fontSize(9).fillColor("#111").text(_fixEnc(co.name || require("./settings").companyName(doc._tid)), right - 300, 20, { width: 300, align: "right" });
  doc.font(F.reg).fontSize(8).fillColor("#555");
  if (co.city) doc.text(_fixEnc(co.city), right - 300, 33, { width: 300, align: "right" });
  if (co.niu) doc.text("NIU : " + co.niu, right - 300, 44, { width: 300, align: "right" });
  hy = 60;
  doc.font(F.bold).fontSize(14).fillColor("#111").text(`Annexe Mensuelle - ${_fixEnc(client)}`, x0, hy); hy += 20;
  doc.font(F.reg).fontSize(9).fillColor("#333");
  doc.text(`Client : ${_fixEnc((D.contract.clientBlock && D.contract.clientBlock.name) || client)}`, x0, hy); hy += 12;
  doc.text(`Période : ${per.first} - ${per.last}`, x0, hy); hy += 12;
  doc.text(`Établi par : ${_fixEnc(req.user.fullName || req.user.email || "")}`, x0, hy); hy += 16;

  // ---- Colonnes ----
  const cols = [
    { k: "n", h: "N°", w: 24, align: "left", money: false },
    { k: "name", h: "SALARIÉ", w: 138, align: "left", money: false },
    { k: "poste", h: "POSTE", w: 104, align: "left", money: false },
    { k: "base", h: "SALAIRE DE BASE", w: 66, align: "right", money: true },
    { k: "brut", h: "SALAIRE BRUT", w: 66, align: "right", money: true },
    { k: "conges", h: "PROVISION CONGÉS", w: 64, align: "right", money: true },
    { k: "charges", h: "CHARGES PATRONALES", w: 66, align: "right", money: true },
    { k: "frais", h: "FRAIS DE GESTION", w: 60, align: "right", money: true },
    { k: "ht", h: "MONTANT HT", w: 72, align: "right", money: true },
    { k: "tva", h: "TVA", w: 54, align: "right", money: true },
    { k: "ttc", h: "MONTANT TTC", w: 78, align: "right", money: true },
  ];
  const totalW = cols.reduce((a, c) => a + c.w, 0);
  // ajuster à la largeur utile
  const scale = usable / totalW; cols.forEach(c => c.w = c.w * scale);
  const xAt = []; { let x = x0; for (const c of cols) { xAt.push(x); x += c.w; } }
  const PAD = 3, FS = 8, HFS = 8, LINE = 10, bottom = doc.page.height - 40;

  const money = (v) => _NF(v) + " FCFA";
  const cellText = (c, row) => {
    if (c.k === "n") return String(row._n);
    if (c.k === "name") return _fixEnc(row.name || "");
    if (c.k === "poste") return _fixEnc(row.poste || "");
    const map = { base: row.basePorata, brut: row.brut, conges: row.conges, charges: row.charges, frais: row.fraisGestion, ht: row.HT, tva: row.TVA, ttc: row.TTC };
    return money(map[c.k]);
  };
  const measure = (c, txt) => { doc.font(F.reg).fontSize(FS); return doc.heightOfString(txt, { width: c.w - 2 * PAD, align: c.align }); };

  let y = hy;
  const drawHeaderRow = () => {
    doc.font(F.bold).fontSize(HFS);
    let hh = 0; cols.forEach(c => { hh = Math.max(hh, doc.heightOfString(c.h, { width: c.w - 2 * PAD, align: c.align })); });
    hh = Math.max(hh, LINE) + 6;
    doc.rect(x0, y, usable, hh).fillAndStroke("#E5E7EB", "#9ca3af");
    doc.fillColor("#111").font(F.bold).fontSize(HFS);
    cols.forEach((c, i) => { const th = doc.heightOfString(c.h, { width: c.w - 2 * PAD, align: c.align }); doc.text(c.h, xAt[i] + PAD, y + (hh - th) / 2, { width: c.w - 2 * PAD, align: c.align }); });
    y += hh;
  };
  const pageBreak = (need) => { if (y + need > bottom) { doc.addPage({ margin: 20, size: "A4", layout: "landscape" }); y = 30; drawHeaderRow(); } };

  drawHeaderRow();

  let n = 0, zebra = 0;
  const drawRow = (row) => {
    row._n = ++n;
    // hauteur dynamique = plus haute cellule enveloppée
    let rh = LINE; cols.forEach(c => { rh = Math.max(rh, measure(c, cellText(c, row))); });
    rh += 6;
    pageBreak(rh);
    if (zebra % 2 === 1) { doc.rect(x0, y, usable, rh).fill("#f8fafc"); }
    zebra++;
    doc.strokeColor("#e5e7eb").lineWidth(0.3).rect(x0, y, usable, rh).stroke();
    cols.forEach((c, i) => {
      const txt = cellText(c, row); doc.font(F.reg).fontSize(FS).fillColor("#111");
      const th = doc.heightOfString(txt, { width: c.w - 2 * PAD, align: c.align });
      doc.text(txt, xAt[i] + PAD, y + (rh - th) / 2, { width: c.w - 2 * PAD, align: c.align });
    });
    y += rh;
  };

  const t = D.computed.totals;
  if (groupByPoste) {
    for (const poste of Object.keys(D.computed.groups).sort()) {
      pageBreak(16);
      doc.rect(x0, y, usable, 14).fill("#eef2ff"); doc.fillColor("#3730a3").font(F.bold).fontSize(8).text(_fixEnc(poste || "-"), xAt[1] + PAD, y + 3, { width: usable - 20 }); y += 14;
      for (const l of D.computed.groups[poste]) drawRow(l);
    }
  } else {
    const flat = [];
    for (const poste of Object.keys(D.computed.groups)) for (const l of D.computed.groups[poste]) flat.push(l);
    flat.sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "fr", { sensitivity: "base" }));
    for (const l of flat) drawRow(l);
  }

  // ---- Total général ----
  pageBreak(20);
  doc.rect(x0, y, usable, 16).fillAndStroke("#E5E7EB", "#9ca3af"); doc.fillColor("#111").font(F.bold).fontSize(8.5);
  doc.text(`TOTAL GÉNÉRAL (${t.count})`, xAt[1] + PAD, y + 4, { width: xAt[8] - xAt[1] - PAD });
  const totMap = { ht: t.HT, tva: t.TVA, ttc: t.TTC };
  cols.forEach((c, i) => { if (totMap[c.k] != null) { const txt = money(totMap[c.k]); doc.text(txt, xAt[i] + PAD, y + 4, { width: c.w - 2 * PAD, align: "right" }); } });
  y += 16;

  _paintFooters(doc);
  audit(req.user, "EXPORTED", "BillingSheet", s.id, { doc: "annexe", format: "pdf", style: "odoo" }); doc.end();
});

router.get("/sheets/:id/annexe/excel", allow("ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  const s = mine(db.billingSheets, req).find(x => x.id === req.params.id); if (!s) return res.status(404).json({ error: "Fiche introuvable" });
  const D = withCompute(s, req); const XLSX = require("xlsx");
  const aoa = [["N°", "Salarié", "Poste", "Base", "Brut", "Congés", "Charges", "Frais gestion", "HT", "TVA", "TTC"]]; let n = 0;
  for (const poste of Object.keys(D.computed.groups).sort()) { aoa.push([poste]); for (const l of D.computed.groups[poste]) aoa.push([++n, l.name, l.poste, l.basePorata, l.brut, l.conges, l.charges, l.fraisGestion, l.HT, l.TVA, l.TTC]); }
  const t = D.computed.totals; aoa.push([]); aoa.push(["", "TOTAL GÉNÉRAL", "", "", "", "", "", "", t.HT, t.TVA, t.TTC]);
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), "Annexe");
  audit(req.user, "EXPORTED", "BillingSheet", s.id, { doc: "annexe", format: "xlsx" });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  const _per = _periodFR(s.period); const _xn = `Annexe Mensuelle - ${(D.contract.clientName||"CLIENT")} ${_per.month} ${_per.year}.xlsx`.replace(/[\\/:*?"<>|]/g, " ").replace(/\s+/g, " ").trim();
  res.setHeader("Content-Disposition", `attachment; filename="${_xn}"; filename*=UTF-8''${encodeURIComponent(_xn)}`); res.send(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
});

router.get("/sheets/:id/invoice/pdf", allow("ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  const s = mine(db.billingSheets, req).find(x => x.id === req.params.id); if (!s) return res.status(404).json({ error: "Fiche introuvable" });
  const D = withCompute(s, req); const co = _company(req); const c = D.contract; const t = D.computed.totals; const style = c.invoiceStyle || "lines";
  const doc = new PDFDocument({ margin: 28, size: "A4" }); doc._tid = req.user.tenantId;
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="Facture_${(c.clientName||"").replace(/[^\w]/g,"_")}_${s.period}.pdf"`);
  doc.pipe(res);
  _drawHeader(doc, co, c.clientBlock, "FACTURE / PROFORMA");
  doc.font("Helvetica-Bold").fontSize(9).text("N° " + (s.number || ""), 360, 118); doc.font("Helvetica").fontSize(9).text("Date : " + s.period, 360, 130);
  doc.font("Helvetica-Bold").fontSize(9).text(`Objet : ${s.objet || "Mise à disposition - " + s.period}`, 28, 118);
  if (s.bonCommande) doc.font("Helvetica").fontSize(8).text("Bon de commande : " + s.bonCommande, 28, 130);
  if (s.invoiceNumber) doc.font("Helvetica-Bold").fontSize(9).text("Facture N° " + s.invoiceNumber, 360, 142);
  let y = 150; const x0 = 28, W = 539;
  const T = (cx, yy, v, w, al, b) => doc.font(b ? "Helvetica-Bold" : "Helvetica").fontSize(9).text(v == null ? "" : String(v), cx + 3, yy, { width: w - 6, align: al || "left", lineBreak: false });
  if (style === "proforma") {
    const rows = _proformaLines(s, D.computed, c);
    doc.rect(x0, y, W, 16).fillAndStroke("#e6efe9", "#000"); doc.fillColor("#000");
    T(x0, y + 4, "DESCRIPTION", 380, "left", true); T(x0 + 380, y + 4, "MONTANT HT", W - 380, "right", true); y += 16;
    for (const [lbl, amt] of rows) { T(x0, y + 3, lbl, 380, "left"); T(x0 + 380, y + 3, _NF(amt), W - 380, "right"); doc.lineWidth(0.3).strokeColor("#ddd").moveTo(x0, y + 14).lineTo(x0 + W, y + 14).stroke(); y += 15; }
  } else {
    const cols = [["#", 26], ["Désignation", 300], ["Qté", 40], ["Montant HT", 173]];
    const xs = []; let x = x0; cols.forEach(cc => { xs.push(x); x += cc[1]; });
    doc.rect(x0, y, W, 16).fillAndStroke("#e6efe9", "#000"); doc.fillColor("#000");
    cols.forEach((cc, i) => T(xs[i], y + 4, cc[0], cc[1], i === 3 ? "right" : "left", true)); y += 16;
    let n = 0; for (const l of D.computed.lines) { n++; T(xs[0], y + 3, n, 26); T(xs[1], y + 3, `${l.name}${l.poste ? " - " + l.poste : ""}`, 300); T(xs[2], y + 3, 1, 40, "center"); T(xs[3], y + 3, _NF(l.HT), 173, "right"); doc.lineWidth(0.3).strokeColor("#ddd").moveTo(x0, y + 14).lineTo(x0 + W, y + 14).stroke(); y += 15; if (y > 720) { doc.addPage(); y = 40; } }
  }
  y += 6; doc.lineWidth(0.6).strokeColor("#000").moveTo(x0, y).lineTo(x0 + W, y).stroke(); y += 5;
  const tot = (lbl, v, b) => { T(x0 + 300, y, lbl, 120, "right", b); T(x0 + 420, y, _NF(v) + " FCFA", W - 420, "right", b); y += 15; };
  tot("Total HT", t.HT, true); tot(c.tvaExonere ? "TVA (exonérée)" : "TVA", t.TVA);
  if (t.IS) tot("IS (retenue)", t.IS);
  tot(t.IS ? "TOTAL À PAYER" : "TOTAL TTC", t.IS ? t.totalDu : t.TTC, true);
  y += 8; doc.font("Helvetica-Oblique").fontSize(9).text("Arrêtée la présente facture à la somme de : " + enLettres(t.TTC) + " francs CFA.", x0, y, { width: W });
  y = doc.y + 14; const bk = c.bankBlock || {}; if (bk.banque) { doc.font("Helvetica-Bold").fontSize(9).text("Coordonnées bancaires", x0, y); doc.font("Helvetica").fontSize(9).text(`${bk.banque}   ${bk.compte || ""}`, x0, y + 12); }
  audit(req.user, "EXPORTED", "BillingSheet", s.id, { doc: "facture", format: "pdf", style }); doc.end();
});

router.get("/sheets/:id/invoice/excel", allow("ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  const s = mine(db.billingSheets, req).find(x => x.id === req.params.id); if (!s) return res.status(404).json({ error: "Fiche introuvable" });
  const D = withCompute(s, req); const c = D.contract; const t = D.computed.totals; const XLSX = require("xlsx"); const style = c.invoiceStyle || "lines";
  const aoa = [[_company(req).name], [c.clientName], ["Facture N°", s.number, "Période", s.period], []];
  if (style === "proforma") { aoa.push(["Description", "Montant HT"]); for (const [lbl, amt] of _proformaLines(s, D.computed, c)) aoa.push([lbl, amt]); }
  else { aoa.push(["#", "Désignation", "Qté", "Montant HT"]); let n = 0; for (const l of D.computed.lines) aoa.push([++n, `${l.name}${l.poste ? " - " + l.poste : ""}`, 1, l.HT]); }
  aoa.push([]); aoa.push(["", "", "Total HT", t.HT]); aoa.push(["", "", c.tvaExonere ? "TVA (exonérée)" : "TVA", t.TVA]);
  if (t.IS) aoa.push(["", "", "IS (retenue)", t.IS]);
  aoa.push(["", "", t.IS ? "TOTAL À PAYER" : "TOTAL TTC", t.IS ? t.totalDu : t.TTC]);
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), "Facture");
  audit(req.user, "EXPORTED", "BillingSheet", s.id, { doc: "facture", format: "xlsx", style });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="Facture_${s.period}.xlsx"`); res.send(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
});

/* ==================== ANNEXE TEMPLATES (configurable) ==================== */
const tplOf = (req, id) => mine(db.billingAnnexeTemplates, req).find(t => t.id === id);

// Générer / synchroniser l'annexe d'un client depuis ses composants activés (point 6).
router.post("/contracts/:id/generate-annexe", allow("ADM"), (req, res) => {
  const c = contractOf(req, req.params.id);
  if (!c) return res.status(404).json({ error: "Client introuvable" });
  const lf = Array.isArray(c.lineFields) && c.lineFields.length ? c.lineFields : [{ key: "poste", label: "Poste", type: "text" }];
  const comps = (c.components || []).filter(x => x.active !== false).slice().sort((a, b) => (a.order || 99) - (b.order || 99));
  const cols = [];
  cols.push({ key: "NOM", source: "field", field: "name", label: "Noms & Prénoms", align: "left", w: 170 });
  for (const f of lf) cols.push({ key: f.key.toUpperCase(), source: "field", field: f.key, label: f.label, align: "left", w: (f.key === "poste" ? 130 : (f.type === "date" ? 84 : 96)) });
  for (const cp of comps) cols.push({ key: cp.code, expr: cp.code, label: cp.label, w: 70 });
  const tva = ((c.rates || {}).tva != null ? c.rates.tva : 0.1925);
  cols.push({ key: "BRUT", expr: "BRUT", label: "Salaire brut", w: 76, bold: true });
  cols.push({ key: "CONGES", expr: "CONGES", label: "Congés", w: 66 });
  cols.push({ key: "CHARGES", expr: "CHARGES", label: "Charges patronales", w: 76 });
  cols.push({ key: "FRAIS", expr: "FRAIS", label: "Frais de gestion", w: 72 });
  cols.push({ key: "HT", expr: "HT", label: "Total HT", w: 80, bold: true });
  cols.push({ key: "TVA", expr: "TVA_CASC", label: "TVA", w: 66 });
  cols.push({ key: "TTC", expr: "TTC_CASC", label: "Total TTC", w: 84, bold: true });
  let t = mine(db.billingAnnexeTemplates, req).find(x => x.contractId === c.id);
  const patch = { title: "Annexe - " + (c.clientName || ""), code: (c.clientCode || "CLI") + "_ANX", contractId: c.id,
    groupBy: null, roundMode: "unrounded", taxes: { tva: tva, is: c.isEnabled ? Number(c.isRate || 0) : 0 },
    columns: cols };
  if (t) { Object.assign(t, patch); }
  else { t = stamp(Object.assign({ id: id("batpl"), signatures: [], etabliPar: "", createdAt: new Date().toISOString() }, patch), req); db.billingAnnexeTemplates.push(t); }
  save(); audit(req.user, t ? "GENERATED" : "CREATED", "BillingAnnexeTemplate", t.id, { from: "components", client: c.clientName });
  res.json(t);
});
router.get("/annexe-templates", allow("ADM", "CD", "RJ", "GPF", "UI"), (req, res) =>
  res.json(mine(db.billingAnnexeTemplates, req).slice().sort((a, b) => (a.title || "").localeCompare(b.title || ""))));
router.get("/annexe-templates/:id", allow("ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  const t = tplOf(req, req.params.id); if (!t) return res.status(404).json({ error: "Modèle introuvable" }); res.json(t);
});
router.post("/annexe-templates", allow("ADM"), (req, res) => {
  const b = req.body || {};
  if (!b.title) return res.status(400).json({ error: "Titre obligatoire" });
  const t = stamp({ id: id("batpl"), code: b.code || b.title.slice(0, 16).toUpperCase().replace(/[^A-Z0-9]/g, "_"),
    title: b.title, contractId: b.contractId || null, groupBy: b.groupBy || null,
    taxes: b.taxes || { tva: 0.1925, is: 0 }, signatures: b.signatures || [], etabliPar: b.etabliPar || "", roundMode: b.roundMode || "unrounded", report: b.report || {},
    columns: Array.isArray(b.columns) ? b.columns : [], createdAt: new Date().toISOString() }, req);
  db.billingAnnexeTemplates.push(t); save();
  audit(req.user, "CREATED", "BillingAnnexeTemplate", t.id, { title: t.title }); res.status(201).json(t);
});
router.put("/annexe-templates/:id", allow("ADM"), (req, res) => {
  const t = tplOf(req, req.params.id); if (!t) return res.status(404).json({ error: "Modèle introuvable" });
  for (const k of ["title", "code", "contractId", "groupBy", "taxes", "signatures", "etabliPar", "roundMode", "report", "columns"])
    if (req.body[k] !== undefined) t[k] = req.body[k];
  save(); audit(req.user, "UPDATED", "BillingAnnexeTemplate", t.id, {}); res.json(t);
});
router.delete("/annexe-templates/:id", allow("ADM"), (req, res) => {
  const t = tplOf(req, req.params.id); if (!t) return res.status(404).json({ error: "Modèle introuvable" });
  db.billingAnnexeTemplates.splice(db.billingAnnexeTemplates.indexOf(t), 1); save(); res.json({ ok: true });
});
router.post("/annexe-templates/:id/duplicate", allow("ADM"), (req, res) => {
  const t = tplOf(req, req.params.id); if (!t) return res.status(404).json({ error: "Modèle introuvable" });
  const copy = stamp(Object.assign(JSON.parse(JSON.stringify(t)), { id: id("batpl"), code: (t.code || "TPL") + "_COPY",
    title: t.title + " (copie)", system: false, createdAt: new Date().toISOString() }), req);
  db.billingAnnexeTemplates.push(copy); save(); res.status(201).json(copy);
});

// Compute a sheet's annexe through a template (JSON)
router.get("/sheets/:id/annexe-render", allow("ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  const s = mine(db.billingSheets, req).find(x => x.id === req.params.id); if (!s) return res.status(404).json({ error: "Fiche introuvable" });
  const t = tplOf(req, req.query.templateId); if (!t) return res.status(400).json({ error: "Modèle d'annexe requis" });
  const contract = contractOf(req, s.contractId) || { billingType: "MAD", rates: {} };
  res.json(computeAnnexe(t, s.lines || [], contract));
});

// Template-driven annexe PDF (configurable columns, grouping, signatures)
router.get("/sheets/:id/annexe-template/pdf", allow("ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  const s = mine(db.billingSheets, req).find(x => x.id === req.params.id); if (!s) return res.status(404).json({ error: "Fiche introuvable" });
  const t = tplOf(req, req.query.templateId); if (!t) return res.status(400).json({ error: "Modèle d'annexe requis" });
  const contract = contractOf(req, s.contractId) || { billingType: "MAD", rates: {} };
  const A = computeAnnexe(t, s.lines || [], contract); const co = _company(req);
  const rep = Object.assign({ orientation: "landscape", showHeader: true, showClientBlock: true, showTitle: true, showPeriod: true, showTotals: true, showSignatures: true }, t.report || {});
  const land = rep.orientation !== "portrait";
  const pgSize = land ? "A3" : "A4", pgLayout = land ? "landscape" : "portrait";
  const doc = new PDFDocument({ margin: 16, size: pgSize, layout: pgLayout, bufferPages: true }); doc._tid = req.user.tenantId;
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="Annexe_${(contract.clientName||"").replace(/[^\w]/g,"_")}_${s.period}.pdf"`);
  doc.pipe(res);
  const PW = doc.page.width, x0 = 16;
  let _top = 24;
  if (rep.showHeader) {
    _top = _drawHeader(doc, co, null, "");
    if (rep.showTitle) doc.font("Helvetica").fontSize(16).fillColor("#000").text(t.title || "ANNEXE DE FACTURATION", 0, 44, { width: PW, align: "center" });
  } else if (rep.showTitle) { doc.font("Helvetica-Bold").fontSize(15).fillColor("#000").text(t.title || "ANNEXE DE FACTURATION", 0, 22, { width: PW, align: "center" }); _top = 46; }
  const cbn = (contract.clientBlock || {}).name2 ? " " + contract.clientBlock.name2 : "";
  if (rep.showClientBlock) doc.font("Helvetica-Bold").fontSize(8).fillColor("#000").text("CLIENT : ", x0, _top, { continued: true }).font("Helvetica").text(_fixEnc((contract.clientName || "") + cbn));
  if (rep.showPeriod) doc.font("Helvetica-Bold").fontSize(8).fillColor("#000").text("PÉRIODE : " + s.period, PW - 220, _top, { width: 204, align: "right" });
  doc.font("Helvetica-Oblique").fontSize(6.5).fillColor("#777").text("Montants exprimés en FCFA", x0, _top + 10); doc.fillColor("#000");
  let y = _top + 22;
  const cols = t.columns || [];
  let total = 0; cols.forEach(c => total += (c.w || 60));
  const UW = PW - 2 * x0; const scale = total > UW ? UW / total : 1;
  const xs = []; const wpx = cols.map(c => { const w = (c.w || 60) * scale; xs.push(x0 + xs.reduce((a) => a, 0)); return w; });
  { let xx = x0; for (let i = 0; i < cols.length; i++) { xs[i] = xx; xx += wpx[i]; } }
  const W = wpx.reduce((a, b) => a + b, 0);
  const HH = 22, RH = 11, pageBottom = doc.page.height - 46;
  const NFnb = (n) => _NF(n).replace(/ /g, "\u00A0");
  const vlines = (yy, h, sepCol) => { doc.lineWidth(0.3).strokeColor(sepCol || "#cfcfcf"); for (let i = 1; i < cols.length; i++) { doc.moveTo(xs[i], yy).lineTo(xs[i], yy + h).stroke(); } doc.lineWidth(0.4).strokeColor("#9aa2a0").rect(x0, yy, W, h).stroke(); };
  const cellTxt = (i, yy, v, al, bold, sz, color) => doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(sz || 5.7).fillColor(color || "#000").text(v == null ? "" : String(v), xs[i] + 2, yy, { width: wpx[i] - 4, align: al, height: RH - 2, ellipsis: true, lineBreak: true });
  const numFmt = (c, row) => c.source === "field" ? (row.cells[c.key] == null ? "" : String(row.cells[c.key])) : NFnb(row.cells[c.key]);
  const headRow = () => { doc.rect(x0, y, W, HH).fill("#7a1420"); cols.forEach((c, i) => doc.font("Helvetica-Bold").fontSize(5.6).fillColor("#fff").text(_fixEnc(c.label || c.key), xs[i] + 2, y + 2, { width: wpx[i] - 4, align: c.align === "left" ? "left" : "right", height: HH - 3, ellipsis: false })); doc.lineWidth(0.3).strokeColor("#ffffff"); for (let i = 1; i < cols.length; i++) { doc.moveTo(xs[i], y).lineTo(xs[i], y + HH).stroke(); } doc.fillColor("#000"); y += HH; };
  const groupHead = (g) => { doc.rect(x0, y, W, 11).fillAndStroke("#f2e9e9", "#c9b8b8"); doc.fillColor("#000").font("Helvetica-Bold").fontSize(6.2).text(_fixEnc(g), xs[0] + 3, y + 2.6, { width: W - 6, lineBreak: false }); y += 11; };
  const drawRow = (row) => { cols.forEach((c, i) => cellTxt(i, y + 3, numFmt(c, row), c.align === "left" ? "left" : "right", !!c.bold)); vlines(y, RH); y += RH;
    if (y > pageBottom) { doc.addPage({ margin: 16, size: pgSize, layout: pgLayout }); y = 30; headRow(); } };
  const totalRow = (cells, label) => { const h = RH + 1; doc.rect(x0, y, W, h).fillAndStroke("#efe7e7", "#999"); doc.fillColor("#000");
    cols.forEach((c, i) => { let v = ""; if (i === 0) v = label; else if (c.source !== "field" && cells[c.key] != null) v = NFnb(cells[c.key]); cellTxt(i, y + 3, v, i === 0 ? "left" : "right", true, 5.8); });
    doc.lineWidth(0.3).strokeColor("#c9b8b8"); for (let i = 1; i < cols.length; i++) { doc.moveTo(xs[i], y).lineTo(xs[i], y + h).stroke(); } y += h; };
  headRow();
  if (A.groups) { for (const g of Object.keys(A.groups).sort()) { groupHead(g); for (const r of A.groups[g]) drawRow(r); if (rep.showTotals) totalRow(A.groupTotals[g], "TOTAL " + String(g).toUpperCase()); } }
  else { for (const r of A.rows) drawRow(r); }
  if (rep.showTotals) totalRow(A.total, "TOTAL GÉNÉRAL (" + A.count + ")");
  if (rep.showSignatures && (t.signatures || []).length) { y = Math.min(y + 30, pageBottom - 20); const sw = W / t.signatures.length; t.signatures.forEach((sig, i) => { doc.font("Helvetica-Bold").fontSize(8).fillColor("#000").text(_fixEnc(sig), x0 + i * sw, y, { width: sw, align: "center" }); doc.lineWidth(0.5).strokeColor("#000").moveTo(x0 + i * sw + sw / 2 - 40, y + 22).lineTo(x0 + i * sw + sw / 2 + 40, y + 22).stroke(); }); }
  _paintFooters(doc); audit(req.user, "EXPORTED", "BillingSheet", s.id, { doc: "annexe-template", format: "pdf" }); doc.end();
});

/* ==================== CYCLE DE VIE + DUPLICATION ==================== */
router.post("/sheets/:id/stage", allow("ADM", "CD", "RJ", "GPF"), (req, res) => {
  const s = mine(db.billingSheets, req).find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: "Fiche introuvable" });
  if (s.posted && (req.body || {}).to !== "unpost") return res.status(409).json({ error: "Facture comptabilisée - verrouillée" });
  const order = ["devis", "commande", "facture"]; s.stage = s.stage || "devis";
  const to = (req.body || {}).to;
  if (to === "back") { const i = order.indexOf(s.stage); if (i > 0) s.stage = order[i - 1]; s.posted = false; }
  else if (order.includes(to)) {
    s.stage = to;
    if (to === "facture" && !s.invoiceNumber) {
      const contract = contractOf(req, s.contractId) || {};
      s.invoiceNumber = _nextInvoiceNumber(req, contract, s.period);
    }
  } else if (to === "post") { if (s.stage === "facture") s.posted = true; }
  else if (to === "unpost") { s.posted = false; }
  save(); audit(req.user, "STAGE", "BillingSheet", s.id, { stage: s.stage, posted: !!s.posted });
  res.json({ ok: true, stage: s.stage, posted: !!s.posted, invoiceNumber: s.invoiceNumber || null });
});

router.post("/sheets/:id/duplicate", allow("ADM", "CD", "RJ", "GPF"), (req, res) => {
  const s = mine(db.billingSheets, req).find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: "Fiche introuvable" });
  const period = (req.body || {}).period;
  if (!/^\d{4}-\d{2}$/.test(period || "")) return res.status(400).json({ error: "Période AAAA-MM requise" });
  const contract = contractOf(req, s.contractId) || {};
  if (mine(db.billingSheets, req).some(x => x.contractId === s.contractId && x.period === period))
    return res.status(409).json({ error: "Une fiche existe déjà pour ce client et cette période" });
  const [yy, mm] = period.split("-");
  const seq = mine(db.billingSheets, req).filter(x => x.period === period).length + 1;
  const number = (contract.numberFormat || "CLIENT/AAAA/MM/####")
    .replace("CLIENT", contract.clientCode || "CLI").replace("AAAA", yy).replace("MM", mm).replace(/#+/, String(seq).padStart(4, "0"));
  const copy = stamp({ id: id("bsht"), contractId: s.contractId, period, number, status: "draft", stage: "devis",
    lines: (s.lines || []).map(l => Object.assign({}, l, { id: id("bln") })), createdAt: new Date().toISOString() }, req);
  db.billingSheets.push(copy); save();
  audit(req.user, "DUPLICATED", "BillingSheet", copy.id, { from: s.id, period });
  res.status(201).json(withCompute(copy, req));
});

/* Template-driven annexe - Excel */
router.get("/sheets/:id/annexe-template/excel", allow("ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  const s = mine(db.billingSheets, req).find(x => x.id === req.params.id); if (!s) return res.status(404).json({ error: "Fiche introuvable" });
  const t = tplOf(req, req.query.templateId); if (!t) return res.status(400).json({ error: "Modèle d'annexe requis" });
  const contract = contractOf(req, s.contractId) || { billingType: "MAD", rates: {} };
  const A = computeAnnexe(t, s.lines || [], contract); const XLSX = require("xlsx"); const cols = t.columns || [];
  const rowVals = (r) => cols.map(c => r.cells[c.key]);
  const aoa = [cols.map(c => c.label || c.key)];
  if (A.groups) { for (const g of Object.keys(A.groups).sort()) { aoa.push([g]); for (const r of A.groups[g]) aoa.push(rowVals(r)); aoa.push(cols.map((c, i) => i === 0 ? ("TOTAL " + g) : (c.source !== "field" ? A.groupTotals[g][c.key] : ""))); } }
  else { for (const r of A.rows) aoa.push(rowVals(r)); }
  aoa.push(cols.map((c, i) => i === 0 ? "TOTAL GÉNÉRAL" : (c.source !== "field" ? A.total[c.key] : "")));
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), "Annexe");
  audit(req.user, "EXPORTED", "BillingSheet", s.id, { doc: "annexe-template", format: "xlsx" });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="Annexe_${s.period}.xlsx"`); res.send(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
});

/* ==================== FACTURES (entité séparée des annexes) ==================== */
function invTotals(inv) {
  const HT = (inv.lines || []).filter(l => l.type === "product").reduce((a, l) => a + (Number(l.qty) || 0) * (Number(l.pu) || 0), 0);
  const tva = inv.tvaExonere ? 0 : HT * (inv.tvaRate != null ? inv.tvaRate : 0.1925);
  const is = inv.isRate ? HT * inv.isRate : 0;
  // TVA retenue à la source par le client (grandes entreprises) : facturée mais non encaissée.
  const tvaRet = inv.tvaWithheld ? tva : 0;
  return { HT: Math.round(HT), TVA: Math.round(tva), IS: Math.round(is), TVA_RET: Math.round(tvaRet), TTC: Math.round(HT + tva), totalDu: Math.round(HT + tva - is - tvaRet) };
}
const withInvTotals = (inv) => Object.assign({}, inv, invTotals(inv));

/* ---- Modèles de facture (lignes par défaut, par client) ---- */
const imOf = (req, mid) => mine(db.billingInvoiceModels, req).find(m => m.id === mid);
router.get("/invoice-models", allow("ADM","CD","RJ","GPF","UI"), (req, res) =>
  res.json(mine(db.billingInvoiceModels, req).slice().sort((a, b) => (a.name || "").localeCompare(b.name || ""))));
router.get("/invoice-models/:id", allow("ADM","CD","RJ","GPF","UI"), (req, res) => {
  const m = imOf(req, req.params.id); if (!m) return res.status(404).json({ error: "Modèle introuvable" }); res.json(m);
});
router.post("/invoice-models", allow("ADM"), (req, res) => {
  const b = req.body || {}; if (!b.name) return res.status(400).json({ error: "Nom obligatoire" });
  const m = stamp({ id: id("bimod"), name: b.name, contractId: b.contractId || null,
    lines: (Array.isArray(b.lines) ? b.lines : []).map(l => Object.assign({ id: l.id || id("iln") }, l)), createdAt: new Date().toISOString() }, req);
  db.billingInvoiceModels.push(m); save(); audit(req.user, "CREATED", "BillingInvoiceModel", m.id, { name: m.name }); res.status(201).json(m);
});
router.put("/invoice-models/:id", allow("ADM"), (req, res) => {
  const m = imOf(req, req.params.id); if (!m) return res.status(404).json({ error: "Modèle introuvable" });
  for (const k of ["name", "contractId"]) if (req.body[k] !== undefined) m[k] = req.body[k];
  if (Array.isArray(req.body.lines)) m.lines = req.body.lines.map(l => Object.assign({ id: l.id || id("iln") }, l));
  save(); audit(req.user, "UPDATED", "BillingInvoiceModel", m.id, {}); res.json(m);
});
router.delete("/invoice-models/:id", allow("ADM"), (req, res) => {
  const m = imOf(req, req.params.id); if (!m) return res.status(404).json({ error: "Modèle introuvable" });
  db.billingInvoiceModels.splice(db.billingInvoiceModels.indexOf(m), 1); save(); res.json({ ok: true });
});
router.post("/invoice-models/:id/duplicate", allow("ADM"), (req, res) => {
  const m = imOf(req, req.params.id); if (!m) return res.status(404).json({ error: "Modèle introuvable" });
  const copy = stamp({ id: id("bimod"), name: `${m.name} (copie)`, contractId: m.contractId || null,
    lines: (m.lines || []).map(l => Object.assign({}, l, { id: id("iln") })), createdAt: new Date().toISOString() }, req);
  db.billingInvoiceModels.push(copy); save(); audit(req.user, "CREATED", "BillingInvoiceModel", copy.id, { duplicatedFrom: m.id, name: copy.name });
  res.status(201).json(copy);
});

/* ---- Factures ---- */
const invOf = (req, iid) => mine(db.billingInvoices, req).find(x => x.id === iid);
// Numéro de facture : séquence MENSUELLE (réinitialisée chaque mois) et robuste aux suppressions (max+1, jamais réutilisé).
/* ------- Numérotation configurable des factures (jetons dynamiques) ------- */
const _MOISABR = ["JAN","FEV","MAR","AVR","MAI","JUN","JUL","AOU","SEP","OCT","NOV","DEC"];
const INV_DEFAULT = { format: "{SEQ:3}/{CODE}/{MM}/{YYYY}", seqWidth: 3, resetScope: "monthly" };
const PROFORMA_DEFAULT = "PRO/{SEQ:3}/{MM}/{YYYY}"; // série distincte des factures proforma
function billCfg(req) {
  const tid = (req.user && req.user.tenantId) || "t1";
  let c = (db.billingConfig || []).find(x => (x.tenantId || "t1") === tid);
  if (!c) { c = stamp(Object.assign({ id: id("bcfg") }, INV_DEFAULT), req); db.billingConfig = db.billingConfig || []; db.billingConfig.push(c); }
  return c;
}
/** Contexte des jetons pour un client/période donnés. */
function _invCtx(contract, period, cfg) {
  const [yy, mm] = String(period || new Date().toISOString().slice(0, 7)).split("-");
  const code = String((contract && (contract.invoiceSeqPrefix || contract.clientCode)) || "000");
  return { code, client: String((contract && contract.clientCode) || code), mm, yyyy: yy, yy: String(yy).slice(-2), mmm: _MOISABR[(Number(mm) || 1) - 1] || "", seqWidth: cfg ? cfg.seqWidth : 3 };
}
/** Développe un format en remplaçant les jetons ; SEQ=null laisse un repère pour construire le motif. */
function expandInvoiceFormat(fmt, ctx, seqVal) {
  return String(fmt || INV_DEFAULT.format).replace(/\{([A-Z]+)(?::(\d+))?\}/g, (m, tok, w) => {
    switch (tok) {
      case "SEQ": return seqVal == null ? "\x00SEQ\x00" : String(seqVal).padStart(Number(w) || ctx.seqWidth || 3, "0");
      case "CODE": return ctx.code || "";
      case "CLIENT": return ctx.client || ctx.code || "";
      case "MM": return ctx.mm || "";
      case "YYYY": return ctx.yyyy || "";
      case "YY": return ctx.yy || "";
      case "MMM": return ctx.mmm || "";
      default: return m;
    }
  });
}
function _nextInvoiceNumber(req, contract, period, fmtOverride) {
  const cfg = billCfg(req);
  const FMT = fmtOverride || cfg.format;
  const ctx = _invCtx(contract, period, cfg);
  // Portée de réinitialisation de la séquence : le motif « fixe » (hors SEQ) sert à isoler la série.
  let scopeFmt = cfg.format;
  if (cfg.resetScope === "yearly") { /* le mois ne fait pas partie de la série */ }
  const tmpl = expandInvoiceFormat(FMT, ctx, null);           // ...\x00SEQ\x00...
  const esc = tmpl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // motif de comparaison selon la portée : yearly -> ignore le mois ; global -> ignore mois+année
  let rxStr = esc.replace(/\x00SEQ\x00/, "0*(\\d+)");
  if (cfg.resetScope === "yearly") rxStr = rxStr.replace(new RegExp("(?<=^|\\D)" + ctx.mm + "(?=\\D|$)"), "\\d{2}");
  const rx = new RegExp("^" + rxStr + "$");
  let max = 0;
  const scan = (v) => { const m = rx.exec(v || ""); if (m && m[1] != null) max = Math.max(max, parseInt(m[1], 10)); };
  for (const x of mine(db.billingInvoices, req)) scan(x.number);
  for (const x of mine(db.billingSheets, req)) scan(x.invoiceNumber);
  return expandInvoiceFormat(FMT, ctx, max + 1);
}
/* Config API */
router.get("/number-config", allow("ADM", "CD", "RJ", "GPF"), (req, res) => {
  const c = billCfg(req); save();
  res.json({ format: c.format, seqWidth: c.seqWidth, resetScope: c.resetScope, proformaFormat: c.proformaFormat || PROFORMA_DEFAULT,
    tokens: [
      { t: "{SEQ:3}", d: "Séquence (largeur configurable, ex. 3 → 001)" },
      { t: "{CODE}", d: "Code / n° du client (préfixe de séquence)" },
      { t: "{CLIENT}", d: "Code client" },
      { t: "{MM}", d: "Mois de la prestation (2 chiffres)" },
      { t: "{YYYY}", d: "Année de la prestation (4 chiffres)" },
      { t: "{YY}", d: "Année (2 chiffres)" },
      { t: "{MMM}", d: "Mois abrégé (JAN, FEV…)" },
    ],
    sample: _nextInvoiceNumber(req, { invoiceSeqPrefix: "701", clientCode: "701" }, "2026-09") });
});
router.put("/number-config", allow("ADM", "CD"), (req, res) => {
  const c = billCfg(req); const b = req.body || {};
  if (b.format !== undefined) c.format = String(b.format).slice(0, 80) || INV_DEFAULT.format;
  if (b.seqWidth !== undefined) c.seqWidth = Math.min(10, Math.max(1, Number(b.seqWidth) || 3));
  if (b.resetScope !== undefined && ["monthly", "yearly", "never"].includes(b.resetScope)) c.resetScope = b.resetScope;
  if (b.proformaFormat !== undefined) c.proformaFormat = String(b.proformaFormat).slice(0, 80) || PROFORMA_DEFAULT;
  save(); audit(req.user, "UPDATED", "BillingConfig", c.id, { format: c.format });
  res.json({ format: c.format, seqWidth: c.seqWidth, resetScope: c.resetScope, sample: _nextInvoiceNumber(req, { invoiceSeqPrefix: "701", clientCode: "701" }, "2026-09") });
});
router.get("/dashboard", allow("ADM","CD","RJ","GPF","UI"), (req, res) => {
  const invs = mine(db.billingInvoices, req).map(withInvTotals);
  const val = invs.filter(i => i.status === "validated");
  const sum = (arr, k) => arr.reduce((a, x) => a + (Number(x[k]) || 0), 0);
  const byPeriod = {};
  val.forEach(i => { const p = i.period || (i.date || "").slice(0, 7); if (!p) return; (byPeriod[p] = byPeriod[p] || { TTC: 0, HT: 0, n: 0 }); byPeriod[p].TTC += i.TTC; byPeriod[p].HT += i.HT; byPeriod[p].n++; });
  const trend = Object.keys(byPeriod).sort().slice(-8).map(p => ({ periode: p, TTC: byPeriod[p].TTC, HT: byPeriod[p].HT, n: byPeriod[p].n }));
  const byClient = {};
  val.forEach(i => { const c = i.client || "-"; (byClient[c] = byClient[c] || { TTC: 0, n: 0 }); byClient[c].TTC += i.TTC; byClient[c].n++; });
  const topClients = Object.keys(byClient).map(c => ({ client: c, TTC: byClient[c].TTC, n: byClient[c].n })).sort((a, b) => b.TTC - a.TTC).slice(0, 6);
  const contrats = mine(db.billingContracts, req).length;
  const recent = invs.slice().sort((a, b) => (b.date || "").localeCompare(a.date || "")).slice(0, 6)
    .map(i => ({ id: i.id, number: i.number, client: i.client, date: i.date, TTC: i.TTC, status: i.status }));
  res.json({
    kpi: {
      factures: invs.length, validees: val.length, brouillons: invs.length - val.length,
      caTTC: sum(val, "TTC"), caHT: sum(val, "HT"), tva: sum(val, "TVA"), is: sum(val, "IS"),
      totalDu: sum(val, "totalDu"), clients: contrats,
    },
    trend, topClients, recent,
  });
});
router.get("/invoices", allow("ADM","CD","RJ","GPF","UI"), (req, res) =>
  res.json(mine(db.billingInvoices, req).slice().sort((a, b) => (b.date || "").localeCompare(a.date || "")).map(withInvTotals)));
// Factures échues (date d'échéance atteinte, non comptabilisées ou en attente de paiement) - alertes comptable + GPF.
router.get("/invoices/due", allow("ADM", "CD", "RJ", "GPF"), (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const byId = {}; mine(db.billingContracts, req).forEach(c => byId[c.id] = c);
  const list = mine(db.billingInvoices, req)
    .filter(i => i.status === "validated" && i.paid !== true)
    .map(i => {
      const due = i.dueDate || _computeDueDate(i, byId[i.contractId] || {});
      const t = invTotals(i);
      const daysLeft = Math.ceil((new Date(due) - new Date(today)) / 86400e3);
      return { id: i.id, number: i.number, client: i.client, date: i.date, dueDate: due, daysLeft,
        TTC: t.TTC, totalDu: t.totalDu, accounting: i.accounting || "pending_receipt", receiptConfirmed: !!i.receiptConfirmed,
        overdue: daysLeft < 0, dueSoon: daysLeft >= 0 && daysLeft <= 7 };
    })
    .filter(i => i.overdue || i.dueSoon || !i.receiptConfirmed)
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  res.json(list);
});
router.get("/invoices/:id", allow("ADM","CD","RJ","GPF","UI"), (req, res) => {
  const inv = invOf(req, req.params.id); if (!inv) return res.status(404).json({ error: "Facture introuvable" });
  const contract = contractOf(req, inv.contractId) || {};
  res.json(Object.assign(withInvTotals(inv), { contract }));
});
router.post("/invoices", allow("ADM","CD","RJ","GPF"), (req, res) => {
  const b = req.body || {}; const contract = contractOf(req, b.contractId);
  if (!contract) return res.status(400).json({ error: "Client obligatoire" });
  let lines = [];
  if (b.modelId) { const m = imOf(req, b.modelId); if (m) lines = (m.lines || []).map(l => Object.assign({}, l, { id: id("iln") })); }
  if (Array.isArray(b.lines)) lines = b.lines.map(l => Object.assign({ id: l.id || id("iln") }, l));
  const period = b.period || new Date().toISOString().slice(0, 7); const [yy, mm] = period.split("-");
  // Type de document : facture (par défaut) ou proforma (série de numéros distincte, jamais comptabilisée).
  const docType = b.docType === "proforma" ? "proforma" : "facture";
  let number;
  if (b.number && String(b.number).trim()) {
    // Numéro saisi (reprise de factures existantes) : réservé à l'administrateur et au CD, unique.
    if (!require("../rbac").hasRole(req.user, "ADM", "CD")) return res.status(403).json({ error: "Seuls l'administrateur et le CD peuvent fixer le numéro." });
    number = String(b.number).trim().slice(0, 60);
    if (mine(db.billingInvoices, req).some(x => x.number === number)) return res.status(409).json({ error: "Ce numéro existe déjà : " + number });
  } else number = docType === "proforma" ? _nextInvoiceNumber(req, contract, period, billCfg(req).proformaFormat || PROFORMA_DEFAULT) : _nextInvoiceNumber(req, contract, period);
  const _td = (b.termDays != null && b.termDays !== "") ? Number(b.termDays)
            : (contract.paymentTermDays != null && contract.paymentTermDays !== "") ? Number(contract.paymentTermDays) : "";
  const inv = stamp({ id: id("binv"), contractId: contract.id, client: contract.clientName, number, period, termDays: _td,
    date: b.date || new Date().toISOString().slice(0, 10), dueDate: b.dueDate || "", objet: b.objet || "", bonCommande: b.bonCommande || "",
    journalId: b.journalId || contract.journalId || "", account: b.account || contract.defaultAccount || _salesAccount(req),
    tvaRate: contract.tvaExonere ? 0 : 0.1925, tvaExonere: !!contract.tvaExonere, isRate: contract.isEnabled ? Number(contract.isRate || 0) : 0,
    tvaWithheld: !!contract.tvaWithheld, docType,
    annexeSheetId: b.annexeSheetId || null, stage: "devis", status: "draft", lines, createdByName: (req.user && (req.user.fullName || req.user.email)) || "", createdAt: new Date().toISOString() }, req);
  db.billingInvoices.push(inv); save(); audit(req.user, "CREATED", "BillingInvoice", inv.id, { number }); res.status(201).json(withInvTotals(inv));
});
router.put("/invoices/:id", allow("ADM","CD","RJ","GPF"), (req, res) => {
  const inv = invOf(req, req.params.id); if (!inv) return res.status(404).json({ error: "Facture introuvable" });
  if (inv.status === "validated") return res.status(409).json({ error: "Facture validée - lecture seule" });
  for (const k of ["objet", "bonCommande", "date", "dueDate", "journalId", "account", "annexeSheetId"]) if (req.body[k] !== undefined) inv[k] = req.body[k];
  if (req.body.termDays !== undefined) inv.termDays = (req.body.termDays === "" || req.body.termDays == null) ? "" : Number(req.body.termDays);
  // Échéance provisoire recalculée tant que le client n'a pas confirmé réception (sinon elle court depuis la réception).
  if (!inv.receiptConfirmed && req.body.dueDate === undefined) inv.dueDate = _computeDueDate(inv, contractOf(req, inv.contractId) || {});
  if (req.body.isRate !== undefined) inv.isRate = Number(req.body.isRate) || 0;
  if (req.body.tvaExonere !== undefined) inv.tvaExonere = !!req.body.tvaExonere;
  if (req.body.tvaWithheld !== undefined) inv.tvaWithheld = !!req.body.tvaWithheld;
  if (req.body.number !== undefined && String(req.body.number).trim() && String(req.body.number).trim() !== inv.number) {
    if (!require("../rbac").hasRole(req.user, "ADM", "CD")) return res.status(403).json({ error: "Seuls l'administrateur et le CD peuvent changer le numéro." });
    const nn = String(req.body.number).trim().slice(0, 60);
    if (mine(db.billingInvoices, req).some(x => x.id !== inv.id && x.number === nn)) return res.status(409).json({ error: "Ce numéro existe déjà : " + nn });
    inv.number = nn;
  }
  if (Array.isArray(req.body.lines)) inv.lines = req.body.lines.map(l => Object.assign({ id: l.id || id("iln") }, l));
  save(); audit(req.user, "UPDATED", "BillingInvoice", inv.id, {}); res.json(withInvTotals(inv));
});
// Jours d'échéance : priorité à la facture (jours choisis), sinon le contrat (ou parsé depuis conditionsPaiement).
function _termDays(inv, contract) {
  if (inv && inv.termDays != null && inv.termDays !== "") return Number(inv.termDays) || 0;
  if (contract && contract.paymentTermDays != null && contract.paymentTermDays !== "") return Number(contract.paymentTermDays) || 0;
  const m = String((contract && contract.conditionsPaiement) || "").match(/(\d{1,3})/);
  return m ? Number(m[1]) : 0;
}
// L'échéance court à partir de la RÉCEPTION/COMPTABILISATION par le client (accusé), sinon la date de facture.
function _dueBase(inv) {
  const r = inv && inv.receiptConfirmedAt ? String(inv.receiptConfirmedAt).slice(0, 10) : "";
  return r || (inv && inv.date) || new Date().toISOString().slice(0, 10);
}
function _computeDueDate(inv, contract) {
  const d = new Date(_dueBase(inv)); d.setDate(d.getDate() + _termDays(inv, contract));
  return d.toISOString().slice(0, 10);
}
const invSnap = (inv) => { const t = invTotals(inv); return { number: inv.number, HT: t.HT, TVA: t.TVA, TTC: t.TTC, totalDu: t.totalDu }; };
router.post("/invoices/:id/validate", allow("ADM", "CD", "RJ", "GPF", "RC"), (req, res) => {
  const inv = invOf(req, req.params.id); if (!inv) return res.status(404).json({ error: "Facture introuvable" });
  const { qualityEvent } = require("../quality");
  if (inv.docType === "proforma") return res.status(409).json({ error: "Une proforma ne se valide pas et n'entre pas en comptabilité : convertissez-la d'abord en facture." });
  if (inv.status === "validated") {
    // Réouverture d'une facture validée = correction contrôlée (motif requis) - on capture l'état avant.
    if (!require("../rbac").hasRole(req.user, "ADM", "CD")) return res.status(403).json({ error: "Seuls l'administrateur et le CD peuvent rouvrir une facture validée." });
    const motif = (req.body && req.body.motif || "").trim();
    if (!motif) return res.status(400).json({ error: "Motif de correction obligatoire pour rouvrir une facture validée." });
    require("../circuits").resetApprovals(inv);
    inv.status = "draft";
    inv._reopen = { at: new Date().toISOString(), by: req.user.fullName, motif, before: invSnap(inv) };
    save(); audit(req.user, "REOPENED", "BillingInvoice", inv.id, { motif });
    qualityEvent(req, { objectType: "Facture", objectId: inv.id, ref: inv.number, action: "reouverture_apres_validation", motif, before: inv._reopen.before, after: inv._reopen.before, changed: false });
    return res.json(withInvTotals(inv));
  }
  // Circuit « Facturation - Facture » de la société ; sans circuit : ADM / CD comme avant.
  const C = require("../circuits");
  if (!C.circuitRoles(req, "invoice").length && !require("../rbac").hasRole(req.user, "ADM", "CD")) return res.status(403).json({ error: "Validation réservée à l'administrateur et au CD." });
  const ap = C.approveStep(req, inv, "invoice", "Facture " + (inv.number || ""));
  if (ap.error) return res.status(ap.status).json({ error: ap.error });
  if (!ap.done) { save(); audit(req.user, "APPROVED", "BillingInvoice", inv.id, { step: req.user.role, next: ap.next });
    return res.json(Object.assign(withInvTotals(inv), { pending: true, nextRole: ap.next, message: "Approbation enregistrée. Étape suivante : " + C.roleLabel(ap.next) + "." })); }
  // Passage à validé : si la facture avait été rouverte, on détecte le changement de valeurs.
  inv.status = "validated";
  if (inv._reopen) {
    const before = inv._reopen.before, after = invSnap(inv);
    const changed = JSON.stringify(before) !== JSON.stringify(after);
    qualityEvent(req, { objectType: "Facture", objectId: inv.id, ref: inv.number, action: "modif_apres_validation", motif: inv._reopen.motif, before, after, changed });
    delete inv._reopen;
  }
  // La facture validée n'entre PAS en comptabilité tant que le comptable n'a pas confirmé
  // la réception de la copie (physique/numérique) par le client (Art. process interne).
  const _ctr = contractOf(req, inv.contractId) || {};
  inv.dueDate = _computeDueDate(inv, _ctr);
  inv.accounting = "pending_receipt"; // en attente de confirmation de réception
  inv.receiptConfirmed = false;
  save(); audit(req.user, "VALIDATED", "BillingInvoice", inv.id, { status: inv.status, dueDate: inv.dueDate });
  res.json(withInvTotals(inv));
});

// Confirmation de réception de la facture par le client -> entrée en comptabilité.
router.post("/invoices/:id/confirm-receipt", allow("ADM", "CD", "RJ"), (req, res) => {
  const inv = invOf(req, req.params.id); if (!inv) return res.status(404).json({ error: "Facture introuvable" });
  if (inv.docType === "proforma") return res.status(409).json({ error: "Une proforma n'entre pas en comptabilité." });
  if (inv.status !== "validated") return res.status(409).json({ error: "La facture doit d'abord être validée." });
  if (inv.accounting === "posted") return res.status(409).json({ error: "Facture déjà comptabilisée." });
  const b = req.body || {};
  inv.receiptConfirmed = true;
  inv.receiptMode = b.mode || "physique"; // physique | numerique
  inv.receiptConfirmedAt = new Date().toISOString();
  inv.receiptConfirmedBy = req.user.fullName || req.user.email || "";
  inv.dueDate = _computeDueDate(inv, contractOf(req, inv.contractId) || {}); // échéance = date de réception + jours
  inv.receiptRef = b.ref || "";
  let posted = false;
  try { const e = require("./accounting").generateInvoiceEntry(req, inv.id); posted = !!e; } catch (e) {}
  inv.accounting = posted ? "posted" : "pending_receipt";
  save();
  audit(req.user, "RECEIPT_CONFIRMED", "BillingInvoice", inv.id, { mode: inv.receiptMode, posted });
  res.json(withInvTotals(inv));
});
router.delete("/invoices/:id", allow("ADM","CD","RJ"), (req, res) => {
  const inv = invOf(req, req.params.id); if (!inv) return res.status(404).json({ error: "Facture introuvable" });
  // Une facture déjà COMPTABILISÉE ne peut être supprimée (elle a une écriture comptable) - sauf forçage explicite (ADM).
  if (inv.accounting === "posted" && !(req.query.force === "1" && require("../rbac").hasRole(req.user, "ADM")))
    return res.status(409).json({ error: `Facture « ${inv.number} » déjà comptabilisée - suppression interdite. Contre-passez l'écriture en comptabilité, ou forcez (ADM).`, requiresConfirmation: true, posted: true });
  db.billingInvoices.splice(db.billingInvoices.indexOf(inv), 1); save();
  audit(req.user, "DELETED", "BillingInvoice", inv.id, { number: inv.number, wasPosted: inv.accounting === "posted" });
  res.json({ ok: true });
});
// Dupliquer une facture existante -> nouveau brouillon (nouveau numéro, validation/compta/réception réinitialisées).
router.post("/invoices/:id/duplicate", allow("ADM","CD","RJ","GPF"), (req, res) => {
  const src = invOf(req, req.params.id); if (!src) return res.status(404).json({ error: "Facture introuvable" });
  const contract = contractOf(req, src.contractId) || {};
  const period = new Date().toISOString().slice(0, 7); const [yy, mm] = period.split("-");
  const number = src.docType === "proforma" ? _nextInvoiceNumber(req, contract, period, billCfg(req).proformaFormat || PROFORMA_DEFAULT) : _nextInvoiceNumber(req, contract, period);
  const copy = stamp({ id: id("binv"), contractId: src.contractId, client: src.client, number, period, termDays: src.termDays,
    date: new Date().toISOString().slice(0, 10), dueDate: "", objet: src.objet || "", bonCommande: src.bonCommande || "",
    journalId: src.journalId || "", account: src.account || _salesAccount(req), tvaRate: src.tvaRate, tvaExonere: !!src.tvaExonere, isRate: src.isRate || 0,
    annexeSheetId: null, stage: "devis", status: "draft", accounting: undefined, receiptConfirmed: false,
    docType: src.docType || "facture", tvaWithheld: !!src.tvaWithheld,
    lines: (src.lines || []).map(l => Object.assign({}, l, { id: id("iln") })), createdByName: (req.user && (req.user.fullName || req.user.email)) || "", createdAt: new Date().toISOString() }, req);
  db.billingInvoices.push(copy); save(); audit(req.user, "CREATED", "BillingInvoice", copy.id, { duplicatedFrom: src.id, number });
  res.status(201).json(withInvTotals(copy));
});

/* ---- Proforma -> facture : nouvelle facture (numéro de la série des factures), la proforma garde le lien. ---- */
router.post("/invoices/:id/convert", allow("ADM","CD","RJ","GPF"), (req, res) => {
  const src = invOf(req, req.params.id); if (!src) return res.status(404).json({ error: "Facture introuvable" });
  if (src.docType !== "proforma") return res.status(409).json({ error: "Seule une proforma peut être convertie en facture." });
  if (src.convertedTo && invOf(req, src.convertedTo)) return res.status(409).json({ error: "Proforma déjà convertie.", invoiceId: src.convertedTo });
  const contract = contractOf(req, src.contractId) || {};
  const period = (req.body && req.body.period) || new Date().toISOString().slice(0, 7);
  const number = _nextInvoiceNumber(req, contract, period);
  const base = JSON.parse(JSON.stringify(src));
  for (const k of ["_reopen", "acctEntryId", "accounting", "receiptConfirmed", "receiptConfirmedAt", "receiptConfirmedBy", "receiptMode", "receiptRef", "convertedTo"]) delete base[k];
  const inv = stamp(Object.assign(base, { id: id("binv"), number, period, docType: "facture", stage: "facture", status: "draft",
    date: new Date().toISOString().slice(0, 10), dueDate: "", fromProformaId: src.id, fromProformaNumber: src.number,
    lines: (src.lines || []).map(l => Object.assign({}, l, { id: id("iln") })),
    createdByName: (req.user && (req.user.fullName || req.user.email)) || "", createdAt: new Date().toISOString() }), req);
  src.convertedTo = inv.id;
  db.billingInvoices.push(inv); save(); audit(req.user, "CREATED", "BillingInvoice", inv.id, { fromProforma: src.number, number });
  res.status(201).json(withInvTotals(inv));
});

/* ---- Comparer facture ↔ annexe ---- */
router.get("/invoices/:id/compare", allow("ADM","CD","RJ","GPF","UI"), (req, res) => {
  const inv = invOf(req, req.params.id); if (!inv) return res.status(404).json({ error: "Facture introuvable" });
  const it = invTotals(inv);
  let annexe = null;
  if (inv.annexeSheetId) {
    const sh = mine(db.billingSheets, req).find(x => x.id === inv.annexeSheetId);
    if (sh) { const D = withCompute(sh, req); const t = D.computed.totals; annexe = { sheetId: sh.id, period: sh.period, HT: Math.round(t.HT || 0), TVA: Math.round(t.TVA || 0), TTC: Math.round(t.TTC || 0), IS: Math.round(t.IS || 0) }; }
  }
  const diff = annexe ? { HT: it.HT - annexe.HT, TVA: it.TVA - annexe.TVA, TTC: it.TTC - annexe.TTC } : null;
  res.json({ invoice: it, annexe, diff });
});

/* ---- Facture PDF (en-tête simple; papier à en-tête ajouté ensuite) ---- */
router.get("/invoices/:id/pdf", allow("ADM","CD","RJ","GPF","UI"), (req, res) => {
  const inv = invOf(req, req.params.id); if (!inv) return res.status(404).json({ error: "Facture introuvable" });
  const contract = contractOf(req, inv.contractId) || {}; const co = _company(req); const t = invTotals(inv);
  const doc = new PDFDocument({ margin: 28, size: "A4", bufferPages: true }); doc._tid = req.user.tenantId;
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="Facture_${(inv.number||"").replace(/[^\w]/g,"_")}.pdf"`);
  doc.pipe(res);
  const _lhc = _lh(req); const brand = (_lhc.accent && /^#[0-9a-fA-F]{6}$/.test(_lhc.accent)) ? _lhc.accent : ((require("./settings").settings(req).branding.colors || {}).primary || "#065f46");
  const lh = _lh(req); const bk = lh.bank || {}; const cb = contract.clientBlock || {}; const x0 = 28, W = 539;
  const _top = _drawHeader(doc, co, null, "");
  // client block (left)
  let cy = _top; doc.fillColor("#000");
  doc.font("Helvetica-Bold").fontSize(11).text(_fixEnc(cb.name2 || contract.clientName || cb.name || ""), x0, cy, { width: 300 }); cy += 14;
  doc.font("Helvetica").fontSize(9);
  const _cl = (v) => { if (v) { doc.text(_fixEnc(String(v)), x0, cy, { width: 300 }); cy += 12; } };
  _cl(cb.adresse);
  _cl([cb.ville || cb.city, cb.pays].filter(Boolean).join(" - ")); _cl(cb.bp ? "B.P. : " + cb.bp : "");
  _cl(cb.nTva ? "N° TVA : " + cb.nTva : (cb.rccm ? "RCCM : " + cb.rccm : ""));
  _cl(cb.niu ? "NIU : " + cb.niu : ""); _cl(cb.tel ? "Tél : " + cb.tel : "");
  // big title (right)
  const _isPro = inv.docType === "proforma";
  doc.fillColor(brand).font("Helvetica-Bold").fontSize(_isPro ? 18 : 22).text(_isPro ? "FACTURE PROFORMA" : "FACTURE", 330, _top, { width: 237, align: "right" });
  doc.fillColor("#000").font("Helvetica-Bold").fontSize(12).text("N° " + (inv.number || ""), 330, _top + 30, { width: 237, align: "right" });
  // titre centré : {client court} {type} (ex. « CIMPOR MAD ») juste au-dessus de la date de facturation
  let y = Math.max(cy, _top + 74) + 6;
  const _vendeur = inv.vendeur || inv.createdByName || contract.vendeur || "-";
  const band = [["Date de facturation", inv.date || ""], ["Vendeur", _vendeur], ["Objet", inv.objet || "-"]];
  if (inv.bonCommande) band.push(["Bon de commande", inv.bonCommande]);
  // l'Objet a une colonne double et peut passer à la ligne : le bandeau s'agrandit pour tout afficher
  const _share = band.map(([lab]) => lab === "Objet" ? 2 : 1), _tot = _share.reduce((a, b) => a + b, 0);
  const _bw = _share.map(s => W * s / _tot);
  doc.font("Helvetica").fontSize(9);
  const _vh = Math.max(11, ...band.map(([, val], i) => doc.heightOfString(String(val || ""), { width: _bw[i] - 12 })));
  const bandH = Math.max(30, 16 + _vh + 5);
  doc.roundedRect(x0, y, W, bandH, 4).fillAndStroke("#f4f7f6", "#c9d6d0"); doc.fillColor("#000");
  let bxi = x0 + 6;
  band.forEach(([lab, val], i) => { doc.fillColor(brand).font("Helvetica-Bold").fontSize(8).text(lab, bxi, y + 5, { width: _bw[i] - 12, lineBreak: false }); doc.fillColor("#000").font("Helvetica").fontSize(9).text(String(val || ""), bxi, y + 16, { width: _bw[i] - 12 }); bxi += _bw[i]; });
  y += bandH + 10;
  // table
  const cols = [["DESCRIPTION", 220, "left"], ["QUANTITÉ", 88, "right"], ["PRIX UNITAIRE", 96, "right"], ["TAXES", 46, "right"], ["MONTANT", 89, "right"]];
  const cx = []; let xx = x0; cols.forEach(c => { cx.push(xx); xx += c[1]; });
  const cell = (i, yy, v, al, bold, color) => doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(8.5).fillColor(color || "#000").text(v == null ? "" : String(v), cx[i] + 4, yy, { width: cols[i][1] - 8, align: al || cols[i][2], lineBreak: false });
  const _fmtNum = (v, forced) => { let str; const n = Number(v) || 0;
    if (forced != null && forced !== "" && !isNaN(Number(forced))) str = n.toFixed(Number(forced));
    else str = String(Math.round(n * 1000) / 1000);
    let [ip, dp] = str.split("."); ip = ip.replace(/\B(?=(\d{3})+(?!\d))/g, " "); return dp ? ip + "," + dp : ip; };
  const _dec = _lh(req); const _qd = _dec.qtyDec, _pd = _dec.priceDec;
  const NF3 = (n) => _fmtNum(n, _pd);
  const QF = (q) => _fmtNum(q, _qd) + " Unité(s)";
  const TXP = (r) => (Math.round((Number(r) || 0) * 10000) / 100) + "%";
  doc.rect(x0, y, W, 18).fill(brand); cols.forEach((c, i) => cell(i, y + 5, c[0], c[2], true, "#fff")); doc.fillColor("#000"); y += 18;
  for (const l of (inv.lines || [])) {
    if (l.type === "section") { doc.rect(x0, y, W, 14).fill("#eef3f1"); doc.fillColor("#000"); cell(0, y + 3, (l.label || "").toUpperCase(), "left", true); y += 14; continue; }
    if (l.type === "note") { doc.font("Helvetica-Oblique").fontSize(8).fillColor("#555").text(l.label || l.description || "", x0 + 4, y + 2, { width: W - 8 }); doc.fillColor("#000"); y += 13; continue; }
    const amt = (Number(l.qty) || 0) * (Number(l.pu) || 0); const rate = l.taxRate != null ? l.taxRate : (inv.tvaExonere ? 0 : inv.tvaRate);
    cell(0, y + 3, l.label || "", "left"); if (l.description) { doc.font("Helvetica").fontSize(7.5).fillColor("#000").text(l.description, cx[0] + 6, y + 13, { width: cols[0][1] - 10 }); }
    cell(1, y + 3, QF(l.qty), "right"); cell(2, y + 3, NF3(l.pu), "right"); cell(3, y + 3, TXP(rate), "right"); cell(4, y + 3, _NF(amt) + " FCFA", "right");
    y += (l.description ? 24 : 16); doc.lineWidth(0.3).strokeColor("#dfe5e2").moveTo(x0, y).lineTo(x0 + W, y).stroke();
    if (y > 700) { doc.addPage({ margin: 28 }); y = 40; }
  }
  // totals box (right)
  y += 12; const bxx = x0 + W - 250, bww = 250, rowH = 18;
  const trow = (lab, val, fill) => {
    if (fill) { doc.rect(bxx, y, bww, rowH).fill(brand); doc.fillColor("#fff"); } else { doc.rect(bxx, y, bww, rowH).lineWidth(0.5).stroke("#c9d6d0"); doc.fillColor("#000"); }
    doc.font("Helvetica-Bold").fontSize(9).text(lab, bxx + 6, y + 5, { width: bww * 0.55 - 8, lineBreak: false });
    doc.font(fill ? "Helvetica-Bold" : "Helvetica").fontSize(9).text(_NF(val) + " FCFA", bxx + bww * 0.55, y + 5, { width: bww * 0.45 - 8, align: "right", lineBreak: false });
    doc.fillColor("#000"); y += rowH;
  };
  trow("Montant hors taxes", t.HT, false);
  trow(inv.tvaExonere ? "T.V.A. (exonérée)" : "T.V.A. " + TXP(inv.tvaRate != null ? inv.tvaRate : 0.1925), t.TVA, false);
  if (t.TVA_RET) trow("TVA retenue à la source", t.TVA_RET, false);
  if (t.IS) trow("IS (retenue)", t.IS, false);
  const _net = !!(t.IS || t.TVA_RET);
  trow(_net ? "NET À PAYER" : "Total", _net ? t.totalDu : t.TTC, true);
  // ---- Pied : PAYABLE À (coordonnées bancaires PROPRES AU CLIENT) à gauche ; montant en lettres + LA DIRECTION à droite ----
  const _cap = (str) => { str = String(str || ""); return str ? str.charAt(0).toUpperCase() + str.slice(1) : str; };
  const ttcMontant = (t.IS || t.TVA_RET) ? t.totalDu : t.TTC;
  const eur = Math.round(ttcMontant / 655.957); // parité fixe FCFA/EUR
  let fy = y + 20; const rX = x0 + W - 250, rW = 250;
  // Colonne droite : « Arrêtée la présente facture… » + lettres FCFA + euros + LA DIRECTION
  doc.fillColor("#000").font("Helvetica-Oblique").fontSize(9).text(_isPro ? "Arrêtée la présente facture proforma à la somme de :" : ((t.IS || t.TVA_RET) ? "Arrêtée la présente facture à la somme nette de :" : "Arrêtée la présente facture à la somme TTC de :"), rX, fy, { width: rW });
  let ry2 = doc.y + 3;
  doc.font("Helvetica-Bold").fontSize(9).text(_cap(enLettres(ttcMontant)) + " francs CFA", rX, ry2, { width: rW }); ry2 = doc.y + 5;
  doc.text(_cap(enLettres(eur)) + " euros", rX, ry2, { width: rW }); ry2 = doc.y + 30;
  doc.font("Helvetica-Bold").fontSize(10).text("LA DIRECTION", rX, ry2, { width: rW, align: "center" });
  // Colonne gauche : PAYABLE À … (bankBlock du contrat/client)
  const bb = contract.bankBlock || {};
  doc.font("Helvetica-Bold").fontSize(9).fillColor("#000").text("PAYABLE À : " + _fixEnc(bb.banque || ""), x0, fy, { width: 260 });
  let ly2 = doc.y + 3; doc.font("Helvetica").fontSize(8.5);
  const pl = (lab, v) => { if (v != null && String(v).trim() !== "") { doc.text(lab + " : " + _fixEnc(String(v)), x0, ly2, { width: 260 }); ly2 = doc.y + 2; } };
  pl("CODE BANQUE", bb.codeBanque); pl("CODE GUICHET", bb.codeGuichet); pl("N° DE COMPTE", bb.compte);
  pl("CLE", bb.cle); pl("CODE SWIFT", bb.swift); pl("NOM", bb.titulaire || co.name);
  _paintFooters(doc); audit(req.user, "EXPORTED", "BillingInvoice", inv.id, { doc: "invoice", format: "pdf" }); doc.end();
});

/* ==================== RAPPORT DE FACTURATION (CA sur période) ==================== */
router.get("/reports/ca", allow("ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  const q = req.query || {};
  const from = q.from || q.to || new Date().toISOString().slice(0,7);
  const to = q.to || q.from || from;
  const lo = from < to ? from : to, hi = from < to ? to : from;
  const byId = {}; mine(db.billingContracts, req).forEach(c => byId[c.id] = c);
  let sheets = mine(db.billingSheets, req).filter(s => { const p = String(s.period||"").slice(0,7); return p >= lo && p <= hi; });
  if (q.clientId) sheets = sheets.filter(s => s.contractId === q.clientId);
  // Agrégation par client
  const agg = {};
  for (const s of sheets) { const t = withCompute(s, req).computed.totals; const c = byId[s.contractId] || {};
    const key = c.clientName || s.contractId;
    const a = agg[key] || (agg[key] = { client: key, annexes: 0, HT: 0, TVA: 0, TTC: 0 });
    a.annexes += 1; a.HT += t.HT||0; a.TVA += t.TVA||0; a.TTC += t.TTC||0; }
  const rows = Object.values(agg).map(a => ({ client: a.client, annexes: a.annexes, HT: Math.round(a.HT), TVA: Math.round(a.TVA), TTC: Math.round(a.TTC) }))
    .sort((a,b)=> b.TTC - a.TTC);
  const tot = rows.reduce((o,r)=>{o.HT+=r.HT;o.TVA+=r.TVA;o.TTC+=r.TTC;o.annexes+=r.annexes;return o;},{HT:0,TVA:0,TTC:0,annexes:0});
  const columns = [ {key:"client",label:"Client",w:180},{key:"annexes",label:"Annexes",w:60},{key:"HT",label:"CA HT",money:1,w:90},{key:"TVA",label:"TVA",money:1,w:80},{key:"TTC",label:"CA TTC",money:1,w:100} ];
  const format = String(q.format||"json").toLowerCase();
  const name = `Rapport_facturation_${lo}_${hi}`;
  if (format === "csv") {
    const head = columns.map(c=>'"'+c.label+'"').join(";");
    const body = rows.map(r=>columns.map(c=>c.money?Math.round(r[c.key]||0):'"'+String(r[c.key]==null?"":r[c.key]).replace(/"/g,'""')+'"').join(";")).join("\n");
    const totLine = `"TOTAL (${tot.annexes})";${tot.annexes};${tot.HT};${tot.TVA};${tot.TTC}`;
    res.setHeader("Content-Type","text/csv; charset=utf-8"); res.setHeader("Content-Disposition",`attachment; filename="${name}.csv"`);
    return res.send("\ufeff"+head+"\n"+body+"\n"+totLine);
  }
  if (format === "xlsx") {
    let XLSX; try{ XLSX=require("xlsx"); }catch(e){ return res.status(500).json({error:"Module Excel indisponible"}); }
    const aoa=[columns.map(c=>c.label), ...rows.map(r=>columns.map(c=>r[c.key])), ["TOTAL",tot.annexes,tot.HT,tot.TVA,tot.TTC]];
    const wb=XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), "CA");
    res.setHeader("Content-Type","application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"); res.setHeader("Content-Disposition",`attachment; filename="${name}.xlsx"`);
    return res.send(XLSX.write(wb,{type:"buffer",bookType:"xlsx"}));
  }
  if (format === "pdf") {
    const doc = new PDFDocument({ margin: 28, size: "A4" }); doc._tid = req.user.tenantId; const F=_annexeFonts(doc);
    res.setHeader("Content-Type","application/pdf"); res.setHeader("Content-Disposition",`attachment; filename="${name}.pdf"`);
    doc.pipe(res); const x0=28, usable=doc.page.width-56;
    doc.font(F.bold).fontSize(14).text(`Rapport de facturation - ${lo} à ${hi}`, x0, 28);
    doc.font(F.reg).fontSize(9).fillColor("#555").text(`${rows.length} client(s) - ${tot.annexes} annexe(s)`, x0, 48); doc.fillColor("#000");
    let y=68; const tw=columns.reduce((a,c)=>a+c.w,0), sc=usable/tw; columns.forEach(c=>c._w=c.w*sc);
    const xs=[]; { let x=x0; columns.forEach(c=>{xs.push(x);x+=c._w;}); }
    const money=(v)=>_NF(v)+" FCFA";
    doc.rect(x0,y,usable,16).fillAndStroke("#E5E7EB","#9ca3af"); doc.fillColor("#000").font(F.bold).fontSize(8);
    columns.forEach((c,i)=>doc.text(c.label,xs[i]+3,y+4,{width:c._w-6,align:c.money?"right":"left",lineBreak:false})); y+=16;
    doc.font(F.reg).fontSize(8);
    for (const r of rows){ if(y>780){doc.addPage();y=30;} columns.forEach((c,i)=>doc.text(c.money?money(r[c.key]):String(r[c.key]==null?"":r[c.key]),xs[i]+3,y+3,{width:c._w-6,align:c.money?"right":"left",lineBreak:false}));
      doc.strokeColor("#e5e7eb").lineWidth(.3).moveTo(x0,y+11).lineTo(x0+usable,y+11).stroke(); y+=12; }
    doc.rect(x0,y,usable,15).fillAndStroke("#E5E7EB","#9ca3af"); doc.fillColor("#000").font(F.bold).fontSize(8);
    doc.text(`TOTAL (${tot.annexes} annexes)`,xs[0]+3,y+4,{width:xs[2]-xs[0]-6}); doc.text(money(tot.HT),xs[2]+3,y+4,{width:columns[2]._w-6,align:"right"}); doc.text(money(tot.TVA),xs[3]+3,y+4,{width:columns[3]._w-6,align:"right"}); doc.text(money(tot.TTC),xs[4]+3,y+4,{width:columns[4]._w-6,align:"right"});
    _paintFooters(doc); doc.end(); return;
  }
  res.json({ from: lo, to: hi, rows, totals: tot });
});

module.exports = router;
module.exports.enLettres = enLettres;
