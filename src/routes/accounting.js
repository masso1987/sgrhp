/**
 * SGRHP - Comptabilité (Module Comptabilité, OHADA/SYSCOHADA).
 * Phase C1 : référentiels (plan comptable, journaux, taxes, tiers, exercices)
 * + saisie des écritures avec contrôle d'équilibre (Débit = Crédit) + balance.
 */
const router = require("express").Router();
const { db, save, id, mine, stamp } = require("../store");
const { allow } = require("../rbac");
const { audit } = require("../audit");
const ACCT_MAP_SEED = require("../accounting/rubriqueMap.seed");

for (const k of ["acctAccounts", "acctJournals", "acctTaxes", "acctThirdParties", "acctEntries", "acctExercises", "acctBudgets", "acctBankLines", "acctBankMatches", "acctRubriqueMap"]) if (!db[k]) db[k] = [];

const R2 = (n) => Math.round(Number(n) || 0);

/* ============================ SEED (OHADA + CIBLE RH) ============================ */
const SEED_ACCOUNTS = [
  // Classe 1 - Capitaux
  ["101300", "Capital versé non amorti", "capitaux"], ["106150", "Écart réévaluation immob. amorties", "capitaux"],
  ["111000", "Réserve légale", "capitaux"], ["118100", "Réserve facultative", "capitaux"],
  ["121000", "Report à nouveau créditeur", "capitaux"], ["129100", "Report à nouveau débiteur", "capitaux"],
  ["130100", "Résultat en instance (bénéfice)", "capitaux"], ["130900", "Résultat exercice (perte)", "capitaux"],
  ["162100", "Emprunts ets de crédit", "capitaux"], ["164100", "Compte courant associé", "capitaux"],
  ["191000", "Provisions - litiges", "capitaux"], ["198100", "Provisions amendes/pénalités", "capitaux"],
  // Classe 2 - Immobilisations
  ["213000", "Logiciel (serveur)", "immobilisations"], ["213100", "Logiciel (tests)", "immobilisations"],
  ["213200", "Logiciel (paie)", "immobilisations"], ["213201", "Logiciel (comptabilité)", "immobilisations"],
  ["213210", "Site internet - plateforme", "immobilisations"], ["222100", "Terrain à bâtir", "immobilisations"],
  // Classe 4 - Tiers
  ["401110", "Fournisseurs", "tiers"], ["411100", "Clients", "tiers"],
  ["443100", "TVA collectée (19,25 %)", "tiers"], ["445400", "TVA déductible", "tiers"],
  ["447110", "État, IS retenue à la source", "tiers"], ["447130", "État, autres impôts et taxes", "tiers"],
  ["421000", "Personnel, rémunérations dues", "tiers"], ["431000", "CNPS", "tiers"],
  // Classe 5 - Trésorerie
  ["521000", "Banque (CBC)", "financiers"], ["571000", "Caisse", "financiers"],
  // Classe 6 - Charges
  ["605200", "Achats (autres)", "charges"], ["605810", "Achats divers", "charges"],
  ["624210", "Transports sur ventes", "charges"], ["632710", "Frais de mise à disposition (MAD)", "charges"],
  ["661000", "Rémunérations du personnel", "charges"], ["664000", "Charges sociales", "charges"],
  // Classe 7 - Produits
  ["701100", "Ventes de marchandises/prestations dans la région", "produits"], ["706000", "Services vendus", "produits"],
];
const SEED_JOURNALS = [
  ["ACH", "Journal des achats", "achat"], ["VTE", "Journal des ventes", "vente"],
  ["BQ", "Journal de banque (CBC)", "banque"], ["CA", "Journal de caisse", "caisse"],
  ["OD", "Opérations diverses", "od"], ["PAIE", "Journal de paie", "od"],
  ["AN", "Journal des à-nouveaux", "anouveaux"], ["CLO", "Journal de clôture", "cloture"],
];
const SEED_TAXES = [
  ["TVA1925", "TVA 19,25 %", 0.1925, "443100"], ["EXO", "Exonéré", 0, ""], ["IS22", "IS / retenue 2,2 %", 0.022, "447110"],
];
function seedAccounting(tid) {
  const has = (col) => mine ? (db[col] || []).some(x => (x.tenantId || "t1") === tid) : false;
  const put = (col, rec) => db[col].push(Object.assign({ id: id("acc"), tenantId: tid, createdAt: new Date().toISOString() }, rec));
  if (!(db.acctAccounts || []).some(a => (a.tenantId || "t1") === tid))
    for (const [number, label, nature] of SEED_ACCOUNTS) put("acctAccounts", { number, label, type: "detail", nature, active: true });
  if (!(db.acctJournals || []).some(j => (j.tenantId || "t1") === tid))
    for (const [code, label, type] of SEED_JOURNALS) put("acctJournals", { code, label, type, contraAccount: type === "banque" ? "521000" : type === "caisse" ? "571000" : "" });
  if (!(db.acctTaxes || []).some(t => (t.tenantId || "t1") === tid))
    for (const [code, label, rate, account] of SEED_TAXES) put("acctTaxes", { code, label, rate, account });
  if (!(db.acctExercises || []).some(e => (e.tenantId || "t1") === tid)) {
    const y = new Date().getFullYear();
    put("acctExercises", { year: y, start: y + "-01-01", end: y + "-12-31", status: "open", current: true });
  }
  save();
}

/* ============================ RÉFÉRENTIELS (CRUD) ============================ */
function crud(path, col, fields, keyField) {
  router.get("/" + path, allow("RC", "ADM", "CD", "RJ"), (req, res) => { seedAccounting(req.user.tenantId || "t1"); res.json(mine(db[col], req).slice().sort((a, b) => String(a[keyField] || "").localeCompare(String(b[keyField] || "")))); });
  router.get("/" + path + "/:id", allow("RC", "ADM", "CD", "RJ"), (req, res) => { const x = mine(db[col], req).find(r => r.id === req.params.id); if (!x) return res.status(404).json({ error: "Introuvable" }); res.json(x); });
  router.post("/" + path, allow("RC", "ADM", "CD"), (req, res) => {
    const b = req.body || {}; if (!b[keyField]) return res.status(400).json({ error: keyField + " obligatoire" });
    if (mine(db[col], req).some(r => String(r[keyField]) === String(b[keyField]))) return res.status(409).json({ error: "Existe déjà : " + b[keyField] });
    const rec = { id: id("acc"), createdAt: new Date().toISOString() };
    for (const f of fields) if (b[f] !== undefined) rec[f] = b[f];
    db[col].push(stamp(rec, req)); save(); audit(req.user, "CREATED", col, rec.id, {}); res.status(201).json(rec);
  });
  router.put("/" + path + "/:id", allow("RC", "ADM", "CD"), (req, res) => {
    const x = mine(db[col], req).find(r => r.id === req.params.id); if (!x) return res.status(404).json({ error: "Introuvable" });
    for (const f of fields) if (f !== keyField && req.body[f] !== undefined) x[f] = req.body[f];
    save(); res.json(x);
  });
  router.delete("/" + path + "/:id", allow("RC", "ADM"), (req, res) => {
    const x = mine(db[col], req).find(r => r.id === req.params.id); if (!x) return res.status(404).json({ error: "Introuvable" });
    db[col].splice(db[col].indexOf(x), 1); save(); res.json({ ok: true });
  });
}
crud("accounts", "acctAccounts", ["number", "label", "type", "nature", "reportANouveau", "taxCode", "reportingAccount", "active", "saisirTiers", "saisirQuantite", "echeanceReglement", "lettrageAuto", "lettrageWindow", "analSaisie", "analReport"], "number");
// Comptes SANS intitulé réel = libellé vide OU égal au numéro (ex. 213101 intitulé "213101").
function _unnamedAccounts(req){ const no=a=>{ const l=String(a.label||"").trim(); return l===""||l===String(a.number); }; return mine(db.acctAccounts, req).filter(no); }
function _usedAccountSet(req){ const u=new Set(); for (const e of mine(db.acctEntries, req)) for (const l of (e.lines||[])) u.add(String(l.account)); return u; }
// Aperçu (dry-run) : ce qui serait supprimé vs conservé (utilisé dans des écritures).
router.get("/accounts/unnamed-preview", allow("RC", "ADM"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1");
  const used=_usedAccountSet(req);
  const deletable=[], keptUsed=[];
  for (const a of _unnamedAccounts(req)) (used.has(String(a.number))?keptUsed:deletable).push(a.number);
  res.json({ deletable, keptUsed });
});
// Suppression sécurisée : supprime uniquement les comptes sans intitulé NON utilisés en écriture.
router.post("/accounts/cleanup-unnamed", allow("RC", "ADM"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1");
  const used=_usedAccountSet(req);
  let deleted=0; const deletedCodes=[], keptUsed=[];
  for (const a of _unnamedAccounts(req)) {
    if (used.has(String(a.number))) { keptUsed.push(a.number); continue; }
    const i=db.acctAccounts.indexOf(a); if (i>=0){ db.acctAccounts.splice(i,1); deleted++; deletedCodes.push(a.number); }
  }
  if (deleted){ save(); audit(req.user, "CLEANUP_UNNAMED_ACCOUNTS", "acctAccounts", "bulk", { deleted, keptUsed: keptUsed.length }); }
  res.json({ deleted, deletedCodes, keptUsed });
});
crud("journals", "acctJournals", ["code", "label", "type", "contraAccount", "analytic", "active", "numerotation", "masquerTotaux"], "code");
crud("taxes", "acctTaxes", ["code", "label", "rate", "account"], "code");
crud("third-parties", "acctThirdParties", ["code", "name", "kind", "collectiveAccount", "terms", "niu", "rccm", "abrege", "qualite", "adresse", "ville", "pays", "tel", "email", "siret", "codeNAF", "idTva", "active"], "code");

/* ============================ EXERCICES ============================ */
router.get("/exercises", allow("RC", "ADM", "CD", "RJ"), (req, res) => { seedAccounting(req.user.tenantId || "t1"); res.json(mine(db.acctExercises, req).slice().sort((a, b) => b.year - a.year)); });
router.post("/exercises", allow("RC", "ADM"), (req, res) => {
  const b = req.body || {}; const year = Number(b.year); if (!year) return res.status(400).json({ error: "Année obligatoire" });
  if (mine(db.acctExercises, req).some(e => e.year === year)) return res.status(409).json({ error: "Exercice déjà ouvert" });
  const e = stamp({ id: id("acc"), year, start: year + "-01-01", end: year + "-12-31", status: "open", current: !!b.current, createdAt: new Date().toISOString() }, req);
  if (b.current) mine(db.acctExercises, req).forEach(x => x.current = false);
  db.acctExercises.push(e); save(); res.status(201).json(e);
});

/* ============================ ÉCRITURES ============================ */
const jrOf = (req, code) => mine(db.acctJournals, req).find(j => j.code === code);
function entryTotals(e) {
  const d = (e.lines || []).reduce((a, l) => a + R2(l.debit), 0);
  const c = (e.lines || []).reduce((a, l) => a + R2(l.credit), 0);
  return { debit: d, credit: c, balanced: d === c && d > 0 };
}
const withTotals = (e) => Object.assign({}, e, entryTotals(e));

router.get("/entries", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  let list = mine(db.acctEntries, req);
  if (req.query.journal) list = list.filter(e => e.journalCode === req.query.journal);
  if (req.query.period) list = list.filter(e => (e.period || "") === req.query.period);
  res.json(list.slice().sort((a, b) => (b.date || "").localeCompare(a.date || "")).map(withTotals));
});
router.get("/entries/:id", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  const e = mine(db.acctEntries, req).find(x => x.id === req.params.id); if (!e) return res.status(404).json({ error: "Écriture introuvable" }); res.json(withTotals(e));
});
router.post("/entries", allow("RC", "ADM", "CD"), (req, res) => {
  const b = req.body || {};
  if (!b.journalCode || !jrOf(req, b.journalCode)) return res.status(400).json({ error: "Journal obligatoire" });
  const lines = (Array.isArray(b.lines) ? b.lines : []).filter(l => l && l.account && (R2(l.debit) || R2(l.credit)))
    .map(l => ({ id: l.id || id("aln"), account: String(l.account), thirdParty: l.thirdParty || "", label: l.label || "", dueDate: l.dueDate || "", debit: R2(l.debit), credit: R2(l.credit), analytic: l.analytic || "" }));
  if (!lines.length) return res.status(400).json({ error: "Au moins une ligne mouvementée" });
  const period = b.period || (b.date || new Date().toISOString().slice(0, 10)).slice(0, 7);
  const _lock = _periodLock(req);
  if (_lock && period <= _lock) return res.status(409).json({ error: "Période " + period + " clôturée (verrouillée jusqu'à " + _lock + " inclus). Saisie interdite dans une période clôturée." });
  const yy = period.slice(0, 4);
  const pieceNo = _nextPiece(req, jrOf(req, b.journalCode), period, b.pieceNo);
  const e = stamp({ id: id("aent"), journalCode: b.journalCode, period, pieceNo, date: b.date || new Date().toISOString().slice(0, 10),
    label: b.label || "", lines, status: "draft", source: b.source || "manual", sourceRef: b.sourceRef || "", createdAt: new Date().toISOString() }, req);
  db.acctEntries.push(e); save(); audit(req.user, "CREATED", "AcctEntry", e.id, { journal: b.journalCode, piece: pieceNo }); res.status(201).json(withTotals(e));
});
router.put("/entries/:id", allow("RC", "ADM", "CD"), (req, res) => {
  const e = mine(db.acctEntries, req).find(x => x.id === req.params.id); if (!e) return res.status(404).json({ error: "Écriture introuvable" });
  if (e.status === "locked") return res.status(409).json({ error: "Écriture clôturée - verrouillée" });
  const _lk = _periodLock(req);
  if (_lk && (e.period || "") <= _lk) return res.status(409).json({ error: "Période clôturée (verrouillée jusqu'à " + _lk + "). Modification interdite." });
  if (_lk && req.body.period !== undefined && String(req.body.period) <= _lk) return res.status(409).json({ error: "Impossible de déplacer l'écriture dans une période clôturée (" + _lk + ")." });
  for (const k of ["date", "label", "pieceNo", "period"]) if (req.body[k] !== undefined) e[k] = req.body[k];
  if (Array.isArray(req.body.lines)) e.lines = req.body.lines.filter(l => l && l.account && (R2(l.debit) || R2(l.credit)))
    .map(l => ({ id: l.id || id("aln"), account: String(l.account), thirdParty: l.thirdParty || "", label: l.label || "", dueDate: l.dueDate || "", debit: R2(l.debit), credit: R2(l.credit), analytic: l.analytic || "" }));
  save(); res.json(withTotals(e));
});
router.post("/entries/:id/validate", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  const e = mine(db.acctEntries, req).find(x => x.id === req.params.id); if (!e) return res.status(404).json({ error: "Écriture introuvable" });
  if (e.status === "locked") return res.status(409).json({ error: "Écriture verrouillée" });
  const t = entryTotals(e);
  if (e.status !== "validated" && !t.balanced) return res.status(400).json({ error: `Écriture non équilibrée : Débit ${t.debit} ≠ Crédit ${t.credit}` });
  const C = require("../circuits");
  if (e.status === "validated") { if (!require("../rbac").hasRole(req.user, "RC", "ADM", "CD")) return res.status(403).json({ error: "Dévalidation réservée au comptable, au CD et à l'administrateur." }); C.resetApprovals(e); }
  else {
    // Circuit « Comptabilité - Écriture / pièce » ; sans circuit : comptable, CD, administrateur comme avant.
    if (!C.circuitRoles(req, "accounting_entry").length && !require("../rbac").hasRole(req.user, "RC", "ADM", "CD")) return res.status(403).json({ error: "Validation réservée au comptable, au CD et à l'administrateur." });
    const ap = C.approveStep(req, e, "accounting_entry", "Écriture " + (e.piece || e.label || ""));
    if (ap.error) return res.status(ap.status).json({ error: ap.error });
    if (!ap.done) { save(); audit(req.user, "APPROVED", "AcctEntry", e.id, { step: req.user.role, next: ap.next });
      return res.json(Object.assign(withTotals(e), { pending: true, nextRole: ap.next, message: "Approbation enregistrée. Étape suivante : " + C.roleLabel(ap.next) + "." })); }
  }
  e.status = e.status === "validated" ? "draft" : "validated"; save();
  audit(req.user, "VALIDATED", "AcctEntry", e.id, { status: e.status }); res.json(withTotals(e));
});
router.delete("/entries/:id", allow("RC", "ADM", "CD"), (req, res) => {
  const e = mine(db.acctEntries, req).find(x => x.id === req.params.id); if (!e) return res.status(404).json({ error: "Écriture introuvable" });
  if (e.status === "locked") return res.status(409).json({ error: "Écriture verrouillée" });
  db.acctEntries.splice(db.acctEntries.indexOf(e), 1); save(); res.json({ ok: true });
});

/* ============================ BALANCE ============================ */
router.get("/balance", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1");
  const onlyValidated = req.query.all !== "1";
  const _from = req.query.from || "", _to = req.query.to || "";
  const cFrom = String(req.query.compteFrom || "").trim(), cTo = String(req.query.compteTo || "").trim();
  const jFrom = String(req.query.journalFrom || "").trim().toUpperCase(), jTo = String(req.query.journalTo || "").trim().toUpperCase();
  const accs = {}; for (const a of mine(db.acctAccounts, req)) accs[a.number] = a.label;
  const agg = {};
  for (const e of mine(db.acctEntries, req)) {
    if (onlyValidated && e.status === "draft") continue;
    if (req.query.period && (e.period || "") !== req.query.period) continue;
    if (_from && (e.date || "") < _from) continue;
    if (_to && (e.date || "") > _to) continue;
    const jc = String(e.journalCode || "").toUpperCase();
    if (jFrom && jc < jFrom) continue;
    if (jTo && jc > jTo) continue;
    for (const l of (e.lines || [])) {
      const an = String(l.account || "");
      if (cFrom && an < cFrom) continue;
      if (cTo && an > cTo + "￿") continue;
      const a = (agg[l.account] = agg[l.account] || { account: l.account, label: accs[l.account] || "", debit: 0, credit: 0 });
      a.debit += R2(l.debit); a.credit += R2(l.credit);
    }
  }
  const baseRows = Object.values(agg).sort((x, y) => x.account.localeCompare(y.account)).map(a => Object.assign(a, { solde: a.debit - a.credit }));
  // Ventilation format Sage (soldeDebit / soldeCredit, jamais de négatif) — source unique partagée.
  const { buildBalanceModel } = require("../accounting/balanceModel");
  const model = buildBalanceModel(baseRows);
  const rows = baseRows.map((r, i) => Object.assign(r, { soldeDebit: model.rows[i].soldeDebit, soldeCredit: model.rows[i].soldeCredit }));
  const totalD = rows.reduce((s, r) => s + r.debit, 0), totalC = rows.reduce((s, r) => s + r.credit, 0);
  res.json({ rows, totalDebit: totalD, totalCredit: totalC, totalSoldeDebit: model.totals.soldeDebit, totalSoldeCredit: model.totals.soldeCredit, balanced: totalD === totalC });
});

/* ==================== Import balance N-1 (reprise Sage) ==================== */
// Crée une écriture "Report à-nouveau" validée à partir d'une balance Sage (mouvements cumulés
// par compte au 31/12/N-1). La balance existante l'affiche alors comme ouverture / « Mouvements au N-1 ».
const _balMemUp = require("multer")({ storage: require("multer").memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });
router.get("/balance-import/template", allow("RC", "ADM"), (req, res) => {
  const XLSX = require("xlsx");
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["COMPTE", "INTITULE", "DEBIT", "CREDIT"], ["601000", "Achats de marchandises", "1500000", "0"], ["401100", "Fournisseurs", "0", "1500000"]]), "Balance N-1");
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  res.setHeader("Content-Disposition", 'attachment; filename="modele_balance_N-1.xlsx"');
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.send(buf);
});
router.post("/balance-import", allow("RC", "ADM"), _balMemUp.single("file"), (req, res) => {
  const XLSX = require("xlsx");
  seedAccounting(req.user.tenantId || "t1");
  if (!req.file) return res.status(400).json({ error: "Fichier Excel requis." });
  const cutoff = (String((req.body && req.body.date) || "").trim()) || ((new Date().getFullYear() - 1) + "-12-31");
  let rows;
  try { const wb = XLSX.read(req.file.buffer, { type: "buffer" }); rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: "", raw: false, header: 1 }); }
  catch (e) { return res.status(400).json({ error: "Fichier illisible : " + e.message }); }
  if (!rows || rows.length < 2) return res.status(400).json({ error: "Aucune ligne." });
  const norm = s => String(s || "").trim().toUpperCase().replace(/\s+/g, " ").replace(/[ÉÈÊ]/g, "E");
  let hdr = rows.findIndex(r => r.some(c => /COMPTE/i.test(String(c))));
  if (hdr < 0) hdr = 0;
  const cols = rows[hdr].map(h => { const k = norm(h); if (/COMPTE|NUMERO|N°/.test(k)) return "account"; if (/INTITUL|LIBELL|NOM/.test(k)) return "label"; if (/DEBIT/.test(k)) return "debit"; if (/CREDIT/.test(k)) return "credit"; return null; });
  const existing = {}; mine(db.acctAccounts, req).forEach(a => { existing[String(a.number)] = a; });
  const num = v => { const n = parseFloat(String(v || "").replace(/\s/g, "").replace(/[^\d.,-]/g, "").replace(",", ".")); return isFinite(n) ? n : 0; };
  const lines = []; let addedAccts = 0;
  for (let i = hdr + 1; i < rows.length; i++) {
    const r = rows[i]; if (!r || !r.length) continue;
    const rec = {}; cols.forEach((k, ci) => { if (k && r[ci] != null) rec[k] = String(r[ci]).trim(); });
    const acct = String(rec.account || "").trim(); if (!acct || !/^\d/.test(acct)) continue;
    const d = R2(num(rec.debit)), c = R2(num(rec.credit)); if (!d && !c) continue;
    if (!existing[acct]) { const a = stamp({ id: id("acc"), number: acct, label: rec.label || "" }, req); db.acctAccounts.push(a); existing[acct] = a; addedAccts++; }
    else if (rec.label && !existing[acct].label) { existing[acct].label = rec.label; }
    lines.push({ account: acct, label: rec.label || existing[acct].label || "", debit: d, credit: c });
  }
  if (!lines.length) return res.status(400).json({ error: "Aucun compte valide à importer." });
  const totD = lines.reduce((s, l) => s + l.debit, 0), totC = lines.reduce((s, l) => s + l.credit, 0);
  const diff = R2(totD - totC);
  if (diff !== 0) {
    if (!existing["471000"]) { db.acctAccounts.push(stamp({ id: id("acc"), number: "471000", label: "Compte d'attente" }, req)); existing["471000"] = true; }
    if (diff > 0) lines.push({ account: "471000", label: "Écart de reprise (à régulariser)", debit: 0, credit: diff });
    else lines.push({ account: "471000", label: "Écart de reprise (à régulariser)", debit: -diff, credit: 0 });
  }
  const entry = stamp({ id: id("aent"), period: cutoff.slice(0, 7), pieceNo: "REPORT/" + cutoff.slice(0, 4), journalCode: "REP", date: cutoff, label: "Report à-nouveau (reprise) " + cutoff, lines, status: "validated", source: "sage-import", createdAt: new Date().toISOString() }, req);
  db.acctEntries.push(entry); save();
  audit(req.user, "IMPORTED", "AcctBalance", entry.id, { accounts: lines.length, addedAccts, imbalance: diff });
  res.json({ ok: true, accounts: lines.length, addedAccounts: addedAccts, imbalance: diff, entryId: entry.id, date: cutoff });
});

/* ==================== Échanges d'écritures avec Sage i7 ==================== */
// Export / import des écritures au format d'import paramétrable Sage i7 (texte
// délimité point-virgule, une ligne par ligne d'écriture). Colonnes :
// JOURNAL;DATE(JJ/MM/AAAA);PIECE;COMPTE;TIERS;LIBELLE;DEBIT;CREDIT;ECHEANCE
const SAGE_HEADER = "JOURNAL;DATE;PIECE;COMPTE;TIERS;LIBELLE;DEBIT;CREDIT;ECHEANCE";
function _sageDate(iso) { const s = String(iso || "").slice(0, 10); const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s); return m ? `${m[3]}/${m[2]}/${m[1]}` : s; }
function _sageAmt(n) { const v = Number(n) || 0; return v ? v.toFixed(2).replace(".", ",") : ""; }
function _sageCsvCell(s) { return String(s == null ? "" : s).replace(/[;\r\n]+/g, " ").trim(); }
router.get("/sage-entries-export", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  let list = mine(db.acctEntries, req);
  if (req.query.all !== "1") list = list.filter(e => e.status === "validated" || e.status === "locked");
  if (req.query.journal) list = list.filter(e => e.journalCode === req.query.journal);
  const from = req.query.from || "", to = req.query.to || "";
  if (from) list = list.filter(e => (e.date || "") >= from);
  if (to) list = list.filter(e => (e.date || "") <= to);
  list = list.slice().sort((a, b) => (a.date || "").localeCompare(b.date || "") || String(a.pieceNo || "").localeCompare(String(b.pieceNo || "")));
  const rows = [SAGE_HEADER];
  for (const e of list) {
    for (const l of (e.lines || [])) {
      rows.push([
        _sageCsvCell(e.journalCode), _sageDate(e.date), _sageCsvCell(e.pieceNo),
        _sageCsvCell(l.account), _sageCsvCell(l.thirdParty), _sageCsvCell(l.label || e.label),
        _sageAmt(l.debit), _sageAmt(l.credit), l.dueDate ? _sageDate(l.dueDate) : "",
      ].join(";"));
    }
  }
  const body = "﻿" + rows.join("\r\n") + "\r\n"; // BOM + CRLF pour Sage/Excel
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="ecritures_export_${from || "debut"}_${to || "fin"}.csv"`);
  res.send(body);
});
const _sageMemUp = require("multer")({ storage: require("multer").memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });
router.post("/sage-entries-import", allow("RC", "ADM"), _sageMemUp.single("file"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1");
  if (!req.file) return res.status(400).json({ error: "Fichier d'écritures requis (.csv/.txt)." });
  let text = req.file.buffer.toString("utf8"); if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  const lines = text.split(/\r?\n/).filter(l => l.trim());
  if (!lines.length) return res.status(400).json({ error: "Fichier vide." });
  const delim = (lines[0].match(/;/g) || []).length >= (lines[0].match(/\t/g) || []).length ? ";" : "\t";
  // En-tête optionnel (on le saute s'il contient JOURNAL).
  let start = /journal/i.test(lines[0]) ? 1 : 0;
  const num = v => { const n = parseFloat(String(v || "").replace(/\s/g, "").replace(/\./g, "").replace(",", ".").replace(/[^\d.-]/g, "")); return isFinite(n) ? R2(n) : 0; };
  const toIso = d => { const m = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/.exec(String(d || "").trim()); if (m) { let y = m[3]; if (y.length === 2) y = "20" + y; return `${y}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`; } const m2 = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d || "")); return m2 ? m2[0] : ""; };
  const existing = {}; mine(db.acctAccounts, req).forEach(a => { existing[String(a.number)] = a; });
  const groups = {}; let parsed = 0, addedAccts = 0;
  for (let i = start; i < lines.length; i++) {
    const c = lines[i].split(delim);
    const journal = _sageCsvCell(c[0]); const date = toIso(c[1]); const piece = _sageCsvCell(c[2]);
    const account = _sageCsvCell(c[3]); if (!account || !/^\d/.test(account)) continue;
    const tiers = _sageCsvCell(c[4]); const label = _sageCsvCell(c[5]);
    const debit = num(c[6]), credit = num(c[7]); const ech = toIso(c[8]);
    if (!debit && !credit) continue;
    if (!existing[account]) { const a = stamp({ id: id("acc"), number: account, label: label || "" }, req); db.acctAccounts.push(a); existing[account] = a; addedAccts++; }
    const key = `${journal}|${piece}|${date}`;
    (groups[key] = groups[key] || { journalCode: journal || "OD", pieceNo: piece, date, label, lines: [] })
      .lines.push({ id: id("aln"), account, thirdParty: tiers, label: label, dueDate: ech, debit, credit, analytic: "" });
    parsed++;
  }
  const lock = _periodLock(req); const created = []; const skipped = [];
  for (const k of Object.keys(groups)) {
    const g = groups[k]; const period = (g.date || new Date().toISOString().slice(0, 10)).slice(0, 7);
    if (lock && period <= lock) { skipped.push({ piece: g.pieceNo, reason: "période clôturée" }); continue; }
    const td = g.lines.reduce((s, l) => s + l.debit, 0), tc = g.lines.reduce((s, l) => s + l.credit, 0);
    const e = stamp({ id: id("aent"), journalCode: g.journalCode, period, pieceNo: g.pieceNo || _nextPiece(req, jrOf(req, g.journalCode), period), date: g.date, label: g.label || "Import des écritures", lines: g.lines, status: R2(td - tc) === 0 ? "validated" : "draft", source: "sage-import", createdAt: new Date().toISOString() }, req);
    db.acctEntries.push(e); created.push(e.id);
  }
  save();
  audit(req.user, "IMPORTED", "AcctEntries", "import", { entries: created.length, lines: parsed, addedAccounts: addedAccts, skipped: skipped.length });
  res.json({ ok: true, entries: created.length, lines: parsed, addedAccounts: addedAccts, skipped });
});

/* ==================== C2 - GÉNÉRATION AUTO (Facturation & Paie) ==================== */
// Numérotation des pièces selon le mode du journal (Sage : Manuelle / Continue par journal / Continue pour le fichier / Mensuelle).
function _nextPiece(req, journal, period, provided) {
  const mode = (journal && journal.numerotation) || "continue_journal";
  if (mode === "manuelle" && provided) return provided;
  const yy = String(period || "").slice(0, 4), ym = String(period || "").slice(0, 7);
  let seq;
  if (mode === "continue_fichier") seq = mine(db.acctEntries, req).filter(e => (e.period || "").slice(0, 4) === yy).length + 1;
  else if (mode === "mensuelle") seq = mine(db.acctEntries, req).filter(e => e.journalCode === (journal && journal.code) && (e.period || "").slice(0, 7) === ym).length + 1;
  else seq = mine(db.acctEntries, req).filter(e => e.journalCode === (journal && journal.code) && (e.period || "").slice(0, 4) === yy).length + 1;
  return (journal && journal.code ? journal.code : "OD") + String(seq).padStart(3, "0");
}
function postEntry(req, e) {
  const tid = req.user.tenantId || "t1"; seedAccounting(tid);
  const period = e.period || (e.date || new Date().toISOString().slice(0, 10)).slice(0, 7);
  const rec = stamp(Object.assign({ id: id("aent"), period, pieceNo: e.pieceNo || _nextPiece(req, jrOf(req, e.journalCode), period, e.pieceNo), status: "validated" }, e, { createdAt: new Date().toISOString() }), req);
  db.acctEntries.push(rec); save(); return rec;
}
function invTotalsQ(inv) {
  const HT = (inv.lines || []).filter(l => l.type === "product").reduce((a, l) => a + (Number(l.qty) || 0) * (Number(l.pu) || 0), 0);
  const tva = inv.tvaExonere ? 0 : HT * (inv.tvaRate != null ? inv.tvaRate : 0.1925);
  const is = inv.isRate ? HT * inv.isRate : 0;
  return { HT: R2(HT), TVA: R2(tva), IS: R2(is), TVA_RET: inv.tvaWithheld ? R2(tva) : 0 };
}
function generateInvoiceEntry(req, invId) {
  const inv = mine(db.billingInvoices, req).find(x => x.id === invId); if (!inv) return null;
  if (inv.docType === "proforma") return null; // une proforma n'est jamais comptabilisée
  if (inv.acctEntryId) { const ex = mine(db.acctEntries, req).find(x => x.id === inv.acctEntryId); if (ex) return ex; }
  const contract = mine(db.billingContracts, req).find(c => c.id === inv.contractId) || {};
  const t = invTotalsQ(inv); if (!t.HT && !t.TVA) return null;
  const prodAcc = contract.defaultAccount || "701100", cc = contract.clientCode || "";
  const lines = [{ account: "411100", thirdParty: cc, label: "Facture " + inv.number, debit: R2(t.HT + t.TVA - t.IS - t.TVA_RET), credit: 0 }];
  if (t.IS) lines.push({ account: "447110", thirdParty: "", label: "IS retenue", debit: t.IS, credit: 0 });
  if (t.TVA_RET) lines.push({ account: "445800", thirdParty: "", label: "TVA retenue à la source par le client", debit: t.TVA_RET, credit: 0 });
  lines.push({ account: prodAcc, thirdParty: "", label: "Prestation " + inv.number, debit: 0, credit: t.HT });
  if (t.TVA) lines.push({ account: "443100", thirdParty: "", label: "TVA collectée", debit: 0, credit: t.TVA });
  const e = postEntry(req, { journalCode: "VTE", date: inv.date || new Date().toISOString().slice(0, 10), period: inv.period, label: "Facture " + inv.number + " - " + (inv.client || ""), lines, source: "facturation", sourceRef: inv.id });
  inv.acctEntryId = e.id; save(); audit(req.user, "POSTED", "AcctEntry", e.id, { from: "invoice", invoice: inv.number }); return e;
}
// ---- Table de correspondance rubrique -> compte (cahier de charge, Table 2). Amorçée par tenant, éditable par l'ADM.
function acctMapOf(req) {
  let list = mine(db.acctRubriqueMap, req);
  if (!list.length) {
    for (const r of ACCT_MAP_SEED) db.acctRubriqueMap.push(stamp({ id: id("armap"), code: r.code, account: r.account, label: r.label || "" }, req));
    save(); list = mine(db.acctRubriqueMap, req);
  }
  return list;
}
function _mapAcc(list, code, fallback) { const r = list.find(x => String(x.code) === String(code)); return (r && r.account) ? String(r.account) : fallback; }

// Passation paie -> comptabilité (in-app), uniquement après CLÔTURE de la paie du mois.
// ---- Passation paie -> compta : construction + contrôles (contrôle de passation) ----
function _buildPayrollPassation(req, run, allowSuspense) {
  const map = acctMapOf(req);
  const slips = mine(db.payslips, req).filter(s => s.runId === run.id);
  const remDue = _mapAcc(map, "_REM_DUE", "422000");
  const cnpsPat = _mapAcc(map, "_CNPS_PAT", "431400");
  const etatPat = _mapAcc(map, "_ETAT_PAT", "447100");
  const attente = _mapAcc(map, "_ATTENTE", "471000");
  const isMapped = (code) => map.some(x => String(x.code) === String(code) && x.account);
  // Rubriques renumérotées par la société : un ancien code (bulletin clôturé avant le changement) ou
  // une clé interne est ramené au code affiché actuel, celui du plan de correspondance.
  const _rubs = mine(db.payRubriques, req);
  const curCode = (c) => { c = String(c); if (_rubs.some(r => String(r.code) === c)) return c;
    const r = _rubs.find(r => String(r.baseCode || r.code) === c || (r.previousCodes || []).map(String).includes(c)); return r ? String(r.code) : c; };
  const keyOf = (c) => { const r = _rubs.find(r => String(r.code) === String(c)); return r ? String(r.baseCode || r.code) : String(c); };
  const D = {}, C = {}; const addD = (a, v) => { v = R2(v); if (v) D[a] = R2((D[a]||0)+v); }; const addC = (a, v) => { v = R2(v); if (v) C[a] = R2((C[a]||0)+v); };
  const unmapped = {}; let suspense = 0; const reg = { brut:0, chargesPat:0, net:0, retSal:0, autres:0 };
  const flag = (code, amt) => { unmapped[code] = R2((unmapped[code]||0) + amt); if (allowSuspense) suspense = R2(suspense + amt); };
  for (const s of slips) {
    const t = (s.result && s.result.totals) || {}; const lines = (s.result && s.result.lines) || [];
    reg.brut += R2(t.brutTotal); reg.chargesPat += R2(t.chargesPatronales); reg.net += R2(t.netAPayer);
    reg.retSal += R2((t.cnpsSalarie||0)+(t.totalImpots||0)); reg.autres += R2(t.autresRetenues);
    for (const l of lines) {
      const code = l.code ? curCode(l.code) : "";
      if (l.kind === "GAIN" || l.kind === "AVANTAGE") { const m = isMapped(code); if (!m) flag(code, l.gain); addD(m ? _mapAcc(map, code, "661000") : (allowSuspense ? attente : "661000"), l.gain); continue; }
      if (l.kind === "RETENUE") { const m = isMapped(code); if (!m) flag(code, l.retenue); addC(m ? _mapAcc(map, code, "421000") : (allowSuspense ? attente : "421000"), l.retenue); continue; }
      if (R2(l.retenue)) { const m = isMapped(code); if (!m) flag(code, l.retenue); addC(m ? _mapAcc(map, code, "447100") : (allowSuspense ? attente : "447100"), l.retenue); }
      if (R2(l.employer)) {
        const own = _mapAcc(map, code, ""); const ownIsDebt = /^(43|44)/.test(own); let chargeAcc, debtAcc;
        if (ownIsDebt) { const PAT_OF = { "5000":"5200","5050":"5060" }; const _pk = PAT_OF[String(l.key || keyOf(code))]; chargeAcc = _mapAcc(map, _pk ? curCode(_pk) : String(Number(code)+200), ""); if (!chargeAcc || /^(43|44)/.test(chargeAcc)) chargeAcc = own.startsWith("43") ? "664100" : "641100"; debtAcc = own; }
        else { chargeAcc = own || "664100"; debtAcc = /^664/.test(chargeAcc) ? cnpsPat : etatPat; }
        addD(chargeAcc, l.employer); addC(debtAcc, l.employer);
      }
    }
    addC(remDue, t.netAPayer);
  }
  const labelFor = (a) => (map.find(x => String(x.account) === String(a)) || {}).label || "";
  const accs = new Set([...Object.keys(D), ...Object.keys(C)]);
  const lines = [...accs].sort().map(a => { const d = D[a]||0, c = C[a]||0, net = d - c;
    return net >= 0 ? { account:a, label: labelFor(a)||("Charge "+a), debit: net, credit: 0 } : { account:a, label: labelFor(a)||("Dette/du "+a), debit:0, credit:-net }; }).filter(l => l.debit || l.credit);
  const active = new Set(mine(db.acctAccounts, req).filter(a => a.active !== false).map(a => String(a.number)));
  const missingAccounts = [...accs].filter(a => !active.has(String(a)));
  const sumP = (dict, prefs) => Object.entries(dict).filter(([a]) => prefs.some(p => String(a).startsWith(p))).reduce((s,[,v]) => s+v, 0);
  const totalD = lines.reduce((s,l) => s+l.debit, 0), totalC = lines.reduce((s,l) => s+l.credit, 0);
  const comptaChargesPat = sumP(D, ["664","641"]);
  const rc = (label, paie, compta) => ({ label, paie: R2(paie), compta: R2(compta), ecart: R2(paie)-R2(compta), ok: R2(paie) === R2(compta) });
  const reconciliation = [
    rc("Salaire brut", reg.brut, sumP(D, ["661","663"])),
    rc("Charges patronales", reg.chargesPat, comptaChargesPat),
    rc("Rémunération due (net à payer)", reg.net, C[remDue] || 0),
    rc("Retenues & cotisations salariales", reg.retSal, sumP(C, ["43","44"]) - comptaChargesPat),
  ];
  const signed = {}; lines.forEach(l => signed[l.account] = R2((l.debit || 0) - (l.credit || 0)));
  const emps = {}; for (const s of slips) { const t = (s.result && s.result.totals) || {}; emps[s.employeeId] = { net: R2(t.netAPayer), brut: R2(t.brutTotal), name: s.employeeName || "", matricule: s.matricule || "" }; }
  return { lines, unmapped: Object.entries(unmapped).map(([code, amount]) => ({ code, amount: R2(amount) })), suspense: R2(suspense),
    missingAccounts, totalDebit: R2(totalD), totalCredit: R2(totalC), balanced: R2(totalD) === R2(totalC), reconciliation, attente, signed, emps };
}
// Rapport de contrôle de passation (sans comptabiliser)
function payrollPassationCheck(req, runId) {
  const run = mine(db.payRuns, req).find(r => r.id === runId); if (!run) return null;
  const slips = mine(db.payslips, req).filter(s => s.runId === runId);
  const b = _buildPayrollPassation(req, run, false);
  // Contrôle des déclarations sociales & fiscales (à rapprocher CNPS / DIPE, échéance le 15 du mois suivant).
  const dec = { cnpsSalarie:0, cnpsPatronal:0, irpp:0, cac:0, cfc:0, rav:0, tdl:0, fne:0 };
  for (const s of slips) { const t = (s.result && s.result.totals) || {};
    dec.cnpsSalarie += R2(t.cnpsSalarie); dec.cnpsPatronal += R2(t.cnpsPatronal);
    dec.irpp += R2(t.irpp); dec.cac += R2(t.cac); dec.cfc += R2((t.cfcSalarie||0)+(t.cfcPatronal||0));
    dec.rav += R2(t.rav); dec.tdl += R2(t.tdl); dec.fne += R2(t.fnePatronal); }
  const declarations = {
    cnps: { salarie: R2(dec.cnpsSalarie), patronal: R2(dec.cnpsPatronal), total: R2(dec.cnpsSalarie + dec.cnpsPatronal) },
    dipe: [
      { label: "IRPP", montant: R2(dec.irpp) }, { label: "CAC (10% IRPP)", montant: R2(dec.cac) },
      { label: "Crédit foncier (CFC)", montant: R2(dec.cfc) }, { label: "Redevance audiovisuelle (RAV)", montant: R2(dec.rav) },
      { label: "Taxe communale (TDL)", montant: R2(dec.tdl) }, { label: "FNE", montant: R2(dec.fne) },
    ],
    dipeTotal: R2(dec.irpp + dec.cac + dec.cfc + dec.rav + dec.tdl + dec.fne),
  };
  const hasProvisional = !!(run.provisional && run.provisional.acctEntryId);
  const checks = { clotured: run.status === "CLOSED", hasPayslips: slips.length > 0, alreadyPosted: !!run.acctEntryId, finalized: !!run.finalized, hasProvisional, balanced: b.balanced, unmapped: b.unmapped, missingAccounts: b.missingAccounts };
  // Écart provisoire -> définitif (Option A : régularisation du delta)
  let provisional = null, ecart = null;
  if (hasProvisional) {
    provisional = { at: run.provisional.at, by: run.provisional.by, effectif: run.provisional.effectif, totalDebit: run.provisional.totalDebit };
    const def = b.signed || {}, prov = run.provisional.signed || {};
    const labelFor = (a) => (acctMapOf(req).find(x => String(x.account) === String(a)) || {}).label || "";
    const accs = new Set([...Object.keys(def), ...Object.keys(prov)]);
    const ecartLines = [...accs].sort().map(a => ({ account: a, label: labelFor(a), ecart: R2((def[a] || 0) - (prov[a] || 0)) })).filter(x => x.ecart);
    const ecartTotal = R2(ecartLines.reduce((s, x) => s + Math.abs(x.ecart), 0) / 2);
    const cur = b.emps || {}, pe = run.provisional.emps || {}; const added = [], changed = [], removed = [];
    for (const idk in cur) { if (!pe[idk]) added.push(cur[idk]); else if (R2(cur[idk].net) !== R2(pe[idk].net)) changed.push({ ...cur[idk], deltaNet: R2(cur[idk].net - pe[idk].net) }); }
    for (const idk in pe) { if (!cur[idk]) removed.push(pe[idk]); }
    ecart = { lines: ecartLines, total: ecartTotal, added, changed, removed, finalized: !!run.finalized, isZero: ecartLines.length === 0 };
  }
  const blocking = !checks.clotured || !checks.hasPayslips || checks.unmapped.length > 0 || !checks.balanced;
  const blockingProvisional = !checks.hasPayslips || checks.unmapped.length > 0 || !checks.balanced;
  return { runId, period: run.period, status: run.status, checks, reconciliation: b.reconciliation, reconOk: b.reconciliation.every(r => r.ok),
    totalDebit: b.totalDebit, totalCredit: b.totalCredit, lines: b.lines, suspenseAccount: b.attente, declarations, provisional, ecart,
    blocking, canPost: !blocking && !checks.alreadyPosted,
    canPostProvisional: !blockingProvisional && !hasProvisional && run.status !== "CLOSED" };
}
// Passation PROVISOIRE (avant clôture) — pour payer CNPS/IRPP dans les délais (le 15). Prend un instantané des bulletins inclus.
function generateProvisionalPayrollEntry(req, runId, opts) {
  opts = opts || {};
  const run = mine(db.payRuns, req).find(r => r.id === runId); if (!run) return null;
  if (run.status === "CLOSED") { const e = new Error("Paie déjà clôturée : utilisez la passation définitive."); e.status = 409; throw e; }
  if (run.provisional && run.provisional.acctEntryId) { const ex = mine(db.acctEntries, req).find(x => x.id === run.provisional.acctEntryId); if (ex) return ex; }
  const b = _buildPayrollPassation(req, run, !!opts.allowSuspense);
  if (b.unmapped.length && !opts.allowSuspense) { const e = new Error("Rubriques sans compte comptable : " + b.unmapped.map(u => u.code).join(", ") + "."); e.status = 422; e.report = payrollPassationCheck(req, runId); throw e; }
  if (!b.lines.length) return null;
  if (!b.balanced) { const e = new Error("Écriture déséquilibrée."); e.status = 422; throw e; }
  const tid = req.user.tenantId || "t1"; for (const l of b.lines) _ensureAccount(req, tid, l.account, l.label);
  const e = postEntry(req, { journalCode: "PAIE", date: (run.period || "") + "-15", period: run.period, label: "Passation paie PROVISOIRE " + run.period, lines: b.lines, source: "paie-provisoire", sourceRef: run.id, provisoire: true });
  run.provisional = { acctEntryId: e.id, at: new Date().toISOString(), by: (req.user.fullName || req.user.email || ""), effectif: Object.keys(b.emps).length, signed: b.signed, emps: b.emps, totalDebit: b.totalDebit, totalCredit: b.totalCredit };
  save(); audit(req.user, "POSTED", "AcctEntry", e.id, { from: "payroll-provisoire", period: run.period, lines: b.lines.length }); return e;
}
// Comptabilisation DÉFINITIVE (après clôture). Si une passation provisoire existe : ne poste QUE l'écart (régularisation, Option A).
function generatePayrollEntry(req, runId, opts) {
  opts = opts || {};
  const run = mine(db.payRuns, req).find(r => r.id === runId); if (!run) return null;
  if (run.status !== "CLOSED") { const e = new Error("Transfert impossible : la paie du mois doit d'abord être CLÔTURÉE."); e.status = 409; throw e; }
  if (run.finalized && run.acctEntryId) { const ex = mine(db.acctEntries, req).find(x => x.id === run.acctEntryId); if (ex) return ex; }
  const b = _buildPayrollPassation(req, run, !!opts.allowSuspense);
  if (b.unmapped.length && !opts.allowSuspense) { const e = new Error("Rubriques sans compte comptable : " + b.unmapped.map(u => u.code).join(", ") + ". Corrigez la table Rubriques -> Comptes, ou routez en compte d'attente."); e.status = 422; e.report = payrollPassationCheck(req, runId); throw e; }
  if (!b.lines.length) return null;
  if (!b.balanced) { const e = new Error("Écriture déséquilibrée (Débit " + b.totalDebit + " != Crédit " + b.totalCredit + ")."); e.status = 422; throw e; }
  const tid = req.user.tenantId || "t1"; for (const l of b.lines) _ensureAccount(req, tid, l.account, l.label);
  const labelFor = (a) => (acctMapOf(req).find(x => String(x.account) === String(a)) || {}).label || "";
  if (run.provisional && run.provisional.acctEntryId) {
    // La définitive = provisoire + régularisation (delta uniquement).
    const prov = run.provisional.signed || {}, def = b.signed || {};
    const accs = new Set([...Object.keys(prov), ...Object.keys(def)]);
    const regLines = [...accs].sort().map(a => { const d = R2((def[a] || 0) - (prov[a] || 0)); if (!d) return null;
      return d > 0 ? { account: a, label: labelFor(a) || ("Charge " + a), debit: d, credit: 0 } : { account: a, label: labelFor(a) || ("Dette " + a), debit: 0, credit: -d }; }).filter(Boolean);
    run.acctEntryId = run.provisional.acctEntryId; run.finalized = true;
    if (!regLines.length) { run.regulEntryId = null; save(); audit(req.user, "FINALIZED", "PayRun", run.id, { ecart: 0 }); return mine(db.acctEntries, req).find(x => x.id === run.provisional.acctEntryId); }
    for (const l of regLines) _ensureAccount(req, tid, l.account, l.label);
    const e = postEntry(req, { journalCode: "PAIE", date: (run.period || "") + "-28", period: run.period, label: "Régularisation paie " + run.period, lines: regLines, source: "paie-regul", sourceRef: run.id, regularisation: true });
    run.regulEntryId = e.id; save(); audit(req.user, "POSTED", "AcctEntry", e.id, { from: "payroll-regul", period: run.period, lines: regLines.length }); return e;
  }
  const e = postEntry(req, { journalCode: "PAIE", date: (run.period || "") + "-28", period: run.period, label: "Passation paie " + run.period, lines: b.lines, source: "paie", sourceRef: run.id });
  run.acctEntryId = e.id; run.finalized = true; save(); audit(req.user, "POSTED", "AcctEntry", e.id, { from: "payroll", period: run.period, lines: b.lines.length, suspense: b.suspense }); return e;
}
/* ---- Table rubrique -> compte (ADM uniquement) ---- */
router.get("/rubrique-map", allow("RC", "ADM", "CD"), (req, res) => res.json(acctMapOf(req).slice().sort((a, b) => String(a.code).localeCompare(String(b.code), undefined, { numeric: true }))));
router.post("/rubrique-map", allow("RC", "ADM", "CD"), (req, res) => {
  const b = req.body || {}; const code = String(b.code || "").trim(); if (!code) return res.status(400).json({ error: "Code rubrique requis" });
  if (acctMapOf(req).some(x => String(x.code) === code)) return res.status(409).json({ error: `Le code ${code} existe déjà dans la table.` });
  const r = stamp({ id: id("armap"), code, account: String(b.account || "").trim(), label: b.label || "" }, req);
  db.acctRubriqueMap.push(r); save(); audit(req.user, "CREATED", "AcctRubriqueMap", r.id, { code, account: r.account }); res.status(201).json(r);
});
router.put("/rubrique-map/:id", allow("RC", "ADM", "CD"), (req, res) => {
  const r = mine(db.acctRubriqueMap, req).find(x => x.id === req.params.id); if (!r) return res.status(404).json({ error: "Introuvable" });
  const b = req.body || {};
  if (b.code !== undefined) { const nc = String(b.code).trim(); if (nc !== String(r.code) && acctMapOf(req).some(x => x.id !== r.id && String(x.code) === nc)) return res.status(409).json({ error: `Le code ${nc} existe déjà.` }); r.code = nc; }
  if (b.account !== undefined) r.account = String(b.account).trim();
  if (b.label !== undefined) r.label = b.label;
  save(); audit(req.user, "UPDATED", "AcctRubriqueMap", r.id, {}); res.json(r);
});
router.delete("/rubrique-map/:id", allow("RC", "ADM", "CD"), (req, res) => {
  const r = mine(db.acctRubriqueMap, req).find(x => x.id === req.params.id); if (!r) return res.status(404).json({ error: "Introuvable" });
  db.acctRubriqueMap.splice(db.acctRubriqueMap.indexOf(r), 1); save(); audit(req.user, "DELETED", "AcctRubriqueMap", r.id, { code: r.code }); res.json({ ok: true });
});
router.post("/rubrique-map/:id/duplicate", allow("RC", "ADM", "CD"), (req, res) => {
  const r = mine(db.acctRubriqueMap, req).find(x => x.id === req.params.id); if (!r) return res.status(404).json({ error: "Introuvable" });
  let nc = String(r.code) + "_copie", i = 2; while (acctMapOf(req).some(x => String(x.code) === nc)) { nc = String(r.code) + "_copie" + i; i++; }
  const c = stamp({ id: id("armap"), code: nc, account: r.account, label: r.label }, req); db.acctRubriqueMap.push(c); save(); res.status(201).json(c);
});

router.post("/generate/invoice/:id", allow("RC", "ADM", "CD"), (req, res) => { const e = generateInvoiceEntry(req, req.params.id); if (!e) return res.status(400).json({ error: "Facture introuvable ou sans montant" }); res.json(withTotals(e)); });
// Transfert paie -> compta : ADM, CD et GPF, après clôture de la paie du mois.
router.post("/generate/payroll/:runId", allow("RC", "ADM", "CD", "GPF"), (req, res) => {
  try { const e = generatePayrollEntry(req, req.params.runId); if (!e) return res.status(400).json({ error: "Paie introuvable ou vide" }); res.json(withTotals(e)); }
  catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});


/* ==================== C3 - ÉTATS (grand-livre, journal, balance âgée) ==================== */
function _accLabel(req) { const m = {}; for (const a of mine(db.acctAccounts, req)) m[a.number] = a.label; return m; }
router.get("/ledger", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1");
  const acc = req.query.account; if (!acc) return res.status(400).json({ error: "Compte requis" });
  const onlyVal = req.query.all !== "1"; const labels = _accLabel(req);
  const _from = req.query.from || "", _to = req.query.to || "";
  const jFrom = String(req.query.journalFrom || "").trim().toUpperCase(), jTo = String(req.query.journalTo || "").trim().toUpperCase();
  const rows = []; let opening = 0;
  for (const e of mine(db.acctEntries, req)) { if (onlyVal && e.status === "draft") continue; if (req.query.period && (e.period || "") !== req.query.period) continue;
    const jc = String(e.journalCode || "").toUpperCase();
    if (jFrom && jc < jFrom) continue; if (jTo && jc > jTo) continue;
    for (const l of (e.lines || [])) { if (l.account !== acc) continue;
      const d = e.date || "";
      if (_from && d < _from) { opening += R2(l.debit) - R2(l.credit); continue; }
      if (_to && d > _to) continue;
      rows.push({ date: e.date, journal: e.journalCode, piece: e.pieceNo, thirdParty: l.thirdParty || "", label: l.label || e.label || "", debit: R2(l.debit), credit: R2(l.credit) }); } }
  rows.sort((a, b) => (a.date || "").localeCompare(b.date || ""));
  opening = R2(opening);
  let solde = opening, td = 0, tc = 0; for (const r of rows) { solde += r.debit - r.credit; r.solde = solde; td += r.debit; tc += r.credit; }
  res.json({ account: acc, label: labels[acc] || "", rows, opening, from: _from, to: _to, totalDebit: td, totalCredit: tc, solde });
});
router.get("/journal-report", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1");
  const onlyVal = req.query.all !== "1"; const rows = [];
  const _from = req.query.from || "", _to = req.query.to || "";
  const cFrom = String(req.query.compteFrom || "").trim(), cTo = String(req.query.compteTo || "").trim();
  const jFrom = String(req.query.journalFrom || "").trim().toUpperCase(), jTo = String(req.query.journalTo || "").trim().toUpperCase();
  for (const e of mine(db.acctEntries, req)) { if (onlyVal && e.status === "draft") continue;
    if (req.query.journal && e.journalCode !== req.query.journal) continue; if (req.query.period && (e.period || "") !== req.query.period) continue;
    const jc = String(e.journalCode || "").toUpperCase();
    if (jFrom && jc < jFrom) continue; if (jTo && jc > jTo) continue;
    if (_from && (e.date || "") < _from) continue; if (_to && (e.date || "") > _to) continue;
    for (const l of (e.lines || [])) { const an = String(l.account || "");
      if (cFrom && an < cFrom) continue; if (cTo && an > cTo + "￿") continue;
      rows.push({ date: e.date, journal: e.journalCode, piece: e.pieceNo, account: l.account, thirdParty: l.thirdParty || "", label: l.label || e.label || "", debit: R2(l.debit), credit: R2(l.credit) }); } }
  rows.sort((a, b) => (a.journal + a.piece).localeCompare(b.journal + b.piece));
  const td = rows.reduce((s, r) => s + r.debit, 0), tc = rows.reduce((s, r) => s + r.credit, 0);
  res.json({ rows, totalDebit: td, totalCredit: tc });
});
router.get("/aged", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1");
  const prefix = req.query.kind === "fournisseur" ? "401" : "411";
  const now = new Date(); const by = {};
  for (const e of mine(db.acctEntries, req)) { if (e.status === "draft") continue;
    for (const l of (e.lines || [])) { if (!String(l.account).startsWith(prefix)) continue;
      const key = (l.thirdParty || l.account); const g = (by[key] = by[key] || { tp: key, b0: 0, b30: 0, b60: 0, b90: 0, total: 0 });
      const mv = R2(l.debit) - R2(l.credit); g.total += mv;
      const due = l.dueDate ? new Date(l.dueDate) : (e.date ? new Date(e.date) : now);
      const days = Math.floor((now - due) / 86400000);
      if (days <= 30) g.b0 += mv; else if (days <= 60) g.b30 += mv; else if (days <= 90) g.b60 += mv; else g.b90 += mv; } }
  const rows = Object.values(by).filter(r => Math.abs(r.total) > 0).sort((a, b) => String(a.tp).localeCompare(String(b.tp)));
  const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
  res.json({ rows, totals: { b0: sum("b0"), b30: sum("b30"), b60: sum("b60"), b90: sum("b90"), total: sum("total") } });
});


/* ==================== C4 - TVA & états légaux (OHADA) ==================== */
function aggByAccount(req, period) {
  const agg = {};
  for (const e of mine(db.acctEntries, req)) { if (e.status === "draft") continue; if (period && (e.period || "") !== period) continue;
    for (const l of (e.lines || [])) { const a = (agg[l.account] = agg[l.account] || { debit: 0, credit: 0 }); a.debit += R2(l.debit); a.credit += R2(l.credit); } }
  return agg;
}
router.get("/vat", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1"); const agg = aggByAccount(req, req.query.period);
  let collectee = 0, deductible = 0;
  for (const [acc, v] of Object.entries(agg)) { if (acc.startsWith("443")) collectee += (v.credit - v.debit); if (acc.startsWith("445")) deductible += (v.debit - v.credit); }
  collectee = R2(collectee); deductible = R2(deductible); const net = collectee - deductible;
  res.json({ period: req.query.period || "toutes", collectee, deductible, aPayer: net > 0 ? net : 0, credit: net < 0 ? -net : 0 });
});
router.get("/income-statement", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1"); const agg = aggByAccount(req, req.query.period); const labels = _accLabel(req);
  const charges = [], produits = []; let tc = 0, tp = 0;
  for (const [acc, v] of Object.entries(agg)) {
    if (acc[0] === "6") { const m = v.debit - v.credit; if (m) { charges.push({ account: acc, label: labels[acc] || "", amount: R2(m) }); tc += m; } }
    if (acc[0] === "7") { const m = v.credit - v.debit; if (m) { produits.push({ account: acc, label: labels[acc] || "", amount: R2(m) }); tp += m; } }
  }
  charges.sort((a, b) => a.account.localeCompare(b.account)); produits.sort((a, b) => a.account.localeCompare(b.account));
  res.json({ period: req.query.period || "toutes", produits, charges, totalProduits: R2(tp), totalCharges: R2(tc), resultat: R2(tp - tc) });
});
router.get("/balance-sheet", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1"); const agg = aggByAccount(req, req.query.period);
  let immobA = 0, circA = 0, tresoA = 0, capP = 0, dettesP = 0, tresoP = 0, prod = 0, charge = 0;
  for (const [acc, v] of Object.entries(agg)) { const solde = v.debit - v.credit; const cl = acc[0];
    if (cl === "7") prod += -solde; else if (cl === "6") charge += solde;
    else if (cl === "2") immobA += solde;
    else if (cl === "3") circA += solde;
    else if (cl === "4") { if (solde >= 0) circA += solde; else dettesP += -solde; }
    else if (cl === "5") { if (solde >= 0) tresoA += solde; else tresoP += -solde; }
    else if (cl === "1") { if (solde <= 0) capP += -solde; else dettesP += solde; }
  }
  const resultat = R2(prod - charge); capP += resultat;
  const actif = R2(immobA) + R2(circA) + R2(tresoA);
  const passif = R2(capP) + R2(dettesP) + R2(tresoP);
  res.json({ period: req.query.period || "toutes",
    actif: { immobilise: R2(immobA), circulant: R2(circA), tresorerie: R2(tresoA), total: actif },
    passif: { capitauxPropres: R2(capP), dettes: R2(dettesP), tresorerie: R2(tresoP), total: passif },
    resultat, equilibre: actif === passif });
});


/* ==================== C5 - Clôture & fiscal (lettrage, clôture, FEC) ==================== */
router.post("/entries/:id/lock", allow("RC", "ADM"), (req, res) => {
  const e = mine(db.acctEntries, req).find(x => x.id === req.params.id); if (!e) return res.status(404).json({ error: "Introuvable" });
  if (e.status !== "validated") return res.status(400).json({ error: "Validez d'abord l'écriture" });
  e.status = "locked"; save(); res.json(withTotals(e));
});
/* ---- Clôture partielle / périodique / totale des journaux (façon Sage) + verrou de période ---- */
function _periodLock(req) { const tid = req.user.tenantId || "t1"; const r = (db.acctPeriodLocks || []).find(x => (x.tenantId || "t1") === tid); return r ? (r.period || "") : ""; }
function _setPeriodLock(req, period) { const tid = req.user.tenantId || "t1"; db.acctPeriodLocks = db.acctPeriodLocks || []; let r = db.acctPeriodLocks.find(x => (x.tenantId || "t1") === tid); if (!r) { r = { tenantId: tid, period: "" }; db.acctPeriodLocks.push(r); } if (!r.period || String(period) > r.period) r.period = String(period); }
router.get("/period-lock", allow("RC", "ADM", "CD", "RJ"), (req, res) => { seedAccounting(req.user.tenantId || "t1"); res.json({ period: _periodLock(req) }); });
router.post("/close-journals", allow("RC", "ADM"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1");
  const b = req.body || {}; const mode = b.mode || "periode"; const period = b.period || ""; const journals = Array.isArray(b.journals) ? b.journals : [];
  if (mode === "periode" && !period) return res.status(400).json({ error: "Période (mois) obligatoire." });
  if (mode === "partielle" && !journals.length) return res.status(400).json({ error: "Sélectionnez au moins un journal." });
  // Contrôle : pas d'écriture en brouillon dans le périmètre (SYSCOHADA : ne clôturer que des écritures validées)
  const drafts = mine(db.acctEntries, req).filter(e => {
    if (e.status !== "draft") return false;
    if (mode === "partielle") { if (journals.length && !journals.includes(e.journalCode)) return false; if (period && (e.period || "") > period) return false; }
    else if (mode === "periode") { if (period && (e.period || "") > period) return false; }
    return true;
  });
  if (drafts.length && !b.force) return res.status(422).json({ error: drafts.length + " écriture(s) en brouillon dans le périmètre. Validez-les d'abord (ou forcez).", drafts: drafts.length });
  let n = 0;
  for (const e of mine(db.acctEntries, req)) {
    if (e.status !== "validated") continue;
    if (mode === "partielle") { if (journals.length && !journals.includes(e.journalCode)) continue; if (period && (e.period || "") > period) continue; }
    else if (mode === "periode") { if (period && (e.period || "") > period) continue; }
    e.status = "locked"; n++;
  }
  if (mode === "periode" && period) _setPeriodLock(req, period);
  if (mode === "totale") { const ps = mine(db.acctEntries, req).map(e => e.period || "").filter(Boolean).sort(); if (ps.length) _setPeriodLock(req, ps[ps.length - 1]); }
  save(); audit(req.user, "CLOSED", "AcctJournal", mode, { period, journals, locked: n });
  res.json({ ok: true, mode, period, journals, locked: n, periodLock: _periodLock(req) });
});

router.post("/journals/:code/close", allow("RC", "ADM"), (req, res) => {
  const period = (req.body || {}).period; let n = 0;
  for (const e of mine(db.acctEntries, req)) { if (e.journalCode !== req.params.code) continue; if (period && (e.period || "") !== period) continue; if (e.status === "validated") { e.status = "locked"; n++; } }
  save(); audit(req.user, "CLOSED", "AcctJournal", req.params.code, { period, locked: n }); res.json({ ok: true, locked: n });
});
router.post("/lettrage", allow("RC", "ADM", "CD"), (req, res) => {
  const b = req.body || {}; const acc = b.account; const refs = Array.isArray(b.lines) ? b.lines : [];
  if (!acc || refs.length < 2) return res.status(400).json({ error: "Compte + au moins 2 lignes" });
  let sum = 0; const targets = [];
  for (const r of refs) { const e = mine(db.acctEntries, req).find(x => x.id === r.entryId); if (!e) continue; const l = (e.lines || []).find(x => x.id === r.lineId && x.account === acc); if (l) { targets.push(l); sum += R2(l.debit) - R2(l.credit); } }
  if (R2(sum) !== 0) return res.status(400).json({ error: "Lignes non soldées (somme ≠ 0)" });
  const used = new Set(); for (const e of mine(db.acctEntries, req)) for (const l of (e.lines || [])) if (l.account === acc && l.lettre) used.add(l.lettre);
  let code = "A"; while (used.has(code)) code = String.fromCharCode(code.charCodeAt(0) + 1);
  targets.forEach(l => l.lettre = code); save(); res.json({ ok: true, lettre: code });
});
function closeExercise(req, exId) {
  const ex = mine(db.acctExercises, req).find(e => e.id === exId); if (!ex) return { error: "Exercice introuvable" };
  if (ex.status === "closed") return { error: "Exercice déjà clôturé" };
  // Règle Sage/OHADA : clôture dans l'ordre chronologique. Un exercice antérieur
  // encore ouvert doit être clôturé d'abord (les à-nouveaux se reportent de proche en proche).
  const earlierOpen = mine(db.acctExercises, req).filter(e => e.year < ex.year && e.status !== "closed").sort((a, b) => a.year - b.year);
  if (earlierOpen.length) return { error: "Clôturez d'abord l'exercice " + earlierOpen[0].year + " : la clôture se fait dans l'ordre chronologique.", blocking: true };
  const _chk = exerciseCloseCheck(req, exId);
  if (_chk && _chk.blocking) return { error: (_chk.checks.drafts > 0 ? ("Écritures en brouillon à valider : " + _chk.checks.drafts + ". ") : "") + (!_chk.checks.balanced ? "Balance déséquilibrée (Débit ≠ Crédit)." : ""), blocking: true };
  const yy = String(ex.year);
  const entries = mine(db.acctEntries, req).filter(e => (e.period || "").slice(0, 4) === yy);
  entries.forEach(e => { if (e.status === "validated") e.status = "locked"; });
  const agg = {}; for (const e of entries) { if (e.status === "draft") continue; for (const l of (e.lines || [])) { const a = (agg[l.account] = agg[l.account] || { d: 0, c: 0 }); a.d += R2(l.debit); a.c += R2(l.credit); } }
  // Solde de gestion : classes 6 & 7 -> 130100 (résultat)
  const cloLines = [];
  for (const [acc, v] of Object.entries(agg)) { const solde = v.d - v.c; const cl = acc[0];
    if (cl === "6" && solde) cloLines.push({ account: acc, label: "Solde de clôture", debit: 0, credit: R2(solde) });
    if (cl === "7" && solde) cloLines.push({ account: acc, label: "Solde de clôture", debit: R2(-solde), credit: 0 }); }
  let resultat = 0;
  if (cloLines.length) { const d = cloLines.reduce((s, l) => s + l.debit, 0), c = cloLines.reduce((s, l) => s + l.credit, 0); const diff = c - d; resultat = R2(diff);
    cloLines.push(diff >= 0 ? { account: "130100", label: "Résultat de l'exercice", debit: R2(diff), credit: 0 } : { account: "130100", label: "Résultat de l'exercice", debit: 0, credit: R2(-diff) });
    postEntry(req, { journalCode: "CLO", date: yy + "-12-31", period: yy + "-12", label: "Clôture - soldes de gestion " + yy, lines: cloLines, source: "cloture", sourceRef: ex.id, status: "locked" }); }
  // Report à nouveau : classes 1-5 -> exercice suivant (journal AN)
  let next = mine(db.acctExercises, req).find(e => e.year === ex.year + 1);
  if (!next) { next = stamp({ id: id("acc"), year: ex.year + 1, start: (ex.year + 1) + "-01-01", end: (ex.year + 1) + "-12-31", status: "open", current: false, createdAt: new Date().toISOString() }, req); db.acctExercises.push(next); }
  const anLines = [];
  for (const [acc, v] of Object.entries(agg)) { const cl = acc[0]; if (cl === "6" || cl === "7") continue; const solde = v.d - v.c; if (!solde) continue; anLines.push(solde > 0 ? { account: acc, label: "À-nouveau", debit: R2(solde), credit: 0 } : { account: acc, label: "À-nouveau", debit: 0, credit: R2(-solde) }); }
  if (anLines.length) { const d = anLines.reduce((s, l) => s + l.debit, 0), c = anLines.reduce((s, l) => s + l.credit, 0); const diff = d - c;
    if (diff) anLines.push(diff > 0 ? { account: "130100", label: "Résultat reporté", debit: 0, credit: R2(diff) } : { account: "130100", label: "Résultat reporté", debit: R2(-diff), credit: 0 });
    postEntry(req, { journalCode: "AN", date: (ex.year + 1) + "-01-01", period: (ex.year + 1) + "-01", label: "À-nouveaux " + (ex.year + 1), lines: anLines, source: "cloture", sourceRef: ex.id, status: "validated" }); }
  ex.status = "closed"; ex.current = false; next.current = true; save();
  audit(req.user, "CLOSED_EXERCISE", "AcctExercise", ex.id, { year: ex.year, resultat }); return { ok: true, resultat, exercise: ex, next };
}
router.post("/exercises/:id/close", allow("RC", "ADM"), (req, res) => { const r = closeExercise(req, req.params.id); if (r.error) return res.status(400).json(r); res.json(r); });
function exerciseCloseCheck(req, exId) {
  const ex = mine(db.acctExercises, req).find(e => e.id === exId); if (!ex) return null;
  const yy = String(ex.year); const labels = _accLabel(req);
  const entries = mine(db.acctEntries, req).filter(e => ((e.period || "").slice(0, 4) === yy) || ((e.date || "").slice(0, 4) === yy));
  const drafts = entries.filter(e => e.status === "draft").length;
  let gd = 0, gc = 0, prod = 0, charge = 0; const bilan = {};
  for (const e of entries) { if (e.status === "draft") continue; for (const l of (e.lines || [])) { const dc = R2(l.debit), cc = R2(l.credit); gd += dc; gc += cc; const cl = String(l.account)[0]; const s = dc - cc;
    if (cl === "7") prod += -s; else if (cl === "6") charge += s; else if (cl >= "1" && cl <= "5") bilan[l.account] = (bilan[l.account] || 0) + s; } }
  const resultat = R2(prod - charge); const balanced = R2(gd) === R2(gc);
  const invNonCompta = mine(db.billingInvoices || [], req).filter(i => i.status === "validated" && !i.acctEntryId).length;
  const payNonCompta = mine(db.payRuns || [], req).filter(r => (r.status === "closed" || r.closed) && !r.acctEntryId).length;
  const matchedBank = new Set(mine(db.acctBankMatches, req).map(m => m.bankLineId));
  const bankUnpointed = mine(db.acctBankLines, req).filter(b => !matchedBank.has(b.id)).length;
  const anLines = []; let td = 0, tc = 0;
  for (const [acc, s] of Object.entries(bilan)) { const sv = R2(s); if (!sv) continue; anLines.push({ account: acc, label: labels[acc] || "", debit: sv > 0 ? sv : 0, credit: sv < 0 ? -sv : 0 }); if (sv > 0) td += sv; else tc += -sv; }
  const diff = R2(td - tc); if (diff) anLines.push({ account: "130100", label: "Résultat de l'exercice (report)", debit: diff < 0 ? -diff : 0, credit: diff > 0 ? diff : 0 });
  anLines.sort((a, b) => String(a.account).localeCompare(String(b.account)));
  const anTD = anLines.reduce((s, l) => s + l.debit, 0), anTC = anLines.reduce((s, l) => s + l.credit, 0);
  const checks = { noDraft: drafts === 0, drafts, balanced, gd: R2(gd), gc: R2(gc), invNonCompta, payNonCompta, bankUnpointed, entries: entries.length };
  const blocking = drafts > 0 || !balanced;
  return { exId, year: ex.year, status: ex.status, period: (ex.start || "") + " au " + (ex.end || ""), checks, resultat, produits: R2(prod), charges: R2(charge),
    anLines, anTotalDebit: R2(anTD), anTotalCredit: R2(anTC), blocking, warnings: (invNonCompta + payNonCompta + bankUnpointed) > 0, canClose: !blocking && ex.status !== "closed" };
}
router.get("/exercises/:id/close-check", allow("RC", "ADM", "CD", "RJ"), (req, res) => { const r = exerciseCloseCheck(req, req.params.id); if (!r) return res.status(404).json({ error: "Exercice introuvable" }); res.json(r); });

router.get("/exercises/:id/cloture-report.pdf", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  const c = exerciseCloseCheck(req, req.params.id); if (!c) return res.status(404).json({ error: "Exercice introuvable" });
  const ok = (b) => b ? "OK" : "À corriger";
  const rows = [];
  const sec = (t) => rows.push({ cells: [t, ""], bold: true, fill: "#e6efe9" });
  const kv = (k, v, b) => rows.push({ cells: [k, v], bold: !!b });
  sec("Contrôles préalables (SYSCOHADA)");
  kv("Aucune écriture en brouillon", ok(c.checks.noDraft) + (c.checks.drafts ? " (" + c.checks.drafts + ")" : ""));
  kv("Balance équilibrée (Débit = Crédit)", ok(c.checks.balanced) + "  (" + _pnf(c.checks.gd) + " / " + _pnf(c.checks.gc) + ")");
  kv("Factures validées non comptabilisées", c.checks.invNonCompta === 0 ? "Aucune" : String(c.checks.invNonCompta) + " (recommandé)");
  kv("Paies clôturées non comptabilisées", c.checks.payNonCompta === 0 ? "Aucune" : String(c.checks.payNonCompta) + " (recommandé)");
  kv("Lignes bancaires non pointées", c.checks.bankUnpointed === 0 ? "Aucune" : String(c.checks.bankUnpointed) + " (recommandé)");
  sec("Détermination du résultat");
  kv("Total produits (classe 7)", _pnf(c.produits));
  kv("Total charges (classe 6)", _pnf(c.charges));
  kv(c.resultat >= 0 ? "RÉSULTAT (bénéfice)" : "RÉSULTAT (perte)", _pnf(c.resultat), true);
  sec("À-nouveaux " + (c.year + 1) + " (report des soldes de bilan, classes 1 à 5)");
  kv("Nombre de comptes reportés", String(c.anLines.length));
  kv("Total à-nouveaux (Débit / Crédit)", _pnf(c.anTotalDebit) + " / " + _pnf(c.anTotalCredit), true);
  sec("Statut");
  kv("Exercice", String(c.year) + " - " + (c.status === "closed" ? "CLÔTURÉ" : "ouvert"));
  kv("Clôture autorisée", c.blocking ? "NON - contrôles bloquants" : "Oui");
  _acctReportPDF(req, res, { filename: "Rapport_cloture_" + c.year, title: "Rapport de clôture d'exercice", subtitle: "Exercice " + c.year + " - " + c.period,
    columns: [{ h: "Élément", w: 360 }, { h: "Valeur / Statut", w: 187, a: "r" }], rows });
});

router.get("/fec", allow("RC", "ADM", "CD"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1"); const labels = _accLabel(req); const jr = {}; for (const j of mine(db.acctJournals, req)) jr[j.code] = j.label;
  const yy = req.query.year || String(new Date().getFullYear()); const fd = d => String(d || "").replace(/-/g, "");
  const head = ["JournalCode", "JournalLib", "EcritureNum", "EcritureDate", "CompteNum", "CompteLib", "CompAuxNum", "CompAuxLib", "PieceRef", "PieceDate", "EcritureLib", "Debit", "Credit", "EcritureLet", "DateLet", "ValidDate", "Montantdevise", "Idevise"];
  const rows = [head];
  for (const e of mine(db.acctEntries, req)) { if (e.status === "draft") continue; if ((e.period || "").slice(0, 4) !== yy) continue;
    for (const l of (e.lines || [])) rows.push([e.journalCode, jr[e.journalCode] || "", e.pieceNo, fd(e.date), l.account, labels[l.account] || "", l.thirdParty || "", "", e.pieceNo, fd(e.date), String(l.label || e.label || "").replace(/[\t\r\n]/g, " "), String(R2(l.debit)), String(R2(l.credit)), l.lettre || "", "", fd(e.date), "0", ""]); }
  res.setHeader("Content-Type", "text/csv; charset=utf-8"); res.setHeader("Content-Disposition", `attachment; filename="FEC_${yy}.txt"`);
  res.send(rows.map(r => r.join("\t")).join("\r\n"));
});


/* ==================== C6 - Analytique & budget ==================== */
router.get("/analytic-balance", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1"); const by = {};
  for (const e of mine(db.acctEntries, req)) { if (e.status === "draft") continue; if (req.query.period && (e.period || "") !== req.query.period) continue;
    for (const l of (e.lines || [])) { const code = l.analytic || "(non ventilé)"; const g = (by[code] = by[code] || { code, debit: 0, credit: 0 }); g.debit += R2(l.debit); g.credit += R2(l.credit); } }
  const rows = Object.values(by).map(r => Object.assign(r, { solde: r.debit - r.credit })).sort((a, b) => a.code.localeCompare(b.code));
  res.json({ rows });
});
router.get("/budgets", allow("RC", "ADM", "CD", "RJ"), (req, res) => res.json(mine(db.acctBudgets, req)));
router.post("/budgets", allow("RC", "ADM", "CD"), (req, res) => {
  const b = req.body || {}; if (!b.account || !b.year) return res.status(400).json({ error: "Compte + année obligatoires" });
  let x = mine(db.acctBudgets, req).find(r => r.account === b.account && Number(r.year) === Number(b.year));
  if (x) { x.amount = R2(b.amount); } else { x = stamp({ id: id("abud"), account: b.account, year: Number(b.year), amount: R2(b.amount), createdAt: new Date().toISOString() }, req); db.acctBudgets.push(x); }
  save(); res.json(x);
});
// ---- Import budget via Excel + mapping des colonnes ----
function _wbAcct(base64) { const XLSX = require("xlsx"); return XLSX.read(Buffer.from(String(base64 || ""), "base64"), { type: "buffer" }); }
function _rowsAcct(base64) { const XLSX = require("xlsx"); const wb = _wbAcct(base64); const ws = wb.Sheets[wb.SheetNames[0]]; return XLSX.utils.sheet_to_json(ws, { header: 1, blankrows: false, defval: "" }); }
router.post("/budgets/import-parse", allow("RC", "ADM", "CD"), (req, res) => {
  try { const rows = _rowsAcct((req.body || {}).data); if (!rows.length) return res.status(400).json({ error: "Fichier vide." });
    res.json({ headers: (rows[0] || []).map(x => String(x)), sample: rows.slice(1, 6), total: Math.max(0, rows.length - 1) });
  } catch (e) { res.status(400).json({ error: "Fichier Excel illisible (" + e.message + ")" }); }
});
router.post("/budgets/import", allow("RC", "ADM", "CD"), (req, res) => {
  try {
    const b = req.body || {}, map = b.mapping || {}; const rows = _rowsAcct(b.data);
    const head = (rows[0] || []).map(x => String(x)); const col = (name) => head.indexOf(name);
    const cA = col(map.account), cM = col(map.amount), cY = map.year ? col(map.year) : -1;
    if (cA < 0 || cM < 0) return res.status(400).json({ error: "Colonnes « compte » et « montant » obligatoires." });
    const defYear = Number(b.defaultYear) || new Date().getFullYear();
    let created = 0, updated = 0, skipped = 0;
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i] || [];
      const acc = String(r[cA] == null ? "" : r[cA]).trim().replace(/\s+/g, "");
      const amt = Math.round(Number(String(r[cM] == null ? "" : r[cM]).replace(/[^0-9.,-]/g, "").replace(/\s/g, "").replace(",", ".")) || 0);
      const yr = cY >= 0 ? (Number(String(r[cY]).slice(0, 4)) || defYear) : defYear;
      if (!acc || !amt) { skipped++; continue; }
      let x = mine(db.acctBudgets, req).find(z => z.account === acc && Number(z.year) === yr);
      if (x) { x.amount = R2(amt); updated++; } else { db.acctBudgets.push(stamp({ id: id("abud"), account: acc, year: yr, amount: R2(amt), createdAt: new Date().toISOString() }, req)); created++; }
    }
    save(); audit(req.user, "IMPORTED", "AcctBudget", null, { created, updated, skipped });
    res.json({ ok: true, created, updated, skipped });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.get("/budget-actual", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1"); const yy = String(req.query.year || new Date().getFullYear());
  const labels = _accLabel(req); const actual = {};
  for (const e of mine(db.acctEntries, req)) { if (e.status === "draft") continue; if ((e.period || "").slice(0, 4) !== yy) continue;
    for (const l of (e.lines || [])) { const a = l.account; if (a[0] !== "6" && a[0] !== "7") continue; const s = (actual[a] = actual[a] || 0); actual[a] = s + (a[0] === "6" ? (R2(l.debit) - R2(l.credit)) : (R2(l.credit) - R2(l.debit))); } }
  const budgets = mine(db.acctBudgets, req).filter(b => Number(b.year) === Number(yy));
  const keys = new Set([...Object.keys(actual), ...budgets.map(b => b.account)]);
  const rows = [...keys].sort().map(acc => { const bud = R2((budgets.find(b => b.account === acc) || {}).amount || 0); const act = R2(actual[acc] || 0); return { account: acc, label: labels[acc] || "", budget: bud, actual: act, ecart: act - bud }; });
  res.json({ year: yy, rows });
});

/* ==================== Comptes tiers (soldes en direct) ==================== */
router.get("/third-parties-usage", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1");
  const defined = {}; for (const t of mine(db.acctThirdParties, req)) defined[t.code] = t;
  const agg = {};
  for (const e of mine(db.acctEntries, req)) {
    if (e.status === "draft") continue;
    for (const l of (e.lines || [])) {
      const tp = l.thirdParty; if (!tp) continue;
      const acc = String(l.account);
      const kind = acc.startsWith("401") ? "fournisseur" : acc.startsWith("411") ? "client" : acc.startsWith("42") ? "salarie" : "autre";
      const g = (agg[tp] = agg[tp] || { code: tp, kind, debit: 0, credit: 0, count: 0 });
      g.debit += R2(l.debit); g.credit += R2(l.credit); g.count++;
    }
  }
  const rows = Object.values(agg).map(g => { const d = defined[g.code] || {}; return Object.assign({ name: d.name || "", collectiveAccount: d.collectiveAccount || "", terms: d.terms || "", defined: !!defined[g.code], solde: g.debit - g.credit }, g); });
  for (const t of mine(db.acctThirdParties, req)) if (!agg[t.code]) rows.push({ code: t.code, name: t.name || "", kind: t.kind || "", collectiveAccount: t.collectiveAccount || "", terms: t.terms || "", defined: true, debit: 0, credit: 0, count: 0, solde: 0 });
  rows.sort((a, b) => String(a.code).localeCompare(String(b.code)));
  res.json(rows);
});

/* ==================== Relevé / grand-livre par tiers (États tiers) ==================== */
router.get("/tiers-ledger", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1");
  const tp = (req.query.tp || "").toString(); if (!tp) return res.status(400).json({ error: "Tiers requis" });
  const onlyVal = req.query.all !== "1"; const labels = _accLabel(req); const rows = [];
  for (const e of mine(db.acctEntries, req)) {
    if (onlyVal && e.status === "draft") continue;
    for (const l of (e.lines || [])) if ((l.thirdParty || "") === tp) rows.push({ date: e.date, journal: e.journalCode, piece: e.pieceNo, account: l.account, accLabel: labels[l.account] || "", label: l.label || e.label || "", dueDate: l.dueDate || "", debit: R2(l.debit), credit: R2(l.credit), lettre: l.lettre || "" });
  }
  rows.sort((a, b) => (a.date || "").localeCompare(b.date || ""));
  let solde = 0, td = 0, tc = 0; for (const r of rows) { solde += r.debit - r.credit; r.solde = solde; td += r.debit; tc += r.credit; }
  const t = mine(db.acctThirdParties, req).find(x => x.code === tp) || {};
  res.json({ tp, name: t.name || "", rows, totalDebit: td, totalCredit: tc, solde });
});

/* ==================== Recherche d'écritures (multi-critères) ==================== */
router.get("/entries-search", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1");
  const q = req.query || {};
  const onlyVal = q.all !== "1";
  const txt = (q.q || "").toString().trim().toLowerCase();
  const acc = (q.account || "").toString().trim();
  const tp = (q.thirdParty || "").toString().trim().toLowerCase();
  const jr = (q.journal || "").toString().trim();
  const df = (q.dateFrom || "").toString(); const dt = (q.dateTo || "").toString();
  const mn = (q.min !== undefined && q.min !== "") ? Number(q.min) : null;
  const mx = (q.max !== undefined && q.max !== "") ? Number(q.max) : null;
  const rows = [];
  for (const e of mine(db.acctEntries, req)) {
    if (onlyVal && e.status === "draft") continue;
    if (jr && e.journalCode !== jr) continue;
    if (df && (e.date || "") < df) continue;
    if (dt && (e.date || "") > dt) continue;
    for (const l of (e.lines || [])) {
      if (acc && !String(l.account).startsWith(acc)) continue;
      if (tp && !String(l.thirdParty || "").toLowerCase().includes(tp)) continue;
      const amt = Math.max(R2(l.debit), R2(l.credit));
      if (mn !== null && amt < mn) continue;
      if (mx !== null && amt > mx) continue;
      if (txt) { const hay = ((l.label || "") + " " + (e.label || "") + " " + (e.pieceNo || "") + " " + (l.thirdParty || "") + " " + (l.account || "")).toLowerCase(); if (!hay.includes(txt)) continue; }
      rows.push({ entryId: e.id, date: e.date, journal: e.journalCode, piece: e.pieceNo, status: e.status, account: String(l.account), thirdParty: l.thirdParty || "", label: l.label || e.label || "", debit: R2(l.debit), credit: R2(l.credit) });
    }
  }
  rows.sort((a, b) => (b.date || "").localeCompare(a.date || "") || (a.journal + a.piece).localeCompare(b.journal + b.piece));
  const cap = rows.slice(0, 1000);
  res.json({ rows: cap, count: rows.length, capped: rows.length > 1000, totalDebit: cap.reduce((s, r) => s + r.debit, 0), totalCredit: cap.reduce((s, r) => s + r.credit, 0) });
});

/* ==================== C5b - Rapprochement bancaire ==================== */
// Book-side movements on a bank/cash account (validated entries only)
function bankBookLines(req, account) {
  const rows = [];
  const matches = mine(db.acctBankMatches, req).filter(m => m.account === account);
  const pointedLine = new Set(matches.map(m => m.lineId));
  for (const e of mine(db.acctEntries, req)) {
    if (e.status === "draft") continue;
    for (const l of (e.lines || [])) if (String(l.account) === String(account))
      rows.push({ entryId: e.id, lineId: l.id, date: e.date, journal: e.journalCode, piece: e.pieceNo, label: l.label || e.label || "", thirdParty: l.thirdParty || "", net: R2(l.debit) - R2(l.credit), pointed: pointedLine.has(l.id) });
  }
  rows.sort((a, b) => (a.date || "").localeCompare(b.date || ""));
  return rows;
}
router.get("/bank/lines", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  const account = req.query.account; if (!account) return res.status(400).json({ error: "Compte requis" });
  const matched = new Set(mine(db.acctBankMatches, req).filter(m => m.account === account).map(m => m.bankLineId));
  const rows = mine(db.acctBankLines, req).filter(b => b.account === account)
    .map(b => Object.assign({}, b, { matched: matched.has(b.id) }))
    .sort((a, b) => (a.date || "").localeCompare(b.date || ""));
  res.json(rows);
});
router.get("/bank/book", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  const account = req.query.account; if (!account) return res.status(400).json({ error: "Compte requis" });
  res.json(bankBookLines(req, account));
});
router.post("/bank/import", allow("RC", "ADM", "CD"), (req, res) => {
  const b = req.body || {}; const account = b.account; if (!account) return res.status(400).json({ error: "Compte requis" });
  const statementId = id("bstm");
  const lines = (Array.isArray(b.lines) ? b.lines : []).filter(l => l && (l.date || l.label) && (R2(l.amount) !== 0 || l.amount === 0 && (l.label || "")));
  let n = 0;
  for (const l of lines) {
    if (R2(l.amount) === 0 && !l.label) continue;
    db.acctBankLines.push(stamp({ id: id("bln"), account, statementId, date: (l.date || "").slice(0, 10), label: String(l.label || "").slice(0, 200), ref: String(l.ref || "").slice(0, 60), amount: R2(l.amount), createdAt: new Date().toISOString() }, req));
    n++;
  }
  if (b.closingBalance !== undefined && b.closingBalance !== "") { const ex = mine(db.acctBankLines, req); /* store closing on nothing */ }
  save(); audit(req.user, "IMPORTED", "BankStatement", statementId, { account, count: n });
  res.status(201).json({ ok: true, count: n, statementId });
});
router.delete("/bank/lines/:id", allow("RC", "ADM", "CD"), (req, res) => {
  const x = mine(db.acctBankLines, req).find(b => b.id === req.params.id); if (!x) return res.status(404).json({ error: "Introuvable" });
  db.acctBankLines.splice(db.acctBankLines.indexOf(x), 1);
  for (const m of mine(db.acctBankMatches, req).filter(m => m.bankLineId === x.id)) db.acctBankMatches.splice(db.acctBankMatches.indexOf(m), 1);
  save(); res.json({ ok: true });
});
router.post("/bank/clear", allow("RC", "ADM", "CD"), (req, res) => {
  const account = req.query.account || (req.body || {}).account; if (!account) return res.status(400).json({ error: "Compte requis" });
  db.acctBankLines = db.acctBankLines.filter(b => !((b.tenantId || "t1") === (req.user.tenantId || "t1") && b.account === account));
  db.acctBankMatches = db.acctBankMatches.filter(m => !((m.tenantId || "t1") === (req.user.tenantId || "t1") && m.account === account));
  save(); res.json({ ok: true });
});
router.post("/bank/match", allow("RC", "ADM", "CD"), (req, res) => {
  const b = req.body || {}; if (!b.account || !b.bankLineId || !b.lineId) return res.status(400).json({ error: "account, bankLineId, lineId requis" });
  if (mine(db.acctBankMatches, req).some(m => m.bankLineId === b.bankLineId || m.lineId === b.lineId)) return res.status(409).json({ error: "Déjà pointé" });
  db.acctBankMatches.push(stamp({ id: id("bmt"), account: b.account, bankLineId: b.bankLineId, entryId: b.entryId || "", lineId: b.lineId, date: new Date().toISOString() }, req));
  save(); res.json({ ok: true });
});
router.post("/bank/unmatch", allow("RC", "ADM", "CD"), (req, res) => {
  const b = req.body || {}; const list = mine(db.acctBankMatches, req).filter(m => (b.bankLineId && m.bankLineId === b.bankLineId) || (b.lineId && m.lineId === b.lineId));
  if (!list.length) return res.status(404).json({ error: "Aucun pointage" });
  for (const m of list) db.acctBankMatches.splice(db.acctBankMatches.indexOf(m), 1);
  save(); res.json({ ok: true, removed: list.length });
});
router.post("/bank/auto", allow("RC", "ADM", "CD"), (req, res) => {
  const b = req.body || {}; const account = b.account; if (!account) return res.status(400).json({ error: "Compte requis" });
  const tol = Number(b.tolDays != null ? b.tolDays : 5);
  const book = bankBookLines(req, account).filter(l => !l.pointed);
  const matchedBank = new Set(mine(db.acctBankMatches, req).filter(m => m.account === account).map(m => m.bankLineId));
  const bank = mine(db.acctBankLines, req).filter(l => l.account === account && !matchedBank.has(l.id));
  const usedBook = new Set(); let n = 0;
  for (const bl of bank) {
    let best = null, bestDiff = Infinity;
    for (const bk of book) {
      if (usedBook.has(bk.lineId)) continue;
      if (bk.net !== bl.amount) continue;
      const dd = Math.abs((new Date(bl.date) - new Date(bk.date)) / 86400000);
      if (dd <= tol && dd < bestDiff) { best = bk; bestDiff = dd; }
    }
    if (best) { db.acctBankMatches.push(stamp({ id: id("bmt"), account, bankLineId: bl.id, entryId: best.entryId, lineId: best.lineId, date: new Date().toISOString() }, req)); usedBook.add(best.lineId); n++; }
  }
  save(); res.json({ ok: true, matched: n });
});
router.get("/bank/reconcile", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  const account = req.query.account; if (!account) return res.status(400).json({ error: "Compte requis" });
  const closing = req.query.closingBalance !== undefined && req.query.closingBalance !== "" ? R2(req.query.closingBalance) : null;
  const book = bankBookLines(req, account);
  const bankMatched = new Set(mine(db.acctBankMatches, req).filter(m => m.account === account).map(m => m.bankLineId));
  const bank = mine(db.acctBankLines, req).filter(b => b.account === account);
  const soldeComptable = book.reduce((s, l) => s + l.net, 0);
  const unpointedBook = book.filter(l => !l.pointed).reduce((s, l) => s + l.net, 0);
  const unpointedBank = bank.filter(b => !bankMatched.has(b.id)).reduce((s, b) => s + b.amount, 0);
  const soldeReleveTheorique = soldeComptable - unpointedBook + unpointedBank;
  const ecart = closing === null ? null : R2(soldeReleveTheorique - closing);
  res.json({
    account, soldeComptable: R2(soldeComptable), unpointedBook: R2(unpointedBook), unpointedBank: R2(unpointedBank),
    soldeReleveTheorique: R2(soldeReleveTheorique), closingBalance: closing, ecart,
    bookCount: book.length, bookPointed: book.filter(l => l.pointed).length,
    bankCount: bank.length, bankPointed: bank.filter(b => bankMatched.has(b.id)).length
  });
});

/* ==================== États tiers - grand-livre consolidé ==================== */
router.get("/tiers-ledger-all", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1");
  const kind = req.query.kind || "all"; const onlyVal = req.query.all !== "1";
  const _from = req.query.from || "", _to = req.query.to || "";
  const jFrom = String(req.query.journalFrom || "").trim().toUpperCase(), jTo = String(req.query.journalTo || "").trim().toUpperCase();
  const ref = {}; for (const t of mine(db.acctThirdParties, req)) ref[t.code] = t;
  const groups = {};
  for (const e of mine(db.acctEntries, req)) {
    if (onlyVal && e.status === "draft") continue;
    if (req.query.period && (e.period || "") !== req.query.period) continue;
    if (_from && (e.date || "") < _from) continue; if (_to && (e.date || "") > _to) continue;
    const jc = String(e.journalCode || "").toUpperCase();
    if (jFrom && jc < jFrom) continue; if (jTo && jc > jTo) continue;
    for (const l of (e.lines || [])) {
      const tp = l.thirdParty; if (!tp) continue;
      const acc = String(l.account);
      const k = acc.startsWith("401") ? "fournisseur" : acc.startsWith("411") ? "client" : acc.startsWith("42") ? "salarie" : "autre";
      if (kind !== "all" && k !== kind) continue;
      const g = (groups[tp] = groups[tp] || { code: tp, name: (ref[tp] || {}).name || "", kind: k, rows: [], debit: 0, credit: 0 });
      g.rows.push({ date: e.date, journal: e.journalCode, piece: e.pieceNo, account: l.account, label: l.label || e.label || "", dueDate: l.dueDate || "", lettre: l.lettre || "", debit: R2(l.debit), credit: R2(l.credit) });
      g.debit += R2(l.debit); g.credit += R2(l.credit);
    }
  }
  const out = Object.values(groups).map(g => { g.rows.sort((a, b) => (a.date || "").localeCompare(b.date || "")); let sd = 0; for (const r of g.rows) { sd += r.debit - r.credit; r.solde = sd; } g.solde = g.debit - g.credit; return g; })
    .sort((a, b) => String(a.code).localeCompare(String(b.code)));
  const totals = { debit: out.reduce((s, g) => s + g.debit, 0), credit: out.reduce((s, g) => s + g.credit, 0) };
  res.json({ groups: out, totals: Object.assign(totals, { solde: totals.debit - totals.credit }), count: out.length });
});

/* ==================== Import Sage / FEC (plan, tiers, écritures) ==================== */
function _natureOf(num){ const c=String(num||"")[0]; return ({"1":"capitaux","2":"immobilisations","3":"stocks","4":"tiers","5":"financiers","6":"charges","7":"produits"})[c]||"charges"; }
function _ensureAccount(req,tid,number,label){ if(!number) return; number=String(number);
  if(mine(db.acctAccounts,req).some(a=>String(a.number)===number)) return;
  db.acctAccounts.push(stamp({id:id("acc"),number,label:label||"",type:"detail",nature:_natureOf(number),active:true,createdAt:new Date().toISOString()},req)); }
function _ensureJournal(req,code,label){ if(!code) return; if(mine(db.acctJournals,req).some(j=>j.code===code)) return;
  db.acctJournals.push(stamp({id:id("acc"),code,label:label||code,type:"od",contraAccount:"",createdAt:new Date().toISOString()},req)); }
function _ensureTiers(req,code,name,account){ if(!code) return; if(mine(db.acctThirdParties,req).some(t=>String(t.code)===String(code))) return;
  const acc=String(account||""); const kind=acc.startsWith("401")?"fournisseur":acc.startsWith("411")?"client":acc.startsWith("42")?"salarie":"";
  db.acctThirdParties.push(stamp({id:id("acc"),code:String(code),name:name||"",kind,collectiveAccount:acc,createdAt:new Date().toISOString()},req)); }

/* Fichier Excel (.xlsx/.xls) -> lignes de la 1re feuille non vide, pour l'assistant d'import. */
router.post("/import/sheet-rows", allow("RC", "ADM","CD"), (req,res)=>{
  try {
    const XLSX = require("xlsx"); const wb = XLSX.read(Buffer.from(String((req.body||{}).base64||""), "base64"), { type: "buffer" });
    const name = wb.SheetNames.find(n => (XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, defval: "" })||[]).some(r => r.some(c => String(c).trim()))) || wb.SheetNames[0];
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: "", raw: false }).map(r => r.map(c => String(c == null ? "" : c).trim()));
    res.json({ sheet: name, sheets: wb.SheetNames, rows });
  } catch (e) { res.status(400).json({ error: "Fichier Excel illisible." }); }
});
/** Comptes encore référencés (écritures, journaux, taxes, paie, tiers) : jamais supprimés. */
function _referencedAccounts(req){
  const u = _usedAccountSet(req);
  for (const j of mine(db.acctJournals, req)) if (j.contraAccount) u.add(String(j.contraAccount));
  for (const t of mine(db.acctTaxes, req)) if (t.account) u.add(String(t.account));
  for (const m of mine(db.acctRubriqueMap, req)) if (m.account) u.add(String(m.account));
  for (const t of mine(db.acctThirdParties, req)) if (t.collectiveAccount) u.add(String(t.collectiveAccount));
  return u;
}
/* Remplacement complet du plan comptable par celui du fichier : les comptes du fichier sont créés
   ou renommés ; les autres comptes sont supprimés, sauf ceux encore utilisés (conservés et listés). */
function _replaceChart(req, rows){
  const seen = new Map();
  for (const r of rows) {
    const num = String(r.number||"").replace(/\s/g, "").trim(); if (!/^\d+$/.test(num) || seen.has(num)) continue;
    seen.set(num, { label: String(r.label||"").replace(/\s+/g, " ").trim(), nature: r.nature || "" });
  }
  const nums = [...seen.keys()];
  const hasChild = (n) => nums.some(o => o !== n && o.startsWith(n));
  const refs = _referencedAccounts(req);
  let created = 0, updated = 0, deleted = 0; const kept = [];
  for (const a of mine(db.acctAccounts, req)) {
    const n = String(a.number);
    if (seen.has(n)) continue;
    if (refs.has(n)) { kept.push({ number: n, label: a.label || "" }); continue; }
    const i = db.acctAccounts.indexOf(a); if (i >= 0) { db.acctAccounts.splice(i, 1); deleted++; }
  }
  const byNum = new Map(mine(db.acctAccounts, req).map(a => [String(a.number), a]));
  for (const [num, r] of seen) {
    const type = hasChild(num) ? "total" : "detail";
    const label = r.label || num;
    const ex = byNum.get(num);
    if (ex) { ex.label = r.label || ex.label || num; ex.type = type; ex.nature = r.nature || _natureOf(num); ex.active = true; updated++; }
    else { db.acctAccounts.push(stamp({ id: id("acc"), number: num, label, type, nature: r.nature || _natureOf(num), active: true, createdAt: new Date().toISOString() }, req)); created++; }
  }
  return { ok: true, replaced: true, created, updated, deleted, kept, total: seen.size };
}
router.post("/import/accounts", allow("RC", "ADM","CD"), (req,res)=>{
  seedAccounting(req.user.tenantId||"t1"); const tid=req.user.tenantId||"t1";
  if ((req.body||{}).replace === true) {
    const rows = Array.isArray(req.body.rows) ? req.body.rows : [];
    if (!rows.length) return res.status(400).json({ error: "Aucun compte dans le fichier." });
    const out = _replaceChart(req, rows); save();
    audit(req.user, "REPLACED_CHART", "AcctAccounts", "", { created: out.created, updated: out.updated, deleted: out.deleted, kept: out.kept.length });
    return res.json(out);
  }
  const rows=Array.isArray((req.body||{}).rows)?req.body.rows:[]; let created=0, skipped=0;
  for(const r of rows){ const num=String(r.number||"").trim(); if(!num){skipped++;continue;}
    if(mine(db.acctAccounts,req).some(a=>String(a.number)===num)){ skipped++; continue; }
    db.acctAccounts.push(stamp({id:id("acc"),number:num,label:r.label||"",type:"detail",nature:r.nature||_natureOf(num),active:true,createdAt:new Date().toISOString()},req)); created++; }
  save(); audit(req.user,"IMPORTED","AcctAccounts","",{created}); res.json({ok:true,created,skipped});
});
router.post("/import/tiers", allow("RC", "ADM","CD"), (req,res)=>{
  seedAccounting(req.user.tenantId||"t1");
  const rows=Array.isArray((req.body||{}).rows)?req.body.rows:[]; let created=0, skipped=0;
  for(const r of rows){ const code=String(r.code||"").trim(); if(!code){skipped++;continue;}
    if(mine(db.acctThirdParties,req).some(t=>String(t.code)===code)){ skipped++; continue; }
    const acc=String(r.collectiveAccount||""); const kind=r.kind||(acc.startsWith("401")?"fournisseur":acc.startsWith("411")?"client":acc.startsWith("42")?"salarie":"");
    db.acctThirdParties.push(stamp({id:id("acc"),code,name:r.name||"",kind,collectiveAccount:acc,createdAt:new Date().toISOString()},req)); created++; }
  save(); audit(req.user,"IMPORTED","AcctThirdParties","",{created}); res.json({ok:true,created,skipped});
});
router.post("/import/entries", allow("RC", "ADM","CD"), (req,res)=>{
  seedAccounting(req.user.tenantId||"t1"); const tid=req.user.tenantId||"t1";
  const rows=Array.isArray((req.body||{}).rows)?req.body.rows:[];
  // group by journal + ecriture number
  const groups={};
  for(const r of rows){ const jr=String(r.journal||"OD").trim()||"OD"; const num=String(r.num||"").trim()||"_"; const key=jr+"|"+num;
    (groups[key]=groups[key]||{journal:jr,journalLib:r.journalLib||"",num,date:r.date||"",label:r.label||"",lines:[]});
    groups[key].lines.push(r); if(!groups[key].date && r.date) groups[key].date=r.date; }
  const existingKeys=new Set(mine(db.acctEntries,req).filter(e=>e.importKey).map(e=>e.importKey));
  let imported=0, dup=0, empty=0, unbalanced=0;
  for(const g of Object.values(groups)){
    const importKey=tid+"|"+g.journal+"|"+g.num+"|"+(g.date||"");
    if(existingKeys.has(importKey)){ dup++; continue; }
    const lines=g.lines.filter(l=>String(l.account||"").trim() && (R2(l.debit)||R2(l.credit))).map(l=>({
      id:id("aln"), account:String(l.account).trim(), thirdParty:String(l.auxNum||"").trim(), label:l.label||g.label||"",
      dueDate:(l.pieceDate||"").slice(0,10), debit:R2(l.debit), credit:R2(l.credit), lettre:String(l.lettre||"").trim() }));
    if(!lines.length){ empty++; continue; }
    for(const l of g.lines){ _ensureAccount(req,tid,l.account,l.accountLib); if(String(l.auxNum||"").trim()) _ensureTiers(req,l.auxNum,l.auxLib,l.account); }
    _ensureJournal(req,g.journal,g.journalLib);
    const d=lines.reduce((s,l)=>s+l.debit,0), c=lines.reduce((s,l)=>s+l.credit,0);
    const balanced = d===c && d>0; if(!balanced) unbalanced++;
    const date=(g.date||"").slice(0,10) || new Date().toISOString().slice(0,10);
    const period=date.slice(0,7);
    db.acctEntries.push(stamp({id:id("aent"),journalCode:g.journal,period,pieceNo:g.num,date,label:g.label||"",
      lines,status:balanced?"validated":"draft",source:"import",sourceRef:"FEC",importKey,createdAt:new Date().toISOString()},req));
    imported++; existingKeys.add(importKey);
  }
  save(); audit(req.user,"IMPORTED","AcctEntries","",{imported,dup}); 
  res.json({ok:true,imported,duplicates:dup,empty,unbalanced,groups:Object.keys(groups).length});
});

/* ==================== Tableau de bord (dashboard) ==================== */
router.get("/dashboard", allow("RC", "ADM","CD","RJ"), (req,res)=>{
  seedAccounting(req.user.tenantId||"t1");
  const entries=mine(db.acctEntries,req).filter(e=>e.status!=="draft");
  const ex=mine(db.acctExercises,req).find(x=>x.current)||mine(db.acctExercises,req).sort((a,b)=>b.year-a.year)[0]||null;
  const exYear = ex ? String(ex.year) : new Date().toISOString().slice(0,4);
  // aggregate whole-ledger
  let prod=0,charge=0,tvaC=0,tvaD=0,treso=0,creances=0,dettes=0,caEx=0;
  for(const e of entries){ const inEx=(e.period||"").slice(0,4)===exYear;
    for(const l of (e.lines||[])){ const a=String(l.account); const d=R2(l.debit),c=R2(l.credit); const net=d-c;
      if(a[0]==="7"){ prod+=-net; if(inEx) caEx+=-net; }
      if(a[0]==="6") charge+=net;
      if(a.startsWith("443")) tvaC+=-net;
      if(a.startsWith("445")) tvaD+=net;
      if(a[0]==="5") treso+=net;
      if(a.startsWith("411")) creances+=net;
      if(a.startsWith("401")) dettes+=-net;
    } }
  // 12-month trend
  const months=[]; const now=new Date();
  for(let i=11;i>=0;i--){ const dt=new Date(now.getFullYear(),now.getMonth()-i,1); months.push(dt.getFullYear()+"-"+String(dt.getMonth()+1).padStart(2,"0")); }
  const mIdx={}; months.forEach((m,i)=>mIdx[m]=i);
  const trendProd=months.map(()=>0), trendCharge=months.map(()=>0), trendTreso=months.map(()=>0);
  // monthly treasury delta then cumulative
  const tresoDelta={};
  for(const e of entries){ const m=(e.period||e.date||"").slice(0,7);
    for(const l of (e.lines||[])){ const a=String(l.account); const net=R2(l.debit)-R2(l.credit);
      if(mIdx[m]!==undefined){ if(a[0]==="7") trendProd[mIdx[m]]+=-net; if(a[0]==="6") trendCharge[mIdx[m]]+=net; }
      if(a[0]==="5") tresoDelta[m]=(tresoDelta[m]||0)+net;
    } }
  // cumulative treasury balance at each month-end (walk chronological union of all months)
  const union=[...new Set([...Object.keys(tresoDelta),...months])].sort();
  let run=0; const cumAll={};
  for(const m of union){ run+=(tresoDelta[m]||0); cumAll[m]=run; }
  months.forEach((m,i)=>{ trendTreso[i]=R2(cumAll[m]); });
  // à-traiter
  const draftUnbalanced = mine(db.acctEntries,req).filter(e=>{ if(e.status!=="draft")return false; const t=entryTotals(e); return !t.balanced; }).length;
  const draftTotal = mine(db.acctEntries,req).filter(e=>e.status==="draft").length;
  const invNonCompta = mine(db.billingInvoices||[],req).filter(i=>i.status==="validated" && !i.acctEntryId).length;
  const payNonCompta = mine(db.payRuns||[],req).filter(r=>(r.status==="closed"||r.closed) && !r.acctEntryId).length;
  // bank unpointed across class-5 accounts
  const matchedBank=new Set(mine(db.acctBankMatches,req).map(m=>m.bankLineId));
  const bankUnpointed = mine(db.acctBankLines,req).filter(b=>!matchedBank.has(b.id)).length;
  // top tiers
  const tp={};
  for(const e of entries){ for(const l of (e.lines||[])){ const a=String(l.account); if(!l.thirdParty) continue;
    if(!a.startsWith("411")&&!a.startsWith("401")) continue;
    const g=(tp[l.thirdParty]=tp[l.thirdParty]||{code:l.thirdParty,cli:0,fou:0});
    if(a.startsWith("411")) g.cli+=R2(l.debit)-R2(l.credit); else g.fou+=R2(l.credit)-R2(l.debit); } }
  const ref={}; for(const t of mine(db.acctThirdParties,req)) ref[t.code]=t.name;
  const topDebtors=Object.values(tp).filter(g=>g.cli>0).sort((a,b)=>b.cli-a.cli).slice(0,5).map(g=>({code:g.code,name:ref[g.code]||"",solde:R2(g.cli)}));
  const topCreditors=Object.values(tp).filter(g=>g.fou>0).sort((a,b)=>b.fou-a.fou).slice(0,5).map(g=>({code:g.code,name:ref[g.code]||"",solde:R2(g.fou)}));
  // aged (clients) snapshot
  const nowD=new Date(); const aged={b0:0,b30:0,b60:0,b90:0};
  for(const e of entries){ for(const l of (e.lines||[])){ if(!String(l.account).startsWith("411"))continue;
    const mv=R2(l.debit)-R2(l.credit); if(mv<=0)continue;
    const due=l.dueDate?new Date(l.dueDate):(e.date?new Date(e.date):nowD); const days=Math.floor((nowD-due)/86400000);
    if(days<=30)aged.b0+=mv; else if(days<=60)aged.b30+=mv; else if(days<=90)aged.b60+=mv; else aged.b90+=mv; } }
  res.json({
    kpi:{ resultat:R2(prod-charge), tresorerie:R2(treso), tva:R2(tvaC-tvaD), creances:R2(creances), dettes:R2(dettes), ca:R2(caEx) },
    exercice: ex ? {year:ex.year,status:ex.status,start:ex.start,end:ex.end} : null,
    trend:{ months, produits:trendProd.map(R2), charges:trendCharge.map(R2), tresorerie:trendTreso },
    todo:{ draftUnbalanced, draftTotal, invNonCompta:invNonCompta, payNonCompta, bankUnpointed },
    topDebtors, topCreditors, aged:{b0:R2(aged.b0),b30:R2(aged.b30),b60:R2(aged.b60),b90:R2(aged.b90)}
  });
});

/* ==================== Import balance (reprise des soldes → à-nouveaux) ==================== */
router.post("/import/balance", allow("RC", "ADM","CD"), (req,res)=>{
  seedAccounting(req.user.tenantId||"t1"); const tid=req.user.tenantId||"t1";
  const b=req.body||{}; const rows=Array.isArray(b.rows)?b.rows:[];
  const ex=mine(db.acctExercises,req).find(x=>x.current)||null;
  const date=((b.date||"").slice(0,10)) || (ex&&ex.start) || (new Date().getFullYear()+"-01-01");
  const period=date.slice(0,7);
  const importKey=tid+"|BALANCE|"+period;
  if(mine(db.acctEntries,req).some(e=>e.importKey===importKey)) return res.status(409).json({error:"Une reprise de balance existe déjà pour "+period+"."});
  let accCreated=0; const lines=[];
  for(const r of rows){ const num=String(r.account||"").trim(); if(!num) continue;
    if(!mine(db.acctAccounts,req).some(a=>String(a.number)===num)){ _ensureAccount(req,tid,num,r.label); accCreated++; }
    const d=R2(r.debit), c=R2(r.credit); if(!d && !c) continue;
    // net the two solde columns in case both are filled
    const net=d-c; const dd=net>0?net:0, cc=net<0?-net:0;
    lines.push({id:id("aln"),account:num,thirdParty:String(r.thirdParty||"").trim(),label:"Reprise solde "+num,debit:dd,credit:cc});
  }
  if(!lines.length) return res.status(400).json({error:"Aucun solde à reprendre - vérifiez le mapping des colonnes de solde."});
  const td=lines.reduce((s,l)=>s+l.debit,0), tc=lines.reduce((s,l)=>s+l.credit,0);
  const balanced=td===tc;
  _ensureJournal(req,"AN","Journal des à-nouveaux");
  const e=stamp({id:id("aent"),journalCode:"AN",period,pieceNo:"AN-REPRISE",date,label:"Reprise de balance (à-nouveaux) "+period,
    lines,status:balanced?"validated":"draft",source:"import",sourceRef:"balance",importKey,createdAt:new Date().toISOString()},req);
  db.acctEntries.push(e); save(); audit(req.user,"IMPORTED","AcctBalance",e.id,{accCreated,lines:lines.length,balanced});
  res.json({ok:true, accountsCreated:accCreated, lines:lines.length, totalDebit:td, totalCredit:tc, balanced, ecart:td-tc, status:e.status, entryId:e.id});
});


function _legalData(req, period) {
  const agg = aggByAccount(req, period); const labels = _accLabel(req);
  let coll = 0, ded = 0, prod = 0, charge = 0;
  let immobA = 0, circA = 0, tresoA = 0, capP = 0, dettesP = 0, tresoP = 0;
  for (const [acc, v] of Object.entries(agg)) { const solde = v.debit - v.credit; const cl = acc[0];
    if (acc.startsWith("443")) coll += (v.credit - v.debit);
    if (acc.startsWith("445")) ded += (v.debit - v.credit);
    if (cl === "7") { prod += -solde; }
    else if (cl === "6") { charge += solde; }
    else if (cl === "2") immobA += solde;
    else if (cl === "3") circA += solde;
    else if (cl === "4") { if (solde >= 0) circA += solde; else dettesP += -solde; }
    else if (cl === "5") { if (solde >= 0) tresoA += solde; else tresoP += -solde; }
    else if (cl === "1") { if (solde <= 0) capP += -solde; else dettesP += solde; } }
  const resultat = R2(prod - charge); capP += resultat;
  const tvaNet = R2(coll) - R2(ded);
  return { coll: R2(coll), ded: R2(ded), tvaAPayer: tvaNet > 0 ? tvaNet : 0, tvaCredit: tvaNet < 0 ? -tvaNet : 0,
    produits: R2(prod), charges: R2(charge), resultat,
    actif: { immob: R2(immobA), circ: R2(circA), treso: R2(tresoA), total: R2(immobA) + R2(circA) + R2(tresoA) },
    passif: { cap: R2(capP), dettes: R2(dettesP), treso: R2(tresoP), total: R2(capP) + R2(dettesP) + R2(tresoP) } };
}
router.get("/legal/pdf", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1"); const period = req.query.period || "";
  const d = _legalData(req, period);
  const rows = []; const sec = t => rows.push({ cells: [t, ""], bold: true, fill: "#e6efe9" }); const kv = (k, v, b) => rows.push({ cells: [k, v], bold: !!b });
  sec("Déclaration de TVA (OHADA)");
  kv("TVA collectée (443)", _pnf(d.coll));
  kv("TVA déductible (445)", _pnf(d.ded));
  kv(d.tvaCredit > 0 ? "Crédit de TVA" : "TVA à payer", _pnf(d.tvaCredit > 0 ? d.tvaCredit : d.tvaAPayer), true);
  sec("Compte de résultat");
  kv("Total produits (classe 7)", _pnf(d.produits));
  kv("Total charges (classe 6)", _pnf(d.charges));
  kv(d.resultat >= 0 ? "Résultat (bénéfice)" : "Résultat (perte)", _pnf(d.resultat), true);
  sec("Bilan - grandes masses : ACTIF");
  kv("Actif immobilisé", _pnf(d.actif.immob));
  kv("Actif circulant", _pnf(d.actif.circ));
  kv("Trésorerie-Actif", _pnf(d.actif.treso));
  kv("TOTAL ACTIF", _pnf(d.actif.total), true);
  sec("Bilan - grandes masses : PASSIF");
  kv("Capitaux propres (dont résultat)", _pnf(d.passif.cap));
  kv("Dettes", _pnf(d.passif.dettes));
  kv("Trésorerie-Passif", _pnf(d.passif.treso));
  kv("TOTAL PASSIF", _pnf(d.passif.total), true);
  kv("Équilibre du bilan", d.actif.total === d.passif.total ? "Équilibré" : "Écart " + _pnf(Math.abs(d.actif.total - d.passif.total)), true);
  _acctReportPDF(req, res, { filename: "Etats_legaux" + (period ? "_" + period : ""), title: "États légaux (OHADA)", subtitle: "TVA, compte de résultat et bilan", period: period || "Tout l'exercice",
    columns: [{ h: "Poste", w: 360 }, { h: "Montant (FCFA)", w: 187, a: "r" }], rows });
});

/* ==================== EXPORTS PDF (états façon Sage) ==================== */
const PDFDocument = require("pdfkit");
const _pnf = (n) => String(Math.abs(Math.round(Number(n) || 0))).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
// Solde façon Sage pour les PDF : valeur absolue + nature (D débiteur / C créditeur), jamais de signe négatif.
const _sld = (n) => { n = Math.round(Number(n) || 0); return n ? _pnf(Math.abs(n)) + (n > 0 ? " D" : " C") : "0"; };
function _companyName(req) { const t = (db.tenants || []).find(x => x.id === (req.user.tenantId || "t1")); return (t && t.name) || "Société"; }
// Export Excel d'un état comptable, avec la MÊME présentation que le PDF
// (même titre, mêmes colonnes, mêmes lignes et totaux, largeurs, soldes D/C).
// Les montants reprennent le format affiché (identique au PDF) ; le titre et le
// sous-titre sont fusionnés sur toute la largeur.
function _acctReportXLSX(req, res, opts) {
  let XLSX; try { XLSX = require("xlsx"); } catch (e) { return res.status(500).json({ error: "Module Excel indisponible" }); }
  if (!XLSX || !XLSX.utils || !XLSX.utils.aoa_to_sheet) return res.status(500).json({ error: "Module Excel indisponible" });
  const cols = opts.columns || [];
  const ncol = Math.max(1, cols.length);
  const aoa = [];
  aoa.push([opts.title || "État"]);
  const subBits = [opts.subtitle, opts.period, (opts.from || opts.to) ? ("du " + (opts.from || "…") + " au " + (opts.to || "…")) : ""].filter(Boolean);
  aoa.push([subBits.join("  —  ")]);
  aoa.push([]);
  aoa.push(cols.map(c => c.h));
  for (const r of (opts.rows || [])) {
    const cells = (r.cells || []).slice(0, ncol);
    while (cells.length < ncol) cells.push("");
    aoa.push(cells);
  }
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = cols.map(c => ({ wch: Math.max(8, Math.round((c.w || 80) / 6.5)) }));
  ws["!merges"] = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: ncol - 1 } },
    { s: { r: 1, c: 0 }, e: { r: 1, c: ncol - 1 } },
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, String(opts.title || "État").replace(/[\\\/\?\*\[\]:]/g, " ").slice(0, 31));
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${(opts.filename || "etat").replace(/[^\w\-]/g, "_")}.xlsx"`);
  res.send(buf);
}
// Dispatcher : ?format=xlsx -> Excel, sinon PDF. Même spécification pour les deux.
function _acctReportOut(req, res, opts) {
  if (String(req.query.format || "").toLowerCase() === "xlsx") return _acctReportXLSX(req, res, opts);
  return _acctReportPDF(req, res, opts);
}
function _acctReportPDF(req, res, opts) {
  const land = !!opts.landscape;
  const doc = new PDFDocument({ margin: 24, size: "A4", layout: land ? "landscape" : "portrait", bufferPages: true });
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${(opts.filename || "etat").replace(/[^\w\-]/g, "_")}.pdf"`);
  doc.pipe(res);
  const company = _companyName(req);
  const now = new Date();
  const dstr = now.toLocaleDateString("fr-FR"), tstr = now.toLocaleTimeString("fr-FR");
  const mL = 24, pageW = doc.page.width, cW = pageW - mL * 2;
  const cols = opts.columns, colX = []; let xx = mL; for (const c of cols) { colX.push(xx); xx += c.w; }
  const tableW = xx - mL;
  function header() {
    let y = 24;
    doc.lineWidth(0.8).strokeColor("#000").rect(mL, y, cW, 46).stroke();
    doc.font("Helvetica-Bold").fontSize(11).fillColor("#000").text(company, mL + 7, y + 7, { width: cW * 0.30 - 8, lineBreak: false });
    doc.font("Helvetica-Bold").fontSize(15).text(opts.title, mL + cW * 0.30, y + 5, { width: cW * 0.42, align: "center" });
    if (opts.subtitle) doc.font("Helvetica").fontSize(8).fillColor("#333").text(opts.subtitle, mL + cW * 0.30, y + 24, { width: cW * 0.42, align: "center" });
    const rx = mL + cW * 0.73, rw = cW * 0.27 - 6; let ry = y + 7;
    doc.font("Helvetica").fontSize(8).fillColor("#000");
    if (opts.from || opts.to) { doc.text("Période du   " + (opts.from || "-"), rx, ry, { width: rw, lineBreak: false }); doc.text("au   " + (opts.to || "-"), rx, ry + 11, { width: rw, lineBreak: false }); ry += 24; }
    else if (opts.period) { doc.text("Période   " + opts.period, rx, ry, { width: rw, lineBreak: false }); ry += 13; }
    doc.text("Tenue de compte :", rx, ry, { width: rw, lineBreak: false });
    y += 46;
    doc.rect(mL, y, cW, 15).stroke();
    doc.font("Helvetica").fontSize(7.5).fillColor("#000");
    doc.text(company, mL + 7, y + 4, { width: cW * 0.42, lineBreak: false });
    doc.text("Date de tirage " + dstr + " à " + tstr, mL + cW * 0.42, y + 4, { width: cW * 0.31, align: "center", lineBreak: false });
    y += 15 + 6;
    return y;
  }
  function colHeader(y) {
    doc.rect(mL, y, tableW, 16).fillAndStroke("#e6e6e6", "#000");
    doc.fillColor("#000").font("Helvetica-Bold").fontSize(8);
    cols.forEach((c, i) => doc.text(c.h, colX[i] + 3, y + 4.5, { width: c.w - 6, align: c.a === "r" ? "right" : "left", lineBreak: false }));
    return y + 16;
  }
  let y = header(); y = colHeader(y);
  const rowH = 13.5, botY = doc.page.height - 26;
  function drawRow(cells, o) {
    o = o || {};
    if (y + rowH > botY) { doc.addPage(); y = header(); y = colHeader(y); }
    if (o.fill) { doc.rect(mL, y, tableW, rowH).fill(o.fill); }
    doc.font(o.bold ? "Helvetica-Bold" : "Helvetica").fontSize(8).fillColor("#000");
    cols.forEach((c, i) => { const v = cells[i] == null ? "" : String(cells[i]); doc.text(v, colX[i] + 3, y + 3.2, { width: c.w - 6, align: c.a === "r" ? "right" : "left", lineBreak: false }); });
    doc.lineWidth(0.3).strokeColor("#ccc").moveTo(mL, y + rowH).lineTo(mL + tableW, y + rowH).stroke();
    y += rowH;
  }
  (opts.rows || []).forEach(r => drawRow(r.cells, r));
  // page numbers
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) { doc.switchToPage(range.start + i); doc.font("Helvetica").fontSize(7.5).fillColor("#000").text("Page " + (i + 1) + "/" + range.count, mL + cW - 86, 24 + 46 + 4, { width: 80, align: "right", lineBreak: false }); }
  audit(req.user, "EXPORTED", "Accounting", opts.title || "etat", { format: "pdf" });
  doc.end();
}
const _OHADA_CL = { 1: "Comptes de ressources durables", 2: "Comptes d'actif immobilisé", 3: "Comptes de stocks", 4: "Comptes de tiers", 5: "Comptes de trésorerie", 6: "Comptes de charges", 7: "Comptes de produits", 8: "Autres charges et produits (H.A.O.)", 9: "Comptes analytiques" };

router.get("/balance/pdf", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1");
  const onlyVal = req.query.all !== "1"; const _from = req.query.from || "", _to = req.query.to || "", period = req.query.period || "";
  const cFrom = String(req.query.compteFrom || "").trim(), cTo = String(req.query.compteTo || "").trim();
  const jFrom = String(req.query.journalFrom || "").trim().toUpperCase(), jTo = String(req.query.journalTo || "").trim().toUpperCase();
  const etat = req.query.etat === "6col" ? "6col" : "base";
  const accs = {}; for (const a of mine(db.acctAccounts, req)) accs[a.number] = a.label;
  // Début de période (pour l'ouverture = mouvements antérieurs). Déduit de from, sinon du mois, sinon exercice courant.
  let pStart = _from;
  if (!pStart && period) pStart = period + "-01";
  if (!pStart) { const ex = mine(db.acctExercises, req).find(e => e.current) || mine(db.acctExercises, req)[0]; if (ex) pStart = ex.start; }
  const acc = {};
  const touch = a => acc[a] || (acc[a] = { account: a, label: accs[a] || "", openD: 0, openC: 0, movD: 0, movC: 0 });
  for (const e of mine(db.acctEntries, req)) {
    if (onlyVal && e.status === "draft") continue;
    const d = e.date || "";
    const jc = String(e.journalCode || "").toUpperCase();
    if (jFrom && jc < jFrom) continue;
    if (jTo && jc > jTo) continue;
    if (period && (e.period || "") !== period && !pStart) continue;
    if (_to && d > _to) continue;
    for (const l of (e.lines || [])) {
      const an = String(l.account || "");
      if (cFrom && an < cFrom) continue;
      if (cTo && an > cTo + "￿") continue;
      const a = touch(l.account);
      const isOpening = pStart && d && d < pStart;
      if (isOpening) { a.openD += R2(l.debit); a.openC += R2(l.credit); }
      else {
        if (period && (e.period || "") !== period) continue;
        if (_from && d < _from) continue;
        a.movD += R2(l.debit); a.movC += R2(l.credit);
      }
    }
  }
  const _hasLbl = a => { const l = String(a.label || "").trim(); return l !== "" && l !== String(a.account); };
  const list = Object.values(acc)
    .filter(a => (Math.round(a.openD) || Math.round(a.openC) || Math.round(a.movD) || Math.round(a.movC)) && _hasLbl(a))
    .sort((x, y) => String(x.account).localeCompare(String(y.account)));
  const nf = n => { n = Math.round(Number(n) || 0); return n ? _pnf(n) : ""; };
  const mkAcc = () => ({ openD: 0, openC: 0, movD: 0, movC: 0 });
  const add = (t, a) => { t.openD += a.openD; t.openC += a.openC; t.movD += a.movD; t.movC += a.movC; };
  const soldeSplit = t => { const net = (t.openD + t.movD) - (t.openC + t.movC); return { d: net > 0 ? net : 0, c: net < 0 ? -net : 0 }; };
  const is6 = etat === "6col";
  const rowCells = (num, lab, t) => { const sp = soldeSplit(t); return [String(num), lab || "", nf(t.openD + t.movD), nf(t.openC + t.movC), nf(sp.d), nf(sp.c)]; };
  const rowCells6 = (num, lab, t) => { const sp = soldeSplit(t); return [String(num), lab || "", nf(t.openD), nf(t.openC), nf(t.movD), nf(t.movC), nf(sp.d), nf(sp.c)]; };
  const RC = is6 ? rowCells6 : rowCells;
  const totCells = (lab, t) => is6 ? ["", lab].concat(RC("", "", t).slice(2)) : ["", lab].concat(RC("", "", t).slice(2));
  const rows = [];
  let class1 = null, pfx2 = null, s2 = mkAcc(), s1 = mkAcc(), bilan = mkAcc(), gestion = mkAcc();
  const flush2 = () => { if (pfx2 !== null) rows.push({ cells: RC(pfx2, accs[pfx2] || "", s2), bold: true, fill: "#f3f4f6" }); s2 = mkAcc(); };
  const flush1 = () => { if (class1 !== null) rows.push({ cells: RC(class1, accs[class1] || (_OHADA_CL[Number(class1)] || ""), s1), bold: true, fill: "#eef2f6" }); s1 = mkAcc(); };
  list.forEach(a => {
    const c1 = String(a.account).charAt(0), p2 = String(a.account).slice(0, 2);
    if (pfx2 !== null && p2 !== pfx2) flush2();
    if (class1 !== null && c1 !== class1) flush1();
    class1 = c1; pfx2 = p2;
    rows.push({ cells: RC(a.account, a.label, a) });
    add(s2, a); add(s1, a);
    const n = Number(c1); if (n >= 1 && n <= 5) add(bilan, a); else if (n >= 6 && n <= 8) add(gestion, a);
  });
  flush2(); flush1();
  const bal = mkAcc(); add(bal, bilan); add(bal, gestion);
  rows.push({ cells: totCells("Totaux comptes de bilan", bilan), bold: true, fill: "#eef2f6" });
  rows.push({ cells: totCells("Totaux comptes de gestion", gestion), bold: true, fill: "#eef2f6" });
  rows.push({ cells: totCells("Totaux de la balance", bal), bold: true, fill: "#dfe6ec" });
  const colsBase = [{ h: "Compte", w: 58 }, { h: "Intitulé des comptes", w: 200 }, { h: "Mvt Débit", w: 72, a: "r" }, { h: "Mvt Crédit", w: 72, a: "r" }, { h: "Solde Débit", w: 72, a: "r" }, { h: "Solde Crédit", w: 72, a: "r" }];
  const prevYE = (function () { if (pStart) { const x = new Date(pStart + "T00:00:00"); x.setDate(x.getDate() - 1); return x.toLocaleDateString("fr-FR"); } return "N-1"; })();
  const cols6 = [{ h: "Compte", w: 52 }, { h: "Intitulé des comptes", w: 190 }, { h: "Mvt " + prevYE + " Déb.", w: 78, a: "r" }, { h: "Mvt " + prevYE + " Créd.", w: 78, a: "r" }, { h: "Mvt Débit", w: 76, a: "r" }, { h: "Mvt Crédit", w: 76, a: "r" }, { h: "Solde Débit", w: 76, a: "r" }, { h: "Solde Crédit", w: 76, a: "r" }];
  _acctReportOut(req, res, { filename: "Balance" + (is6 ? "_6col" : "") + (period ? "_" + period : ""), title: "Balance des comptes", subtitle: is6 ? "6 colonnes" : "Balance détaillée", period: (_from || _to) ? "" : (period || "Tout l'exercice"), from: _from, to: _to, landscape: is6,
    columns: is6 ? cols6 : colsBase, rows });
});

router.get("/ledger/pdf", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1");
  const acc = req.query.account; if (!acc) return res.status(400).json({ error: "Compte requis" });
  const onlyVal = req.query.all !== "1"; const labels = _accLabel(req); const _from = req.query.from || "", _to = req.query.to || "";
  const jFrom = String(req.query.journalFrom || "").trim().toUpperCase(), jTo = String(req.query.journalTo || "").trim().toUpperCase();
  const list = []; let opening = 0;
  for (const e of mine(db.acctEntries, req)) { if (onlyVal && e.status === "draft") continue; if (req.query.period && (e.period || "") !== req.query.period) continue;
    const jc = String(e.journalCode || "").toUpperCase(); if (jFrom && jc < jFrom) continue; if (jTo && jc > jTo) continue;
    for (const l of (e.lines || [])) { if (l.account !== acc) continue; const d = e.date || ""; if (_from && d < _from) { opening += R2(l.debit) - R2(l.credit); continue; } if (_to && d > _to) continue;
      list.push({ date: e.date, journal: e.journalCode, piece: e.pieceNo, label: l.label || e.label || "", debit: R2(l.debit), credit: R2(l.credit) }); } }
  list.sort((a, b) => (a.date || "").localeCompare(b.date || ""));
  const rows = []; let solde = R2(opening), td = 0, tc = 0;
  if (_from && opening !== 0) rows.push({ cells: [_from, "-", "RAN", "Report à nouveau (solde d'ouverture)", opening > 0 ? _pnf(opening) : "", opening < 0 ? _pnf(-opening) : "", _sld(opening)], bold: true });
  for (const r of list) { solde += r.debit - r.credit; td += r.debit; tc += r.credit; rows.push({ cells: [r.date || "", r.journal || "", r.piece || "", r.label || "", r.debit ? _pnf(r.debit) : "", r.credit ? _pnf(r.credit) : "", _sld(solde)] }); }
  rows.push({ cells: ["", "", "", "SOLDE À REPORTER", _pnf(td), _pnf(tc), _sld(solde)], bold: true, fill: "#dfe6ec" });
  _acctReportOut(req, res, { filename: "Grand-livre_" + acc, title: "Grand-livre", subtitle: acc + " - " + (labels[acc] || ""), from: _from, to: _to,
    columns: [{ h: "Date", w: 58 }, { h: "Jr", w: 32 }, { h: "Pièce", w: 60 }, { h: "Libellé", w: 156 }, { h: "Débit", w: 74, a: "r" }, { h: "Crédit", w: 74, a: "r" }, { h: "Solde", w: 93, a: "r" }], rows });
});

router.get("/journal-report/pdf", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1");
  const onlyVal = req.query.all !== "1"; const jr = req.query.journal || ""; const period = req.query.period || ""; const _from = req.query.from || "", _to = req.query.to || "";
  const cFrom = String(req.query.compteFrom || "").trim(), cTo = String(req.query.compteTo || "").trim();
  const jFrom = String(req.query.journalFrom || "").trim().toUpperCase(), jTo = String(req.query.journalTo || "").trim().toUpperCase();
  const list = [];
  for (const e of mine(db.acctEntries, req)) { if (onlyVal && e.status === "draft") continue; if (jr && e.journalCode !== jr) continue; if (period && (e.period || "") !== period) continue; if (_from && (e.date || "") < _from) continue; if (_to && (e.date || "") > _to) continue;
    const jc = String(e.journalCode || "").toUpperCase(); if (jFrom && jc < jFrom) continue; if (jTo && jc > jTo) continue;
    for (const l of (e.lines || [])) { const an = String(l.account || ""); if (cFrom && an < cFrom) continue; if (cTo && an > cTo + "￿") continue;
      list.push({ date: e.date, piece: e.pieceNo, account: l.account, tp: l.thirdParty || "", label: l.label || e.label || "", debit: R2(l.debit), credit: R2(l.credit) }); } }
  list.sort((a, b) => String(a.piece).localeCompare(String(b.piece)));
  const rows = []; let td = 0, tc = 0;
  for (const r of list) { td += r.debit; tc += r.credit; rows.push({ cells: [r.date || "", r.piece || "", r.account || "", r.tp || "", r.label || "", r.debit ? _pnf(r.debit) : "", r.credit ? _pnf(r.credit) : ""] }); }
  rows.push({ cells: ["", "", "", "", "TOTAUX", _pnf(td), _pnf(tc)], bold: true, fill: "#dfe6ec" });
  _acctReportOut(req, res, { landscape: true, filename: "Journal_" + jr + (period ? "_" + period : ""), title: "Journal", subtitle: "Journal " + jr, from: _from, to: _to, period: (_from || _to) ? "" : period,
    columns: [{ h: "Date", w: 60 }, { h: "Pièce", w: 74 }, { h: "Compte", w: 70 }, { h: "Tiers", w: 120 }, { h: "Libellé", w: 226 }, { h: "Débit", w: 106, a: "r" }, { h: "Crédit", w: 106, a: "r" }], rows });
});

router.get("/aged/pdf", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1");
  const prefix = req.query.kind === "fournisseur" ? "401" : "411"; const now = new Date(); const by = {};
  const ref = {}; for (const t of mine(db.acctThirdParties, req)) ref[t.code] = t.name;
  for (const e of mine(db.acctEntries, req)) { if (e.status === "draft") continue;
    for (const l of (e.lines || [])) { if (!String(l.account).startsWith(prefix)) continue; const key = (l.thirdParty || l.account); const g = (by[key] = by[key] || { tp: key, b0: 0, b30: 0, b60: 0, b90: 0, total: 0 });
      const mv = R2(l.debit) - R2(l.credit); g.total += mv; const due = l.dueDate ? new Date(l.dueDate) : (e.date ? new Date(e.date) : now); const days = Math.floor((now - due) / 86400000);
      if (days <= 30) g.b0 += mv; else if (days <= 60) g.b30 += mv; else if (days <= 90) g.b60 += mv; else g.b90 += mv; } }
  const list = Object.values(by).filter(r => Math.abs(r.total) > 0).sort((a, b) => String(a.tp).localeCompare(String(b.tp)));
  const rows = []; const T = { b0: 0, b30: 0, b60: 0, b90: 0, total: 0 };
  for (const r of list) { ["b0", "b30", "b60", "b90", "total"].forEach(k => T[k] += r[k]); rows.push({ cells: [r.tp, (ref[r.tp] || ""), _sld(r.total), r.b0 ? _sld(r.b0) : "", r.b30 ? _sld(r.b30) : "", r.b60 ? _sld(r.b60) : "", r.b90 ? _sld(r.b90) : ""] }); }
  rows.push({ cells: ["TOTAUX", "", _sld(T.total), _sld(T.b0), _sld(T.b30), _sld(T.b60), _sld(T.b90)], bold: true, fill: "#dfe6ec" });
  _acctReportOut(req, res, { landscape: true, filename: "Balance_agee_" + (req.query.kind || "client"), title: "Balance Âgée", subtitle: "D'après date d'échéance - Sur la date la plus lointaine (" + (req.query.kind === "fournisseur" ? "Fournisseurs 401" : "Clients 411") + ")", to: now.toLocaleDateString("fr-FR"),
    columns: [{ h: "Numéro de compte", w: 96 }, { h: "Intitulé", w: 200 }, { h: "Solde du compte", w: 100, a: "r" }, { h: "de 1 à 30 j", w: 99, a: "r" }, { h: "de 31 à 45 j", w: 99, a: "r" }, { h: "de 46 à 60 j", w: 100, a: "r" }, { h: "plus de 61 j", w: 100, a: "r" }], rows });
});



/* ==================== EXPORTS PDF - États tiers ==================== */
router.get("/tiers-balance/pdf", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1");
  const kind = req.query.kind || "all";
  const defined = {}; for (const t of mine(db.acctThirdParties, req)) defined[t.code] = t;
  const agg = {};
  for (const e of mine(db.acctEntries, req)) { if (e.status === "draft") continue;
    for (const l of (e.lines || [])) { const tp = l.thirdParty; if (!tp) continue; const acc = String(l.account);
      const k = acc.startsWith("401") ? "fournisseur" : acc.startsWith("411") ? "client" : acc.startsWith("42") ? "salarie" : "autre";
      const g = (agg[tp] = agg[tp] || { code: tp, kind: k, debit: 0, credit: 0 }); g.debit += R2(l.debit); g.credit += R2(l.credit); } }
  let list = Object.values(agg).map(g => Object.assign(g, { name: (defined[g.code] || {}).name || "", solde: g.debit - g.credit }));
  if (kind !== "all") list = list.filter(r => r.kind === kind);
  list.sort((a, b) => String(a.code).localeCompare(String(b.code)));
  const rows = []; let td = 0, tc = 0;
  for (const r of list) { td += r.debit; tc += r.credit; rows.push({ cells: [r.code, r.name || "", _pnf(r.debit), _pnf(r.credit), _sld(r.solde)] }); }
  rows.push({ cells: ["TOTAUX", "", _pnf(td), _pnf(tc), _sld(td - tc)], bold: true, fill: "#dfe6ec" });
  const sub = { all: "Tous les tiers", client: "Clients (411)", fournisseur: "Fournisseurs (401)", salarie: "Salariés (42)", autre: "Autres tiers" }[kind] || kind;
  _acctReportOut(req, res, { filename: "Balance_tiers_" + kind, title: "Balance des tiers", subtitle: sub,
    columns: [{ h: "Code", w: 90 }, { h: "Nom", w: 220 }, { h: "Débit", w: 79, a: "r" }, { h: "Crédit", w: 79, a: "r" }, { h: "Solde", w: 79, a: "r" }], rows });
});
router.get("/tiers-gl/pdf", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1");
  const kind = req.query.kind || "all"; const ref = {}; for (const t of mine(db.acctThirdParties, req)) ref[t.code] = t;
  const _from = req.query.from || "", _to = req.query.to || "";
  const jFrom = String(req.query.journalFrom || "").trim().toUpperCase(), jTo = String(req.query.journalTo || "").trim().toUpperCase();
  const groups = {};
  for (const e of mine(db.acctEntries, req)) { if (e.status === "draft") continue;
    if (req.query.period && (e.period || "") !== req.query.period) continue;
    if (_from && (e.date || "") < _from) continue; if (_to && (e.date || "") > _to) continue;
    const jc = String(e.journalCode || "").toUpperCase(); if (jFrom && jc < jFrom) continue; if (jTo && jc > jTo) continue;
    for (const l of (e.lines || [])) { const tp = l.thirdParty; if (!tp) continue; const acc = String(l.account);
      const k = acc.startsWith("401") ? "fournisseur" : acc.startsWith("411") ? "client" : acc.startsWith("42") ? "salarie" : "autre";
      if (kind !== "all" && k !== kind) continue;
      const g = (groups[tp] = groups[tp] || { code: tp, name: (ref[tp] || {}).name || "", rows: [], debit: 0, credit: 0 });
      g.rows.push({ date: e.date, journal: e.journalCode, piece: e.pieceNo, account: l.account, label: l.label || e.label || "", debit: R2(l.debit), credit: R2(l.credit) });
      g.debit += R2(l.debit); g.credit += R2(l.credit); } }
  const out = Object.values(groups).map(g => { g.rows.sort((a, b) => (a.date || "").localeCompare(b.date || "")); let sd = 0; for (const r of g.rows) { sd += r.debit - r.credit; r.solde = sd; } g.solde = g.debit - g.credit; return g; }).sort((a, b) => String(a.code).localeCompare(String(b.code)));
  const rows = []; let TD = 0, TC = 0;
  for (const g of out) { rows.push({ cells: ["", "", "", g.code, "TIERS : " + (g.name || g.code), "", "", ""], bold: true, fill: "#e6efe9" });
    for (const r of g.rows) rows.push({ cells: [r.date || "", r.journal || "", r.piece || "", r.account || "", r.label || "", _pnf(r.debit), _pnf(r.credit), _sld(r.solde)] });
    rows.push({ cells: ["", "", "", "", "Total " + g.code, _pnf(g.debit), _pnf(g.credit), _sld(g.solde)], bold: true });
    TD += g.debit; TC += g.credit; }
  rows.push({ cells: ["", "", "", "", "TOTAL GÉNÉRAL", _pnf(TD), _pnf(TC), _sld(TD - TC)], bold: true, fill: "#dfe6ec" });
  const sub = { all: "Tous les tiers", client: "Clients (411)", fournisseur: "Fournisseurs (401)", salarie: "Salariés (42)", autre: "Autres tiers" }[kind] || kind;
  _acctReportOut(req, res, { landscape: true, filename: "Grand-livre_tiers_" + kind, title: "Grand-livre des tiers", subtitle: sub,
    columns: [{ h: "Date", w: 62 }, { h: "Jr", w: 34 }, { h: "Pièce", w: 64 }, { h: "Compte", w: 60 }, { h: "Libellé", w: 240 }, { h: "Débit", w: 100, a: "r" }, { h: "Crédit", w: 100, a: "r" }, { h: "Solde", w: 100, a: "r" }], rows });
});
router.get("/tiers-releve/pdf", allow("RC", "ADM", "CD", "RJ"), (req, res) => {
  seedAccounting(req.user.tenantId || "t1");
  const tp = (req.query.tp || "").toString(); if (!tp) return res.status(400).json({ error: "Tiers requis" });
  const asOf = (req.query.asOf || "").toString(); const labels = _accLabel(req);
  let list = [];
  for (const e of mine(db.acctEntries, req)) { if (e.status === "draft") continue;
    for (const l of (e.lines || [])) if ((l.thirdParty || "") === tp) list.push({ date: e.date, journal: e.journalCode, piece: e.pieceNo, account: l.account, label: l.label || e.label || "", dueDate: l.dueDate || "", lettre: l.lettre || "", debit: R2(l.debit), credit: R2(l.credit) }); }
  list.sort((a, b) => (a.date || "").localeCompare(b.date || ""));
  if (asOf) list = list.filter(r => String(r.date || "") <= asOf);
  const rows = []; let solde = 0, td = 0, tc = 0;
  for (const r of list) { solde += r.debit - r.credit; td += r.debit; tc += r.credit; rows.push({ cells: [r.date || "", r.journal || "", r.piece || "", r.account || "", r.label || "", r.dueDate || "", r.lettre || "", r.debit ? _pnf(r.debit) : "", r.credit ? _pnf(r.credit) : "", _sld(solde)] }); }
  rows.push({ cells: ["", "", "", "", asOf ? ("SOLDE AU " + asOf) : "TOTAUX", "", "", _pnf(td), _pnf(tc), _sld(td - tc)], bold: true, fill: "#dfe6ec" });
  const t = mine(db.acctThirdParties, req).find(x => x.code === tp) || {};
  _acctReportOut(req, res, { landscape: true, filename: "Releve_" + tp, title: "Relevé de compte tiers", subtitle: tp + (t.name ? " - " + t.name : "") + (asOf ? " (justificatif arrêté au " + asOf + ")" : ""), to: asOf || "",
    columns: [{ h: "Date", w: 60 }, { h: "Jr", w: 34 }, { h: "Pièce", w: 64 }, { h: "Compte", w: 60 }, { h: "Libellé", w: 190 }, { h: "Échéance", w: 66 }, { h: "Let", w: 34 }, { h: "Débit", w: 88, a: "r" }, { h: "Crédit", w: 88, a: "r" }, { h: "Solde", w: 96, a: "r" }], rows });
});

module.exports = router;
module.exports.seedAccounting = seedAccounting;
module.exports.generateInvoiceEntry = generateInvoiceEntry;
module.exports.generatePayrollEntry = generatePayrollEntry;
module.exports.generateProvisionalPayrollEntry = generateProvisionalPayrollEntry;
module.exports.payrollPassationCheck = payrollPassationCheck;
module.exports.reportPDF = _acctReportPDF;
module.exports.exerciseCloseCheck = exerciseCloseCheck;
