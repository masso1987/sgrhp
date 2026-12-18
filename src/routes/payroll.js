/**
 * SGRHP - Payroll module routes (Module Paie)
 * Config (rubriques, caisses/config, bulletins modèles) + monthly runs, variable
 * elements, batch calculation, payslips (view + PDF), livre de paie, états des
 * cotisations, and period close with cumuls.  Cameroon rules via ../payroll/engine.
 */
const router = require("express").Router();
const PDFDocument = require("pdfkit");
const { db, save, id, mine, stamp } = require("../store");
const { allow } = require("../rbac");
const { audit } = require("../audit");
const _phone = require("../phone");
const { computePayslip, seniorityRate, progressive, bracketAmount } = require("../payroll/engine");
const crypto = require("crypto");
let _multer; try { _multer = require("multer"); } catch (e) { _multer = null; }
const tsUpload = _multer ? _multer({ storage: _multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } }) : { single: () => (rq, rs, nx) => nx() };
function verifySecret() {
  const st = db.settings = db.settings || {};
  if (!st.verifySecret) { st.verifySecret = crypto.randomBytes(24).toString("hex"); try { save(); } catch (e) {} }
  return st.verifySecret;
}

/* ------------------------------------------------------------------ *
 * Ouverture des paies mois par mois (séquentiel).
 * Règle métier : on ne peut ouvrir un nouveau mois que si le mois
 * précédent est CLÔTURÉ. La 1re paie est libre (amorçage) ; ensuite
 * la période à ouvrir est toujours le mois suivant la dernière paie.
 * ------------------------------------------------------------------ */
function periodAdd(period, n) {
  const [y, m] = String(period).split("-").map(Number);
  const d = new Date(Date.UTC(y, (m - 1) + n, 1));
  return d.toISOString().slice(0, 7);
}
/** Renvoie l'état d'ouverture pour un tenant : dernière paie, mois à ouvrir, blocage éventuel. */
function payOpenState(req) {
  const runs = mine(db.payRuns, req).slice().sort((a, b) => String(a.period).localeCompare(String(b.period)));
  if (!runs.length) return { hasRuns: false, latest: null, nextPeriod: null, canOpen: true, blockedBy: null };
  const latest = runs[runs.length - 1];
  const closed = latest.status === "CLOSED";
  return {
    hasRuns: true,
    latest: { id: latest.id, period: latest.period, status: latest.status },
    nextPeriod: periodAdd(latest.period, 1),
    canOpen: closed,
    blockedBy: closed ? null : { id: latest.id, period: latest.period, status: latest.status }
  };
}
function payslipSig(s) {
  const tt = (s.result && s.result.totals) || {};
  const data = [s.id, s.employeeName, s.period, Math.round(tt.netAPayer || 0)].join("|");
  return crypto.createHmac("sha256", verifySecret()).update(data).digest("hex").slice(0, 16);
}

/* Ensure collections exist (defensive for older stores). */
for (const k of ["payrollConfig", "payRubriques", "bulletinModels", "payRuns", "payslips", "payElements", "payCumuls", "payLoans", "payElementSheets", "payAcomptes", "bordereauFields", "payRegimes"])
  if (!db[k]) db[k] = [];

const money = (n) => (Math.round(n || 0)).toLocaleString("fr-FR");
function toCSV(rows) {
  const esc = (c) => { const v = c == null ? "" : String(c); return /[";\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
  return "\uFEFF" + rows.map(r => r.map(esc).join(";")).join("\r\n");
}
function sendCSV(res, name, rows) {
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${name}"`);
  res.send(toCSV(rows));
}
// Numérotation des rubriques PAR SOCIÉTÉ : chaque rubrique garde une clé interne fixe (baseCode,
// = son code d'origine) et un code affiché (code) que la société peut changer sans toucher les autres.
const rubKey = (r) => String(r.baseCode || r.code);
function codeMapOf(req) { const m = {}; for (const r of mine(db.payRubriques, req)) { const k = rubKey(r); if (k !== String(r.code)) m[k] = String(r.code); } return m; }
function keyMapOf(req) { const m = {}; for (const r of mine(db.payRubriques, req)) { const k = rubKey(r); if (k !== String(r.code)) m[String(r.code)] = k; } return m; }
const C = (req, internal) => (req ? codeMapOf(req)[internal] : null) || internal;  // clé interne -> code affiché
const keyOfCode = (req, code) => code == null ? code : ((req ? keyMapOf(req)[String(code)] : null) || String(code)); // code affiché -> clé interne
const lineKey = (l) => String(l.key || l.code);
// Complète chaque ligne d'un bulletin : key = clé interne, code = code affiché de la société.
function applyCodeMap(lines, req) {
  const fwd = codeMapOf(req), rev = keyMapOf(req);
  for (const l of lines || []) { if (l.key) continue; const c = String(l.code); if (rev[c]) l.key = rev[c]; else { l.key = c; if (fwd[c]) l.code = fwd[c]; } }
  return lines;
}

/* ============================ RÉGIMES DE PAIE ============================ *
 * Un régime = un jeu de règles de calcul nommé, dans la MÊME société et la MÊME base.
 * Cas d'usage : le droit camerounais interdit de baisser le salaire d'un salarié ; les
 * salariés historiques restent sur l'ancien mode de calcul pendant que les nouveaux
 * embauchés suivent une nouvelle convention collective.
 *  - Le régime « principal » est la configuration de la société elle-même (aucun changement
 *    pour les salariés existants).
 *  - Un régime ne stocke que ses DIFFÉRENCES avec le principal : paramètres (config),
 *    réglages de rubriques (rubriques[clé interne]) et valeurs de constantes (constantes[CODE]).
 *    Tout le reste (barèmes légaux IRPP/CNPS…) suit le principal.
 *  - Chaque salarié porte payRegimeId (absent = principal). Chaque bulletin garde le régime
 *    utilisé (result.meta.regimeId / regimeName).
 * ------------------------------------------------------------------------- */
const PRINCIPAL = "principal";
const REG_RUB_FIELDS = ["family", "formula", "base", "nombre", "taux", "tauxPat", "cnps", "impo", "sens", "active", "prorata"];
function regimeById(req, rid) { if (!rid || rid === PRINCIPAL) return null; return mine(db.payRegimes, req).find(r => r.id === rid) || null; }
function regimeOfEmp(emp, req) { return regimeById(req, emp && emp.payRegimeId); }
// Requête « vue à travers » un régime : mêmes droits et même société, règles du régime.
function baseReq(req) { return (req && Object.prototype.hasOwnProperty.call(req, "_regime")) ? Object.getPrototypeOf(req) : req; }
function regReq(req, reg) { const b = baseReq(req); if (!reg) return b; const r = Object.create(b); r._regime = reg; return r; }
const _isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
function mergeCfg(base, over) {
  const out = Object.assign({}, base);
  for (const [k, v] of Object.entries(over || {})) out[k] = (_isObj(v) && _isObj(base[k])) ? Object.assign({}, base[k], v) : v;
  return out;
}
// Ne garde que ce qui diffère du principal (les clés techniques _xxx, id et tenantId sont ignorées).
function cfgDiff(base, next) {
  const d = {};
  for (const [k, v] of Object.entries(next || {})) {
    if (k === "id" || k === "tenantId" || k.startsWith("_") || k === "defaultPayRegimeId") continue;
    if (JSON.stringify(v) !== JSON.stringify(base[k])) d[k] = JSON.parse(JSON.stringify(v));
  }
  return d;
}
function applyRubOverride(r, reg) { const o = reg && reg.rubriques && reg.rubriques[rubKey(r)]; return o ? Object.assign({}, r, o, { regimeOverride: Object.keys(o) }) : r; }
// Rubriques de la société telles que les voit le régime de la requête.
function rubsOf(req) { const list = mine(db.payRubriques, req); const reg = req && req._regime; return reg && reg.rubriques ? list.map(r => applyRubOverride(r, reg)) : list; }

function canRunPayroll(req) { return hasPayPerm(req, "payroll.run"); }
function hasPayPerm(req, perm) {
  if (require("../rbac").hasRole(req.user, "ADM", "RP")) return true;
  const u = db.users.find(x => x.id === req.user.id);
  return (((u && u.permissions) || []).includes(perm));
}

// Recompute all payslip totals from its lines (used after manual edits).
// Après correction manuelle d'un bulletin, on RECALCULE intégralement les cotisations et impôts
// (CNPS, IRPP, CAC, CFC, RAV, TDL) à partir des gains corrigés, comme le fait le moteur de calcul.
// Ainsi un bulletin corrigé reste cohérent (pas de taxes figées sur une ancienne base).
function recomputePayslip(s, req) {
  if (req) req = regReq(req, regimeById(req, s.result && s.result.meta && s.result.meta.regimeId));
  const L = s.result.lines, t = s.result.totals;
  const cfg = req ? configOf(req) : require("../payroll/engine").DEFAULT_CONFIG;
  // « Calcul au centime » (cfg.keepCentimes) : comme le moteur, aucun arrondi intermédiaire.
  const r0 = cfg.keepCentimes ? ((n) => Math.round((n || 0) * 1e6) / 1e6) : ((n) => Math.round(n || 0));
  const gains = L.filter(l => l.kind === "GAIN");
  const avs = L.filter(l => l.kind === "AVANTAGE");
  const transportTaxable = L.reduce((a, l) => a + (Number(l._transportTaxable) || 0), 0);
  const BRUT = gains.reduce((a, l) => a + (l.gain || 0), 0);
  // Avantages en nature (modèle DIPE) : imposable = MIN(taux x BASE100, montant). BASE100 = gains
  // 100% imposables (hors avantages) + fraction imposable du transport. CNPS sur montants complets.
  const _avMap = {};
  if (req) for (const a of mine(db.payAvantagesNature, req)) { if (a.active === false || !a.rubriqueCode) continue; _avMap[String(a.rubriqueCode)] = Number(a.rate != null ? a.rate : (a.impoRate != null ? a.impoRate : 0)); }
  const NETCOTI = gains.reduce((acc, l) => acc + (l.cnps ? (l.gain || 0) : 0), 0);
  const BASE100 = gains.reduce((acc, l) => acc + ((l.impo && _avMap[String(l.code)] == null) ? (l.gain || 0) : 0), 0) + transportTaxable;
  const NETIMPO = gains.reduce((acc, l) => { const rate = _avMap[String(l.code)]; if (rate != null) { const tx = Math.min(r0(rate * BASE100), l.gain || 0); l._impoPart = tx; l._impoExcluded = r0((l.gain || 0) - tx); return acc + tx; } return acc + (l.impo ? (l.gain || 0) : 0); }, 0) + transportTaxable;
  // Surcharges manuelles d'assiette (config Sage non standard), figees dans s.input au calcul.
  const _ov = (s && s.input) || {};
  const NETCOTI_EFF = (_ov.cnpsBaseOverride != null && _ov.cnpsBaseOverride !== "") ? Number(_ov.cnpsBaseOverride) : NETCOTI;
  const NETIMPO_EFF = (_ov.taxableBaseOverride != null && _ov.taxableBaseOverride !== "") ? Number(_ov.taxableBaseOverride) : NETIMPO;
  const BASECF = Math.round(NETIMPO_EFF / 1000) * 1000;
  const cnpsBase = Math.min(NETCOTI_EFF, cfg.cnps.ceiling);
  const _atCeiling = (cfg.cnps.accidentCeiling != null && cfg.cnps.accidentCeiling !== "" && Number(cfg.cnps.accidentCeiling) > 0) ? Number(cfg.cnps.accidentCeiling) : Infinity;
  const atBase = (_ov.atBaseOverride != null && _ov.atBaseOverride !== "") ? Number(_ov.atBaseOverride) : Math.min(NETCOTI_EFF, _atCeiling);
  const pvidE = r0(cnpsBase * cfg.cnps.pvidEmployee), pvidP = r0(cnpsBase * cfg.cnps.pvidEmployer);
  const pfP = r0(cnpsBase * cfg.cnps.familyEmployer), rpP = r0(atBase * cfg.cnps.workAccidentEmployer);
  const sni = Math.max(0, NETIMPO_EFF * cfg.irpp.fraisProRate - (cfg.irpp.deductPvid ? pvidE : 0) - (cfg.irpp.annualAbatement || 0) / 12);
  const irpp = r0(progressive(sni, cfg.irpp.brackets));
  const cac = r0(irpp * cfg.irpp.cacRate);
  const cfcE = r0(BASECF * cfg.cfc.employee), cfcP = r0(BRUT * cfg.cfc.employer), fneP = r0(BRUT * cfg.fne.employer);
  const salLine = gains.find(l => lineKey(l) === "1000");
  const ravBase = (s.input && s.input.ravBase != null) ? s.input.ravBase : BRUT;
  // TDL (taxe communale) : assise sur le SALAIRE DE BASE MENSUEL (non proratise). Ordre de repli :
  // tdlBase fige au calcul -> salaire de base mensuel du meta -> (defaut) ligne de salaire.
  const _meta = (s.result && s.result.meta) || {};
  const tdlBase = (s.input && s.input.tdlBase != null) ? s.input.tdlBase
    : (_meta.tdlBase != null ? _meta.tdlBase
    : (_meta.baseSalary != null ? _meta.baseSalary
    : (salLine ? (salLine.gain || 0) : BRUT)));
  const rav = bracketAmount(cfg.rav, ravBase), tdl = bracketAmount(cfg.tdl, tdlBase);
  // Réécrit les lignes statutaires (créées si absentes) pour rester cohérent avec les bases corrigées.
  const setL = (key, label, kind, patch) => { let l = L.find(x => lineKey(x) === key); if (!l) { l = { key, code: C(req, key), label, kind }; const firstCot = L.findIndex(x => x.kind === "COTIS" || x.kind === "IMPOT"); if (firstCot >= 0) L.splice(firstCot, 0, l); else L.push(l); } Object.assign(l, patch); };
  setL("5000", "CNPS Pension (PVID)", "COTIS", { base: cnpsBase, rate: cfg.cnps.pvidEmployee, retenue: pvidE, employerRate: cfg.cnps.pvidEmployer, employer: pvidP });
  setL("5010", "CNPS Prestations familiales", "COTIS", { base: cnpsBase, rate: 0, retenue: 0, employerRate: cfg.cnps.familyEmployer, employer: pfP });
  setL("5020", "CNPS Accident de travail", "COTIS", { base: atBase, rate: 0, retenue: 0, employerRate: cfg.cnps.workAccidentEmployer, employer: rpP });
  setL("5025", "IRPP", "IMPOT", { base: null, rate: 0, retenue: irpp }); // bareme par tranche : base/taux non affiches
  setL("5045", "CAC (10% IRPP)", "IMPOT", { base: irpp, rate: cfg.irpp.cacRate, retenue: cac });
  setL("5050", "Crédit Foncier (CFC)", "IMPOT", { base: BASECF, rate: cfg.cfc.employee, retenue: cfcE, employerRate: cfg.cfc.employer, employer: cfcP });
  setL("5070", "FNE", "IMPOT", { base: BRUT, rate: 0, retenue: 0, employerRate: cfg.fne.employer, employer: fneP });
  setL("5080", "Redevance audiovisuelle (RAV)", "IMPOT", { base: ravBase, rate: 0, retenue: rav });
  setL("5090", "Taxe communale (TDL)", "IMPOT", { base: tdlBase, rate: 0, retenue: tdl });
  // Totaux
  t.brutTotal = BRUT; t.netCotisable = NETCOTI_EFF; t.netImposable = NETIMPO_EFF; t.baseCF = BASECF;
  t.cnpsSalarie = pvidE; t.irpp = irpp; t.cac = cac; t.cfcSalarie = cfcE; t.rav = rav; t.tdl = tdl;
  t.totalImpots = irpp + cac + cfcE + rav + tdl;
  t.autresRetenues = L.filter(l => l.kind === "RETENUE").reduce((a, l) => a + (l.retenue || 0), 0);
  t.totalRetenues = pvidE + t.totalImpots + t.autresRetenues;
  t.cnpsPatronal = pvidP + pfP + rpP; t.cfcPatronal = cfcP; t.fnePatronal = fneP;
  t.chargesPatronales = pvidP + pfP + rpP + cfcP + fneP;
  t.netAPayer = BRUT - t.totalRetenues;
  t.coutTotalEmployeur = BRUT + t.chargesPatronales;
}
const fmtPeriod = (p) => p; // "YYYY-MM"
// N° CNPS + clé (dernier chiffre) - ex. « 3511115179 2 » (comme Sage).
function cnpsFull(emp) {
  const n = emp && emp.cnpsNumber != null ? String(emp.cnpsNumber).trim() : "";
  if (!n) return "";
  const k = emp && emp.cnpsKey != null && String(emp.cnpsKey).trim() !== "" ? String(emp.cnpsKey).trim() : "";
  return k ? `${n} ${k}` : n;
}

function periodDiff(from, to) { // whole months between "YYYY-MM" strings
  if (!from || !to) return -1;
  const [fy, fm] = from.split("-").map(Number), [ty, tm] = to.split("-").map(Number);
  return (ty - fy) * 12 + (tm - fm);
}
// Configuration vue par la requête : principal, ou principal + différences du régime.
function configOf(req) {
  const c = baseConfigOf(baseReq(req));
  const reg = req && req._regime;
  return reg ? mergeCfg(c, reg.config) : c;
}
function baseConfigOf(req) {
  let c = mine(db.payrollConfig, req)[0];
  if (!c) { c = stamp({ id: id("pcfg"), ...require("../payroll/engine").DEFAULT_CONFIG }, req); db.payrollConfig.push(c); save(); }
  // Migration unique : applique l'exonération IRPP transport par défaut aux configs anciennes (cap 0/undefined), sans écraser une valeur choisie ensuite.
  if (!c._transportExoMigrated && (c.transportExemptionCap === 0 || c.transportExemptionCap === undefined || c.transportExemptionCap === null)) {
    c.transportExemptionCap = require("../payroll/engine").DEFAULT_CONFIG.transportExemptionCap;
    c._transportExoMigrated = true; save();
  }
  // Migration : rétablit les valeurs LÉGALES de la prime d'ancienneté (4% à 2 ans, +2%/an, sans plafond).
  // Corrige les configs anciennes dont le taux/an était erroné (ex. 1%) ou plafonnées à 30%.
  if (!c._seniorityLegalMigrated) {
    const dflt = require("../payroll/engine").DEFAULT_CONFIG.seniority;
    if (!c.seniority) c.seniority = {};
    if (Number(c.seniority.perYearRate) !== 0.02) c.seniority.perYearRate = dflt.perYearRate; // 0.02
    if (Number(c.seniority.startRate) !== 0.04) c.seniority.startRate = dflt.startRate;        // 0.04
    if (Number(c.seniority.startYears) !== 2) c.seniority.startYears = dflt.startYears;        // 2
    if (Number(c.seniority.maxRate) <= 0.30) c.seniority.maxRate = dflt.maxRate;               // déplafonné
    c._seniorityLegalMigrated = true; save();
  }
  // Migration : réaligne les paramètres FISCAUX/SOCIAUX légaux (IRPP, CFC, FNE, RAV, TDL, taux CNPS)
  // sur les valeurs en vigueur, en conservant la classe accident du travail (spécifique au tenant).
  if (!c._statutoryV1Migrated) {
    const D = require("../payroll/engine").DEFAULT_CONFIG;
    const keepAccident = (c.cnps && c.cnps.workAccidentEmployer != null) ? c.cnps.workAccidentEmployer : D.cnps.workAccidentEmployer;
    c.irpp = JSON.parse(JSON.stringify(D.irpp));
    c.cfc = JSON.parse(JSON.stringify(D.cfc));
    c.fne = JSON.parse(JSON.stringify(D.fne));
    c.rav = JSON.parse(JSON.stringify(D.rav));
    c.tdl = JSON.parse(JSON.stringify(D.tdl));
    c.cnps = Object.assign({}, JSON.parse(JSON.stringify(D.cnps)), { workAccidentEmployer: keepAccident });
    c._statutoryV1Migrated = true; save();
  }
  // Migration : rétablit le BARÈME IRPP LÉGAL (tranches 10/15/25/35, abattement 30% frais pro,
  // abattement annuel 500 000, CAC 10%). Corrige les configs dont les tranches IRPP étaient
  // erronées (IRPP calculé proche de 0). Les autres barèmes (CFC/FNE/RAV/TDL/CNPS) ne sont pas touchés.
  if (!c._irppLegalV2Migrated) {
    const Dirpp = require("../payroll/engine").DEFAULT_CONFIG.irpp;
    const okBr = Array.isArray(c.irpp && c.irpp.brackets) && c.irpp.brackets.length >= 3
      && Math.abs(Number(c.irpp.brackets[0].rate) - 0.10) < 1e-6
      && Number(c.irpp.brackets[0].upTo) >= 150000 && Number(c.irpp.brackets[0].upTo) <= 170000;
    const okFp = Math.abs(Number(c.irpp && c.irpp.fraisProRate) - 0.70) < 1e-6;
    const okAb = Number(c.irpp && c.irpp.annualAbatement) === 500000;
    if (!okBr || !okFp || !okAb) { c.irpp = JSON.parse(JSON.stringify(Dirpp)); }
    c._irppLegalV2Migrated = true; save();
  }
  // Migration : la prime de salissure/salubrité est un remboursement de frais professionnel
  // -> hors assiette CNPS (comme Sage), mais reste imposable à l'IRPP. Corrige le catalogue stocké.
  if (!c._salissureCnpsMigrated) {
    let changed = 0;
    for (const r of mine(db.payRubriques, req)) {
      const isSal = rubKey(r) === "2129" || rubKey(r) === "3010" || /saliss|salubrit/i.test(r.label || "");
      if (isSal && r.cnps !== false) { r.cnps = false; if (r.impo == null) r.impo = true; changed++; }
    }
    c._salissureCnpsMigrated = true; if (changed) save(); else save();
  }
  // Migration : flags légaux de certaines rubriques (conforme Sage / droit camerounais).
  //  - Indemnité de représentation (3512) : frais professionnel -> NON imposable et NON cotisable.
  //  - Prime/indemnité d'électricité (2134) : avantage -> HORS assiette CNPS (reste imposable).
  if (!c._rubFlagsV2Migrated) {
    for (const r of mine(db.payRubriques, req)) {
      const isRepr = rubKey(r) === "3512" || /repr[ée]sentation/i.test(r.label || "");
      if (isRepr) { r.impo = false; r.cnps = false; }
      const isElec = rubKey(r) === "2134" || /[ée]lectricit/i.test(r.label || "");
      if (isElec && r.cnps !== false) { r.cnps = false; if (r.impo == null) r.impo = true; }
    }
    c._rubFlagsV2Migrated = true; save();
  }
  // Migration : libellés de rubriques toujours en MAJUSCULES (rubriques créées avant la règle).
  if (!c._rubLabelsUpperMigrated) {
    for (const r of mine(db.payRubriques, req)) if (r.label != null && r.label !== String(r.label).toUpperCase()) r.label = String(r.label).toUpperCase();
    c._rubLabelsUpperMigrated = true; save();
  }
  return c;
}
function baseSalaryOf(emp, req) {
  if (emp.salary && Number(emp.salary.base) > 0) return Number(emp.salary.base);
  const c = emp.contract || {}; const cat = c.category;
  // 1) Convention collective grid (nouvelle source de vérité) - par conventionId, sinon toute convention ayant la catégorie.
  if (cat) {
    const convs = mine(db.conventions, req);
    const byId = c.conventionId ? convs.find(x => x.id === c.conventionId) : null;
    const rowIn = (cnv) => (cnv && Array.isArray(cnv.grid) ? cnv.grid : []).find(g => g.category === cat && Number(g.baseSalary) > 0);
    let row = rowIn(byId);
    if (!row) for (const cnv of convs) { row = rowIn(cnv); if (row) break; }
    if (row) return Number(row.baseSalary);
  }
  // 2) Grille salariale héritée (catégories du référentiel).
  const g = mine(db.salaryGrid, req).find(x => x.category === cat);
  if (g && Number(g.baseSalary) > 0) return Number(g.baseSalary);
  // 3) Un élément de salaire dont le nom évoque le salaire de base.
  if (emp.salary) for (const [k, v] of Object.entries(emp.salary)) {
    if (/base/i.test(k) && Number(v) > 0) return Number(v);
  }
  return 0;
}
// Salaire MINIMUM de la catégorie (1er échelon / échelon A) - base légale de la prime d'ancienneté.
function categorielBaseA(emp, req) {
  const c = emp.contract || {}; const cat = String(c.category || "");
  const m = cat.match(/^(\d{1,2})([A-F])$/);
  if (!m) return 0; // catégorie non conventionnelle : l'appelant retombera sur le salaire de base
  const codeA = m[1] + "A";
  const convs = mine(db.conventions, req);
  const byId = c.conventionId ? convs.find(x => x.id === c.conventionId) : null;
  const rowIn = (cnv) => (cnv && Array.isArray(cnv.grid) ? cnv.grid : []).find(g => g.category === codeA && Number(g.baseSalary) > 0);
  let row = rowIn(byId);
  if (!row) for (const cnv of convs) { row = rowIn(cnv); if (row) break; }
  return row ? Number(row.baseSalary) : 0;
}
// Ancienneté en mois au titre d'une période de paie : le mois payé compte (comme Sage). Ex. embauche 09/2006, paie 07/2026 -> 239 mois = 19 ans 11 mois.
// Option « seniorityRefDay » (paramètres paie ou régime) : l'ancienneté est comptée en MOIS RÉVOLUS jusqu'au
// jour J du mois SUIVANT la paie (ex. 4 = veille d'un paiement le 5), comme un DATEDIF Excel. Vide / 0 :
// règle « le mois payé compte » ci-dessus. Le réglage est lu dans la société ET le régime de paie du salarié.
function seniorityRefDay(emp) {
  try {
    const fr = { user: { tenantId: emp.tenantId || "t1", role: "ADM" } };
    const c = configOf(regReq(fr, regimeOfEmp(emp, fr)));
    const d = Number(c.seniorityRefDay);
    return d >= 1 && d <= 28 ? d : 0;
  } catch (e) { return 0; }
}
function seniorityMonths(emp, period) {
  const hire = emp.hireDate || (emp.contract && emp.contract.startDate);
  if (!hire) return 0;
  const h = new Date(hire);
  const [y, mo] = String(period || new Date().toISOString().slice(0, 7)).split("-").map(Number);
  const refDay = seniorityRefDay(emp);
  if (refDay && !isNaN(h)) {
    const ref = new Date(Date.UTC(y, mo, refDay));            // jour J du mois suivant la paie (mo = mois suivant, base 0)
    let m = (ref.getUTCFullYear() - h.getUTCFullYear()) * 12 + (ref.getUTCMonth() - h.getUTCMonth());
    if (ref.getUTCDate() < h.getUTCDate()) m--;                // mois entamé non révolu
    return Math.max(0, m);
  }
  const m = (y - h.getFullYear()) * 12 + ((mo - 1) - h.getMonth()) + 1;
  return Math.max(0, m);
}
function seniorityLabel(emp, period) { const m = seniorityMonths(emp, period); return `${Math.floor(m / 12)} an(s) ${m % 12} mois`; }
function seniorityYears(emp, period) {
  return Math.floor(seniorityMonths(emp, period) / 12);
}
// Ancienneté en années décimales (pour le solde de tout compte : les fractions comptent).
function seniorityYearsFrac(emp, endDate) {
  const hire = emp.hireDate || (emp.contract && emp.contract.startDate);
  if (!hire) return 0;
  const end = endDate ? new Date(endDate) : new Date();
  const y = (end - new Date(hire)) / (365.25 * 24 * 3600 * 1000);
  return Math.max(0, Math.round(y * 100) / 100);
}

/** Turn variable elements for one employee/period into engine input. */
// Build the recurring salary structure from the employee's filled-in RH salary
// elements, mapped to Paie rubriques (element.rubriqueCode). This is the RH -> Paie
// bridge: amounts entered in the HR dossier drive payroll automatically each month.
function structureToInput(emp, req) {
  const elements = mine(db.salaryElements, req);
  const _rubs = rubsOf(req); const rubOf = (code) => _rubs.find(r => r.code === code);
  // Default tag -> rubrique mapping (used when an element has no explicit rubriqueCode)
  const TAG_RUB = { salary_base: C(req, "1000"), allowance_transport: C(req, "3513"), allowance_housing: C(req, "3510"),
    allowance_dirt: C(req, "2129"), bonus_performance: C(req, "2127") };
  const salary = emp.salary || {};
  const gains = []; let baseSalary = 0, transport = null;
  for (const el of elements) {
    const amount = Number(salary[el.name]);
    if (!amount) continue;
    const code = el.rubriqueCode || TAG_RUB[el.tag] || null; const rub = code ? rubOf(code) : null; const key = keyOfCode(req, code);
    if (key === "1000" || el.tag === "salary_base" || /salaire de base/i.test(el.name || "")) { baseSalary = amount; continue; }
    // La prime d'ancienneté est calculée automatiquement par le moteur (Arrêté n°019 MTPS : % du salaire minimum de la catégorie). On ignore donc toute valeur saisie manuellement (codes 1040/1055 ou libellé « ancienneté »).
    if (key === "1040" || key === "1055" || /anciennet/i.test(el.name || "")) continue;
    if (el.tag === "allowance_transport") { transport = { code: code || C(req, "3513"), label: (rub && rub.label) || el.name, amount, prorate: rubProrates(rub) }; continue; }
    gains.push({ code: code || C(req, "2000"), label: (rub && rub.label) || el.name, amount, prorate: rubProrates(rub),
      cnps: rub ? !!rub.cnps : true, impo: rub ? !!rub.impo : true });
  }
  if (!baseSalary) baseSalary = baseSalaryOf(emp, req); // fallback to the salary grid
  return { baseSalary, gains, transport };
}

function elementsToInput(emp, period, req, opts) {
  opts = opts || {};
  // 1) recurring structure from the HR dossier
  const struct = structureToInput(emp, req);
  const gains = [...struct.gains], nonTaxable = [], otherDeductions = [], avantages = [];
  const overtime = { tier1: 0, tier2: 0, tier3: 0, night: 0, hundred: 0, sundayHoliday: 0 };
  let absenceDays = 0;
  // 2) variable elements entered for this period (on top of the structure)
  const els = opts.structureOnly ? [] : mine(db.payElements, req).filter(e => e.employeeId === emp.id && e.period === period);
  const _rubsR = rubsOf(req); const _rubOf = (code) => _rubsR.find(r => String(r.code) === String(code));
  // Drapeaux fiscaux d'un élément variable : explicite sur l'élément > rubrique du référentiel > défaut.
  const _flags = (e, defImpo, defCnps) => {
    const rub = _rubOf(e.code);
    const impo = e.impo !== undefined ? (e.impo !== false) : (rub ? !!rub.impo : defImpo);
    const cnps = e.cnps !== undefined ? (e.cnps !== false) : (rub ? !!rub.cnps : defCnps);
    return { impo, cnps };
  };
  for (const e of els) {
    switch (e.type) {
      case "PRIME": { const f = _flags(e, true, true); const _r = _rubOf(e.code); const _pr = rubProrates(_r);
        if (_r && _r.family === "NON_SOUMISE") nonTaxable.push({ code: e.code, label: e.label, amount: Number(e.amount), prorate: _pr });
        else gains.push({ code: e.code, label: e.label, amount: Number(e.amount), cnps: f.cnps, impo: f.impo, prorate: _pr }); break; }
      case "INDEMNITE": { const f = _flags(e, false, false); const _r = _rubOf(e.code); const _pr = rubProrates(_r); const _fam = _r && _r.family;
        // Placement par FAMILLE : NON_SOUMISE -> éléments non soumis ; BRUT/COTISATION -> rémunération
        // (reste dans le BRUT), les cases CNPS/IRPP ne font qu'inclure/exclure des assiettes.
        // Repli (famille inconnue) : non soumis seulement si ni imposable ni cotisable.
        if (_fam === "NON_SOUMISE" || (!_fam && !f.impo && !f.cnps)) nonTaxable.push({ code: e.code, label: e.label, amount: Number(e.amount), prorate: _pr });
        else gains.push({ code: e.code, label: e.label, amount: Number(e.amount), cnps: f.cnps, impo: f.impo, prorate: _pr }); break; }
      case "ACOMPTE": otherDeductions.push({ code: e.code && String(e.code) !== "ACOMPTE" ? String(e.code) : C(req, "7000"), label: e.label || "Acompte sur salaire", amount: Number(e.amount) }); break;
      case "PRET": otherDeductions.push({ code: e.code && String(e.code) !== "PRET" ? String(e.code) : C(req, "7010"), label: e.label || "Remboursement de prêt", amount: Number(e.amount) }); break;
      case "RETENUE": otherDeductions.push({ code: e.code && String(e.code) !== "RETENUE" ? String(e.code) : C(req, "7030"), label: e.label || "Retenue diverse", amount: Number(e.amount) }); break;
      case "HS20": overtime.tier1 += Number(e.hours || 0); break;
      case "HS30": overtime.tier2 += Number(e.hours || 0); break;
      case "HS40": overtime.tier3 += Number(e.hours || 0); break;
      case "HS100": overtime.hundred += Number(e.hours || 0); break;
      case "HS50": overtime.night += Number(e.hours || 0); break; // heures supp. +50 % (même taux que la nuit)
      case "NUIT": overtime.night += Number(e.hours || 0); break;
      case "ABSENCE": absenceDays += Number(e.days || 0); break;
      case "AVANTAGE": { const f = _flags(e, true, false); const _hasAmt = e.amount != null && e.amount !== ""; avantages.push({ avId: e.avId || null, code: e.code || C(req, "4000"), label: e.label || "Avantage en nature", amount: _hasAmt ? Number(e.amount) : null, type: e.avType || e.code || null, units: e.units != null ? Number(e.units) : null, cnps: f.cnps, impo: f.impo }); break; }
      case "TREIZE": { const _senM = seniorityRate(seniorityYears(emp, period), configOf(req)); gains.push({ code: C(req, "2514"), label: e.label || "13e mois", amount: Number(e.amount) || Math.round(struct.baseSalary * (1 + _senM)), prorate: rubProrates(_rubOf(C(req, "2514"))) }); break; }
      case "RAPPEL": gains.push({ code: C(req, "2035"), label: e.label || "Rappel de salaire", amount: Number(e.amount), prorate: rubProrates(_rubOf(C(req, "2035"))) }); break;
      default: break;
    }
  }
  // Prêts avec échéancier: auto-deduct the monthly installment while within the schedule.
  if (!opts.structureOnly) for (const ln of mine(db.payLoans, req).filter(l => l.employeeId === emp.id && l.active !== false)) {
    const diff = periodDiff(ln.startPeriod, period);
    if (diff >= 0 && diff < ln.installments)
      otherDeductions.push({ code: C(req, "7010"), label: `${ln.label || "Prêt"} (${diff + 1}/${ln.installments})`, amount: Number(ln.monthlyAmount) });
  }
  // Acomptes sur salaire (registre dédié) : retenus à 100% sur le mois concerné.
  if (!opts.structureOnly) for (const ac of mine(db.payAcomptes, req).filter(a => a.employeeId === emp.id && a.period === period && a.status === "VALIDE")) {
    if (Number(ac.amount) > 0) otherDeductions.push({ code: C(req, "7000"), label: "Acompte sur salaire", amount: Number(ac.amount) });
  }
  const cfg = configOf(req);
  const joursEl = els.find(e => e.type === "JOURS");
  const stdDays = cfg.standardMonthlyDays || 30;
  const workedDays = joursEl != null ? Math.max(0, Number(joursEl.days))
    : Math.max(0, stdDays - absenceDays);
  // Paie à l'heure (cfg.payUnit = "hours") : heures travaillées du mois (élément HEURES), sinon l'horaire
  // mensuel moins les absences converties en heures (jours × horaire ÷ jours du mois).
  const HOURS = cfg.payUnit === "hours";
  const stdHours = Number(cfg.standardMonthlyHours) || 173.33;
  const heuresEl = els.find(e => e.type === "HEURES");
  const workedHours = !HOURS ? null : (heuresEl != null ? Math.max(0, Number(heuresEl.hours))
    : Math.max(0, stdHours - absenceDays * stdHours / stdDays));
  // Injection ponctuelle (calcul à l'envers) : une rubrique d'ajustement en gain imposable/cotisable.
  if (opts.extraGain && Number(opts.extraGain.amount)) {
    const g = opts.extraGain;
    gains.push({ code: g.code || C(req, "2000"), label: g.label || "Ajustement", amount: Number(g.amount), cnps: g.cnps !== false, impo: g.impo !== false });
  }
  const _anBase = categorielBaseA(emp, req);
  return {
    baseSalary: struct.baseSalary,
    ancienneteBase: _anBase > 0 ? _anBase : struct.baseSalary, // prime d'ancienneté sur le salaire minimum de la catégorie (échelon A)
    workedDays, standardDays: cfg.standardMonthlyDays || 30,
    payUnit: HOURS ? "hours" : "days", workedHours, standardHours: HOURS ? stdHours : undefined,
    seniorityYears: seniorityYears(emp, period),
    overtime, gains, nonTaxable, avantages, transport: struct.transport, otherDeductions,
    // TDL : salaire de base mensuel ; à l'heure, le moteur prend le salaire de base du mois (heures payées).
    tdlBase: HOURS ? undefined : struct.baseSalary,
    // Surcharges d'assiette par salarie (config Sage non standard) : vide = assiette legale calculee.
    cnpsBaseOverride: (emp.cnpsBaseOverride != null && emp.cnpsBaseOverride !== "") ? Number(emp.cnpsBaseOverride) : null,
    taxableBaseOverride: (emp.taxableBaseOverride != null && emp.taxableBaseOverride !== "") ? Number(emp.taxableBaseOverride) : null,
    atBaseOverride: (emp.atBaseOverride != null && emp.atBaseOverride !== "") ? Number(emp.atBaseOverride) : null,
    // RAV / TDL forfaitaires par salarié (client dont les montants ne suivent pas les barèmes) : vide = barème.
    ravAmount: (emp.ravOverride != null && emp.ravOverride !== "") ? Number(emp.ravOverride) : null,
    tdlAmount: (emp.tdlOverride != null && emp.tdlOverride !== "") ? Number(emp.tdlOverride) : null,
  };
}
function computeFor(emp, period, req, opts) {
  seedAvantagesNature(baseReq(req));
  // Régime : celui du salarié, sauf simulation explicite (opts.regime, null = principal).
  const reg = (opts && opts.regime !== undefined) ? opts.regime : regimeOfEmp(emp, req);
  req = regReq(req, reg);
  const cfg = Object.assign({}, configOf(req)); // clone : on ne persiste pas la liste sur la config
  cfg.avantagesNatureList = mine(db.payAvantagesNature, req).filter(a => a.active !== false);
  cfg.codeMap = codeMapOf(req);
  const input = elementsToInput(emp, period, req, opts);
  const result = computePayslip(input, cfg);
  applyCodeMap(result.lines, req);
  result.meta = Object.assign(result.meta || {}, { regimeId: reg ? reg.id : PRINCIPAL, regimeName: reg ? reg.name : "Régime principal" });
  return { input, result };
}
// Calcul à l'envers : trouve le montant de la rubrique d'ajustement donnant le net cible.
function reverseSolve(emp, period, req, targetNet, code, label, cnps, impo) {
  if (cnps === undefined) cnps = true; if (impo === undefined) impo = true;
  const iterations = [];
  const netFor = (amount) => {
    const { result } = computeFor(emp, period, req, { extraGain: { code, label, amount, cnps, impo } });
    return result.totals.netAPayer;
  };
  const net0 = netFor(0);
  targetNet = Number(targetNet) || 0;
  // Si le net de base dépasse déjà la cible, rien à ajouter.
  if (net0 >= targetNet) { iterations.push({ n: 1, montant: 0, net: Math.round(net0) }); return { amount: 0, net: Math.round(net0), iterations, alreadyReached: true }; }
  // Borne haute : on augmente jusqu'à dépasser la cible.
  let hi = Math.max(targetNet - net0, 1000);
  let guard = 0;
  while (netFor(hi) < targetNet && guard < 40) { hi *= 2; guard++; }
  let lo = 0, amount = hi, net = 0;
  for (let i = 0; i < 60; i++) {
    amount = (lo + hi) / 2;
    net = netFor(amount);
    iterations.push({ n: i + 1, montant: Math.round(amount), net: Math.round(net) });
    if (Math.abs(net - targetNet) < 0.5) break;
    if (net < targetNet) lo = amount; else hi = amount;
    if (hi - lo < 0.01) break;
  }
  amount = Math.round(amount);
  net = Math.round(netFor(amount));
  return { amount, net, iterations: iterations.slice(-12) };
}

// Regroupement/ordre des rubriques : par section puis par numéro de code.
function rubSection(r) {
  const n = parseInt(String(r.code), 10) || 0;
  if (r.sens === "PATRONAL") return { key: "patronal", order: 4, label: "Charges patronales" };
  // Le regroupement suit la FAMILLE choisie (modifiable) ; à défaut, on déduit de la nature (sens).
  const fam = r.family || (r.sens === "RETENUE" ? "NON_SOUMISE" : "BRUT");
  if (fam === "COTISATION") return (n >= 5025)
    ? { key: "impots", order: 3, label: "Impôts & taxes" }
    : { key: "cotisations", order: 2, label: "Cotisations sociales" };
  if (fam === "NON_SOUMISE") return { key: "retenues", order: 5, label: "Retenues & éléments non soumis" };
  return { key: "gains", order: 1, label: "Gains" }; // BRUT
}
function rubSortKey(r) { const s = rubSection(r); return s.order * 1e7 + (parseInt(String(r.code), 10) || 0); }
function sortRubriques(list) {
  return list.map(r => { const s = rubSection(r); return { ...r, section: s.key, sectionLabel: s.label, sectionOrder: s.order }; })
    .sort((a, b) => rubSortKey(a) - rubSortKey(b));
}
// Rubriques attribuées à un salarié : rubriques allouées à son portefeuille + structure + base.
function employeeRubriques(emp, req) {
  const rubs = rubsOf(regReq(req, regimeOfEmp(emp, req)));
  const byCode = (c) => rubs.find(r => String(r.code) === String(c));
  const els = mine(db.salaryElements, req);
  const pf = mine(db.portfolios, req).find(p => p.id === emp.portfolioId);
  const allowedNames = (pf && Array.isArray(pf.salaryElements) && pf.salaryElements.length) ? new Set(pf.salaryElements) : null;
  const TAG_RUB = { salary_base: C(req, "1000"), allowance_transport: C(req, "3513"), allowance_housing: C(req, "3510"), allowance_dirt: C(req, "2129"), bonus_performance: C(req, "2127") };
  const codes = new Set([C(req, "1000")]); // salaire de base toujours présent
  for (const el of els) {
    if (allowedNames && !allowedNames.has(el.name)) continue;
    const c = el.rubriqueCode || TAG_RUB[el.tag]; if (c) codes.add(String(c));
  }
  // + rubriques déjà valorisées dans la structure du salarié
  const sal = emp.salary || {};
  for (const el of els) { if (Number(sal[el.name])) { const c = el.rubriqueCode || TAG_RUB[el.tag]; if (c) codes.add(String(c)); } }
  const out = [...codes].map(byCode).filter(Boolean);
  return sortRubriques(out);
}

/* ============================ CONFIG ============================ */
router.get("/config", allow("RP", "ADM", "CD", "RJ"), (req, res) => {
  const rid = req.query.regimeId;
  if (rid && rid !== PRINCIPAL) {
    const reg = regimeById(req, rid); if (!reg) return res.status(404).json({ error: "Régime introuvable" });
    return res.json(Object.assign(configOf(regReq(req, reg)), { _regimeId: reg.id, _regimeName: reg.name, _regimeOverrides: Object.keys(reg.config || {}) }));
  }
  res.json(configOf(req));
});

router.put("/config", allow("RP", "ADM"), (req, res) => {
  const rid = req.query.regimeId || (req.body && req.body._regimeId);
  if (rid && rid !== PRINCIPAL) {
    // Paramètres d'un régime : on n'enregistre que les différences avec le principal.
    const reg = regimeById(req, rid); if (!reg) return res.status(404).json({ error: "Régime introuvable" });
    const before = JSON.parse(JSON.stringify(reg.config || {}));
    const merged = mergeCfg(configOf(regReq(req, reg)), req.body || {});
    reg.config = cfgDiff(baseConfigOf(req), merged); reg.updatedAt = new Date().toISOString();
    save();
    audit(req.user, "CONFIG_CHANGED", "PayRegime", reg.id, { name: reg.name, before, after: reg.config });
    return res.json(Object.assign(configOf(regReq(req, reg)), { _regimeId: reg.id, _regimeName: reg.name, _regimeOverrides: Object.keys(reg.config) }));
  }
  const c = configOf(req);
  const before = JSON.parse(JSON.stringify(c));
  Object.assign(c, req.body || {}, { id: c.id, tenantId: c.tenantId });
  save();
  audit(req.user, "CONFIG_CHANGED", "PayrollConfig", c.id, { before, after: c });
  res.json(c);
});

/* ===== Avantages en nature au forfait (Art. 33 CGI) - configurables & liés à une rubrique ===== */
// Avantages en nature (Art. 33 CGI) : imposable = MIN(taux x BASE100, montant de la rubrique).
// BASE100 = somme des gains 100% imposables (hors avantages). Taux forfaitaires standards :
const AVN_DEFAULTS = [
  { code: "AVLOG",  label: "Logement",             rate: 0.15, rubriqueCode: "3510", legacy: "logement" },
  { code: "AVVEH",  label: "Véhicule",             rate: 0.10, rubriqueCode: "", legacy: "vehicule" },
  { code: "AVDOM",  label: "Domestique / gardien", rate: 0.05, rubriqueCode: "", legacy: "domestique" },
  { code: "AVELEC", label: "Électricité",          rate: 0.04, rubriqueCode: "", legacy: "electricite" },
  { code: "AVEAU",  label: "Eau",                  rate: 0.02, rubriqueCode: "", legacy: "eau" },
];
// Modèle "fraction par rubrique" : une rubrique liée n'entre dans l'IRPP qu'à impoRate × montant,
// et dans la CNPS qu'à cnpsRate × montant. Aucune ligne ajoutée au bulletin ; seules les assiettes changent.
function seedAvantagesNature(req) {
  if (!mine(db.payAvantagesNature, req).length) {
    const old = (configOf(req).avantagesNature) || {};
    for (const d of AVN_DEFAULTS) {
      const r = (d.legacy && old[d.legacy] != null) ? Number(old[d.legacy]) : d.rate;
      db.payAvantagesNature.push(stamp({ id: id("avn"), code: d.code, label: d.label, rate: r, rubriqueCode: d.rubriqueCode ? C(req, d.rubriqueCode) : d.rubriqueCode, active: true, createdAt: new Date().toISOString() }, req));
    }
    save();
  }
  // Migration vers le modèle "avantage forfait" : champ unique `rate` (depuis impoRate/legacy).
  const c = configOf(req);
  if (!c._avnBikMigrated) {
    for (const a of mine(db.payAvantagesNature, req)) {
      if (a.rate == null) a.rate = (a.impoRate != null ? Number(a.impoRate) : 0);
      if (String(a.code).toUpperCase() === "AVLOG" && !a.rubriqueCode) { a.rubriqueCode = C(req, "3510"); if (!a.rate) a.rate = 0.15; }
    }
    c._avnBikMigrated = true; save();
  }
}
router.get("/avantages-nature", allow("RP", "ADM", "CD", "RJ", "GPF"), (req, res) => {
  seedAvantagesNature(req);
  res.json(mine(db.payAvantagesNature, req).slice().sort((a, b) => String(a.label).localeCompare(String(b.label))));
});
router.post("/avantages-nature", allow("RP", "ADM"), (req, res) => {
  const b = req.body || {};
  if (!b.rubriqueCode) return res.status(400).json({ error: "Rubrique liée obligatoire" });
  const code = String(b.code || ("AV" + Date.now().toString(36))).toUpperCase();
  if (mine(db.payAvantagesNature, req).some(a => String(a.code).toUpperCase() === code)) return res.status(409).json({ error: "Ce code existe déjà" });
  const rec = stamp({ id: id("avn"), code, label: String(b.label || b.rubriqueCode),
    rate: Number(b.rate != null ? b.rate : (b.impoRate != null ? b.impoRate : 0)) || 0,
    rubriqueCode: String(b.rubriqueCode), active: b.active !== false, createdAt: new Date().toISOString() }, req);
  db.payAvantagesNature.push(rec); save(); audit(req.user, "CREATED", "AvantageNature", rec.id, { code, rubriqueCode: rec.rubriqueCode });
  res.status(201).json(rec);
});
router.put("/avantages-nature/:id", allow("RP", "ADM"), (req, res) => {
  const x = mine(db.payAvantagesNature, req).find(a => a.id === req.params.id);
  if (!x) return res.status(404).json({ error: "Introuvable" });
  const b = req.body || {};
  if (b.label !== undefined) x.label = String(b.label);
  if (b.code !== undefined) x.code = String(b.code).toUpperCase();
  if (b.rate !== undefined) x.rate = Number(b.rate) || 0;
  if (b.rubriqueCode !== undefined) x.rubriqueCode = b.rubriqueCode ? String(b.rubriqueCode) : "";
  if (b.active !== undefined) x.active = !!b.active;
  save(); audit(req.user, "UPDATED", "AvantageNature", x.id, {});
  res.json(x);
});
router.delete("/avantages-nature/:id", allow("RP", "ADM"), (req, res) => {
  const x = mine(db.payAvantagesNature, req).find(a => a.id === req.params.id);
  if (!x) return res.status(404).json({ error: "Introuvable" });
  db.payAvantagesNature.splice(db.payAvantagesNature.indexOf(x), 1); save();
  audit(req.user, "DELETED", "AvantageNature", x.id, {});
  res.json({ ok: true });
});

// A rubrique is "in use" once its code appears in any computed/closed payslip.
// Such rubriques are locked: modifying them would alter already-produced payroll,
// so it requires an explicit confirmation (force) and is audited.
function rubriqueInUse(rub, req) {
  const tid = req.user.tenantId || "t1";
  return db.payslips.some(s => (s.tenantId || "t1") === tid &&
    (s.status === "CALCULATED" || s.status === "CLOSED") &&
    Array.isArray(s.result && s.result.lines) && s.result.lines.some(l => l.code === rub.code || lineKey(l) === rubKey(rub)));
}
const RUB_FIELDS = ["label", "family", "formula", "base", "nombre", "taux", "tauxPat", "cnps", "impo", "sens", "active", "prorata", "legalNature"];

router.get("/rubriques", allow("RP", "ADM", "CD", "RJ", "GPF"), (req, res) =>
  res.json(sortRubriques(rubsOf(regReq(req, regimeById(req, req.query.regimeId))).map(r => ({ ...r, label: r.label != null ? String(r.label).toUpperCase() : r.label, prorata: rubProrates(r), inUse: rubriqueInUse(r, req), legalNatureSuggested: require("../payroll/legalNature").suggestNature(r) })))));
// Rubriques attribuées à un salarié (pour le calcul à l'envers et les éléments variables), triées.
router.get("/employees/:eid/rubriques", allow("RP", "ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  const emp = mine(db.employees, req).find(e => e.id === req.params.eid);
  if (!emp) return res.status(404).json({ error: "Employé introuvable" });
  // Renvoie TOUTES les rubriques du référentiel (groupées par sens/famille), en marquant
  // d'un drapeau `mine` celles habituellement attribuées au salarié pour les afficher en premier.
  const mineCodes = new Set(employeeRubriques(emp, req).map(r => String(r.code)));
  const all = sortRubriques(rubsOf(regReq(req, regimeOfEmp(emp, req))));
  res.json(all.map(r => ({ code: r.code, label: r.label, family: r.family, sens: r.sens, cnps: !!r.cnps, impo: !!r.impo, section: r.section, sectionLabel: r.sectionLabel, formula: r.formula || null, base: r.base != null ? r.base : null, nombre: r.nombre != null ? r.nombre : null, taux: r.taux != null ? r.taux : null, prorata: rubProrates(r), mine: mineCodes.has(String(r.code)) })));
});

/* Résout la formule d'une rubrique (Nombre/Base/Taux pouvant référencer des constantes) en un montant. */
function constMapOf(req) {
  const m = {}; for (const c of mine(db.payConstantes, req)) m[String(c.code).toUpperCase()] = (c.valeur == null ? null : Number(c.valeur));
  const reg = req && req._regime;
  if (reg && reg.constantes) for (const [k, v] of Object.entries(reg.constantes)) m[String(k).toUpperCase()] = (v == null ? null : Number(v));
  return m;
}
// Constantes DYNAMIQUES dérivées du salarié (comme Sage : SALHOR = salaire horaire, SALJOURN =
// salaire journalier, NBREJOUT/NJOURP = jours de présence). Elles n'ont pas de valeur fixe stockée ;
// on les calcule ici à partir du salaire de base de l'employé pour que les rubriques (heures supp.
// sur SALHOR/SALBHOR, primes sur SALJOURN, etc.) se calculent automatiquement.
function dynamicConstMap(req, emp, opts) {
  const cm = constMapOf(req); opts = opts || {};
  if (!emp) return cm;
  const cfg = configOf(req);
  const sd = Number(cfg.standardMonthlyDays) || 30;
  const sh = Number(cfg.standardMonthlyHours) || 173.33;
  const bs = Number(baseSalaryOf(emp, req)) || 0;
  const wd = (opts.workedDays != null && opts.workedDays !== "") ? Number(opts.workedDays) : sd;
  const hourly = sh ? Math.round((bs / sh) * 100) / 100 : 0;
  const daily = sd ? Math.round((bs / sd) * 100) / 100 : 0;
  const setIfEmpty = (k, v) => { if (cm[k] == null) cm[k] = v; }; // ne pas écraser une constante réellement valorisée
  ["SALHOR", "SALHOR0", "SALHOR1", "SALBHOR", "SALHOSCH"].forEach(k => setIfEmpty(k, hourly)); // taux horaire
  ["SALJOURN", "SALJOUR", "SALJOUR1"].forEach(k => setIfEmpty(k, daily));                       // taux journalier
  ["NBREJOUT", "NJOURP", "NJOUTRAP", "NJOUNUITR"].forEach(k => setIfEmpty(k, wd));               // jours de présence
  return cm;
}
// Proratisation au prorata des jours de présence (comme la « base de calcul » de Sage).
// C'est un réglage PAR RUBRIQUE (rub.prorata), modifiable dans Paramètres > Rubriques.
// - Si rub.prorata est défini (true/false), il fait foi.
// - Sinon, valeur par défaut raisonnable : les gains sont proratisés, sauf les familles à
//   montant fixe (ancienneté, rappels, soldes, indemnités de rupture, bonus, quote-parts).
//   Les retenues/cotisations ne sont jamais proratisées ici (calculées sur base × taux).
// Règle Sage (vérifiée sur T_RUB) : une rubrique est proratisée au prorata des jours de présence
// UNIQUEMENT si sa quantité (Nombre) est une constante de JOURS travaillés/payés
// (NBREJOUT, NJOURP, NJOUTRAP, NOMJOUFE, NJOUNUITR…). Les rubriques à montant fixe (Nombre nul :
// ancienneté, rappels, primes forfaitaires) ou calculées sur des HEURES ne sont pas proratisées ici.
function _isDayCountConst(x) {
  const s = String(x == null ? "" : x).toUpperCase().trim();
  return /JOU/.test(s) && !/HEU|HS/.test(s); // contient JOUR/JOU (jours) mais pas HEU/HS (heures)
}
function defaultProrata(rub) {
  if (!rub) return false;                                  // sans rubrique -> comportement Sage : fixe
  if ((rub.sens || "GAIN") !== "GAIN") return false;       // retenues/cotisations : non applicable
  return _isDayCountConst(rub.nombre);                     // proratisé ssi Nombre = constante de jours
}
function rubProrates(rub) {
  if (rub && rub.prorata !== undefined && rub.prorata !== null) return !!rub.prorata; // réglage explicite
  return defaultProrata(rub);
}
function resolveRubrique(rub, req, ctx) {
  ctx = ctx || {}; const cm = ctx.constMap || constMapOf(req);
  const resolve = (x) => {
    if (x == null || x === "") return null;
    const sx = String(x).trim();
    if (sx !== "" && !isNaN(Number(sx))) return Number(sx);        // valeur numérique directe
    const v = cm[sx.toUpperCase()]; return v == null ? null : v;   // référence de constante
  };
  const nombre = (ctx.nombre != null && ctx.nombre !== "") ? Number(ctx.nombre) : resolve(rub.nombre);
  const base = resolve(rub.base);
  const taux = rub.taux != null && rub.taux !== "" ? Number(rub.taux) : null; // en %
  const f = String(rub.formula || "");
  let montant = 0, rate = 1;
  if (/Nombre\s*x\s*Base\s*x\s*Taux/i.test(f)) { rate = (taux || 0) / 100; montant = (nombre == null ? 1 : nombre) * (base || 0) * rate; }
  else if (/Base\s*x\s*Taux/i.test(f)) { rate = (taux || 0) / 100; montant = (base || 0) * rate; }
  else if (/Nombre\s*x\s*Base/i.test(f)) { montant = (nombre == null ? 1 : nombre) * (base || 0); }
  else { montant = base != null ? base : 0; }                     // "Montant pris tel quel" / défaut
  return { nombre: nombre, base: base, rate: taux != null ? taux / 100 : 1, taux: taux, montant: Math.round(montant), formula: rub.formula || null,
    resolvable: (base != null || nombre != null || taux != null) };
}
router.get("/rubriques/:id/eval", allow("RP", "ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  const rub = mine(db.payRubriques, req).find(r => r.id === req.params.id) || mine(db.payRubriques, req).find(r => String(r.code) === String(req.params.id));
  if (!rub) return res.status(404).json({ error: "Rubrique introuvable" });
  const ctx = {};
  const emp = req.query.employeeId ? mine(db.employees, req).find(e => e.id === req.query.employeeId) : null;
  const rq = emp ? regReq(req, regimeOfEmp(emp, req)) : req;
  const rubR = applyRubOverride(rub, rq._regime);
  if (emp) ctx.constMap = dynamicConstMap(rq, emp, { workedDays: req.query.workedDays });
  if (req.query.nombre != null && req.query.nombre !== "" && !isNaN(Number(req.query.nombre))) ctx.nombre = Number(req.query.nombre);
  res.json(Object.assign({ code: rub.code, label: rub.label }, resolveRubrique(rubR, rq, ctx)));
});

router.post("/rubriques", allow("RP", "ADM"), (req, res) => {
  const b = req.body || {};
  if (!b.code || !b.label) return res.status(400).json({ error: "Code et libellé obligatoires" });
  if (mine(db.payRubriques, req).some(r => r.code === String(b.code) || rubKey(r) === String(b.code)))
    return res.status(409).json({ error: `Le code ${b.code} existe déjà` });
  const r = stamp({ id: id("rub"), code: String(b.code), label: String(b.label).toUpperCase(), family: b.family || "BRUT",
    formula: b.formula || "Montant pris tel quel", base: b.base || null, nombre: b.nombre || null,
    taux: b.taux != null && b.taux !== "" ? Number(b.taux) : null,
    tauxPat: b.tauxPat != null && b.tauxPat !== "" ? Number(b.tauxPat) : null,
    cnps: !!b.cnps, impo: !!b.impo, sens: b.sens || "GAIN",
    prorata: (b.prorata !== undefined ? !!b.prorata : defaultProrata({ sens: b.sens || "GAIN", nombre: b.nombre })),
    active: true, system: false, createdBy: req.user.id, createdAt: new Date().toISOString() }, req);
  db.payRubriques.push(r); save();
  audit(req.user, "CREATED", "PayRubrique", r.id, { code: r.code, label: r.label });
  res.status(201).json(r);
});

router.post("/rubriques/import-catalogue", allow("RP", "ADM"), (req, res) => {
  const { CATALOGUE } = require("../payroll/seed");
  const have = new Set(mine(db.payRubriques, req).flatMap(r => [r.code, rubKey(r)]));
  let added = 0;
  for (const r of CATALOGUE) {
    if (have.has(r.code)) continue;
    db.payRubriques.push(stamp({
      id: id("rub"), code: r.code, label: String(r.label).toUpperCase(), family: r.family,
      formula: r.formula, base: r.base || null, nombre: r.nombre || null,
      taux: r.taux != null ? r.taux : null, tauxPat: r.tauxPat != null ? r.tauxPat : null,
      cnps: !!r.cnps, impo: !!r.impo, sens: r.sens || "GAIN",
      active: true, system: true, createdAt: new Date().toISOString(),
    }, req));
    added++;
  }
  if (added) save();
  audit(req.user, "IMPORTED", "PayRubrique", "catalogue", { added });
  res.json({ ok: true, added, total: mine(db.payRubriques, req).length });
});

// Recalcule les bulletins (des périodes NON clôturées) qui utilisent une rubrique donnée,
// après modification de cette rubrique (libellé, prorata, taux, flags…). Les bulletins corrigés
// manuellement (edited) ne sont PAS écrasés : ils sont comptés à part pour information.
function recomputeAffectedPayslips(req, code) {
  let recomputed = 0, skippedEdited = 0, closed = 0;
  const runById = {}; for (const r of mine(db.payRuns, req)) runById[r.id] = r;
  for (const sp of mine(db.payslips, req)) {
    const run = runById[sp.runId]; if (!run) continue;
    const lines = (sp.result && sp.result.lines) || [];
    if (!lines.some(l => String(l.code) === String(code))) continue;
    if (run.status === "CLOSED") { closed++; continue; }
    if (sp.edited) { skippedEdited++; continue; }
    const emp = mine(db.employees, req).find(e => e.id === sp.employeeId); if (!emp) continue;
    try { const { input, result } = computeFor(emp, run.period, req); sp.input = input; sp.result = result; sp.status = "CALCULATED"; sp.recomputedAt = new Date().toISOString(); recomputed++; } catch (e) {}
  }
  return { recomputed, skippedEdited, closed };
}
// Répercute un changement de code de rubrique (oldC -> newC) sur les données DE LA SOCIÉTÉ seulement.
// Les bulletins des périodes clôturées ne sont pas modifiés (ils gardent l'ancien code imprimé).
function cascadeRubriqueCode(req, oldC, newC, key) {
  const n = { elements: 0, avantages: 0, bordereauFields: 0, comptes: 0, variables: 0, bordereaux: 0, bulletins: 0 };
  const sw = (o, f) => { if (o && String(o[f]) === oldC) { o[f] = newC; return 1; } return 0; };
  for (const x of mine(db.salaryElements, req)) n.elements += sw(x, "rubriqueCode");
  for (const x of mine(db.payAvantagesNature, req)) n.avantages += sw(x, "rubriqueCode");
  for (const x of mine(db.bordereauFields, req)) n.bordereauFields += sw(x, "rubriqueCode");
  for (const x of mine(db.acctRubriqueMap, req)) n.comptes += sw(x, "code");
  for (const c of mine(db.payrollConfig, req)) sw(c.housing, "code");
  for (const x of mine(db.payElements, req)) if (!runLocked(x.period, req)) n.variables += sw(x, "code");
  for (const sh of mine(db.payElementSheets, req)) {
    if (runLocked(sh.period, req)) continue;
    let k = 0; for (const l of sh.lines || []) for (const p of l.primes || []) k += sw(p, "code");
    n.bordereaux += k ? 1 : 0;
  }
  const runById = {}; for (const r of mine(db.payRuns, req)) runById[r.id] = r;
  for (const sp of mine(db.payslips, req)) {
    const run = runById[sp.runId]; if (!run || run.status === "CLOSED") continue;
    let k = 0;
    for (const l of (sp.result && sp.result.lines) || []) if (String(l.code) === oldC) { if (!l.key) l.key = key; l.code = newC; k++; }
    const inp = sp.input || {};
    for (const arr of [inp.gains, inp.nonTaxable, inp.otherDeductions, inp.avantages]) for (const x of arr || []) k += sw(x, "code");
    k += sw(inp.transport, "code");
    n.bulletins += k ? 1 : 0;
  }
  return n;
}
router.put("/rubriques/:id", allow("RP", "ADM"), (req, res) => {
  const r = mine(db.payRubriques, req).find(x => x.id === req.params.id);
  if (!r) return res.status(404).json({ error: "Rubrique introuvable" });
  const b = req.body || {};
  const _rid = req.query.regimeId || b.regimeId;
  if (_rid && _rid !== PRINCIPAL) return putRubriqueForRegime(req, res, r, _rid);
  const inUse = rubriqueInUse(r, req);
  if (inUse && !b.force)
    return res.status(409).json({ error: "Rubrique déjà utilisée dans des bulletins calculés",
      requiresConfirmation: true,
      warning: `La rubrique « ${r.code} ${r.label} » est déjà utilisée dans des bulletins de paie calculés/clôturés. ` +
        `La modifier affectera l'ensemble de la paie et nécessitera un recalcul. Confirmez pour appliquer.` });
  const before = { ...r };
  // Le code affiché est modifiable pour toute rubrique, uniquement dans cette société : la clé interne
  // (baseCode) ne change jamais, le nouveau code est répercuté sur les données de la société.
  let renumber = null;
  if (b.code !== undefined && String(b.code).trim() && String(b.code).trim() !== String(r.code)) {
    const nc = String(b.code).trim().toUpperCase();
    if (!/^[A-Z0-9_-]{1,10}$/.test(nc)) return res.status(400).json({ error: "Code invalide (lettres, chiffres, - ou _, 10 caractères au plus)." });
    const others = mine(db.payRubriques, req).filter(x => x.id !== r.id);
    if (others.some(x => String(x.code) === nc)) return res.status(409).json({ error: `Le code ${nc} existe déjà dans cette société.` });
    if (others.some(x => rubKey(x) === nc)) return res.status(409).json({ error: `Le code ${nc} est réservé (code d'origine d'une autre rubrique de la société).` });
    if (!r.baseCode) r.baseCode = String(r.code);
    r.previousCodes = [...(r.previousCodes || []), String(r.code)];
    r.code = nc;
    renumber = cascadeRubriqueCode(req, String(before.code), nc, rubKey(r));
  }
  for (const f of RUB_FIELDS) if (b[f] !== undefined) {
    r[f] = (f === "taux" || f === "tauxPat") ? (b[f] === "" || b[f] == null ? null : Number(b[f]))
      : (f === "cnps" || f === "impo" || f === "active") ? !!b[f] : b[f];
  }
  if (r.label != null) r.label = String(r.label).toUpperCase(); // libellés de rubrique toujours en MAJUSCULES
  save();
  // Répercuter la modification sur les bulletins déjà calculés (périodes ouvertes, hors corrections manuelles).
  const recompute = recomputeAffectedPayslips(req, r.code);
  if (recompute.recomputed || renumber) save();
  if (renumber) audit(req.user, "RUBRIQUE_RENUMBERED", "PayRubrique", r.id, { from: before.code, to: r.code, baseCode: r.baseCode, ...renumber });
  audit(req.user, inUse ? "FORCED_CHANGE" : "UPDATED", "PayRubrique", r.id,
    { code: r.code, inUse, recomputed: recompute.recomputed, before: { label: before.label, taux: before.taux, cnps: before.cnps, impo: before.impo } });
  res.json({ ...r, inUse, recompute, renumber });
});

router.delete("/rubriques/:id", allow("RP", "ADM"), (req, res) => {
  const r = mine(db.payRubriques, req).find(x => x.id === req.params.id);
  if (!r) return res.status(404).json({ error: "Introuvable" });
  if (rubriqueInUse(r, req) && !(req.query.force === "1"))
    return res.status(409).json({ error: "Rubrique utilisée dans des bulletins calculés - suppression bloquée",
      requiresConfirmation: true,
      warning: `« ${r.code} ${r.label} » est utilisée dans la paie. La supprimer peut casser des recalculs. Confirmez pour supprimer.` });
  db.payRubriques.splice(db.payRubriques.indexOf(r), 1); save();
  audit(req.user, "DELETED", "PayRubrique", r.id, { code: r.code });
  res.json({ ok: true });
});

/* ============================ CONSTANTES (référentiel Sage T_CST) ============================ */
router.get("/constantes", allow("RP", "ADM", "CD", "RJ", "GPF"), (req, res) => {
  const q = String(req.query.q || "").toLowerCase().trim();
  const type = String(req.query.type || "").trim();
  let list = mine(db.payConstantes, req);
  if (q) list = list.filter(c => (`${c.code} ${c.label}`).toLowerCase().includes(q));
  if (type) list = list.filter(c => String(c.type) === type);
  list = list.slice().sort((a, b) => String(a.code).localeCompare(String(b.code), "fr", { sensitivity: "base" }));
  const reg = regimeById(req, req.query.regimeId);
  if (reg && reg.constantes) list = list.map(c => { const k = String(c.code).toUpperCase(); return Object.prototype.hasOwnProperty.call(reg.constantes, k) ? Object.assign({}, c, { valeur: reg.constantes[k], valeurPrincipal: c.valeur, regimeOverride: true }) : c; });
  res.json(list);
});
router.post("/constantes", allow("RP", "ADM"), (req, res) => {
  const b = req.body || {}; const code = String(b.code || "").trim().toUpperCase();
  if (!code) return res.status(400).json({ error: "Code constante obligatoire" });
  if (mine(db.payConstantes, req).some(c => String(c.code).toUpperCase() === code))
    return res.status(409).json({ error: `La constante ${code} existe déjà` });
  const c = stamp({ id: id("cst"), code, label: b.label || "", type: b.type || "Valeur", typeNum: b.typeNum || 4,
    valeur: b.valeur === "" || b.valeur == null ? null : Number(b.valeur),
    active: true, system: false, createdAt: new Date().toISOString() }, req);
  db.payConstantes.push(c); save();
  audit(req.user, "CREATED", "PayConstante", c.id, { code, valeur: c.valeur });
  res.status(201).json(c);
});
router.put("/constantes/:id", allow("RP", "ADM"), (req, res) => {
  const c = mine(db.payConstantes, req).find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ error: "Constante introuvable" });
  const b = req.body || {}; const before = { valeur: c.valeur, label: c.label };
  const _rid = req.query.regimeId || b.regimeId;
  if (_rid && _rid !== PRINCIPAL) {
    // Dans un régime, seule la VALEUR d'une constante peut différer du principal.
    const reg = regimeById(req, _rid); if (!reg) return res.status(404).json({ error: "Régime introuvable" });
    const k = String(c.code).toUpperCase(); reg.constantes = reg.constantes || {};
    const v = (b.valeur === "" || b.valeur == null) ? null : Number(b.valeur);
    const prev = Object.prototype.hasOwnProperty.call(reg.constantes, k) ? reg.constantes[k] : undefined;
    if (b.reset || v === (c.valeur == null ? null : Number(c.valeur))) delete reg.constantes[k]; else reg.constantes[k] = v;
    save();
    audit(req.user, "UPDATED", "PayRegime", reg.id, { constante: k, before: prev, after: reg.constantes[k] });
    const ov = Object.prototype.hasOwnProperty.call(reg.constantes, k);
    return res.json(Object.assign({}, c, ov ? { valeur: reg.constantes[k], valeurPrincipal: c.valeur, regimeOverride: true } : {}));
  }
  // Code modifiable uniquement pour une constante personnalisée (non baseline), ex. une duplication.
  if (b.code !== undefined && String(b.code).trim() && String(b.code).trim().toUpperCase() !== String(c.code).toUpperCase()) {
    const nc = String(b.code).trim().toUpperCase();
    if (c.system) return res.status(409).json({ error: "Le code d'une constante du référentiel standard ne peut pas être modifié. Dupliquez-la pour en créer une nouvelle." });
    if (mine(db.payConstantes, req).some(x => x.id !== c.id && String(x.code).toUpperCase() === nc)) return res.status(409).json({ error: `La constante ${nc} existe déjà.` });
    c.code = nc;
  }
  if (b.label !== undefined) c.label = b.label;
  if (b.type !== undefined) c.type = b.type;
  if (b.valeur !== undefined) c.valeur = (b.valeur === "" || b.valeur == null) ? null : Number(b.valeur);
  if (b.active !== undefined) c.active = !!b.active;
  save();
  audit(req.user, "UPDATED", "PayConstante", c.id, { code: c.code, before, after: { valeur: c.valeur } });
  res.json(c);
});
router.delete("/constantes/:id", allow("RP", "ADM"), (req, res) => {
  const c = mine(db.payConstantes, req).find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ error: "Introuvable" });
  if (c.system) return res.status(409).json({ error: "Constante système - désactivez-la plutôt que de la supprimer." });
  db.payConstantes.splice(db.payConstantes.indexOf(c), 1); save();
  audit(req.user, "DELETED", "PayConstante", c.id, { code: c.code });
  res.json({ ok: true });
});
router.post("/constantes/import-catalogue", allow("RP", "ADM"), (req, res) => {
  const CONSTANTES = require("../payroll/constantes.seed");
  const have = new Set(mine(db.payConstantes, req).map(c => String(c.code).toUpperCase()));
  let added = 0;
  for (const c of CONSTANTES) {
    if (have.has(String(c.code).toUpperCase())) continue;
    db.payConstantes.push(stamp({ id: id("cst"), code: c.code, label: c.label, type: c.type, typeNum: c.typeNum,
      valeur: c.valeur != null ? c.valeur : null, active: true, system: true, createdAt: new Date().toISOString() }, req));
    added++;
  }
  if (added) save();
  audit(req.user, "IMPORTED", "PayConstante", "catalogue", { added });
  res.json({ ok: true, added, total: mine(db.payConstantes, req).length });
});


/* ============================ RÉGIMES DE PAIE : API ============================ */
function putRubriqueForRegime(req, res, r, rid) {
  const reg = regimeById(req, rid); if (!reg) return res.status(404).json({ error: "Régime introuvable" });
  const b = req.body || {}; const key = rubKey(r);
  reg.rubriques = reg.rubriques || {};
  const before = Object.assign({}, reg.rubriques[key] || {});
  const o = b.reset ? {} : Object.assign({}, before);
  const norm = (f, v) => (f === "taux" || f === "tauxPat") ? (v === "" || v == null ? null : Number(v))
    : (f === "cnps" || f === "impo" || f === "active" || f === "prorata") ? !!v : v;
  const baseVal = (f) => f === "prorata" ? rubProrates(r) : (f === "cnps" || f === "impo" || f === "active") ? !!r[f] : (r[f] === undefined ? null : r[f]);
  if (!b.reset) for (const f of REG_RUB_FIELDS) if (b[f] !== undefined) {
    const v = norm(f, b[f]);
    if (JSON.stringify(v) === JSON.stringify(baseVal(f))) delete o[f]; else o[f] = v;
  }
  if (Object.keys(o).length) reg.rubriques[key] = o; else delete reg.rubriques[key];
  reg.updatedAt = new Date().toISOString();
  save();
  const recompute = recomputeAffectedPayslips(req, r.code); if (recompute.recomputed) save();
  audit(req.user, "UPDATED", "PayRegime", reg.id, { rubrique: r.code, before, after: reg.rubriques[key] || null, recomputed: recompute.recomputed });
  res.json(Object.assign({}, applyRubOverride(r, reg), { prorata: rubProrates(applyRubOverride(r, reg)), regimeId: reg.id, recompute }));
}
const _empName = (e) => [e.lastName, e.firstName].filter(Boolean).join(" ");
function regimeSummary(reg, req) {
  const emps = mine(db.employees, req);
  const isP = !reg; const rid = isP ? PRINCIPAL : reg.id;
  const n = emps.filter(e => isP ? !regimeById(req, e.payRegimeId) : e.payRegimeId === reg.id).length;
  const base = baseConfigOf(req);
  const conv = (cid) => { const c = cid ? mine(db.conventions, req).find(x => x.id === cid) : null; return c ? c.name : null; };
  return isP
    ? { id: PRINCIPAL, name: "Régime principal", principal: true, description: "Configuration de paie de la société", employees: n, isDefault: !base.defaultPayRegimeId || base.defaultPayRegimeId === PRINCIPAL, overrides: { config: 0, rubriques: 0, constantes: 0 } }
    : { id: reg.id, name: reg.name, principal: false, description: reg.description || "", conventionId: reg.conventionId || null, conventionName: conv(reg.conventionId),
        employees: n, isDefault: base.defaultPayRegimeId === reg.id, createdAt: reg.createdAt, updatedAt: reg.updatedAt || null,
        overrides: { config: Object.keys(reg.config || {}).length, rubriques: Object.keys(reg.rubriques || {}).length, constantes: Object.keys(reg.constantes || {}).length },
        config: reg.config || {}, rubriques: reg.rubriques || {}, constantes: reg.constantes || {} };
}
router.get("/regimes", allow("RP", "ADM", "CD", "RJ", "GPF"), (req, res) => {
  const list = [regimeSummary(null, req), ...mine(db.payRegimes, req).slice().sort((a, b) => String(a.name).localeCompare(String(b.name), "fr")).map(r => regimeSummary(r, req))];
  const pfs = mine(db.portfolios, req).map(p => ({ id: p.id, name: p.name, defaultPayRegimeId: p.defaultPayRegimeId || null }));
  res.json({ regimes: list, portfolios: pfs, defaultPayRegimeId: baseConfigOf(req).defaultPayRegimeId || PRINCIPAL });
});
// Créer un régime : vide (= copie du principal) ou en dupliquant un régime existant.
router.post("/regimes", allow("RP", "ADM"), (req, res) => {
  const b = req.body || {}; const name = String(b.name || "").trim();
  if (!name) return res.status(400).json({ error: "Nom du régime obligatoire" });
  if (name.toLowerCase() === "régime principal" || mine(db.payRegimes, req).some(r => String(r.name).toLowerCase() === name.toLowerCase()))
    return res.status(409).json({ error: "Un régime porte déjà ce nom" });
  let src = null;
  if (b.copyFrom && b.copyFrom !== PRINCIPAL) { src = regimeById(req, b.copyFrom); if (!src) return res.status(404).json({ error: "Régime source introuvable" }); }
  if (b.conventionId && !mine(db.conventions, req).some(c => c.id === b.conventionId)) return res.status(400).json({ error: "Convention collective inconnue" });
  const copy = (x) => JSON.parse(JSON.stringify(x || {}));
  const reg = stamp({ id: id("preg"), name, description: String(b.description || ""), conventionId: b.conventionId || (src && src.conventionId) || null,
    config: copy(src && src.config), rubriques: copy(src && src.rubriques), constantes: copy(src && src.constantes),
    copiedFrom: b.copyFrom || PRINCIPAL, createdBy: req.user.id, createdAt: new Date().toISOString() }, req);
  db.payRegimes.push(reg); save();
  audit(req.user, "CREATED", "PayRegime", reg.id, { name, copyFrom: reg.copiedFrom });
  res.status(201).json(regimeSummary(reg, req));
});
router.put("/regimes/:id", allow("RP", "ADM"), (req, res) => {
  const reg = regimeById(req, req.params.id); if (!reg) return res.status(404).json({ error: "Régime introuvable" });
  const b = req.body || {};
  if (b.name !== undefined) {
    const name = String(b.name).trim(); if (!name) return res.status(400).json({ error: "Nom du régime obligatoire" });
    if (mine(db.payRegimes, req).some(r => r.id !== reg.id && String(r.name).toLowerCase() === name.toLowerCase())) return res.status(409).json({ error: "Un régime porte déjà ce nom" });
    reg.name = name;
  }
  if (b.description !== undefined) reg.description = String(b.description || "");
  if (b.conventionId !== undefined) {
    if (b.conventionId && !mine(db.conventions, req).some(c => c.id === b.conventionId)) return res.status(400).json({ error: "Convention collective inconnue" });
    reg.conventionId = b.conventionId || null;
  }
  reg.updatedAt = new Date().toISOString(); save();
  audit(req.user, "UPDATED", "PayRegime", reg.id, { name: reg.name });
  res.json(regimeSummary(reg, req));
});
router.delete("/regimes/:id", allow("RP", "ADM"), (req, res) => {
  const reg = regimeById(req, req.params.id); if (!reg) return res.status(404).json({ error: "Régime introuvable" });
  const n = mine(db.employees, req).filter(e => e.payRegimeId === reg.id).length;
  if (n) return res.status(409).json({ error: `${n} salarié(s) sont rattachés à ce régime. Rattachez-les à un autre régime avant de le supprimer.` });
  const runById = {}; for (const r of mine(db.payRuns, req)) runById[r.id] = r;
  const openUse = mine(db.payslips, req).some(s => s.result && s.result.meta && s.result.meta.regimeId === reg.id && runById[s.runId] && runById[s.runId].status !== "CLOSED");
  if (openUse) return res.status(409).json({ error: "Des bulletins d'une paie non clôturée utilisent ce régime. Clôturez ou recalculez la paie avant de le supprimer." });
  const base = baseConfigOf(req); if (base.defaultPayRegimeId === reg.id) base.defaultPayRegimeId = null;
  for (const p of mine(db.portfolios, req)) if (p.defaultPayRegimeId === reg.id) p.defaultPayRegimeId = null;
  db.payRegimes.splice(db.payRegimes.indexOf(reg), 1); save();
  audit(req.user, "DELETED", "PayRegime", reg.id, { name: reg.name });
  res.json({ ok: true });
});
// Régime appliqué par défaut aux NOUVEAUX salariés : pour la société, ou pour un portefeuille (client).
router.put("/regimes-default", allow("RP", "ADM"), (req, res) => {
  const b = req.body || {}; const rid = b.regimeId || PRINCIPAL;
  if (rid !== PRINCIPAL && !regimeById(req, rid)) return res.status(404).json({ error: "Régime introuvable" });
  if (b.portfolioId) {
    const pf = mine(db.portfolios, req).find(p => p.id === b.portfolioId); if (!pf) return res.status(404).json({ error: "Portefeuille introuvable" });
    const before = pf.defaultPayRegimeId || null; pf.defaultPayRegimeId = (b.regimeId === null || b.regimeId === "") ? null : rid; save();
    audit(req.user, "CONFIG_CHANGED", "Portfolio", pf.id, { defaultPayRegimeBefore: before, defaultPayRegimeAfter: pf.defaultPayRegimeId });
    return res.json({ ok: true, portfolioId: pf.id, defaultPayRegimeId: pf.defaultPayRegimeId });
  }
  const base = baseConfigOf(req); const before = base.defaultPayRegimeId || PRINCIPAL;
  base.defaultPayRegimeId = rid === PRINCIPAL ? null : rid; save();
  audit(req.user, "CONFIG_CHANGED", "PayrollConfig", base.id, { defaultPayRegimeBefore: before, defaultPayRegimeAfter: rid });
  res.json({ ok: true, defaultPayRegimeId: rid });
});
// Compare le net actuel et le net sous le régime cible (structure du dossier, sans éléments variables).
function regimeImpact(req, emps, target, period) {
  return emps.map(emp => {
    const cur = regimeOfEmp(emp, req);
    let before = null, after = null, error = null;
    try { before = computeFor(emp, period, req, { structureOnly: true, regime: cur }).result.totals; after = computeFor(emp, period, req, { structureOnly: true, regime: target }).result.totals; }
    catch (e) { error = e.message; }
    const nb = before ? Math.round(before.netAPayer || 0) : null, na = after ? Math.round(after.netAPayer || 0) : null;
    const bb = before ? Math.round(before.brutTotal || 0) : null, ba = after ? Math.round(after.brutTotal || 0) : null;
    return { employeeId: emp.id, name: _empName(emp), matricule: emp.matricule || "", fromId: cur ? cur.id : PRINCIPAL, fromName: cur ? cur.name : "Régime principal",
      netBefore: nb, netAfter: na, netDiff: (nb != null && na != null) ? na - nb : null, brutBefore: bb, brutAfter: ba, brutDiff: (bb != null && ba != null) ? ba - bb : null, error };
  });
}
function _currentPeriod(req) {
  const open = mine(db.payRuns, req).filter(r => r.status !== "CLOSED").sort((a, b) => String(b.period).localeCompare(String(a.period)))[0];
  return open ? open.period : new Date().toISOString().slice(0, 7);
}
function _targetRegime(req, rid) { if (!rid || rid === PRINCIPAL) return { ok: true, reg: null }; const reg = regimeById(req, rid); return reg ? { ok: true, reg } : { ok: false }; }
router.post("/regimes/:id/impact", allow("RP", "ADM", "CD", "RJ", "GPF"), (req, res) => {
  const t = _targetRegime(req, req.params.id); if (!t.ok) return res.status(404).json({ error: "Régime introuvable" });
  const b = req.body || {}; const ids = new Set(Array.isArray(b.employeeIds) ? b.employeeIds : []);
  const emps = mine(db.employees, req).filter(e => ids.has(e.id));
  const period = b.period || _currentPeriod(req);
  res.json({ period, regimeId: req.params.id, rows: regimeImpact(req, emps, t.reg, period) });
});
// Rattacher des salariés à un régime. Bloqué si le net d'un salarié BAISSE (interdit par le Code du
// travail : pas de réduction de salaire sans accord), sauf confirmation explicite (force) tracée.
router.post("/regimes/:id/assign", allow("RP", "ADM"), (req, res) => {
  const t = _targetRegime(req, req.params.id); if (!t.ok) return res.status(404).json({ error: "Régime introuvable" });
  const b = req.body || {}; const ids = new Set(Array.isArray(b.employeeIds) ? b.employeeIds : []);
  if (!ids.size) return res.status(400).json({ error: "Aucun salarié sélectionné" });
  const emps = mine(db.employees, req).filter(e => ids.has(e.id));
  if (emps.length !== ids.size) return res.status(404).json({ error: "Salarié introuvable" });
  const period = b.period || _currentPeriod(req);
  const rows = regimeImpact(req, emps, t.reg, period);
  const decreases = rows.filter(r => r.netDiff != null && r.netDiff < 0);
  if (decreases.length && !b.force)
    return res.status(409).json({ requiresConfirmation: true, period, rows, decreases,
      error: `Le net à payer baisserait pour ${decreases.length} salarié(s). Le Code du travail interdit de réduire le salaire sans l'accord du salarié.` });
  const rid = t.reg ? t.reg.id : PRINCIPAL;
  let recomputed = 0;
  const runById = {}; for (const r of mine(db.payRuns, req)) runById[r.id] = r;
  for (const emp of emps) {
    const from = emp.payRegimeId || PRINCIPAL;
    emp.payRegimeId = t.reg ? t.reg.id : null;
    if (from !== rid) audit(req.user, decreases.some(d => d.employeeId === emp.id) ? "FORCED_CHANGE" : "UPDATED", "Employee", emp.id,
      { payRegimeFrom: from, payRegimeTo: rid, netDiff: (rows.find(r => r.employeeId === emp.id) || {}).netDiff });
    // Bulletins des paies ouvertes (non corrigés à la main) recalculés avec le nouveau régime.
    for (const sp of mine(db.payslips, req)) {
      if (sp.employeeId !== emp.id) continue; const run = runById[sp.runId];
      if (!run || run.status === "CLOSED" || sp.edited) continue;
      try { const { input, result } = computeFor(emp, run.period, req); sp.input = input; sp.result = result; sp.recomputedAt = new Date().toISOString(); recomputed++; } catch (e) {}
    }
  }
  save();
  res.json({ ok: true, assigned: emps.length, regimeId: rid, recomputed, rows });
});

/* --- Compte comptable d'une rubrique (synchronisé avec la table Rubriques→Comptes de la compta) --- */
function _armap(req) { return db.acctRubriqueMap.filter(x => (x.tenantId || "t1") === (req.user.tenantId || "t1")); }
router.get("/rubriques/:id/compte", allow("RP", "ADM", "CD"), (req, res) => {
  const r = mine(db.payRubriques, req).find(x => x.id === req.params.id);
  if (!r) return res.status(404).json({ error: "Rubrique introuvable" });
  const m = _armap(req).find(x => String(x.code) === String(r.code));
  res.json({ code: r.code, account: m ? m.account : "", label: m ? m.label : r.label, mapped: !!m });
});
router.put("/rubriques/:id/compte", allow("RP", "ADM", "CD"), (req, res) => {
  const r = mine(db.payRubriques, req).find(x => x.id === req.params.id);
  if (!r) return res.status(404).json({ error: "Rubrique introuvable" });
  const account = String((req.body && req.body.account) || "").trim();
  let m = _armap(req).find(x => String(x.code) === String(r.code));
  if (m) { m.account = account; if (!m.label) m.label = r.label; }
  else { m = stamp({ id: id("armap"), code: String(r.code), account, label: r.label }, req); db.acctRubriqueMap.push(m); }
  save();
  audit(req.user, "SYNCED", "AcctRubriqueMap", m.id, { code: r.code, account, from: "paie" });
  res.json({ code: r.code, account: m.account, label: m.label, mapped: true });
});

/* Bulletins modèles */
router.get("/models", allow("RP", "ADM", "CD", "RJ", "GPF"), (req, res) => res.json(mine(db.bulletinModels, req)));
router.post("/models", allow("RP", "ADM"), (req, res) => {
  const b = req.body || {};
  if (!b.code || !b.label) return res.status(400).json({ error: "code et libellé obligatoires" });
  const m = stamp({ id: id("bmod"), code: b.code, label: b.label, type: b.type || "Mensuel",
    monthlyHours: Number(b.monthlyHours) || 173.33, lines: b.lines || [] }, req);
  db.bulletinModels.push(m); save();
  res.status(201).json(m);
});
router.put("/models/:id", allow("RP", "ADM"), (req, res) => {
  const m = mine(db.bulletinModels, req).find(x => x.id === req.params.id);
  if (!m) return res.status(404).json({ error: "Introuvable" });
  Object.assign(m, req.body || {}, { id: m.id, tenantId: m.tenantId }); save();
  res.json(m);
});

/* ======================= VARIABLE ELEMENTS ===================== */
// Recalcule automatiquement le bulletin d'un salarié après modification d'un élément variable
// (jours travaillés, prime, heure supp., absence…) pour une période NON clôturée. Les bulletins
// corrigés manuellement (edited) ne sont pas écrasés.
// Recalcule TOUS les bulletins des periodes NON cloturees (hors bulletins corriges manuellement)
// avec le moteur courant : corrige les bulletins "perimes" calcules sous une ancienne version.
router.post("/recompute-open", allow("RP", "ADM"), (req, res) => {
  const runs = mine(db.payRuns, req);
  const force = req.query.force === "1";
  let recomputed = 0, skippedEdited = 0, closed = 0, errors = 0;
  for (const sp of mine(db.payslips, req)) {
    const run = runs.find(r => r.id === sp.runId);
    if (!run || run.status === "CLOSED") { closed++; continue; }
    if (sp.edited && !force) { skippedEdited++; continue; }
    if (sp.edited && force) sp.edited = false;
    const emp = mine(db.employees, req).find(e => e.id === sp.employeeId);
    if (!emp) continue;
    try { const { input, result } = computeFor(emp, run.period, req); sp.input = input; sp.result = result; sp.status = "CALCULATED"; sp.recomputedAt = new Date().toISOString(); recomputed++; }
    catch (e) { errors++; }
  }
  if (recomputed) save();
  audit(req.user, "RECOMPUTE_OPEN", "Payslip", "bulk", { recomputed, skippedEdited });
  res.json({ recomputed, skippedEdited, closed, errors });
});
function recomputeEmployeePayslip(req, employeeId, period) {
  const run = mine(db.payRuns, req).find(r => r.period === period && r.status !== "CLOSED");
  if (!run) return { recomputed: false };
  const sp = mine(db.payslips, req).find(x => x.runId === run.id && x.employeeId === employeeId);
  if (!sp) return { recomputed: false };
  if (sp.edited) return { recomputed: false, skippedEdited: true };
  const emp = mine(db.employees, req).find(e => e.id === employeeId);
  if (!emp) return { recomputed: false };
  try { const { input, result } = computeFor(emp, run.period, req); sp.input = input; sp.result = result; sp.status = "CALCULATED"; sp.recomputedAt = new Date().toISOString(); return { recomputed: true }; }
  catch (e) { return { recomputed: false, error: e.message }; }
}
router.get("/elements", allow("RP", "ADM", "GPF", "CD", "RJ"), (req, res) => {
  const { period, employeeId } = req.query;
  let list = mine(db.payElements, req);
  if (period) list = list.filter(e => e.period === period);
  if (employeeId) list = list.filter(e => e.employeeId === employeeId);
  res.json(list);
});
router.post("/elements", allow("RP", "ADM", "GPF"), (req, res) => {
  const r = createPayElement(req, req.body || {});
  if (r.error) return res.status(r.status).json({ error: r.error });
  res.status(201).json(r.element);
});
/* Saisie d'un élément variable de paie (route POST /elements et transferts internes, ex. pointage INOS).
 * b.extra : champs de traçabilité ajoutés tels quels (ex. { fromInosPointage: true }). opts.noSave : l'appelant enregistre. */
function createPayElement(req, b, opts) {
  opts = opts || {};
  if (!b.employeeId || !b.period || !b.type) return { status: 400, error: "employeeId, period, type obligatoires" };
  if (runLocked(b.period, req)) return { status: 409, error: "Période clôturée - saisie impossible" };
  // Hérite les drapeaux fiscaux (imposable/CNPS) de la rubrique choisie si non fournis explicitement.
  const _rub = b.code ? mine(db.payRubriques, req).find(r => String(r.code) === String(b.code)) : null;
  const _impo = b.impo !== undefined ? (b.impo !== false && b.impo !== "false") : (_rub ? !!_rub.impo : undefined);
  const _cnps = b.cnps !== undefined ? (b.cnps !== false && b.cnps !== "false") : (_rub ? !!_rub.cnps : undefined);
  const e = stamp({ id: id("pel"), employeeId: b.employeeId, period: b.period, type: b.type,
    code: b.code || b.type, label: b.label || b.type, amount: b.amount ? Number(b.amount) : undefined,
    hours: b.hours ? Number(b.hours) : undefined, days: b.days ? Number(b.days) : undefined,
    impo: _impo, cnps: _cnps,
    avId: b.avId || undefined, avType: b.avType || undefined, units: b.units != null && b.units !== "" ? Number(b.units) : undefined,
    createdBy: req.user.id, createdAt: new Date().toISOString() }, req);
  if (b.extra && typeof b.extra === "object") Object.assign(e, b.extra);
  db.payElements.push(e);
  if (opts.noSave) return { element: e };
  save();
  const rc = recomputeEmployeePayslip(req, e.employeeId, e.period); if (rc.recomputed) save();
  audit(req.user, "CREATED", "PayElement", e.id, { period: e.period, type: e.type, employeeId: e.employeeId, recomputed: rc.recomputed });
  return { element: Object.assign({}, e, { recompute: rc }) };
}
router.delete("/elements/:id", allow("RP", "ADM", "GPF"), (req, res) => {
  const el = mine(db.payElements, req).find(x => x.id === req.params.id);
  if (!el) return res.status(404).json({ error: "Introuvable" });
  if (runLocked(el.period, req)) return res.status(409).json({ error: "Période clôturée" });
  db.payElements.splice(db.payElements.indexOf(el), 1); save();
  const rc = recomputeEmployeePayslip(req, el.employeeId, el.period); if (rc.recomputed) save();
  res.json({ ok: true, recompute: rc });
});

function runLocked(period, req) {
  return mine(db.payRuns, req).some(r => r.period === period && r.status === "CLOSED");
}
/* La paie du mois a-t-elle été calculée (ou clôturée) ? Une fois calculée, le bordereau et les
   acomptes sont figés : plus de réouverture ni de modification (corrections = régularisation mois suivant). */
function runComputed(period, req) {
  return mine(db.payRuns, req).some(r => r.period === period && (r.status === "CALCULATED" || r.status === "CLOSED"));
}

/* =================================================================== *
 *  BORDEREAU D'ÉLÉMENTS DE PAIE  (contrôle GPF <-> Paie)              *
 *  - Un bordereau par client (portefeuille) et par période.          *
 *  - Le GPF saisit dans l'app (aucun import Excel) : jours de         *
 *    présence, heures supp., primes variables, acomptes.             *
 *  - À la soumission : snapshot figé + signature électronique (GPF)   *
 *    + injection des éléments variables de la période.                *
 *  - Journal d'audit strict, en annexe (append-only).                 *
 * =================================================================== */
const _cryptoB = require("crypto");
function _sheetIp(req){ try { return require("../auth").clientIp(req); } catch(e){ return ""; } }
function _sheetUA(req){ try { return require("../auth").parseUA(req.headers["user-agent"]||""); } catch(e){ return {browser:"",os:"",device:""}; } }
function _sha(obj){ return _cryptoB.createHash("sha256").update(typeof obj==="string"?obj:JSON.stringify(obj)).digest("hex"); }
/** Journalise un évènement dans le flux d'audit du bordereau (append-only) + audit global. */
function bEvent(sheet, req, action, detail){
  const ua=_sheetUA(req);
  const ev={ id:id("bev"), at:new Date().toISOString(), userId:req.user.id, userName:req.user.fullName||"", role:req.user.role,
    action, detail:detail||null, ip:_sheetIp(req), browser:ua.browser, os:ua.os, device:ua.device };
  sheet.events = sheet.events || []; sheet.events.push(ev);
  try { audit(req.user, action, "PayElementSheet", sheet.id, Object.assign({ period:sheet.period, portfolioId:sheet.portfolioId }, detail||{})); } catch(e){}
  return ev;
}
/** Signature électronique (légère mais vérifiable) : nom, rôle, horodatage, empreinte SHA-256. */
function esign(sheet, req, kind, payloadHash){
  const seq=(sheet.signatures||[]).length+1;
  const sig={ kind, seq, userId:req.user.id, name:req.user.fullName||"", role:req.user.role,
    at:new Date().toISOString(), sha256:payloadHash, ip:_sheetIp(req) };
  sheet.signatures=sheet.signatures||[]; sheet.signatures.push(sig); return sig;
}
const B_STD_DAYS = (req)=> (configOf(req).standardMonthlyDays || 30);
function empName(e){ return `${String(e.lastName||"").toUpperCase()} ${e.firstName||""}`.trim(); }
/** Ligne vierge pour un employé. */
/* Congé : à partir de la date d'embauche + convention/ancienneté, déterminer si le congé
   de l'employé est DÛ ce mois (anniversaire d'embauche, ≥ 12 mois d'ancienneté) et son droit. */
function empHireDate(e){ return e.hireDate || (e.contract && e.contract.startDate) || ""; }
/* Salaire brut moyen (SBM) : moyenne des bruts des 12 derniers bulletins (période de référence),
   repli sur le brut contractuel courant si l'historique manque. */
function sbmOf(emp, period, req){
  const slips=mine(db.payslips, req).filter(s=>s.employeeId===emp.id && s.period && (!period || s.period < period))
    .sort((a,b)=>(b.period||"").localeCompare(a.period||"")).slice(0,12);
  if(slips.length){ const tot=slips.reduce((a,s)=>a+((s.result&&s.result.totals&&s.result.totals.brutTotal)||0),0); return Math.round(tot/slips.length); }
  try{ if(baseSalaryOf(emp, req)){ const { result }=computeFor(emp, period||new Date().toISOString().slice(0,7), req); return Math.round((result&&result.totals&&result.totals.brutTotal)||0); } }catch(e){}
  return 0;
}
/* Paramètres de congé applicables à l'employé : convention (si définie) sinon config paie. */
function congeParams(emp, req){
  const cfg=(configOf(req).leave)||{};
  let baseAnnual=cfg.baseAnnual||24, allocationDivisor=cfg.allocationDivisor||12, provisionDivisor=cfg.provisionDivisor||30;
  const cid=emp && emp.contract && emp.contract.conventionId;
  const conv=cid ? mine(db.conventions, req).find(c=>c.id===cid) : null;
  if(conv && conv.conge){ const g=conv.conge;
    if(g.baseAnnualDays>0) baseAnnual=g.baseAnnualDays;
    if(g.allocationDivisor>0) allocationDivisor=g.allocationDivisor;
    if(g.provisionDivisor>0) provisionDivisor=g.provisionDivisor;
  } else if(conv && /commerce/i.test(conv.name||"")){ baseAnnual=24; allocationDivisor=12; } // CCN Commerce : 2 j/mois, allocation 1/12
  return { baseAnnual, allocationDivisor, provisionDivisor };
}
/* Calcul complet du congé : allocation annuelle (réf/diviseur) + provision mensuelle (SBM/30 x jours). */
function congeCompute(emp, period, req){
  const p=congeParams(emp, req); const sbm=sbmOf(emp, period, req);
  const refRemun=sbm*12;
  const annualAllocation=Math.round(refRemun / (p.allocationDivisor||12));
  const dailyBase=Math.round(sbm / (p.provisionDivisor||30));          // BASEC
  const joursMensuel=Math.round((p.baseAnnual/12)*100)/100;            // 1,5 ou 2
  const monthlyProvision=Math.round(dailyBase*joursMensuel);
  return { sbm, refRemun, allocationDivisor:p.allocationDivisor, provisionDivisor:p.provisionDivisor,
    baseAnnual:p.baseAnnual, joursMensuel, dailyBase, annualAllocation, monthlyProvision };
}

function congeInfo(emp, period, req){
  const hire = empHireDate(emp);
  if(!hire || !/^\d{4}-\d{2}$/.test(period||"")) return { due:false, hireDate:hire||"", entitlementDays:null, accruedDays:null, seniorityYears:0 };
  const hMonth = new Date(hire).getMonth()+1;
  const [y,mo] = period.split("-").map(Number);
  const months = seniorityMonths(emp, period);
  const due = months>=12 && mo===hMonth;
  let bal={}; try{ bal=require("./hr").leaveBalance(emp); }catch(e){ bal={}; }
  const calc = congeCompute(emp, period, req);
  return { due, hireDate:hire, anniversaryMonth:hMonth, seniorityYears:Math.floor(months/12), seniorityLabel:seniorityLabel(emp, period),
    entitlementDays: bal.annualEntitlement!=null?bal.annualEntitlement:null, accruedDays: bal.accrued!=null?bal.accrued:null,
    remainingDays: bal.remaining!=null?bal.remaining:null, majoration: bal.majoration||0,
    sbm:calc.sbm, allocationDivisor:calc.allocationDivisor, annualAllocation:calc.annualAllocation, monthlyProvision:calc.monthlyProvision, dailyBase:calc.dailyBase, suggestedAllocation:calc.annualAllocation };
}

function blankLine(e, req){
  return { employeeId:e.id, matricule:e.matricule||e.id.slice(-6), name:empName(e),
    category:(e.contract&&e.contract.category)||"", contrat:(e.contract&&e.contract.type)||"", hireDate:empHireDate(e),
    joursPresence:B_STD_DAYS(req), absence:0, hs120:0, hs130:0, hs140:0, hsNuit:0, congeAmount:0,
    custom:{} /* {fieldKey: value} colonnes personnalisées */, primes:[] /* {code,label,amount,cnps,impo} */ };
}
/** Échéance de prêt du mois pour un employé (lecture seule, depuis payLoans). */
function loanEcheance(empId, period, req){
  let tot=0; const detail=[];
  for (const ln of mine(db.payLoans, req).filter(l => l.employeeId===empId && l.active!==false)){
    const diff=periodDiff(ln.startPeriod, period);
    if (diff>=0 && diff<ln.installments){ tot+=Number(ln.monthlyAmount)||0; detail.push({label:ln.label||"Prêt", n:diff+1, of:ln.installments, amount:Number(ln.monthlyAmount)||0}); }
  }
  return { total:tot, detail };
}
function sheetOut(sheet, req){
  const out=Object.assign({}, sheet);
  const _empById={}; mine(db.employees, req).forEach(e=>{ _empById[e.id]=e; });
  const _dispNom=(e)=>(String((e&&e.lastName)||"").toUpperCase()+" "+((e&&e.firstName)||"")).trim().toLowerCase();
  out.lines=(sheet.lines||[]).slice().sort((a,b)=>_dispNom(_empById[a.employeeId]).localeCompare(_dispNom(_empById[b.employeeId]), "fr", {sensitivity:"base"})).map(l => { const emp=_empById[l.employeeId]||{}; const ci=congeInfo(emp, sheet.period, req);
    return Object.assign({}, l, { loan:loanEcheance(l.employeeId, sheet.period, req), acompte:acompteTotalAll(l.employeeId, sheet.period, req), acompteValide:acompteTotal(l.employeeId, sheet.period, req),
      hireDate:l.hireDate||empHireDate(emp), anciennete:seniorityLabel(emp, sheet.period), conge:ci }); });
  const pf=mine(db.portfolios, req).find(p=>p.id===sheet.portfolioId);
  out.portfolioName=pf?pf.name:"(tous)";
  out.fields=fieldsForSheet(req, sheet.portfolioId).map(f=>({key:f.key,label:f.label,kind:f.kind,rubriqueCode:f.rubriqueCode,overtimeType:f.overtimeType}));
  return out;
}
function findSheet(req, sid){ return mine(db.payElementSheets, req).find(s=>s.id===sid); }
function canSignBAP(req){ return require("../rbac").hasRole(req.user, "CD","ADM","RJ"); } // Bon à payer : CD, ADM (audit) ou RJ


/* =================================================================== *
 *  CHAMPS PERSONNALISÉS DU BORDEREAU (colonnes supplémentaires)       *
 *  L'admin définit des colonnes en plus (par client ou pour tous),    *
 *  chacune MAPPÉE à une rubrique de paie -> injectée en paie et        *
 *  contrôlée. kind AMOUNT -> prime (rubriqueCode) ; HOURS -> HS/nuit.   *
 * =================================================================== */
function fieldsForSheet(req, portfolioId){
  return mine(db.bordereauFields, req).filter(f => f.active!==false && (!f.portfolioId || f.portfolioId===portfolioId))
    .sort((a,b)=>(a.order||0)-(b.order||0));
}
/* Bordereaux désactivables par société : fonctionnalité « bordereaux » décochée par le super-administrateur
 * (tenant.disabledFeatures, écran Sociétés → fonctionnalités). Ex. INOS SARL, dont les heures viennent du pointage :
 * évite que les heures supplémentaires arrivent deux fois en paie. */
const _bordTenant = (req) => (db.tenants || []).find(t => t.id === ((req.user && req.user.tenantId) || "t1"));
router.use(["/bordereaux", "/bordereau-fields"], (req, res, next) => {
  const t = _bordTenant(req);
  if (t && (t.disabledFeatures || []).includes("bordereaux")) return res.status(403).json({ error: "Bordereaux désactivés pour votre organisation - contactez le super-administrateur." });
  next();
});
router.get("/bordereau-fields", allow("RP","ADM","GPF","CD","RJ"), (req,res)=>{
  const { portfolioId } = req.query;
  let list=mine(db.bordereauFields, req);
  if(portfolioId!=null) list=list.filter(f=>!f.portfolioId || f.portfolioId===portfolioId);
  const rubs=mine(db.payRubriques, req);
  res.json(list.sort((a,b)=>(a.order||0)-(b.order||0)).map(f=>Object.assign({}, f,
    { rubriqueLabel:(rubs.find(r=>String(r.code)===String(f.rubriqueCode))||{}).label||"" })));
});
router.post("/bordereau-fields", allow("ADM"), (req,res)=>{
  const b=req.body||{};
  if(!b.label) return res.status(400).json({error:"Libellé requis"});
  const kind = b.kind==="HOURS" ? "HOURS" : "AMOUNT";
  if(kind==="AMOUNT" && !b.rubriqueCode) return res.status(400).json({error:"Rubrique requise pour un montant"});
  if(kind==="HOURS" && !["HS20","HS30","HS40","HS100","NUIT"].includes(b.overtimeType)) return res.status(400).json({error:"Type d'heures requis (HS20/HS30/HS40/HS100/NUIT)"});
  const key = "c_"+id("f").slice(-6);
  const f=stamp({ id:id("bfld"), key, label:String(b.label).slice(0,40), kind,
    rubriqueCode: kind==="AMOUNT"?String(b.rubriqueCode):"", overtimeType: kind==="HOURS"?b.overtimeType:"",
    portfolioId: b.portfolioId||"", order: Number(b.order)||0, active:true, createdAt:new Date().toISOString() }, req);
  db.bordereauFields.push(f); save(); audit(req.user,"CREATED","BordereauField",f.id,{label:f.label});
  res.status(201).json(f);
});
router.put("/bordereau-fields/:id", allow("ADM"), (req,res)=>{
  const f=mine(db.bordereauFields, req).find(x=>x.id===req.params.id); if(!f) return res.status(404).json({error:"Introuvable"});
  const b=req.body||{};
  if(b.label!=null) f.label=String(b.label).slice(0,40);
  if(b.rubriqueCode!=null) f.rubriqueCode=String(b.rubriqueCode);
  if(b.overtimeType!=null) f.overtimeType=b.overtimeType;
  if(b.portfolioId!=null) f.portfolioId=b.portfolioId;
  if(b.order!=null) f.order=Number(b.order)||0;
  if(b.active!=null) f.active=!!b.active;
  save(); res.json(f);
});
router.delete("/bordereau-fields/:id", allow("ADM"), (req,res)=>{
  const f=mine(db.bordereauFields, req).find(x=>x.id===req.params.id); if(!f) return res.status(404).json({error:"Introuvable"});
  db.bordereauFields.splice(db.bordereauFields.indexOf(f),1); save(); res.json({ok:true});
});

/* --- Liste --- */
router.get("/bordereaux", allow("RP","ADM","GPF","CD","RJ"), (req,res)=>{
  const { period, portfolioId } = req.query;
  let list=mine(db.payElementSheets, req);
  if(period) list=list.filter(s=>s.period===period);
  if(portfolioId) list=list.filter(s=>s.portfolioId===portfolioId);
  const pfs=mine(db.portfolios, req);
  const _pfn=(pid)=>((pfs.find(p=>p.id===pid)||{}).name||"").toLowerCase();
  res.json(list.slice().sort((a,b)=>(b.period||"").localeCompare(a.period||"") || _pfn(a.portfolioId).localeCompare(_pfn(b.portfolioId),"fr",{sensitivity:"base"}) || (a.seq||1)-(b.seq||1)).map(s=>({
    id:s.id, period:s.period, portfolioId:s.portfolioId, portfolioName:(pfs.find(p=>p.id===s.portfolioId)||{}).name||"(tous)",
    kind:s.kind||"PRINCIPAL", seq:s.seq||1,
    status:s.status, lineCount:(s.lines||[]).length, submittedBy:s.submittedByName||null, submittedAt:s.submittedAt||null,
    bapBy:s.bapByName||null, bapAt:s.bapAt||null, controlStatus:(s.control&&s.control.status)||null })));
});

/* --- Alerte congés dus (par période) : pour GPF & Paie --- */
router.get("/conge-alerts", allow("RP","ADM","GPF","CD","RJ"), (req,res)=>{
  const period = (req.query.period||"").trim() || new Date().toISOString().slice(0,7);
  if(!/^\d{4}-\d{2}$/.test(period)) return res.status(400).json({error:"Période AAAA-MM"});
  const pfById={}; mine(db.portfolios, req).forEach(p=>{ pfById[p.id]=p.name; });
  const sheets = mine(db.payElementSheets, req).filter(s=>s.period===period);
  const handled = {}; // employeeId -> true if a bordereau line has congeAmount>0
  for(const sh of sheets) for(const l of (sh.lines||[])) if(Number(l.congeAmount)>0) handled[l.employeeId]=true;
  const rows=[];
  for(const e of mine(db.employees, req)){
    if((e.status||"").toUpperCase()==="ARCHIVED") continue;
    const ci=congeInfo(e, period, req);
    if(!ci.due) continue;
    rows.push({ employeeId:e.id, name:`${String(e.lastName||"").toUpperCase()} ${e.firstName||""}`.trim(), matricule:e.matricule||"",
      portfolio: pfById[e.portfolioId]||"", hireDate:ci.hireDate, seniority:ci.seniorityLabel,
      entitlementDays:ci.entitlementDays, accruedDays:ci.accruedDays, handled: !!handled[e.id] });
  }
  rows.sort((a,b)=>String(a.portfolio).localeCompare(String(b.portfolio))||String(a.name).localeCompare(String(b.name)));
  res.json({ period, count:rows.length, pending:rows.filter(r=>!r.handled).length, rows });
});

/* --- Calcul du congé d'un employé (détail) : SBM, diviseur, allocation annuelle, provision --- */
router.get("/conge-calc", allow("RP","ADM","GPF","CD","RJ"), (req,res)=>{
  const { employeeId, period } = req.query;
  const e=mine(db.employees, req).find(x=>x.id===employeeId); if(!e) return res.status(404).json({error:"Employé introuvable"});
  const per=(period||"").trim()||new Date().toISOString().slice(0,7);
  const calc=congeCompute(e, per, req); const info=congeInfo(e, per, req);
  const conv=(e.contract&&e.contract.conventionId)?mine(db.conventions, req).find(c=>c.id===e.contract.conventionId):null;
  res.json(Object.assign({ employeeId:e.id, name:`${String(e.lastName||"").toUpperCase()} ${e.firstName||""}`.trim(), period:per,
    convention: conv?conv.name:"(config paie)", due:info.due, hireDate:info.hireDate, seniority:info.seniorityLabel,
    entitlementDays:info.entitlementDays, accruedDays:info.accruedDays }, calc));
});

/* --- Détail --- */
router.get("/bordereaux/:id", allow("RP","ADM","GPF","CD","RJ"), (req,res)=>{
  const s=findSheet(req, req.params.id); if(!s) return res.status(404).json({error:"Bordereau introuvable"});
  res.json(sheetOut(s, req));
});

/* --- Création (un par client/période) : amorce les lignes depuis le roster du portefeuille --- */
router.post("/bordereaux", allow("RP","ADM","GPF"), (req,res)=>{
  const b=req.body||{}; const period=(b.period||"").trim(); const portfolioId=(b.portfolioId||"").trim();
  if(!/^\d{4}-\d{2}$/.test(period)) return res.status(400).json({error:"Période attendue au format AAAA-MM"});
  if(!portfolioId) return res.status(400).json({error:"Client (portefeuille) obligatoire"});
  if(runLocked(period, req)) return res.status(409).json({error:"Période clôturée - création impossible"});
  const existing=mine(db.payElementSheets, req).filter(s=>s.period===period && s.portfolioId===portfolioId);
  const wantComplementaire=!!(b.complementaire===true || b.complementaire==="true");
  if(existing.length && !wantComplementaire)
    return res.status(409).json({error:"Un bordereau existe déjà pour ce client et cette période. Utilisez « Bordereau complémentaire » pour ajouter ou corriger des éléments après coup."});
  if(!existing.length && wantComplementaire)
    return res.status(409).json({error:"Aucun bordereau principal pour ce client/période - créez d'abord le bordereau initial."});
  let lines, kind, seq;
  if(wantComplementaire){
    // Complémentaire (régularisation) : reprend les lignes du dernier bordereau de la période
    // (valeurs pré-remplies), modifiables. À la soumission, il remplace les éléments injectés et recalcule.
    const last=existing.slice().sort((a,b)=>(a.seq||1)-(b.seq||1)).pop();
    lines=JSON.parse(JSON.stringify(last.lines||[]));
    kind="COMPLEMENTAIRE"; seq=(existing.reduce((m,x)=>Math.max(m,x.seq||1),1))+1;
  } else {
    const emps=mine(db.employees, req).filter(e=>(e.status||"").toUpperCase()!=="ARCHIVED" && e.portfolioId===portfolioId).sort((a,b)=>_empNomKey(a).localeCompare(_empNomKey(b), "fr", {sensitivity:"base"}));
    lines=emps.map(e=>blankLine(e, req)); kind="PRINCIPAL"; seq=1;
  }
  const s=stamp({ id:id("bord"), period, portfolioId, status:"BROUILLON", kind, seq,
    lines, signatures:[], events:[], control:null,
    createdBy:req.user.id, createdByName:req.user.fullName||"", createdAt:new Date().toISOString() }, req);
  db.payElementSheets.push(s);
  bEvent(s, req, wantComplementaire?"BORDEREAU_COMPLEMENTAIRE_CREE":"BORDEREAU_CREE", { employes:lines.length, seq });
  save(); res.status(201).json(sheetOut(s, req));
});

/* --- Enregistrer les lignes (brouillon) --- */
router.put("/bordereaux/:id/lines", allow("RP","ADM","GPF"), (req,res)=>{
  const s=findSheet(req, req.params.id); if(!s) return res.status(404).json({error:"Bordereau introuvable"});
  if(s.status!=="BROUILLON") return res.status(409).json({error:"Bordereau déjà soumis - modification impossible. Il faut le rouvrir."});
  if(runLocked(s.period, req)) return res.status(409).json({error:"Période clôturée"});
  const incoming=Array.isArray(req.body&&req.body.lines)?req.body.lines:[];
  const byId={}; incoming.forEach(l=>{ if(l&&l.employeeId) byId[l.employeeId]=l; });
  const D=B_STD_DAYS(req); const clean=(n,min,max)=>{ n=Number(n)||0; if(n<min)n=min; if(max!=null&&n>max)n=max; return n; };
  let changes=0;
  for(const line of s.lines){
    const nu=byId[line.employeeId]; if(!nu) continue;
    const before=JSON.stringify(line);
    line.joursPresence=clean(nu.joursPresence, 0, 31);
    line.absence=clean(nu.absence, 0, 31);
    line.hs120=clean(nu.hs120,0,null); line.hs130=clean(nu.hs130,0,null); line.hs140=clean(nu.hs140,0,null); line.hsNuit=clean(nu.hsNuit,0,null);
    line.congeAmount=clean(nu.congeAmount,0,null);
    line.primes=Array.isArray(nu.primes)?nu.primes.filter(p=>p&&p.label&&Number(p.amount)>0).map(p=>({code:String(p.code||C(req,"2000")).slice(0,10), label:String(p.label).slice(0,40), amount:Math.round(Number(p.amount)), cnps:p.cnps!==false, impo:p.impo!==false})):[];
    if(nu.custom && typeof nu.custom==="object"){ line.custom=line.custom||{}; const defs=fieldsForSheet(req, s.portfolioId); for(const d of defs){ const v=Number(nu.custom[d.key]); line.custom[d.key]=Number.isFinite(v)&&v>0?v:0; } }
    if(JSON.stringify(line)!==before) changes++;
  }
  bEvent(s, req, "BORDEREAU_LIGNES_MAJ", { lignesModifiees:changes });
  save(); res.json(sheetOut(s, req));
});

/* --- Rouvrir un brouillon soumis (avant contrôle) — GPF/ADM --- */
router.post("/bordereaux/:id/reopen", allow("GPF","ADM","CD"), (req,res)=>{
  const s=findSheet(req, req.params.id); if(!s) return res.status(404).json({error:"Bordereau introuvable"});
  if(s.status==="BON_A_PAYER") return res.status(409).json({error:"Bordereau validé « Bon à payer » - réouverture interdite."});
  if(s.status==="BROUILLON") return res.json(sheetOut(s, req));
  const _computed=runComputed(s.period, req);
  if(_computed){
    // Après calcul de la paie, la réouverture n'est ouverte qu'à l'ADM / CD (dérogation tracée).
    // Le GPF passe par un bordereau complémentaire (régularisation).
    if(!require("../rbac").hasRole(req.user, "ADM","CD"))
      return res.status(409).json({error:"La paie de cette période a déjà été calculée. Créez un « bordereau complémentaire » pour ajouter ou corriger des éléments (il recalculera les bulletins concernés)."});
  }
  s.status="BROUILLON"; s.control=null;
  bEvent(s, req, "BORDEREAU_ROUVERT", { motif:(req.body&&req.body.reason)||"", apresCalcul:_computed });
  save(); res.json(sheetOut(s, req));
});

/* --- Supprimer un bordereau (GPF/ADM) — impossible si « Bon à payer » --- */
router.delete("/bordereaux/:id", allow("GPF","ADM","CD"), (req,res)=>{
  const s=findSheet(req, req.params.id); if(!s) return res.status(404).json({error:"Bordereau introuvable"});
  if(s.status==="BON_A_PAYER") return res.status(409).json({error:"Bordereau validé « Bon à payer » - suppression interdite."});
  if(runLocked(s.period, req)) return res.status(409).json({error:"Période clôturée"});
  // retirer les éléments variables injectés par ce bordereau
  const empIds=new Set((s.lines||[]).map(l=>l.employeeId));
  db.payElements=db.payElements.filter(e=>!(empIds.has(e.employeeId) && e.period===s.period && (e.tenantId||"t1")===(s.tenantId||"t1") && e.bordereauId===s.id));
  audit(req.user, "DELETED", "PayElementSheet", s.id, { period:s.period, portfolioId:s.portfolioId });
  db.payElementSheets.splice(db.payElementSheets.indexOf(s),1); save();
  res.json({ ok:true });
});

/** Injecte les éléments variables de la période pour les employés du bordereau (remplace les précédents issus du bordereau). */
function pushElementsFromSheet(s, req){
  const empIds=new Set(s.lines.map(l=>l.employeeId));
  db.payElements=db.payElements.filter(e=>!(empIds.has(e.employeeId) && e.period===s.period && (e.tenantId||"t1")===(s.tenantId||"t1") && e.fromBordereau));
  const add=(rec)=>{ db.payElements.push(stamp(Object.assign({id:id("pe"), period:s.period, fromBordereau:true, bordereauId:s.id, createdBy:req.user.id, createdAt:new Date().toISOString()}, rec), req)); };
  for(const l of s.lines){
    add({ employeeId:l.employeeId, type:"JOURS", days:Number(l.joursPresence)||0, label:"Jours de présence" });
    if(Number(l.absence)>0) add({ employeeId:l.employeeId, type:"ABSENCE", days:Number(l.absence), label:"Absence" });
    if(Number(l.hs120)>0) add({ employeeId:l.employeeId, type:"HS20", hours:Number(l.hs120), label:"HS 120%" });
    if(Number(l.hs130)>0) add({ employeeId:l.employeeId, type:"HS30", hours:Number(l.hs130), label:"HS 130%" });
    if(Number(l.hs140)>0) add({ employeeId:l.employeeId, type:"HS40", hours:Number(l.hs140), label:"HS 140%" });
    if(Number(l.hsNuit)>0) add({ employeeId:l.employeeId, type:"NUIT", hours:Number(l.hsNuit), label:"Heures de nuit" });
    for(const p of (l.primes||[])){
      add({ employeeId:l.employeeId, type:"PRIME", code:String(p.code||C(req,"2000")), amount:Math.round(Number(p.amount)), label:p.label, cnps:p.cnps!==false, impo:p.impo!==false });
    }
    if(Number(l.congeAmount)>0){ add({ employeeId:l.employeeId, type:"PRIME", code:C(req,"3702"), amount:Math.round(Number(l.congeAmount)), label:"Congés annuels (allocation)", cnps:true, impo:true, conge:true }); }
    // colonnes personnalisées -> éléments mappés (rubrique/heures)
    const _defs=fieldsForSheet(req, s.portfolioId); const _rubs=mine(db.payRubriques, req);
    for(const d of _defs){ const v=Number((l.custom||{})[d.key]); if(!(v>0)) continue;
      if(d.kind==="HOURS"){ add({ employeeId:l.employeeId, type:d.overtimeType, hours:v, label:d.label, fieldKey:d.key }); }
      else { const rub=_rubs.find(r=>String(r.code)===String(d.rubriqueCode))||{}; add({ employeeId:l.employeeId, type:"PRIME", code:String(d.rubriqueCode||C(req,"2000")), amount:Math.round(v), label:d.label, cnps:!!rub.cnps, impo:!!rub.impo, fieldKey:d.key }); }
    }
  }
}

/* --- Soumettre & signer (GPF) : fige le snapshot + signe + injecte les éléments --- */
router.post("/bordereaux/:id/submit", allow("RP","ADM","GPF"), (req,res)=>{
  const s=findSheet(req, req.params.id); if(!s) return res.status(404).json({error:"Bordereau introuvable"});
  if(s.status!=="BROUILLON") return res.status(409).json({error:"Bordereau déjà soumis."});
  if(runLocked(s.period, req)) return res.status(409).json({error:"Période clôturée"});
  if(!(s.lines||[]).length) return res.status(400).json({error:"Bordereau vide - aucun employé."});
  // snapshot figé (référence du contrôle)
  s.snapshot=JSON.parse(JSON.stringify(s.lines));
  s.snapshotHash=_sha(s.snapshot);
  s.status="SOUMIS";
  s.submittedBy=req.user.id; s.submittedByName=req.user.fullName||""; s.submittedAt=new Date().toISOString();
  const sig=esign(s, req, "SOUMISSION", s.snapshotHash);
  pushElementsFromSheet(s, req);
  // Si la paie de la période est déjà calculée (run ouvert), recalculer les bulletins concernés
  // afin qu'un bordereau complémentaire / corrigé se répercute immédiatement sur les paies.
  let _recalc=0;
  if(runComputed(s.period, req) && !runLocked(s.period, req)){
    for(const l of s.lines){ if(recomputeEmployeeOpenRun(req, s.period, l.employeeId)) _recalc++; }
  }
  bEvent(s, req, "BORDEREAU_SOUMIS_SIGNE", { empreinte:s.snapshotHash.slice(0,16), signature:sig.seq, employes:s.lines.length, bulletinsRecalcules:_recalc });
  save(); res.json(sheetOut(s, req));
});

/* --- Journal d'audit (timeline) --- */
router.get("/bordereaux/:id/audit", allow("RP","ADM","GPF","CD","RJ"), (req,res)=>{
  const s=findSheet(req, req.params.id); if(!s) return res.status(404).json({error:"Bordereau introuvable"});
  res.json({ events:(s.events||[]).slice().reverse(), signatures:s.signatures||[], snapshotHash:s.snapshotHash||null });
});
/* --- PDF du bordereau : éléments de salaire (comme l'Excel) + éléments variables + traçabilité --- */
router.get("/bordereaux/:id/pdf", allow("RP","ADM","GPF","CD","RJ"), (req,res)=>{
  const s=findSheet(req, req.params.id); if(!s) return res.status(404).json({error:"Bordereau introuvable"});
  const tenant=(db.tenants||[]).find(t=>(t.id)===(s.tenantId||"t1"))||{name:"Entreprise"};
  const pf=mine(db.portfolios, req).find(p=>p.id===s.portfolioId);
  const F=(n)=>{ n=Math.round(Number(n)||0); return n?String(n).replace(/\B(?=(\d{3})+(?!\d))/g," "):""; };
  const empById={}; mine(db.employees, req).forEach(e=>{ empById[e.id]=e; });
  // Construire la structure salariale par employé + l'union ordonnée des libellés de primes structurelles
  const struct={}; const gainLabels=[];
  for(const l of s.lines){ const e=empById[l.employeeId]; if(!e){ struct[l.employeeId]={base:0,gains:[],transport:0}; continue; }
    const st=structureToInput(e, req);
    const gains=(st.gains||[]).map(g=>({label:g.label||g.code||"Prime", amount:Number(g.amount)||0}));
    for(const g of gains) if(!gainLabels.includes(g.label)) gainLabels.push(g.label);
    struct[l.employeeId]={ base:Number(st.baseSalary)||0, gains, transport:(st.transport&&Number(st.transport.amount))||0 };
  }
  const gCols=gainLabels.slice(0,10); // borne raisonnable
  // Colonnes : fixes + salaire + variables
  const cols=[{h:"N°",w:18,a:"l"},{h:"Nom",w:110,a:"l"},{h:"Contrat",w:34,a:"l"},{h:"Cat",w:24,a:"l"},{h:"Embauche",w:50,a:"l",kind:"hire"},{h:"Anc.",w:60,a:"l",kind:"anc"},{h:"Sal. base",w:48,a:"r"}];
  gCols.forEach(g=>cols.push({h:g.length>12?g.slice(0,12):g,w:46,a:"r",gain:g}));
  cols.push({h:"Transport",w:46,a:"r",kind:"transport"});
  cols.push({h:"Brut contr.",w:52,a:"r",kind:"brut"});
  cols.push({h:"Prés.",w:28,a:"r",kind:"pres"});
  cols.push({h:"HS120",w:32,a:"r",kind:"hs120"},{h:"HS130",w:32,a:"r",kind:"hs130"},{h:"HS140",w:32,a:"r",kind:"hs140"},{h:"Nuit",w:26,a:"r",kind:"nuit"});
  cols.push({h:"Primes var.",w:52,a:"r",kind:"primesv"});
  cols.push({h:"Acompte",w:50,a:"r",kind:"acompte"});
  cols.push({h:"Éch. prêt",w:50,a:"r",kind:"pret"});
  cols.push({h:"Congé",w:48,a:"r",kind:"conge"});
  const doc=new PDFDocument({ size:"A4", layout:"landscape", margin:18 });
  const chunks=[]; doc.on("data",d=>chunks.push(d));
  doc.on("end",()=>{ const buf=Buffer.concat(chunks);
    res.setHeader("Content-Type","application/pdf");
    res.setHeader("Content-Disposition",`inline; filename="Bordereau_${(pf?pf.name:"client").replace(/[^\w]/g,"_")}_${s.period}.pdf"`);
    res.end(buf);
  });
  const green="#0b7a4b", ink="#111827", grey="#6b7280", line="#d1d5db";
  const W=doc.page.width, M=18;
  // auto-fit : réduire proportionnellement si trop large
  let totW=cols.reduce((a,c)=>a+c.w,0); const avail=W-2*M;
  if(totW>avail){ const k=avail/totW; cols.forEach(c=>c.w=Math.max(16,Math.floor(c.w*k))); }
  let y=24;
  doc.fillColor(green).font("Helvetica-Bold").fontSize(13).text("Bordereau d'éléments de paie", M, y);
  doc.fillColor(ink).font("Helvetica").fontSize(9).text(tenant.name||"", M, y+1, {align:"right", width:W-2*M});
  y+=18;
  doc.fontSize(9).fillColor(ink).text(`Client : ${pf?pf.name:"(tous)"}     Période : ${s.period}     Statut : ${s.status}     Effectif : ${(s.lines||[]).length}`, M, y);
  y+=14;
  const rowH=15;
  const drawRow=(cells,opts)=>{ opts=opts||{}; let x=M; const h=opts.h||rowH;
    if(opts.fill){ doc.rect(M,y,cols.reduce((a,c)=>a+c.w,0),h).fill(opts.fill); }
    doc.font(opts.bold?"Helvetica-Bold":"Helvetica").fontSize(opts.size||6.5);
    for(let i=0;i<cols.length;i++){ const c=cols[i];
      doc.fillColor(opts.color||ink).text(String(cells[i]==null?"":cells[i]), x+2, y+4, {width:c.w-4, align:c.a, ellipsis:true, lineBreak:false});
      x+=c.w; }
    doc.moveTo(M,y+h).lineTo(M+cols.reduce((a,c)=>a+c.w,0),y+h).strokeColor(line).lineWidth(0.4).stroke();
    y+=h; };
  drawRow(cols.map(c=>c.h), {fill:"#e6f2ec", bold:true, color:green, h:20, size:6});
  let n=0; const T={base:0,transport:0,brut:0,acompte:0,pret:0,primesv:0};
  for(const l of s.lines){ n++;
    const stc=struct[l.employeeId]||{base:0,gains:[],transport:0};
    const gainAmt=(lbl)=>{ const g=(stc.gains||[]).find(x=>x.label===lbl); return g?g.amount:0; };
    const brut=stc.base+ (stc.gains||[]).reduce((a,g)=>a+g.amount,0) + stc.transport;
    const acompte=acompteTotal(l.employeeId, s.period, req);
    const pret=loanEcheance(l.employeeId, s.period, req).total;
    const primesv=(l.primes||[]).reduce((a,p)=>a+(Number(p.amount)||0),0);
    T.base+=stc.base; T.transport+=stc.transport; T.brut+=brut; T.acompte+=acompte; T.pret+=pret; T.primesv+=primesv;
    if(y>doc.page.height-72){ doc.addPage(); y=24; drawRow(cols.map(c=>c.h), {fill:"#e6f2ec", bold:true, color:green, h:20, size:6}); }
    const cells=cols.map(c=>{
      if(c.h==="N°") return n; if(c.h==="Nom") return l.name; if(c.h==="Contrat") return l.contrat||""; if(c.h==="Cat") return l.category||"";
      if(c.kind==="hire") return (l.hireDate||empHireDate(empById[l.employeeId]||{})||"").toString().slice(0,10);
      if(c.kind==="anc") return seniorityLabel(empById[l.employeeId]||{}, s.period);
      if(c.h==="Sal. base") return F(stc.base);
      if(c.gain) return F(gainAmt(c.gain));
      if(c.kind==="transport") return F(stc.transport);
      if(c.kind==="brut") return F(brut);
      if(c.kind==="pres") return F(l.joursPresence);
      if(c.kind==="hs120") return l.hs120||""; if(c.kind==="hs130") return l.hs130||""; if(c.kind==="hs140") return l.hs140||""; if(c.kind==="nuit") return l.hsNuit||"";
      if(c.kind==="primesv") return F(primesv);
      if(c.kind==="acompte") return F(acompte);
      if(c.kind==="pret") return F(pret);
      if(c.kind==="conge"){ const _ci=congeInfo(empById[l.employeeId]||{}, s.period, req); return _ci.due ? (Number(l.congeAmount)>0?F(l.congeAmount):"DÛ") : ""; }
      return "";
    });
    drawRow(cells, {size:6.5});
  }
  const totCells=cols.map(c=>{ if(c.h==="Nom") return "TOTAUX ("+n+")"; if(c.h==="Sal. base") return F(T.base); if(c.kind==="transport") return F(T.transport); if(c.kind==="brut") return F(T.brut); if(c.kind==="primesv") return F(T.primesv); if(c.kind==="acompte") return F(T.acompte); if(c.kind==="pret") return F(T.pret); return ""; });
  drawRow(totCells, {bold:true, fill:"#f3f4f6", h:18, size:6.5});
  y+=8;
  // détail des primes variables par employé (sous le tableau)
  const withPrimes=s.lines.filter(l=>(l.primes||[]).length);
  if(withPrimes.length){ doc.font("Helvetica-Bold").fontSize(8).fillColor(ink).text("Primes variables (détail)", M, y); y+=12;
    doc.font("Helvetica").fontSize(7).fillColor(ink);
    for(const l of withPrimes){ const t=(l.primes||[]).map(p=>`${p.label} ${F(p.amount)}`).join("  ·  "); doc.text(`${l.name} : ${t}`, M, y, {width:W-2*M}); y+=10; if(y>doc.page.height-70){ doc.addPage(); y=24; } }
    y+=6;
  }
  // traçabilité + signatures
  const sigSoum=(s.signatures||[]).find(x=>x.kind==="SOUMISSION");
  const sigBap=(s.signatures||[]).find(x=>x.kind==="BON_A_PAYER");
  doc.font("Helvetica").fontSize(8).fillColor(grey);
  doc.text(`Créé par : ${s.createdByName||"-"}  ·  Généré/imprimé par : ${req.user.fullName||""} le ${new Date().toISOString().slice(0,16).replace("T"," ")}`, M, y); y+=12;
  doc.fillColor(ink).font("Helvetica-Bold").fontSize(9).text("Signatures électroniques", M, y); y+=13;
  doc.font("Helvetica").fontSize(8);
  if(sigSoum) doc.fillColor(ink).text(`Soumis & signé (GPF) : ${sigSoum.name} (${sigSoum.role}) le ${sigSoum.at.slice(0,16).replace("T"," ")} — empreinte SHA-256 : ${(sigSoum.sha256||"").slice(0,24)}…`, M, y, {width:W-2*M});
  else doc.fillColor(grey).text("Soumis & signé (GPF) : en attente", M, y);
  y+=12;
  if(sigBap) doc.fillColor(ink).text(`Bon à payer (${sigBap.role}) : ${sigBap.name} le ${sigBap.at.slice(0,16).replace("T"," ")} — empreinte SHA-256 : ${(sigBap.sha256||"").slice(0,24)}…`, M, y, {width:W-2*M});
  else doc.fillColor(grey).text("Bon à payer : en attente (CD / Audit)", M, y);
  y+=15;
  doc.fillColor(grey).fontSize(7).text("Document généré par "+((db.platform&&db.platform.appName)||"MBOKA Mon RH")+". Toute modification postérieure à la signature est tracée dans le journal d'audit.", M, y, {width:W-2*M});
  bEvent(s, req, "BORDEREAU_PDF_GENERE", {}); save();
  doc.end();
});

/* --- Rapprochement automatique : snapshot signé (GPF) vs paie calculée --- */
function buildControl(s, req){
  const run=mine(db.payRuns, req).slice().sort((a,b)=>(b.createdAt||"").localeCompare(a.createdAt||"")).find(r=>r.period===s.period);
  const slips = run ? mine(db.payslips, req).filter(x=>x.runId===run.id) : [];
  const slipByEmp={}; slips.forEach(x=>{ slipByEmp[x.employeeId]=x; });
  const _nk=nomSorter(req); const ref = (s.snapshot || s.lines || []).slice().sort((a,b)=>_nk(a.employeeId,b.employeeId));
  const acks = (s.control&&s.control.acks) || [];
  const ackOf=(emp,field)=> acks.find(a=>a.employeeId===emp&&a.field===field);
  const cmp=(emp,field,label,soumis,calcule,detail)=>{
    soumis=Math.round(Number(soumis)||0); calcule=Math.round(Number(calcule)||0);
    const st = soumis===calcule ? "OK" : "ECART";
    const a = st==="ECART" ? ackOf(emp,field) : null;
    return { field, label, soumis, calcule, delta:calcule-soumis, status:(st==="ECART"&&a)?"ACK":st, reason:a?a.reason:null, detail:detail||null };
  };
  let ecarts=0, nonCalcule=0; const lines=[];
  for(const l of ref){
    const sl=slipByEmp[l.employeeId];
    if(!sl){ nonCalcule++; lines.push({ employeeId:l.employeeId, name:l.name, status:"NON_CALCULE", checks:[] }); continue; }
    const inp=sl.input||{}; const ot=inp.overtime||{};
    const od=(inp.otherDeductions||[]);
    const sumOD=(code)=> od.filter(d=>String(d.code)===code).reduce((a,d)=>a+(Number(d.amount)||0),0);
    const loanE=loanEcheance(l.employeeId, s.period, req);
    const loan=loanE.total;
    const primesSoumis=(l.primes||[]).reduce((a,p)=>a+(Number(p.amount)||0),0);
    // Primes calculées = éléments variables réellement injectés (fromBordereau) pour cet employé/période.
    const primeTypes=new Set(["PRIME","RAPPEL","TREIZE","INDEMNITE"]);
    const injected=mine(db.payElements, req).filter(e=>e.employeeId===l.employeeId && e.period===s.period && e.fromBordereau && primeTypes.has(e.type) && !e.fieldKey && !e.conge);
    const gainsFromEls=injected.reduce((a,e)=>a+(Number(e.amount)||0),0);
    const acoList=acompteList(l.employeeId, s.period, req);
    const brouillons=acoList.filter(a=>a.status!=="VALIDE");
    const TS="Feuille de temps signée (GPF) → bulletin calculé (Paie)";
    const checks=[
      cmp(l.employeeId,"jours","Jours de présence", l.joursPresence, inp.workedDays, { groupe:"Temps", source:TS, items:[{k:"Feuille signée",v:(l.joursPresence||0)+" j"},{k:"Bulletin calculé",v:(inp.workedDays||0)+" j"}] }),
      cmp(l.employeeId,"hs120","HS 120%", l.hs120, ot.tier1, { groupe:"Temps", source:TS, items:[{k:"Feuille signée",v:(l.hs120||0)+" h"},{k:"Bulletin calculé",v:(ot.tier1||0)+" h"}] }),
      cmp(l.employeeId,"hs130","HS 130%", l.hs130, ot.tier2, { groupe:"Temps", source:TS, items:[{k:"Feuille signée",v:(l.hs130||0)+" h"},{k:"Bulletin calculé",v:(ot.tier2||0)+" h"}] }),
      cmp(l.employeeId,"hs140","HS 140%", l.hs140, ot.tier3, { groupe:"Temps", source:TS, items:[{k:"Feuille signée",v:(l.hs140||0)+" h"},{k:"Bulletin calculé",v:(ot.tier3||0)+" h"}] }),
      cmp(l.employeeId,"nuit","Heures de nuit", l.hsNuit, ot.night, { groupe:"Temps", source:TS, items:[{k:"Feuille signée",v:(l.hsNuit||0)+" h"},{k:"Bulletin calculé",v:(ot.night||0)+" h"}] }),
      cmp(l.employeeId,"primes","Primes variables (total)", primesSoumis, gainsFromEls, { groupe:"Temps", source:"Primes du bordereau signé → éléments injectés en paie", items:(l.primes||[]).map(p=>({k:p.label,v:String(Math.round(p.amount)).replace(/\B(?=(\d{3})+(?!\d))/g," ")})) }),
      cmp(l.employeeId,"acompte","Acompte sur salaire", acompteTotalAll(l.employeeId, s.period, req), sumOD(C(req,"7000")), { groupe:"Acompte", source:"Registre des acomptes (tous statuts) → retenue sur bulletin (validés uniquement)", items:acoList.map(a=>({k:(a.momo?("N° "+a.momo):"Acompte")+" — "+(a.status==="VALIDE"?"Validé":"Brouillon"),v:String(a.amount).replace(/\B(?=(\d{3})+(?!\d))/g," ")})), note:brouillons.length?(brouillons.length+" acompte(s) en brouillon non retenu(s) — à valider dans « Acomptes sur salaire »."):"" }),
      cmp(l.employeeId,"pret","Échéance prêt", loan, sumOD("7010"), { groupe:"Acompte", source:"Échéancier de prêt → retenue sur bulletin", items:(loanE.detail||[]).map(d=>({k:d.label+" ("+d.n+"/"+d.of+")",v:String(d.amount).replace(/\B(?=(\d{3})+(?!\d))/g," ")})) }),
    ];
    // colonnes personnalisées : bordereau signé vs élément injecté (par fieldKey)
    const _cdefs=fieldsForSheet(req, s.portfolioId);
    for(const d of _cdefs){
      const soum=Number((l.custom||{})[d.key])||0;
      const injEls=mine(db.payElements, req).filter(e=>e.employeeId===l.employeeId && e.period===s.period && e.fromBordereau && e.fieldKey===d.key);
      const calc=injEls.reduce((a,e)=>a+(Number(d.kind==="HOURS"?e.hours:e.amount)||0),0);
      checks.push(cmp(l.employeeId,"cf_"+d.key,d.label, soum, calc, { groupe:"Temps", source:"Colonne personnalisée → élément injecté ("+(d.kind==="HOURS"?d.overtimeType:("rubrique "+d.rubriqueCode))+")", items:[{k:"Bordereau signé",v:String(soum)},{k:"Injecté en paie",v:String(calc)}] }));
    }
    // Congé : si le congé de l'employé est dû ce mois (anniversaire d'embauche), il doit être traité.
    const _emp=mine(db.employees, req).find(e=>e.id===l.employeeId)||{};
    const ci=congeInfo(_emp, s.period, req);
    if(ci.due){
      const soumC=Math.round(Number(l.congeAmount)||0);
      const congeEl=mine(db.payElements, req).filter(e=>e.employeeId===l.employeeId && e.period===s.period && e.fromBordereau && e.conge).reduce((a,e)=>a+(Number(e.amount)||0),0);
      const calcC=Math.round(congeEl);
      const ackC=acks.find(a=>a.employeeId===l.employeeId&&a.field==="conge");
      let st = (soumC===calcC && soumC>0) ? "OK" : "ECART";
      if(st==="ECART" && ackC) st="ACK";
      checks.push({ field:"conge", label:"Congé dû ce mois", soumis:soumC, calcule:calcC, delta:calcC-soumC, status:st, reason:ackC?ackC.reason:null,
        detail:{ groupe:"Congé", source:"Dû d'après la date d'embauche ("+(ci.hireDate||"")+") et l'ancienneté",
          note: soumC>0 ? "" : "Congé DÛ ce mois — indemnité non saisie. Payez l'allocation de congé, ou justifiez un report.",
          items:[ {k:"Ancienneté",v:ci.seniorityLabel||(ci.seniorityYears+" an(s)")}, {k:"Droit annuel",v:(ci.entitlementDays!=null?ci.entitlementDays+" j":"—")}, {k:"Acquis",v:(ci.accruedDays!=null?ci.accruedDays+" j":"—")}, {k:"Indemnité saisie",v:String(soumC)} ] } });
    }
    const lineEcarts=checks.filter(c=>c.status==="ECART").length;
    ecarts+=lineEcarts;
    lines.push({ employeeId:l.employeeId, name:l.name, net:sl.result&&sl.result.totals?sl.result.totals.netAPayer:0,
      status: lineEcarts>0?"ECART":(checks.some(c=>c.status==="ACK")?"ACK":"OK"), checks });
  }
  const openEcarts=lines.reduce((a,ln)=>a+ln.checks.filter(c=>c.status==="ECART").length,0);
  return { at:new Date().toISOString(), runId:run?run.id:null, computed:!!run&&slips.length>0,
    status: (!run||!slips.length)?"NON_CALCULE" : (openEcarts>0?"ECARTS":"CONFORME"),
    counts:{ lignes:lines.length, ecarts:openEcarts, nonCalcule }, acks, lines };
}

router.post("/bordereaux/:id/control", allow("RP","ADM","GPF","CD","RJ"), (req,res)=>{
  const s=findSheet(req, req.params.id); if(!s) return res.status(404).json({error:"Bordereau introuvable"});
  if(s.status==="BROUILLON") return res.status(409).json({error:"Bordereau non soumis - rien à contrôler."});
  const prevAcks=(s.control&&s.control.acks)||[];
  s.control=buildControl(s, req); s.control.acks=prevAcks;
  s.control=buildControl(s, req); // rebuild with acks applied
  if(s.status==="SOUMIS") s.status="CONTROLE";
  bEvent(s, req, "CONTROLE_EXECUTE", { statut:s.control.status, ecarts:s.control.counts.ecarts, nonCalcule:s.control.counts.nonCalcule });
  save(); res.json(sheetOut(s, req));
});

/* --- Justifier un écart (motif obligatoire) --- */
router.post("/bordereaux/:id/ack", allow("RP","ADM","GPF","CD","RJ"), (req,res)=>{
  const s=findSheet(req, req.params.id); if(!s) return res.status(404).json({error:"Bordereau introuvable"});
  const { employeeId, field, reason } = req.body||{};
  if(!employeeId||!field||!String(reason||"").trim()) return res.status(400).json({error:"employeeId, field et motif obligatoires"});
  s.control=s.control||buildControl(s, req); s.control.acks=s.control.acks||[];
  s.control.acks=s.control.acks.filter(a=>!(a.employeeId===employeeId&&a.field===field));
  s.control.acks.push({ employeeId, field, reason:String(reason).slice(0,240), by:req.user.fullName||"", role:req.user.role, at:new Date().toISOString() });
  s.control=buildControl(s, req);
  bEvent(s, req, "ECART_JUSTIFIE", { employeeId, field, motif:String(reason).slice(0,120) });
  save(); res.json(sheetOut(s, req));
});

/* --- Bon à payer (CD / Audit) : signature + contrôle de séparation des tâches --- */
router.post("/bordereaux/:id/bon-a-payer", allow("CD","ADM","RJ"), (req,res)=>{
  const s=findSheet(req, req.params.id); if(!s) return res.status(404).json({error:"Bordereau introuvable"});
  if(s.status==="BROUILLON") return res.status(409).json({error:"Bordereau non soumis."});
  if(s.status==="BON_A_PAYER") return res.status(409).json({error:"Déjà validé Bon à payer."});
  if(s.submittedBy===req.user.id) return res.status(403).json({error:"Séparation des tâches : le signataire du Bon à payer doit être différent du GPF qui a soumis le bordereau."});
  s.control=buildControl(s, req);
  if(!s.control.computed) return res.status(409).json({error:"La paie n'est pas encore calculée pour cette période."});
  const unjustified=[];
  for(const ln of s.control.lines) for(const c of ln.checks) if(c.status==="ECART") unjustified.push(`${ln.name} · ${c.label}`);
  if(unjustified.length) return res.status(409).json({error:`Écarts non justifiés (${unjustified.length}) : ${unjustified.slice(0,5).join(" ; ")}${unjustified.length>5?" …":""}. Justifiez chaque écart avant de signer.`, unjustified});
  const payload=_sha({snapshot:s.snapshot, control:s.control.lines});
  s.status="BON_A_PAYER"; s.bapBy=req.user.id; s.bapByName=req.user.fullName||""; s.bapAt=new Date().toISOString();
  const sig=esign(s, req, "BON_A_PAYER", payload);
  bEvent(s, req, "BON_A_PAYER_SIGNE", { signataire:req.user.fullName||"", role:req.user.role, signature:sig.seq, empreinte:payload.slice(0,16) });
  save(); res.json(sheetOut(s, req));
});
/* =================================================================== *
 *  ACOMPTES SUR SALAIRE  (registre dédié, par client & période)       *
 *  Mireroir de l'Excel : client, employé, n° OM/MOMO, montant.        *
 *  Retenu à 100% sur le mois (le moteur de paie lit ce registre).     *
 * =================================================================== */
function _empNomKey(e){ return (((e&&e.lastName)||"")+" "+((e&&e.firstName)||"")).trim().toLowerCase(); }
function nomSorter(req){ const m={}; mine(db.employees, req).forEach(e=>{ m[e.id]=_empNomKey(e); }); return (idA,idB)=> (m[idA]||"").localeCompare(m[idB]||"", "fr", {sensitivity:"base"}); }
/* Canal effectif d'un acompte : explicite, sinon déduit de l'opérateur du numéro. */
function acompteChannel(a){ if(a&&(a.channel==="OM"||a.channel==="MOMO")) return a.channel; const op=_phone.cmOperator(a&&a.momo); if(op==="ORANGE")return "OM"; if(op==="MTN")return "MOMO"; return "AUTRE"; }
function acompteChannelKey(a){ const c=(a&&a.channel)||acompteChannel(a); return (c==="OM"||c==="MOMO")?c:"AUTRE"; }
function acompteOut(a, req){
  const pf=mine(db.portfolios, req).find(p=>p.id===a.portfolioId);
  const e=mine(db.employees, req).find(x=>x.id===a.employeeId);
  return Object.assign({}, a, { portfolioName:pf?pf.name:"", employeeName:a.employeeName||(e?`${String(e.lastName||"").toUpperCase()} ${e.firstName||""}`.trim():""), matricule:a.matricule||(e?(e.matricule||""):"") });
}
router.get("/acomptes", allow("RP","ADM","GPF","CD","RJ"), (req,res)=>{
  const { period, portfolioId, employeeId } = req.query;
  let list=mine(db.payAcomptes, req);
  if(period) list=list.filter(a=>a.period===period);
  if(portfolioId) list=list.filter(a=>a.portfolioId===portfolioId);
  if(employeeId) list=list.filter(a=>a.employeeId===employeeId);
  const _nk=nomSorter(req); res.json(list.slice().sort((a,b)=>(b.period||"").localeCompare(a.period||"")||_nk(a.employeeId,b.employeeId)).map(a=>Object.assign(acompteOut(a, req),{channel:acompteChannel(a)})));
});
/** Net mensuel estimé de l'employé pour la période (pour la règle du tiers). 0 si incalculable. */
function netEstimate(emp, period, req){
  try { if(!baseSalaryOf(emp, req)) return 0; const { result }=computeFor(emp, period, req); return Math.round((result&&result.totals&&result.totals.netAPayer)||0); }
  catch(e){ return 0; }
}
/** Valide canal + numéro OM/MOMO. Renvoie {ok, error?} ou {mismatch, detected, expected}. */
function validateAcompteMoney(b){
  const channel=String(b.channel||"").toUpperCase();
  if(!["OM","MOMO"].includes(channel)) return { error:"Choisissez le canal : Orange Money (OM) ou MTN Mobile Money (MOMO)." };
  const num=_phone.normalizeCmPhone(b.momo);
  if(!_phone.isCmMobile(num)) return { error:"Numéro mobile camerounais invalide (9 chiffres commençant par 6)." };
  const detected=_phone.cmOperator(num), expected=_phone.channelOperator(channel);
  if(detected && expected && detected!==expected && b.confirmMismatch!==true)
    return { mismatch:true, detected, expected, num, channel,
      message:`Ce numéro semble être ${_phone.operatorLabel(detected)}, alors que vous avez choisi ${channel==="OM"?"Orange Money":"MTN Mobile Money"} (${_phone.operatorLabel(expected)}). Vérifiez le numéro, ou confirmez si le compte a été porté.` };
  return { ok:true, channel, num };
}

router.post("/acomptes", allow("RP","ADM","GPF","CD"), (req,res)=>{
  const b=req.body||{}; const period=(b.period||"").trim();
  if(!/^\d{4}-\d{2}$/.test(period)) return res.status(400).json({error:"Période attendue au format AAAA-MM"});
  if(!b.employeeId) return res.status(400).json({error:"Employé obligatoire"});
  const amount=Math.round(Number(b.amount)||0);
  if(!(amount>0)) return res.status(400).json({error:"Montant obligatoire"});
  if(runLocked(period, req)) return res.status(409).json({error:"Période clôturée - saisie impossible"});
  const e=mine(db.employees, req).find(x=>x.id===b.employeeId);
  if(!e) return res.status(404).json({error:"Employé introuvable"});
  // 1) Canal + numéro OM/MOMO
  const mv=validateAcompteMoney(b);
  if(mv.error) return res.status(400).json({error:mv.error});
  if(mv.mismatch) return res.status(409).json({reason:"OPERATOR_MISMATCH", detectedOperator:mv.detected, expectedOperator:mv.expected, message:mv.message});
  // 2) Règle du tiers : l'acompte ne doit pas dépasser 1/3 du net (sauf approbation CD/ADM ou passage en prêt)
  const net=netEstimate(e, period, req);
  const maxThird=Math.floor(net/3);
  const isMgr=require("../rbac").hasRole(req.user, "CD","ADM");
  let overThird=false;
  if(net>0 && amount>maxThird){
    if(b.approveOverThird===true && isMgr){ overThird=true; }
    else return res.status(409).json({ reason:"OVER_THIRD", maxThird, net, amount,
      canApprove:isMgr,
      message:`Cet acompte (${amount.toLocaleString("fr-FR")} FCFA) dépasse le tiers du salaire net (max ${maxThird.toLocaleString("fr-FR")} FCFA sur un net estimé de ${net.toLocaleString("fr-FR")} FCFA). Créez un prêt (échéancier), ou faites approuver le dépassement par un CD/Administrateur.` });
  }
  const a=stamp({ id:id("aco"), period, portfolioId:b.portfolioId||(e&&e.portfolioId)||"", employeeId:b.employeeId,
    employeeName:`${String(e.lastName||"").toUpperCase()} ${e.firstName||""}`.trim(), matricule:e.matricule||"",
    channel:mv.channel, momo:mv.num, amount, note:String(b.note||"").slice(0,120),
    netRef:net, maxThird, overThird, overThirdApprovedBy: overThird?req.user.id:null, overThirdApprovedByName: overThird?(req.user.fullName||""):null,
    status:"BROUILLON", createdBy:req.user.id, createdByName:req.user.fullName||"", createdAt:new Date().toISOString() }, req);
  db.payAcomptes.push(a); recomputeEmployeeOpenRun(req, a.period, a.employeeId); save();
  audit(req.user, "CREATED", "PayAcompte", a.id, { period, employeeId:a.employeeId, amount, channel:mv.channel, overThird });
  res.status(201).json(acompteOut(a, req));
});
router.put("/acomptes/:id", allow("RP","ADM","GPF","CD"), (req,res)=>{
  const a=mine(db.payAcomptes, req).find(x=>x.id===req.params.id); if(!a) return res.status(404).json({error:"Acompte introuvable"});
  if(runComputed(a.period, req)) return res.status(409).json({error:"La paie de cette période a été calculée - acompte figé (corrigez par régularisation le mois suivant)."});
  if(a.status==="VALIDE") return res.status(409).json({error:"Acompte validé - dévalidez-le avant de le modifier."});
  const b=req.body||{}; const e=mine(db.employees, req).find(x=>x.id===a.employeeId)||{};
  // canal/numéro si modifiés
  if(b.channel!=null || b.momo!=null){
    const mv=validateAcompteMoney({ channel:b.channel!=null?b.channel:a.channel, momo:b.momo!=null?b.momo:a.momo, confirmMismatch:b.confirmMismatch });
    if(mv.error) return res.status(400).json({error:mv.error});
    if(mv.mismatch) return res.status(409).json({reason:"OPERATOR_MISMATCH", detectedOperator:mv.detected, expectedOperator:mv.expected, message:mv.message});
    a.channel=mv.channel; a.momo=mv.num;
  }
  if(b.amount!=null){
    const amount=Math.round(Number(b.amount)||0);
    if(!(amount>0)) return res.status(400).json({error:"Montant invalide"});
    const net=netEstimate(e, a.period, req); const maxThird=Math.floor(net/3); const isMgr=require("../rbac").hasRole(req.user, "CD","ADM");
    if(net>0 && amount>maxThird){
      if(b.approveOverThird===true && isMgr){ a.overThird=true; a.overThirdApprovedBy=req.user.id; a.overThirdApprovedByName=req.user.fullName||""; }
      else return res.status(409).json({ reason:"OVER_THIRD", maxThird, net, amount, canApprove:isMgr,
        message:`Cet acompte (${amount.toLocaleString("fr-FR")} FCFA) dépasse le tiers du net (max ${maxThird.toLocaleString("fr-FR")} FCFA). Créez un prêt, ou faites approuver le dépassement par un CD/Administrateur.` });
    }
    a.amount=amount; a.netRef=net; a.maxThird=maxThird;
  }
  if(b.note!=null) a.note=String(b.note).slice(0,120);
  recomputeEmployeeOpenRun(req, a.period, a.employeeId); save(); audit(req.user, "UPDATED", "PayAcompte", a.id, { amount:a.amount });
  res.json(acompteOut(a, req));
});
router.delete("/acomptes/:id", allow("RP","ADM","GPF","CD"), (req,res)=>{
  const a=mine(db.payAcomptes, req).find(x=>x.id===req.params.id); if(!a) return res.status(404).json({error:"Acompte introuvable"});
  if(runComputed(a.period, req)) return res.status(409).json({error:"La paie de cette période a été calculée - acompte figé (corrigez par régularisation le mois suivant)."});
  if(a.status==="VALIDE") return res.status(409).json({error:"Acompte validé - dévalidez-le avant de le supprimer."});
  const _p=a.period, _e=a.employeeId; db.payAcomptes.splice(db.payAcomptes.indexOf(a),1); recomputeEmployeeOpenRun(req, _p, _e); save();
  audit(req.user, "DELETED", "PayAcompte", a.id, { period:_p, employeeId:_e });
  res.json({ ok:true });
});
/* Acompte total d'un employé sur une période (utilisé par le contrôle du bordereau). */
function acompteTotal(empId, period, req){
  return mine(db.payAcomptes, req).filter(a=>a.employeeId===empId && a.period===period && a.status==="VALIDE").reduce((s,a)=>s+(Number(a.amount)||0),0);
}
function acompteTotalAll(empId, period, req){
  return mine(db.payAcomptes, req).filter(a=>a.employeeId===empId && a.period===period).reduce((s,a)=>s+(Number(a.amount)||0),0);
}
function acompteList(empId, period, req){
  return mine(db.payAcomptes, req).filter(a=>a.employeeId===empId && a.period===period).map(a=>({amount:Number(a.amount)||0, momo:a.momo||"", status:a.status||"BROUILLON"}));
}
/* Recalcule le bulletin d'un employé si la paie du mois est déjà calculée (et non clôturée),
   afin qu'un changement d'acompte soit immédiatement répercuté sur la paie. */
function recomputeEmployeeOpenRun(req, period, employeeId){
  const run=mine(db.payRuns, req).find(r=>r.period===period && r.status!=="CLOSED");
  if(!run) return false;
  const emp=mine(db.employees, req).find(e=>e.id===employeeId);
  if(!emp || !baseSalaryOf(emp, req)) return false;
  const existing=mine(db.payslips, req).find(x=>x.runId===run.id && x.employeeId===emp.id);
  if(!existing) return false;
  const { input, result }=computeFor(emp, run.period, req);
  existing.input=input; existing.result=result; existing.status="CALCULATED"; existing.recomputedAt=new Date().toISOString();
  run.count=mine(db.payslips, req).filter(x=>x.runId===run.id).length;
  return true;
}
/* --- Acompte : validation workflow (BROUILLON -> VALIDE) --- */
router.post("/acomptes/:id/validate", allow("CD","ADM","RJ"), (req,res)=>{
  const a=mine(db.payAcomptes, req).find(x=>x.id===req.params.id); if(!a) return res.status(404).json({error:"Acompte introuvable"});
  if(runLocked(a.period, req)) return res.status(409).json({error:"Période clôturée"});
  if(a.status==="VALIDE") return res.status(409).json({error:"Déjà validé"});
  a.status="VALIDE"; a.validatedBy=req.user.id; a.validatedByName=req.user.fullName||""; a.validatedAt=new Date().toISOString();
  recomputeEmployeeOpenRun(req, a.period, a.employeeId); save(); audit(req.user, "VALIDATED", "PayAcompte", a.id, { period:a.period, employeeId:a.employeeId, amount:a.amount });
  res.json(acompteOut(a, req));
});
router.post("/acomptes/:id/unvalidate", allow("CD","ADM"), (req,res)=>{
  const a=mine(db.payAcomptes, req).find(x=>x.id===req.params.id); if(!a) return res.status(404).json({error:"Acompte introuvable"});
  if(runComputed(a.period, req)) return res.status(409).json({error:"La paie de cette période a été calculée - dévalidation impossible (corrigez par régularisation le mois suivant)."});
  a.status="BROUILLON"; delete a.validatedBy; delete a.validatedByName; delete a.validatedAt;
  recomputeEmployeeOpenRun(req, a.period, a.employeeId); save(); audit(req.user, "UNVALIDATED", "PayAcompte", a.id, { period:a.period });
  res.json(acompteOut(a, req));
});
/* Valider en lot tous les brouillons d'un client/période. */
router.post("/acomptes/validate-batch", allow("CD","ADM","RJ"), (req,res)=>{
  const { period, portfolioId } = req.body||{};
  let list=mine(db.payAcomptes, req).filter(a=>a.status!=="VALIDE");
  if(period) list=list.filter(a=>a.period===period);
  if(portfolioId) list=list.filter(a=>a.portfolioId===portfolioId);
  let n=0; const touched=new Set(); for(const a of list){ if(runLocked(a.period, req)) continue; a.status="VALIDE"; a.validatedBy=req.user.id; a.validatedByName=req.user.fullName||""; a.validatedAt=new Date().toISOString(); touched.add(a.period+"|"+a.employeeId); n++; }
  for(const k of touched){ const [p,e]=k.split("|"); recomputeEmployeeOpenRun(req, p, e); }
  save(); audit(req.user, "VALIDATED_BATCH", "PayAcompte", "", { period, portfolioId, count:n });
  res.json({ ok:true, validated:n });
});

/* --- Export des acomptes (pdf / xlsx / csv) --- */
function acompteRows(req, period, portfolioId){
  let list=mine(db.payAcomptes, req);
  if(period) list=list.filter(a=>a.period===period);
  if(portfolioId) list=list.filter(a=>a.portfolioId===portfolioId);
  const _nk=nomSorter(req); return list.map(a=>Object.assign(acompteOut(a, req),{channel:acompteChannel(a)})).sort((x,y)=>_nk(x.employeeId,y.employeeId));
}
router.get("/acomptes/export", allow("RP","ADM","GPF","CD","RJ"), (req,res)=>{
  const { period, portfolioId, format } = req.query;
  const rows=acompteRows(req, period, portfolioId);   // triés par NOM, avec canal effectif
  const fmt=(format||"pdf").toLowerCase();
  const F=(n)=>String(Math.round(Number(n)||0)).replace(/\B(?=(\d{3})+(?!\d))/g," ");
  const CH=[{k:"OM",label:"ORANGE MONEY (OM)"},{k:"MOMO",label:"MTN MOBILE MONEY (MOMO)"},{k:"AUTRE",label:"AUTRES"}];
  const groups=CH.map(c=>({ ...c, items:rows.filter(a=>acompteChannelKey(a)===c.k) })).filter(g=>g.items.length);
  const grand=rows.reduce((t,a)=>t+(Number(a.amount)||0),0);
  const fname=`Acomptes_${period||"tous"}`;
  const head=["Client","Employé","N° mobile","Montant","Statut"];

  if(fmt==="csv"){
    const lines=[["ACOMPTES SUR SALAIRE — "+(period||"toutes périodes")],[]];
    for(const g of groups){ const sub=g.items.reduce((t,a)=>t+(Number(a.amount)||0),0);
      lines.push([g.label+" — "+g.items.length+" acompte(s)"]); lines.push(head);
      for(const a of g.items) lines.push([a.portfolioName||"", a.employeeName||"", _phone.formatCmPhone(a.momo)||a.momo||"", a.amount||0, a.status==="VALIDE"?"Validé":"Brouillon"]);
      lines.push(["","","SOUS-TOTAL "+g.k, sub, ""]); lines.push([]);
    }
    lines.push(["","","TOTAL GÉNÉRAL", grand, ""]);
    return sendCSV(res, fname+".csv", lines);
  }
  if(fmt==="xlsx"){
    let XLSX; try{ XLSX=require("xlsx"); }catch(e){ return res.status(500).json({error:"Module Excel indisponible"}); }
    if(!(XLSX&&XLSX.utils&&typeof XLSX.utils.aoa_to_sheet==="function")) return res.status(500).json({error:"Export Excel indisponible sur ce serveur"});
    const aoa=[["ACOMPTES SUR SALAIRE — "+(period||"toutes périodes")],[]];
    for(const g of groups){ const sub=g.items.reduce((t,a)=>t+(Number(a.amount)||0),0);
      aoa.push([g.label+" — "+g.items.length+" acompte(s)"]); aoa.push(head);
      for(const a of g.items) aoa.push([a.portfolioName||"", a.employeeName||"", _phone.formatCmPhone(a.momo)||a.momo||"", a.amount||0, a.status==="VALIDE"?"Validé":"Brouillon"]);
      aoa.push(["","","SOUS-TOTAL "+g.k, sub, ""]); aoa.push([]);
    }
    aoa.push(["","","TOTAL GÉNÉRAL", grand, ""]);
    const ws=XLSX.utils.aoa_to_sheet(aoa); ws["!cols"]=[{wch:20},{wch:28},{wch:16},{wch:12},{wch:12}];
    const wb=XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "Acomptes");
    res.setHeader("Content-Type","application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition",`attachment; filename="${fname}.xlsx"`);
    return res.send(XLSX.write(wb, { type:"buffer", bookType:"xlsx" }));
  }
  // PDF — une SECTION par canal (OM / MOMO), chacune avec son sous-total
  const tenant=(db.tenants||[]).find(t=>(t.id)===(req.user.tenantId||"t1"))||{name:""};
  const doc=new PDFDocument({ size:"A4", margin:36 });
  const chunks=[]; doc.on("data",d=>chunks.push(d));
  doc.on("end",()=>{ res.setHeader("Content-Type","application/pdf"); res.setHeader("Content-Disposition",`inline; filename="${fname}.pdf"`); res.end(Buffer.concat(chunks)); });
  const green="#0b7a4b", ink="#111827", line="#d1d5db"; const W=doc.page.width, M=36; let y=40;
  doc.fillColor(green).font("Helvetica-Bold").fontSize(15).text("Acomptes sur salaire", M, y);
  doc.fillColor(ink).font("Helvetica").fontSize(10).text(tenant.name||"", M, y+2, {align:"right", width:W-2*M}); y+=22;
  doc.fontSize(10).text(`Période : ${period||"toutes"}     Nombre : ${rows.length}`, M, y); y+=18;
  const cols=[{h:"Client",w:120,a:"l"},{h:"Employé",w:160,a:"l"},{h:"N° mobile",w:95,a:"l"},{h:"Montant",w:75,a:"r"},{h:"Statut",w:0,a:"l"}];
  let used=cols.reduce((a,c)=>a+c.w,0); cols[cols.length-1].w=W-2*M-used;
  const row=(cells,o)=>{ o=o||{}; let x=M; const h=o.h||16; if(o.fill){ doc.rect(M,y,W-2*M,h).fill(o.fill); }
    doc.font(o.bold?"Helvetica-Bold":"Helvetica").fontSize(o.size||9);
    for(let i=0;i<cols.length;i++){ doc.fillColor(o.color||ink).text(String(cells[i]==null?"":cells[i]),x+3,y+4,{width:cols[i].w-6,align:cols[i].a,ellipsis:true,lineBreak:false}); x+=cols[i].w; }
    doc.moveTo(M,y+h).lineTo(W-M,y+h).strokeColor(line).lineWidth(0.5).stroke(); y+=h; };
  const sectionBanner=(g)=>{ if(y>doc.page.height-90){ doc.addPage(); y=40; }
    const col=g.k==="OM"?"#c2410c":(g.k==="MOMO"?"#b45309":"#475569");
    doc.rect(M,y,W-2*M,20).fill(col); doc.fillColor("#fff").font("Helvetica-Bold").fontSize(10).text(g.label+"   ("+g.items.length+" acompte(s))", M+6, y+5); y+=20;
    row(cols.map(c=>c.h), {fill:"#e6f2ec",bold:true,color:green,h:18}); };
  if(!groups.length){ doc.fontSize(11).fillColor(ink).text("Aucun acompte pour ce filtre.", M, y); doc.end(); return; }
  for(const g of groups){ sectionBanner(g); const sub=g.items.reduce((t,a)=>t+(Number(a.amount)||0),0);
    for(const a of g.items){ if(y>doc.page.height-70){ doc.addPage(); y=40; row(cols.map(c=>c.h), {fill:"#e6f2ec",bold:true,color:green,h:18}); }
      row([a.portfolioName||"", a.employeeName||"", _phone.formatCmPhone(a.momo)||a.momo||"", F(a.amount), a.status==="VALIDE"?"Validé":"Brouillon"]); }
    row(["","","SOUS-TOTAL "+g.k, F(sub), ""], {bold:true, fill:"#f3f4f6", h:18}); y+=8;
  }
  row(["","","TOTAL GÉNÉRAL", F(grand), ""], {bold:true, fill:"#e6f2ec", color:green, h:20});
  doc.end();
});

/* --- Export du bordereau (xlsx / csv) : matrice éléments de salaire + variables --- */
router.get("/bordereaux/:id/export", allow("RP","ADM","GPF","CD","RJ"), (req,res)=>{
  const s=findSheet(req, req.params.id); if(!s) return res.status(404).json({error:"Bordereau introuvable"});
  const fmt=(req.query.format||"csv").toLowerCase();
  const pf=mine(db.portfolios, req).find(p=>p.id===s.portfolioId);
  const empById={}; mine(db.employees, req).forEach(e=>{ empById[e.id]=e; });
  const gainLabels=[]; const struct={};
  for(const l of s.lines){ const e=empById[l.employeeId]; const st=e?structureToInput(e, req):{baseSalary:0,gains:[],transport:null};
    const gains=(st.gains||[]).map(g=>({label:g.label||g.code,amount:Number(g.amount)||0}));
    for(const g of gains) if(!gainLabels.includes(g.label)) gainLabels.push(g.label);
    struct[l.employeeId]={base:Number(st.baseSalary)||0, gains, transport:(st.transport&&Number(st.transport.amount))||0};
  }
  const head=["N°","Nom","Contrat","Cat","Date embauche","Ancienneté","Salaire base",...gainLabels,"Transport","Brut contractuel","Présences","HS120","HS130","HS140","Nuit","Primes variables","Acompte","Échéance prêt","Congé dû","Indemnité congé"];
  const data=[]; let n=0;
  for(const l of s.lines){ n++; const stc=struct[l.employeeId]||{base:0,gains:[],transport:0};
    const gv=(lbl)=>{ const g=(stc.gains||[]).find(x=>x.label===lbl); return g?g.amount:0; };
    const brut=stc.base+(stc.gains||[]).reduce((a,g)=>a+g.amount,0)+stc.transport;
    const primesv=(l.primes||[]).reduce((a,p)=>a+(Number(p.amount)||0),0);
    const _e=empById[l.employeeId]||{}; const _ci=congeInfo(_e, s.period, req);
    data.push([n, l.name, l.contrat||"", l.category||"", (l.hireDate||empHireDate(_e)||"").toString().slice(0,10), seniorityLabel(_e, s.period), stc.base, ...gainLabels.map(gv), stc.transport, brut, l.joursPresence||0, l.hs120||0, l.hs130||0, l.hs140||0, l.hsNuit||0, primesv, acompteTotal(l.employeeId, s.period, req), loanEcheance(l.employeeId, s.period, req).total, _ci.due?"OUI":"", Math.round(Number(l.congeAmount)||0)]);
  }
  const fname=`Bordereau_${(pf?pf.name:"client").replace(/[^\w]/g,"_")}_${s.period}`;
  if(fmt==="csv"){ return sendCSV(res, fname+".csv", [head, ...data]); }
  let XLSX; try{ XLSX=require("xlsx"); }catch(e){ return res.status(500).json({error:"Module Excel indisponible"}); }
  if(!(XLSX&&XLSX.utils&&typeof XLSX.utils.aoa_to_sheet==="function")) return res.status(500).json({error:"Export Excel indisponible sur ce serveur"});
  const aoa=[[`BORDEREAU D'ÉLÉMENTS — ${pf?pf.name:""} — ${s.period} (${s.status})`],[],head,...data];
  const ws=XLSX.utils.aoa_to_sheet(aoa); ws["!cols"]=head.map((h,i)=>({wch:i===1?26:12}));
  const wb=XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "Bordereau");
  res.setHeader("Content-Type","application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition",`attachment; filename="${fname}.xlsx"`);
  bEvent(s, req, "BORDEREAU_EXPORT", { format:fmt }); save();
  res.send(XLSX.write(wb, { type:"buffer", bookType:"xlsx" }));
});





/* ============================ RUNS ============================= */
router.get("/runs", allow("RP", "ADM", "CD", "RJ", "GPF"), (req, res) => {
  res.json(mine(db.payRuns, req).slice().sort((a, b) => (b.period || "").localeCompare(a.period || "")));
});

// État d'ouverture (mois par mois) : mois à ouvrir + blocage éventuel si le mois précédent n'est pas clôturé.
router.get("/runs/open-state", allow("RP", "ADM", "CD", "RJ", "GPF"), (req, res) => {
  res.json(payOpenState(req));
});

router.post("/runs", allow("RP", "ADM", "GPF", "CD", "RJ", "UI"), (req, res) => {
    if (!canRunPayroll(req)) return res.status(403).json({ error: "Action paie non autorisee - demandez le droit a votre administrateur" });

  const period = (req.body && req.body.period || "").trim();
  if (!/^\d{4}-\d{2}$/.test(period)) return res.status(400).json({ error: "Période attendue au format YYYY-MM" });
  if (mine(db.payRuns, req).some(r => r.period === period))
    return res.status(409).json({ error: "Une paie existe déjà pour cette période" });
  // Ouverture mois par mois : le mois précédent doit être clôturé, et on ouvre le mois qui suit la dernière paie.
  const st = payOpenState(req);
  if (st.hasRuns) {
    if (!st.canOpen)
      return res.status(409).json({ error: `Clôturez d'abord la paie de ${st.blockedBy.period} avant d'ouvrir un nouveau mois. La paie s'ouvre mois par mois.` });
    if (period !== st.nextPeriod)
      return res.status(409).json({ error: `La paie s'ouvre mois par mois : la prochaine période à ouvrir est ${st.nextPeriod} (le mois qui suit ${st.latest.period}).` });
  }
  const run = stamp({ id: id("run"), period, label: req.body.label || `Paie ${period}`, status: "OPEN",
    createdBy: req.user.id, createdAt: new Date().toISOString(), computedAt: null, closedAt: null, count: 0 }, req);
  db.payRuns.push(run); save();
  audit(req.user, "CREATED", "PayRun", run.id, { period });
  res.status(201).json(run);
});

router.get("/runs/:id", allow("RP", "ADM", "CD", "RJ", "GPF"), (req, res) => {
  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  const _nk = nomSorter(req); const slips = mine(db.payslips, req).filter(s => s.runId === run.id).sort((a,b)=>_nk(a.employeeId,b.employeeId)).map(summary);
  res.json({ run, payslips: slips, totals: runTotals(run, req) });
});

/** Compute (or recompute) payslips for all active employees in the run's period. */
router.post("/runs/:id/compute", allow("RP", "ADM", "GPF", "CD", "RJ", "UI"), (req, res) => {
    if (!canRunPayroll(req)) return res.status(403).json({ error: "Action paie non autorisee - demandez le droit a votre administrateur" });

  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  if (run.status === "CLOSED") return res.status(409).json({ error: "Paie clôturée" });

  const { isDormant } = require("../empState");
  const pfId = req.body && req.body.portfolioId;
  let emps = mine(db.employees, req).filter(e => (e.status || "").toUpperCase() !== "ARCHIVED");
  if (pfId) emps = emps.filter(e => e.portfolioId === pfId);
  // Employés en sommeil (contrat terminé) : paie NON traitée. Ils restent visibles
  // dans le rôle (verrouillés) et leurs bulletins passés restent consultables (duplicata),
  // mais on ne (re)calcule jamais leur paie.
  emps = emps.filter(e => !isDormant(e));
  const empIds = new Set(emps.map(e => e.id));
  // clear previous payslips for this run (scoped to the selected portfolio when given)
  db.payslips = db.payslips.filter(s => !(s.runId === run.id && (s.tenantId || "t1") === (run.tenantId || "t1") && (!pfId || empIds.has(s.employeeId))));
  let n = 0;
  for (const emp of emps) {
    const base = baseSalaryOf(emp, req);
    if (!base) continue; // skip employees without a resolvable base salary
    const { input, result } = computeFor(emp, run.period, req);
    db.payslips.push(stamp({
      id: id("slip"), runId: run.id, period: run.period, employeeId: emp.id,
      employeeName: `${String(emp.lastName||"").toUpperCase()} ${emp.firstName||""}`, matricule: emp.matricule || emp.id.slice(-6),
      department: (emp.contract && emp.contract.category) || "", input, result,
      status: "CALCULATED", generatedFile: null, createdAt: new Date().toISOString(),
    }, req));
    n++;
  }
  run.status = "CALCULATED"; run.computedAt = new Date().toISOString();
  run.count = mine(db.payslips, req).filter(x => x.runId === run.id).length;
  save();
  audit(req.user, "COMPUTED", "PayRun", run.id, { period: run.period, employees: n, portfolioId: pfId || null });
  res.json({ run, computed: n, totals: runTotals(run, req) });
});

/* Import d'un pointage (timesheet) : jours travaillés, absences, heures supplémentaires par matricule. */
router.get("/runs/:id/timesheet-template", allow("RP", "ADM", "GPF", "CD", "RJ"), (req, res) => {
  let XLSX; try { XLSX = require("xlsx"); } catch (e) { return res.status(500).json({ error: "Module Excel indisponible" }); }
  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  const pfId = req.query.portfolioId;
  let emps = mine(db.employees, req).filter(e => (e.status || "").toUpperCase() !== "ARCHIVED");
  if (pfId) emps = emps.filter(e => e.portfolioId === pfId);
  // Paie à l'heure (Paramètres paie > Unité de paie = heures) : heures travaillées + HS 50 % au lieu des jours.
  const _hrs = configOf(req).payUnit === "hours";
  const head = _hrs ? ["Matricule", "Nom", "Heures travaillees", "HS 20%", "HS 30%", "HS 40%", "HS 50%", "Heures nuit"]
    : ["Matricule", "Nom", "Jours travailles", "Absence (jours)", "HS 20%", "HS 30%", "HS 40%", "Heures nuit"];
  const aoa = [head];
  emps.forEach(e => aoa.push([e.matricule || "", `${String(e.lastName||"").toUpperCase()} ${e.firstName||""}`.trim(), "", "", "", "", "", ""]));
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), "Pointage");
  res.setHeader("Content-Disposition", `attachment; filename="pointage_${run.period}.xlsx"`);
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.send(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
});

router.post("/runs/:id/timesheet", allow("RP", "ADM", "GPF", "CD", "RJ"), tsUpload.single("file"), (req, res) => {
  if (!canRunPayroll(req)) return res.status(403).json({ error: "Action paie non autorisée" });
  let XLSX; try { XLSX = require("xlsx"); } catch (e) { return res.status(500).json({ error: "Module Excel indisponible" }); }
  if (!req.file) return res.status(400).json({ error: "Fichier manquant" });
  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  if (run.status === "CLOSED") return res.status(409).json({ error: "Paie clôturée" });
  let rows;
  try { const wb = XLSX.read(req.file.buffer, { type: "buffer" }); rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: "", raw: false }); }
  catch (e) { return res.status(400).json({ error: "Fichier illisible : " + e.message }); }
  const norm = (k) => String(k || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
  const pick = (obj, tests) => { for (const key of Object.keys(obj)) { const nk = norm(key); if (tests.some(t => t(nk))) return obj[key]; } return undefined; };
  const num = (v) => { const n = Number(String(v == null ? "" : v).replace(",", ".").replace(/[^0-9.\-]/g, "")); return isNaN(n) ? 0 : n; };
  const empByMat = {}; mine(db.employees, req).forEach(e => { if (e.matricule) empByMat[String(e.matricule).trim()] = e; });
  const TS_TYPES = ["JOURS", "HEURES", "ABSENCE", "HS20", "HS30", "HS40", "HS50", "HS100", "NUIT"];
  let matched = 0, notFound = [];
  for (const row of rows) {
    const mat = String(pick(row, [nk => nk === "matricule" || nk === "mat"]) || "").trim();
    if (!mat) continue;
    const emp = empByMat[mat];
    if (!emp) { notFound.push(mat); continue; }
    // « Heures travaillées » (paie à l'heure) est distinguée de « Jours travaillés ».
    const heures = pick(row, [nk => nk.startsWith("heurestravaill") || nk === "ht" || nk === "heures" || nk.startsWith("hoursworked")]);
    const jours = pick(row, [nk => !nk.startsWith("heure") && (nk.startsWith("jours") || nk === "jt" || nk.includes("travaill"))]);
    const abs = pick(row, [nk => nk.startsWith("absence") || nk === "abs"]);
    const hs20 = pick(row, [nk => nk.includes("hs20") || nk.includes("20")]);
    const hs30 = pick(row, [nk => nk.includes("hs30") || nk.includes("30")]);
    const hs40 = pick(row, [nk => nk.includes("hs40") || nk.includes("40")]);
    const hs50 = pick(row, [nk => nk.includes("hs50") || nk.includes("50")]);
    const nuit = pick(row, [nk => nk.includes("nuit") || nk.includes("night")]);
    // Le pointage fait autorité : on retire les éléments d'assiduité/HS existants de la période.
    db.payElements = db.payElements.filter(e => !(e.employeeId === emp.id && e.period === run.period && (e.tenantId || "t1") === (req.user.tenantId || "t1") && TS_TYPES.includes(e.type)));
    const addEl = (type, field, val) => { if (val === undefined || val === "" || num(val) < 0 || (num(val) === 0 && type !== "HEURES" && type !== "JOURS")) return; /* 0 heure / 0 jour saisi = rien travaillé */ const rec = stamp({ id: id("pe"), employeeId: emp.id, period: run.period, type, fromTimesheet: true, createdAt: new Date().toISOString() }, req); rec[field] = num(val); db.payElements.push(rec); };
    addEl("JOURS", "days", jours);
    addEl("HEURES", "hours", heures);
    addEl("ABSENCE", "days", abs);
    addEl("HS50", "hours", hs50);
    addEl("HS20", "hours", hs20);
    addEl("HS30", "hours", hs30);
    addEl("HS40", "hours", hs40);
    addEl("NUIT", "hours", nuit);
    matched++;
  }
  save();
  audit(req.user, "TIMESHEET_IMPORT", "PayRun", run.id, { period: run.period, matched, notFound: notFound.length });
  // Recalcule immédiatement si demandé.
  let computed = 0;
  if (req.body && (req.body.compute === "1" || req.body.compute === "true")) {
    const emps = mine(db.employees, req).filter(e => (e.status || "").toUpperCase() !== "ARCHIVED");
    const ids = new Set(rows.map(r => String(pick(r, [nk => nk === "matricule" || nk === "mat"]) || "").trim()));
    db.payslips = db.payslips.filter(x => !(x.runId === run.id && (x.tenantId || "t1") === (run.tenantId || "t1")));
    for (const emp of emps) { if (!baseSalaryOf(emp, req)) continue; const { input, result } = computeFor(emp, run.period, req);
      db.payslips.push(stamp({ id: id("slip"), runId: run.id, period: run.period, employeeId: emp.id, employeeName: `${String(emp.lastName||"").toUpperCase()} ${emp.firstName||""}`, matricule: emp.matricule || emp.id.slice(-6), department: (emp.contract && emp.contract.category) || "", input, result, status: "CALCULATED", generatedFile: null, createdAt: new Date().toISOString() }, req)); computed++; }
    run.status = "CALCULATED"; run.computedAt = new Date().toISOString(); run.count = computed; save();
  }
  res.json({ ok: true, matched, notFound, computed });
});

// Per-employee roster for a run (status: PENDING / CALCULATED / CLOSED).
router.get("/runs/:id/roster", allow("RP", "ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  const { isDormant } = require("../empState");
  const byEmp = {}; mine(db.payslips, req).filter(s => s.runId === run.id).forEach(s => { byEmp[s.employeeId] = s; });
  const _pfName = {}; mine(db.portfolios, req).forEach(p => { _pfName[p.id] = (p.name || "").toLowerCase(); });
  const roster = mine(db.employees, req)
    .filter(e => (e.status || "").toUpperCase() !== "ARCHIVED")
    .sort((a, b) => (_pfName[a.portfolioId] || "~").localeCompare(_pfName[b.portfolioId] || "~", "fr", { sensitivity: "base" }) ||
      `${String(a.lastName||"").toUpperCase()} ${a.firstName||""}`.localeCompare(`${String(b.lastName||"").toUpperCase()} ${b.firstName||""}`, "fr", { sensitivity: "base" }))
    .map(e => { const s = byEmp[e.id]; const dormant = isDormant(e); return {
      employeeId: e.id, name: `${String(e.lastName||"").toUpperCase()} ${e.firstName||""}`, matricule: e.matricule || e.id.slice(-6),
      portfolioId: e.portfolioId, category: (e.contract && e.contract.category) || "",
      hasBase: baseSalaryOf(e, req) > 0, status: dormant ? "LOCKED" : (s ? s.status : "PENDING"),
      dormant,
      net: s ? s.result.totals.netAPayer : null, brut: s ? s.result.totals.brutTotal : null,
      contractType: (e.contract && e.contract.type) || "", contractEnd: (e.contract && e.contract.endDate) || null,
      payslipId: s ? s.id : null, edited: s ? !!s.edited : false };
    });
  res.json({ run, roster, totals: runTotals(run, req) });
});

// Compute (or recompute) ONE employee's bulletin.
router.post("/runs/:id/employees/:eid/compute", allow("RP", "ADM", "GPF", "CD", "RJ", "UI"), (req, res) => {
  if (!canRunPayroll(req)) return res.status(403).json({ error: "Action paie non autorisee - demandez le droit a votre administrateur" });
  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  if (run.status === "CLOSED") return res.status(409).json({ error: "Paie cloturee" });
  const emp = mine(db.employees, req).find(e => e.id === req.params.eid);
  if (!emp) return res.status(404).json({ error: "Employe introuvable" });
  if (require("../empState").isDormant(emp)) return res.status(409).json({ error: "Employé en sommeil (contrat terminé) : sa paie ne peut plus être traitée. Ses bulletins passés restent consultables (duplicata)." });
  if (!baseSalaryOf(emp, req)) return res.status(422).json({ error: "Salaire de base introuvable (grille ou structure de paie)" });
  const { input, result } = computeFor(emp, run.period, req);
  let s = mine(db.payslips, req).find(x => x.runId === run.id && x.employeeId === emp.id);
  if (s) { s.input = input; s.result = result; s.status = "CALCULATED"; s.edited = false; s.recomputedAt = new Date().toISOString(); }
  else { s = stamp({ id: id("slip"), runId: run.id, period: run.period, employeeId: emp.id,
      employeeName: `${String(emp.lastName||"").toUpperCase()} ${emp.firstName||""}`, matricule: emp.matricule || emp.id.slice(-6),
      department: (emp.contract && emp.contract.category) || "", input, result,
      status: "CALCULATED", generatedFile: null, createdAt: new Date().toISOString() }, req);
    db.payslips.push(s); }
  if (run.status === "OPEN") run.status = "CALCULATED";
  run.count = mine(db.payslips, req).filter(x => x.runId === run.id).length;
  save();
  audit(req.user, "COMPUTED_ONE", "Payslip", s.id, { employeeId: emp.id, period: run.period });
  res.json(s);
});

// Simulation: compute a preview for an employee WITHOUT saving anything.
router.post("/simulate/:eid", allow("RP", "ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  const emp = mine(db.employees, req).find(e => e.id === req.params.eid);
  if (!emp) return res.status(404).json({ error: "Employe introuvable" });
  if (!baseSalaryOf(emp, req)) return res.status(422).json({ error: "Salaire de base introuvable" });
  const period = (req.body && req.body.period) || new Date().toISOString().slice(0, 7);
  const { input, result } = computeFor(emp, period, req);
  res.json({ employeeId: emp.id, employeeName: `${String(emp.lastName||"").toUpperCase()} ${emp.firstName||""}`, matricule: emp.matricule || "", period, input, result, simulation: true });
});

/* Calcul à l'envers : à partir d'un net à payer cible, trouver le montant de la rubrique d'ajustement. */
router.post("/reverse/:eid", allow("RP", "ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  const emp = mine(db.employees, req).find(e => e.id === req.params.eid);
  if (!emp) return res.status(404).json({ error: "Employé introuvable" });
  const b = req.body || {};
  const period = b.period || new Date().toISOString().slice(0, 7);
  const targetNet = Number(b.targetNet);
  if (!(targetNet > 0)) return res.status(400).json({ error: "Net à payer cible invalide" });
  const code = String(b.code || C(req, "2000"));
  const rub = mine(db.payRubriques, req).find(r => String(r.code) === code);
  const label = b.label || (rub && rub.label) || "Ajustement (net cible)";
  const cnps = rub ? !!rub.cnps : true, impo = rub ? !!rub.impo : true;
  const sol = reverseSolve(emp, period, req, targetNet, code, label, cnps, impo);
  // Détail du bulletin obtenu avec le montant trouvé.
  const { input, result } = computeFor(emp, period, req, { extraGain: { code, label, amount: sol.amount, cnps, impo } });
  const out = { employeeId: emp.id, employeeName: `${String(emp.lastName||"").toUpperCase()} ${emp.firstName||""}`.trim(), matricule: emp.matricule || "", period, targetNet, code, label, amount: sol.amount, net: sol.net, iterations: sol.iterations, alreadyReached: !!sol.alreadyReached, input, result, simulation: true };
  // Appliquer : enregistre le montant comme élément variable (PRIME) pour cette période.
  if (b.apply) {
    if (!canRunPayroll(req)) return res.status(403).json({ error: "Action paie non autorisée" });
    // Retire un éventuel ajustement précédent de même code.
    db.payElements = db.payElements.filter(e => !(e.employeeId === emp.id && e.period === period && e.reverseAdj && e.code === code && (e.tenantId || "t1") === (req.user.tenantId || "t1")));
    const rec = stamp({ id: id("pe"), employeeId: emp.id, period, type: "PRIME", code, label, amount: sol.amount, cnps, impo, reverseAdj: true, createdAt: new Date().toISOString() }, req);
    db.payElements.push(rec); save();
    audit(req.user, "REVERSE_CALC", "Employee", emp.id, { period, targetNet, code, amount: sol.amount });
    out.applied = true; out.elementId = rec.id;
  }
  res.json(out);
});

/** Close the period: lock payslips and roll year-to-date cumuls. */
router.post("/runs/:id/close", allow("RP", "ADM", "GPF", "CD", "RJ", "UI"), (req, res) => {
  const _C = require("../circuits"); const _cr = _C.circuitRoles(req, "payroll_run");
  // Sans circuit « Paie - Clôture » : droit « payroll.run » comme avant ; avec circuit : les rôles du circuit, dans l'ordre.
  if (!_cr.length && !canRunPayroll(req)) return res.status(403).json({ error: "Action paie non autorisee - demandez le droit a votre administrateur" });

  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  if (run.status === "CLOSED") return res.status(409).json({ error: "Déjà clôturée" });
  if (run.status !== "CALCULATED") return res.status(409).json({ error: "Calculez la paie avant de clôturer" });
  if (_cr.length) {
    const ap = _C.approveStep(req, run, "payroll_run", "Clôture de la paie " + run.period);
    if (ap.error) return res.status(ap.status).json({ error: ap.error });
    if (!ap.done) { save(); audit(req.user, "APPROVED", "PayRun", run.id, { step: req.user.role, next: ap.next });
      return res.json({ ok: true, pending: true, nextRole: ap.next, status: run.status, message: "Approbation de la clôture enregistrée. Étape suivante : " + _C.roleLabel(ap.next) + "." }); }
  }

  const year = run.period.slice(0, 4);
  for (const s of mine(db.payslips, req).filter(x => x.runId === run.id)) {
    s.status = "CLOSED";
    let cum = db.payCumuls.find(c => (c.tenantId || "t1") === (run.tenantId || "t1") && c.employeeId === s.employeeId && c.year === year);
    if (!cum) { cum = stamp({ id: id("cum"), employeeId: s.employeeId, year, brut: 0, net: 0, irpp: 0, cnps: 0, periods: [] }, req); db.payCumuls.push(cum); }
    if (!cum.periods.includes(run.period)) {
      cum.brut += s.result.totals.brutTotal; cum.net += s.result.totals.netAPayer;
      cum.irpp += s.result.totals.irpp; cum.cnps += s.result.totals.cnpsSalarie;
      cum.periods.push(run.period);
    }
  }
  run.status = "CLOSED"; run.closedAt = new Date().toISOString();
  save();
  audit(req.user, "CLOSED", "PayRun", run.id, { period: run.period });
  try { const _ids = mine(db.payslips, req).filter(x => x.runId === run.id).map(x => x.employeeId); require("../push").send(db, req.user.tenantId, _ids, "Bulletin disponible", `Votre bulletin de paie (${run.period}) est disponible.`, { type: "payslip", period: run.period }).catch(() => {}); } catch (e) {}
  // La comptabilisation ne se fait plus automatiquement à la clôture : elle passe par le Contrôle de passation (bouton « Transférer en comptabilité »).
  res.json({ run });
});
// Transfert manuel paie -> comptabilité (ADM/CD/GPF), seulement après clôture. Idempotent (renvoie l'écriture existante).
// Contrôle de passation (pré-vol) - sans comptabiliser.
router.get("/runs/:id/passation-check", allow("RP", "ADM", "CD", "GPF"), (req, res) => {
  const rep = require("./accounting").payrollPassationCheck(req, req.params.id);
  if (!rep) return res.status(404).json({ error: "Paie introuvable" });
  res.json(rep);
});
router.post("/runs/:id/passation-provisoire", allow("RP", "ADM", "CD", "GPF"), (req, res) => {
  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  try {
    const e = require("./accounting").generateProvisionalPayrollEntry(req, run.id, { allowSuspense: !!(req.body && req.body.allowSuspense) });
    if (!e) return res.status(400).json({ error: "Paie vide." });
    const debit = (e.lines || []).reduce((a, l) => a + (l.debit || 0), 0);
    res.json({ ok: true, provisoire: true, entryId: e.id, pieceNo: e.pieceNo || "", lines: (e.lines || []).length, debit });
  } catch (err) { res.status(err.status || 500).json({ error: err.message, report: err.report || null }); }
});
router.post("/runs/:id/transfer-accounting", allow("RP", "ADM", "CD", "GPF"), (req, res) => {
  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  if (run.status !== "CLOSED") return res.status(409).json({ error: "Transfert impossible : la paie du mois doit d'abord être CLÔTURÉE." });
  try {
    const e = require("./accounting").generatePayrollEntry(req, run.id, { allowSuspense: !!(req.body && req.body.allowSuspense) });
    if (!e) return res.status(400).json({ error: "Paie vide - aucune écriture à générer." });
    const debit = (e.lines || []).reduce((a, l) => a + (l.debit || 0), 0);
    const credit = (e.lines || []).reduce((a, l) => a + (l.credit || 0), 0);
    res.json({ ok: true, entryId: e.id, pieceNo: e.pieceNo || "", lines: (e.lines || []).length, debit, credit, balanced: debit === credit });
  } catch (err) { res.status(err.status || 500).json({ error: err.message, report: err.report || null }); }
});
router.get("/runs/:id/cloture-report.pdf", allow("RP", "ADM", "CD", "GPF"), (req, res) => {
  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  const slips = mine(db.payslips, req).filter(s => s.runId === run.id);
  const T = {}; const add = (k, v) => T[k] = (T[k] || 0) + (Number(v) || 0);
  for (const s of slips) { const t = (s.result && s.result.totals) || {};
    add("brut", t.brutTotal); add("net", t.netAPayer); add("cnpsSal", t.cnpsSalarie); add("cnpsPat", t.cnpsPatronal);
    add("irpp", t.irpp); add("cac", t.cac); add("cfc", (t.cfcSalarie || 0) + (t.cfcPatronal || 0)); add("rav", t.rav); add("tdl", t.tdl); add("fne", t.fnePatronal); }
  const P = n => String(Math.round(n || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  const rows = []; const sec = t => rows.push({ cells: [t, ""], bold: true, fill: "#e6efe9" }); const kv = (k, v, b) => rows.push({ cells: [k, v], bold: !!b });
  sec("Période de paie");
  kv("Statut de la période", run.status === "CLOSED" ? "CLÔTURÉE" : run.status);
  kv("Effectif (bulletins)", String(slips.length));
  sec("Masse salariale");
  kv("Total brut", P(T.brut));
  kv("Total charges patronales", P(T.chgPat));
  kv("Total net à payer", P(T.net), true);
  sec("Cotisations sociales & impôts sur salaires");
  kv("CNPS part salariale (PVID)", P(T.cnpsSal));
  kv("CNPS part patronale", P(T.cnpsPat));
  kv("IRPP", P(T.irpp)); kv("CAC (10 % IRPP)", P(T.cac)); kv("Crédit foncier (CFC)", P(T.cfc)); kv("Redevance audiovisuelle (RAV)", P(T.rav)); kv("Taxe communale (TDL)", P(T.tdl)); kv("FNE", P(T.fne));
  sec("Déclarations à effectuer (échéance le 15 du mois suivant)");
  kv("Total CNPS à déclarer", P((T.cnpsSal || 0) + (T.cnpsPat || 0)), true);
  kv("Total DIPE (impôts) à déclarer", P((T.irpp || 0) + (T.cac || 0) + (T.cfc || 0) + (T.rav || 0) + (T.tdl || 0) + (T.fne || 0)), true);
  sec("Passation comptable");
  kv("Passation provisoire", run.provisional ? ("faite le " + String(run.provisional.at || "").slice(0, 10)) : "non");
  kv("Comptabilisation définitive", (run.finalized || run.acctEntryId) ? "oui" : "non");
  require("./accounting").reportPDF(req, res, { filename: "Rapport_cloture_paie_" + run.period, title: "Rapport de clôture de paie", subtitle: "Période " + run.period, period: run.period,
    columns: [{ h: "Élément", w: 360 }, { h: "Montant (FCFA)", w: 187, a: "r" }], rows });
});

/* Rouvrir une période clôturée (ADM) : annule les cumuls de la période, déverrouille les
 * bulletins pour permettre un recalcul (ex. correction de barème), puis re-clôture ensuite. */
router.post("/runs/:id/reopen", allow("RP", "ADM"), (req, res) => {
  // Clôture de paie DÉFINITIVE : une période clôturée ne peut plus être rouverte
  // (déclarations CNPS/DIPE et cumuls figés). Toute correction se fait par régularisation
  // sur la période suivante. Réouverture désactivée volontairement.
  return res.status(403).json({ error: "Clôture de paie définitive : la réouverture d'une période clôturée n'est pas autorisée. Corrigez par une régularisation sur la période suivante." });
  if (!canRunPayroll(req)) return res.status(403).json({ error: "Action paie non autorisée" });
  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  if (run.status !== "CLOSED") return res.status(409).json({ error: "La période n'est pas clôturée" });
  const year = run.period.slice(0, 4);
  for (const s of mine(db.payslips, req).filter(x => x.runId === run.id)) {
    const cum = db.payCumuls.find(c => (c.tenantId || "t1") === (run.tenantId || "t1") && c.employeeId === s.employeeId && c.year === year);
    if (cum && Array.isArray(cum.periods) && cum.periods.includes(run.period)) {
      cum.brut -= s.result.totals.brutTotal; cum.net -= s.result.totals.netAPayer;
      cum.irpp -= s.result.totals.irpp; cum.cnps -= s.result.totals.cnpsSalarie;
      cum.periods = cum.periods.filter(p => p !== run.period);
    }
    s.status = "CALCULATED";
  }
  run.status = "CALCULATED"; delete run.closedAt;
  if (run.acctEntryId) delete run.acctEntryId; // l'écriture comptable sera régénérée à la re-clôture
  save();
  audit(req.user, "REOPENED", "PayRun", run.id, { period: run.period });
  res.json({ run });
});

/* ========================== PAYSLIPS ========================== */
function summary(s) {
  const t = s.result.totals;
  return { id: s.id, employeeId: s.employeeId, employeeName: s.employeeName, matricule: s.matricule,
    brut: t.brutTotal, retenues: t.totalRetenues, net: t.netAPayer, cout: t.coutTotalEmployeur, status: s.status };
}
function runTotals(run, req) {
  const slips = mine(db.payslips, req).filter(s => s.runId === run.id);
  return slips.reduce((a, s) => {
    const t = s.result.totals;
    a.brut += t.brutTotal; a.net += t.netAPayer; a.cnps += t.cnpsSalarie + t.cnpsPatronal;
    a.irpp += t.irpp; a.charges += t.chargesPatronales; a.cout += t.coutTotalEmployeur; a.count++;
    return a;
  }, { brut: 0, net: 0, cnps: 0, irpp: 0, charges: 0, cout: 0, count: 0 });
}

router.get("/dashboard", allow("RP", "ADM", "CD", "RJ", "GPF"), (req, res) => {
  const runs = mine(db.payRuns, req).slice().sort((a, b) => String(a.period).localeCompare(String(b.period)));
  const emps = mine(db.employees, req).filter(e => String(e.status || "").toUpperCase() !== "ARCHIVED");
  const actifs = emps.filter(e => String(e.status || "").toUpperCase() === "ACTIVE").length;
  const trend = runs.slice(-8).map(r => { const t = runTotals(r, req); return { period: r.period, brut: t.brut, net: t.net, cout: t.cout, count: t.count, status: r.status }; });
  const last = runs.length ? runs[runs.length - 1] : null;
  const lastT = last ? runTotals(last, req) : null;
  res.json({
    kpi: {
      effectif: emps.length, actifs, runs: runs.length,
      clotures: runs.filter(r => r.status === "CLOSED").length,
      masseDerniere: lastT ? lastT.brut : 0,
      netDernier: lastT ? lastT.net : 0,
      coutDernier: lastT ? lastT.cout : 0,
      bulletinsDernier: lastT ? lastT.count : 0,
    },
    lastRun: last ? { id: last.id, period: last.period, status: last.status, label: last.label } : null,
    trend,
  });
});
router.get("/payslips/:id", allow("RP", "ADM", "CD", "RJ", "GPF"), (req, res) => {
  const s = mine(db.payslips, req).find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: "Bulletin introuvable" });
  res.json(s);
});

/* Duplicatas : liste des bulletins d'un salarié (mois précédents). */
router.get("/employees/:eid/payslips", allow("RP", "ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  const rows = mine(db.payslips, req).filter(x => x.employeeId === req.params.eid)
    .map(x => ({ id: x.id, period: x.period, date: (x.result && x.result.meta && x.result.meta.payDate) || x.createdAt || "",
      net: (x.result && x.result.totals && x.result.totals.netAPayer) || 0, status: x.status }))
    .sort((a, b) => String(b.period).localeCompare(String(a.period)));
  res.json(rows);
});

/* PDF bulletin de paie */
// Résout le libellé d'une rubrique en direct depuis le référentiel (par code), afin que
// toute modification de libellé se reflète aussi sur les bulletins déjà calculés.
function rubCatalogLabel(tid) {
  const m = {};
  for (const rb of (db.payRubriques || [])) if ((rb.tenantId || "t1") === (tid || "t1")) m[String(rb.code)] = rb.label;
  return (code, fallback) => m[String(code)] || fallback || "";
}
// Police du bulletin classique, comme Sage Paie : Arial (ou Liberation Sans, mêmes chasses, sur le serveur Linux),
// compressée horizontalement (≈ 85 % normal, ≈ 81 % gras). Repli sur Helvetica si aucune police n'est trouvée.
const PAYSLIP_FONT_CANDIDATES = [
  [process.env.PAYSLIP_FONT_REGULAR, process.env.PAYSLIP_FONT_BOLD],
  ["/usr/share/fonts/liberation/LiberationSans-Regular.ttf", "/usr/share/fonts/liberation/LiberationSans-Bold.ttf"],
  ["/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf", "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"],
  ["/usr/share/fonts/TTF/LiberationSans-Regular.ttf", "/usr/share/fonts/TTF/LiberationSans-Bold.ttf"],
  ["C:/Windows/Fonts/arial.ttf", "C:/Windows/Fonts/arialbd.ttf"],
];
let _payslipFontFiles;
function payslipFonts(doc) {
  if (doc._psFonts) return doc._psFonts;
  if (_payslipFontFiles === undefined) { const fs = require("fs"); _payslipFontFiles = PAYSLIP_FONT_CANDIDATES.find(([a, b]) => a && b && fs.existsSync(a) && fs.existsSync(b)) || null; }
  let f = { reg: "Helvetica", bold: "Helvetica-Bold" };
  if (_payslipFontFiles) { try { doc.registerFont("PS-R", _payslipFontFiles[0]); doc.registerFont("PS-B", _payslipFontFiles[1]); f = { reg: "PS-R", bold: "PS-B" }; } catch (e) {} }
  return (doc._psFonts = f);
}
// Taille de police de la raison sociale sur le bulletin : la plus grande (max → min, pas de 0,5) qui tient sur une
// ligne ; si même la plus petite ne tient pas, le nom passe sur plusieurs lignes. Renvoie la taille et la hauteur occupée.
function fitCompanyName(doc, text, max, min, width) {
  text = String(text || ""); doc.font("Helvetica-Bold"); let size = min;
  for (let sz = max; sz >= min; sz -= 0.5) { doc.fontSize(sz); if (doc.widthOfString(text) <= width) { size = sz; break; } }
  doc.fontSize(size); const h = doc.heightOfString(text, { width }); doc.font("Helvetica");
  return { text, size, h };
}
function drawPayslip(doc, s, emp, tenant) {
  const _cfg = (db.payrollConfig || []).find(c => (c.tenantId || "t1") === (s.tenantId || "t1")) || {};
  if ((_cfg.payslipDesign || "classic") === "modern") return drawPayslipModern(doc, s, emp, tenant);
  const t = s.result.totals, r = s.result;
  const META = r.meta || {}, HRS = META.payUnit === "hours"; // paie à l'heure : heures au lieu des jours
  const F = (n) => String(Math.abs(Math.round(n || 0))).replace(/\B(?=(\d{3})+(?!\d))/g, " "); // bulletin : jamais de signe, la colonne Gains/Retenues donne le sens
  const F2 = (n) => { const v = Math.round((n || 0) * 100) / 100; const [i, d] = v.toFixed(2).split("."); return i.replace(/\B(?=(\d{3})+(?!\d))/g, " ") + "," + d; };
  const N3 = (n) => Number(n).toFixed(3).replace(/\B(?=(\d{3})+(?!\d))\./, "$&").replace(/(\d)(?=(\d{3})+,)/g, "$1").replace(".", ",");
  const C = emp.contract || {};
  const MS = { Single: "Célibataire", Married: "Marié(e)", Divorced: "Divorcé(e)", Widowed: "Veuf(ve)" };
  const fdate = (d) => { if (!d) return ""; const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d)); return m ? `${m[3]}/${m[2]}/${m[1].slice(2)}` : d; };
  const shortConv = (n) => { if (!n) return ""; const stop = new Set(["convention","conventions","collective","collectives","nationale","interprofessionnelle","de","du","des","la","le","les","l","d"]); const w = String(n).replace(/[''\u2019]/g, " ").split(/\s+/).filter(Boolean); while (w.length && stop.has(w[0].toLowerCase())) w.shift(); const o = w.join(" ") || String(n); return o.charAt(0).toUpperCase() + o.slice(1); };
  const yrs = emp.hireDate ? seniorityLabel(emp, s.period).replace(" an(s) ", " an(s) et ") : "";
  const cum = (db.payCumuls || []).find(c => (c.tenantId||"t1")===(s.tenantId||"t1") && c.employeeId===s.employeeId && c.year===s.period.slice(0,4));
  const [yy, mm] = s.period.split("-"); const last = new Date(Number(yy), Number(mm), 0).getDate();
  const dS = `01/${mm}/${yy.slice(2)}`, dE = `${String(last).padStart(2,"0")}/${mm}/${yy.slice(2)}`;

  // ===== Bulletin « classique » : mise en page calquée sur le bulletin Sage Paie =====
  // (coordonnées en points, page A4 595 x 842 ; seule la présentation change, aucun calcul)
  doc.lineWidth(0.6).strokeColor("#000").fillColor("#000");
  const PF = payslipFonts(doc);
  // comme Sage : Arial 8 pt, compression horizontale 84,8 % (normal) / 81,3 % (gras)
  // pdfkit mesure le texte sans la compression : on calcule la largeur compressée et on place le texte nous-mêmes
  // (alignement centre/droite, réduction de taille si le texte dépasse sa case), sans retour à la ligne.
  const T = (x, y, txt, o) => { o = o || {}; const str = txt == null ? "" : String(txt); if (!str) return;
    const hs = o.hs || (o.b ? 81.3 : 84.8); let sz = o.s || 8; doc.font(o.b ? PF.bold : PF.reg).fontSize(sz);
    let raw = doc.widthOfString(str);
    if (o.w) while (raw * hs / 100 > o.w && sz > 5) { sz -= 0.25; doc.fontSize(sz); raw = doc.widthOfString(str); }
    const tw = raw * hs / 100; let xx = x;
    if (o.w && o.a === "center") xx = x + (o.w - tw) / 2; else if (o.w && o.a === "right") xx = x + o.w - tw;
    doc.fillColor("#000").text(str, xx, y, { width: raw + 2, lineBreak: false, underline: !!o.u, horizontalScaling: hs }); doc.font("Helvetica"); };
  const BX = (x, y, w, h) => doc.rect(x, y, w, h).stroke();
  const HL = (x1, x2, y) => doc.moveTo(x1, y).lineTo(x2, y).stroke();
  const VL = (x, y1, y2) => doc.moveTo(x, y1).lineTo(x, y2).stroke();
  const GREY = (x, y, w, h) => { doc.save(); doc.rect(x, y, w, h).fillAndStroke("#c0c0c0", "#000"); doc.restore(); doc.fillColor("#000"); };
  const PCT = (v) => (Number(v || 0) * 100).toFixed(2).replace(".", ",");
  const DAYS = (v) => { const n = Math.round(Number(v || 0) * 10) / 10; return String(n).replace(".", ","); };
  const CO = require("./settings").settings(s).branding.company || {};
  const _pf = (db.portfolios || []).find(p => p.id === emp.portfolioId);
  const _conv = _pf ? (db.conventions || []).find(c => c.id === _pf.conventionId) : null;
  const _convC = C.conventionId ? (db.conventions || []).find(c => c.id === C.conventionId) : null;
  const convName = C.conventionName || (_convC && _convC.name) || C.convention || emp.convention || (_conv && _conv.name) || "";
  // mode de paiement en clair, comme Sage (« Virement »)
  const PAY = { VIREMENT: "Virement", TRANSFER: "Virement", ESPECES: "Espèces", CASH: "Espèces", CHEQUE: "Chèque", CHECK: "Chèque", "ORANGE MONEY": "Orange Money", MOMO: "MTN MoMo", MOBILE_MONEY: "Mobile Money" };
  const payMode = PAY[String(C.paymentMethod || "VIREMENT").toUpperCase()] || C.paymentMethod;
  // banque et compte comme Sage : nom de la banque, puis guichet  compte  clé (RIB de la fiche salarié)
  const _bk = emp.bank || {};
  const bankName = emp.bankName || _bk.name || C.bankName || "";
  const _acct = emp.bankAccount || _bk.account || "";
  const bankAcct = _acct ? [emp.bankBranch || _bk.branch, _acct, emp.bankKey || _bk.key].filter(Boolean).join("   ") : (C.bankIban || "");

  /* ---- répartition des lignes (identique à l'ancien modèle) ---- */
  const SLBL = { "5000":"PENSION VIEILLESSE","5010":"ALLOCATIONS FAMILIALES","5020":"ACCIDENT DE TRAVAIL","5025":"IRPP1","5045":"CAC/IRPP 1","5050":"CREDIT FONCIER","5060":"CREDIT FONCIER PATR.","5070":"FNE","5080":"REDEVANCE CRTV","5090":"TAXE COMMUNALE" };
  const _clbl = rubCatalogLabel(s.tenantId);
  const dlbl = (l) => (_clbl(l.code) || SLBL[lineKey(l)] || l.label || "").toUpperCase();
  const _isTransportC = (l) => l._transportTaxable !== undefined || lineKey(l) === "3513";
  const _famByCodeC = {}; for (const rr of (db.payRubriques || [])) if ((rr.tenantId || "t1") === (s.tenantId || "t1")) _famByCodeC[String(rr.code)] = rr.family;
  const _isNonSoumisC = (l) => { const f = _famByCodeC[String(l.code)]; if (f === "NON_SOUMISE") return true; if (f === "BRUT" || f === "COTISATION") return false; return !(l.impo || l.cnps) && !_isTransportC(l); };
  const _split = (res) => { const all = (res.lines || []).filter(l => (l.kind === "GAIN" || l.kind === "AVANTAGE") && l.gain);
    return { gains: all.filter(l => !_isNonSoumisC(l)), nonSoumis: all.filter(l => _isNonSoumisC(l)), retenues: (res.lines || []).filter(l => l.kind === "RETENUE" && l.retenue) }; };
  const { gains, nonSoumis: _nonSoumisC, retenues: _retenuesC } = _split(r);
  const _brutSoumisC = gains.reduce((a, l) => a + (l.gain || 0), 0);
  // chiffres de la bande « Cumuls » pour un bulletin : brut, charges sal., charges pat., avantages, taxable, jours, heures sup.
  const _figs = (sl) => { const rs = sl.result || {}, tt = rs.totals || {}; const sp = _split(rs);
    return [sp.gains.reduce((a, l) => a + (l.gain || 0), 0), (tt.cnpsSalarie || 0) + (tt.totalImpots || 0), (tt.cnpsPatronal || 0) + (tt.cfcPatronal || 0),
      tt.avantagesNature || 0, tt.netImposable || 0, (rs.meta && rs.meta.payUnit === "hours") ? Number(rs.meta.workedHours || 0) : ((rs.meta && rs.meta.workedDays != null) ? Number(rs.meta.workedDays) : 30),
      (rs.lines || []).filter(l => l.hours).reduce((a, l) => a + Number(l.hours || 0), 0)]; };
  const _sumFigs = (list) => list.reduce((acc, sl) => { const f = _figs(sl); return acc.map((v, i) => v + f[i]); }, [0, 0, 0, 0, 0, 0, 0]);
  const _mine = (db.payslips || []).filter(x => (x.tenantId || "t1") === (s.tenantId || "t1") && x.employeeId === s.employeeId && x.result && x.period);
  const periodFigs = _figs(s);
  const yearFigs = _sumFigs(_mine.filter(x => x.period.slice(0, 4) === yy && x.period <= s.period && x.id !== s.id).concat([s]));
  const prevYearBrut = _sumFigs(_mine.filter(x => x.period.slice(0, 4) === String(Number(yy) - 1)))[0];
  let _lv = {}; try { _lv = require("./hr").leaveBalance(emp) || {}; } catch (e) { _lv = {}; }

  /* ---- lignes du tableau, dans l'ordre Sage ---- */
  const rows = [];
  for (const l of gains) rows.push({ code: l.code, label: dlbl(l),
    nb: l.nombre ? Number(l.nombre).toFixed(l.unit === "h" ? 2 : 3).replace(".", ",") : "", base: l.base ? F2(l.base) : "",
    txs: (l.rate && Number(l.rate) !== 1) ? PCT(l.rate) : "", gain: F(l.gain) });
  rows.push({ total: "Total Brut", gain: F(_brutSoumisC), rules: [["gain", "rets"]] });
  for (const l of r.lines.filter(l => l.kind === "COTIS" || l.kind === "IMPOT")) rows.push({ code: l.code, label: dlbl(l),
    base: l.base ? F2(l.base) : "", txs: l.base ? PCT(l.rate) : "", rets: F(l.retenue || 0),
    txp: l.base ? PCT(l.employerRate) : "", retp: F(l.employer || 0) });
  rows.push({ total: "Total Cotisations", rets: F((t.cnpsSalarie || 0) + (t.totalImpots || 0)), retp: F((t.cnpsPatronal || 0) + (t.cfcPatronal || 0)), rules: [["gain", "txp"], ["retp", "end"]] });
  if (_nonSoumisC.length || _retenuesC.length) {
    rows.push({ code: "", label: "ÉLÉMENTS NON SOUMIS" });
    for (const l of _nonSoumisC) rows.push({ code: l.code, label: dlbl(l), gain: F(l.gain) });
    for (const l of _retenuesC) rows.push({ code: l.code, label: dlbl(l), rets: F(l.retenue) });
    const nsNet = _nonSoumisC.reduce((a, l) => a + (l.gain || 0), 0) - _retenuesC.reduce((a, l) => a + (l.retenue || 0), 0);
    rows.push(nsNet < 0 ? { total: "Total éléments non soumis", rets: F(nsNet), rules: [["rets", "txp"]] } : { total: "Total éléments non soumis", gain: F(nsNet), rules: [["gain", "rets"]] });
  }

  /* ---- colonnes du tableau ---- */
  const X = { n: 25, des: 54, nb: 239, base: 279, txs: 333, gain: 368, rets: 421, txp: 475, retp: 510, end: 564 };
  const TY = 253, HH = 24, BODY_TOP = TY + HH, TB = 662, ROW = 15, TOT = 22;

  function drawHead() {
    // cadre société : raison sociale en haut, N° contribuable / employeur en bas
    BX(25, 38, 270, 78);
    const coName = String(CO.name || tenant.name || "SOCIÉTÉ"); let coS = 10;
    doc.font(PF.bold); while (coS > 7 && doc.fontSize(coS).widthOfString(coName) * 0.832 > 260) coS -= 0.5;
    T(30, 45, coName, { b: 1, s: coS, hs: 83.2, w: 260 });
    T(30, 105, "N° Contribuable", { b: 1 }); T(91, 106, CO.niu || tenant.niu || "", { w: 66 });
    T(159, 105, "N° Employeur", { b: 1 }); T(214, 106, CO.employerNo || tenant.cnpsEmployer || "", { w: 78 });
    // titre et période
    T(303, 40, "BULLETIN  DE  PAIE", { b: 1, s: 24, hs: 82.4, w: 262, a: "center" });
    T(339, 80, "Période du", { b: 1 }); T(387, 80, dS, { b: 1 }); T(432, 80, "au", { b: 1 }); T(446, 80, dE, { b: 1 });
    T(339, 93, "Paiement le", { b: 1 }); T(387, 93, dE); T(432, 93, "par", { b: 1 }); T(446, 93, payMode);
    T(303, 108, "Banque", { b: 1 }); T(341, 110, bankName, { w: 62 });
    T(404, 108, "N° Compte", { b: 1 }); T(447, 110, bankAcct, { w: 117 });
    // cadre salarié
    BX(301, 124, 262, 124);
    T(320, 132, "Matricule", { b: 1, s: 10, hs: 83.2 }); T(363, 132, s.matricule || "", { s: 10, hs: 82 });
    T(320, 154, emp.civility || "", { s: 10, hs: 82 }); T(341, 154, `${String(emp.lastName||"").toUpperCase()} ${emp.firstName||""}`.trim(), { s: 10, hs: 82, w: 215 });
    // renseignements salarié (deux groupes, trois colonnes comme Sage)
    T(25, 135, "Conv. coll.", { b: 1 }); T(70, 135, convName, { w: 225 });
    T(25, 153, "N° CNPS", { b: 1 }); T(70, 153, cnpsFull(emp), { w: 105 });
    T(25, 165, "Date Embauche", { b: 1 }); T(87, 166, fdate(emp.hireDate));
    T(25, 179, "Ancienneté", { b: 1 }); T(70, 179, yrs, { w: 105 });
    T(183, 176, "N° DIPE", { b: 1 }); T(224, 176, emp.dipe || CO.dipe || tenant.dipe || "", { w: 72 });
    T(25, 203, "Emploi", { b: 1 }); T(70, 203, emp.position || C.position || emp.jobTitle || "", { w: 108 });
    T(25, 216, "Qualification", { b: 1 }); T(70, 216, emp.qualification || "", { w: 108 });
    T(25, 229, "Département", { b: 1 }); T(70, 229, emp.department || "", { w: 108 });
    T(25, 242, "Catégorie", { b: 1 }); T(70, 242, C.category || "", { w: 108 });
    T(181, 203, "Sit Fam", { b: 1 }); T(224, 205, MS[emp.maritalStatus] || emp.maritalStatus || "", { w: 72 });
    T(181, 216, "Nbre Enfants", { b: 1 }); T(233, 218, emp.children != null ? emp.children : "", { w: 60 });
    if (HRS) { T(181, 242, "Heures/Mois", { b: 1 }); T(232, 242, F2(META.standardHours || 0)); } else { T(181, 242, "Jour/Mois", { b: 1 }); T(232, 242, "30,00"); }
    // en-tête du tableau (fond gris, groupes Part salariale / Part patronale)
    GREY(X.n, TY, X.end - X.n, HH);
    [X.des, X.nb, X.base, X.txs, X.txp].forEach(x => VL(x, TY, TB));
    [X.gain, X.rets, X.retp].forEach(x => VL(x, TY + 14, TB));
    HL(X.txs, X.end, TY + 14);
    BX(X.n, TY, X.end - X.n, TB - TY); HL(X.n, X.end, BODY_TOP);
    T(X.n, TY + 9, "N°", { b: 1, w: X.des - X.n, a: "center" });
    T(X.des, TY + 9, "Désignation", { b: 1, w: X.nb - X.des, a: "center" });
    T(X.nb, TY + 9, "Nombre", { b: 1, w: X.base - X.nb, a: "center" });
    T(X.base, TY + 9, "Base", { b: 1, w: X.txs - X.base, a: "center" });
    T(X.txs, TY + 3, "Part salariale", { b: 1, w: X.txp - X.txs, a: "center" });
    T(X.txp, TY + 3, "Part patronale", { b: 1, w: X.end - X.txp, a: "center" });
    T(X.txs, TY + 14.5, "Taux", { b: 1, w: X.gain - X.txs, a: "center" });
    T(X.gain, TY + 14.5, "Gain", { b: 1, w: X.rets - X.gain, a: "center" });
    T(X.rets, TY + 14.5, "Retenue", { b: 1, w: X.txp - X.rets, a: "center" });
    T(X.txp, TY + 14.5, "Taux", { b: 1, w: X.retp - X.txp, a: "center" });
    T(X.retp, TY + 14.5, "Retenue", { b: 1, w: X.end - X.retp, a: "center" });
  }

  function drawBottom(withValues) {
    // bande Cumuls (en-tête gris, lignes Période / Année)
    const cx = [25, 54, 108, 162, 216, 270, 324, 378, 432, 486], by = 680;
    GREY(25, by, 461, 21); BX(25, by, 461, 47);
    cx.slice(1, -1).forEach(x => VL(x, by, by + 47));
    const heads = [["Cumuls"], ["Salaire brut"], ["Charges", "salariales"], ["Charges", "patronales"], ["Avantages en", "nature"], ["Salaire taxable"], [HRS ? "Heures travaillées" : "Jours travaillées"], ["Heures", "supplémentaires"], [""]];
    heads.forEach((h, i) => { const w = cx[i + 1] - cx[i]; if (h.length === 1) T(cx[i], by + 7, h[0], { b: 1, w, a: "center" });
      else { T(cx[i], by + 2, h[0], { b: 1, w, a: "center" }); T(cx[i], by + 11, h[1], { b: 1, w, a: "center" }); } });
    T(25, by + 26, "Période", { b: 1, w: 29, a: "center" }); T(25, by + 37, "Année", { b: 1, w: 29, a: "center" });
    if (withValues) {
      const fmt = (v, i) => i === 5 ? DAYS(v) : i === 6 ? DAYS(v) : F(v);
      periodFigs.forEach((v, i) => T(cx[i + 1], by + 26, fmt(v, i), { w: cx[i + 2] - cx[i + 1] - 3, a: "right" }));
      yearFigs.forEach((v, i) => T(cx[i + 1], by + 37, fmt(v, i), { w: cx[i + 2] - cx[i + 1] - 3, a: "right" }));
    }
    // NET A PAYER
    GREY(493, by, 71, 21); T(493, by + 6, "NET A PAYER", { b: 1, s: 10, hs: 83.2, w: 71, a: "center" });
    doc.save(); doc.lineWidth(1.6).rect(494, by + 22, 69, 24).stroke(); doc.restore();
    if (withValues) T(493, by + 29, F(t.netAPayer), { b: 1, s: 10, hs: 83.2, w: 71, a: "center" });
    // Compteurs congés
    const ly = 747;
    BX(25, ly, 151, 39); HL(25, 176, ly + 18); [83, 111, 143].forEach(x => VL(x, ly, ly + 39));
    T(25, ly + 6, "Compteurs", { b: 1, w: 58, a: "center" }); T(83, ly + 6, "Pris", { b: 1, w: 28, a: "center" });
    T(111, ly + 6, "Restant", { b: 1, w: 32, a: "center" }); T(145, ly + 6, "*", { s: 6 });
    T(30, ly + 25, "Congés", { b: 1 });
    T(83, ly + 25, DAYS(_lv.taken || 0), { w: 25, a: "right" }); T(111, ly + 25, DAYS(_lv.remaining || 0), { w: 29, a: "right" });
    // Période précédente / Période en cours
    BX(180, 732, 82, 15); BX(262, 732, 81, 15);
    T(180, 736, "Période Précédente", { b: 1, w: 82, a: "center" }); T(262, 736, "Période En cours", { b: 1, w: 81, a: "center" });
    BX(179, ly, 164, 38); HL(179, 343, ly + 18); [213, 261, 294].forEach(x => VL(x, ly, ly + 38));
    T(179, ly + 6, "Acquis", { b: 1, w: 34, a: "center" }); T(213, ly + 6, "C. Brut congés", { b: 1, w: 48, a: "center" });
    T(261, ly + 6, "Acquis", { b: 1, w: 33, a: "center" }); T(294, ly + 6, "C. Brut congés", { b: 1, w: 49, a: "center" });
    T(179, ly + 25, "0", { w: 31, a: "right" }); T(213, ly + 25, F(prevYearBrut), { w: 45, a: "right" });
    T(261, ly + 25, DAYS(_lv.accrued || 0), { w: 30, a: "right" }); T(294, ly + 25, F(yearFigs[0]), { w: 46, a: "right" });
    // Dates de congés
    T(356, 734, "Dates de congés", { b: 1 });
    [747, 759, 771].forEach(yv => { T(356, yv, "Du", { b: 1 }); T(410, yv, "Au", { b: 1 }); });
    // Signature
    BX(467, 733, 98, 49); T(469, 735, "Signature", { b: 1, u: 1, w: 38 });
    // QR d'authenticité (petit, à côté des dates de congés)
    try {
      const QR = require("qrcode"); const base = process.env.PUBLIC_URL || "";
      const m = QR.create(`${base}/verify/${s.id}?h=${payslipSig(s)}`, { errorCorrectionLevel: "M" }).modules;
      const nn = m.size, bits = m.data, qsz = 34, qx = 428, qy = 746, csz = qsz / nn;
      doc.fillColor("#000");
      for (let rr = 0; rr < nn; rr++) for (let cc = 0; cc < nn; cc++) if (bits[rr * nn + cc]) doc.rect(qx + cc * csz, qy + rr * csz, csz + 0.4, csz + 0.4).fill();
      T(qx - 4, qy + qsz + 1, "Scannez pour vérifier", { s: 4.5, w: 42, a: "center" });
    } catch (e) {}
    // pied de page
    T(25, 807, "Pour vous aider à faire valoir vos droits, conservez ce bulletin de paie sans limitation de durée. Tout paiement indu doit être immédiatement signalé et retourné en caisse.", { s: 7, hs: 82, w: 495 });
  }

  /* ---- dessin, avec suite sur une nouvelle page si les lignes ne tiennent pas (comme Sage) ---- */
  drawHead();
  let y = BODY_TOP + 4;
  const cellv = (k1, k2, v) => { if (v !== undefined && v !== "") T(X[k1] + 1, y, v, { w: X[k2] - X[k1] - 3, a: "right" }); };
  for (const row of rows) {
    const h = row.total ? TOT : ROW;
    if (y + h > TB - 4) { drawBottom(false); doc.addPage(); doc.lineWidth(0.6).strokeColor("#000").fillColor("#000"); drawHead(); y = BODY_TOP + 4; }
    if (row.total) {
      (row.rules || []).forEach(([a, b]) => HL(X[a], X[b], y + 3));
      y += 8; T(X.des, y, row.total, { w: X.nb - X.des, a: "center" });
    } else {
      T(X.n, y, row.code, { w: X.des - X.n - 3, a: "right" });
      T(X.des + 3, y, row.label, { w: X.nb - X.des - 5 });
      cellv("nb", "base", row.nb); cellv("base", "txs", row.base); cellv("txs", "gain", row.txs);
    }
    cellv("gain", "rets", row.gain); cellv("rets", "txp", row.rets); cellv("txp", "retp", row.txp); cellv("retp", "end", row.retp);
    y += row.total ? TOT - 8 : ROW;
  }
  drawBottom(true);
}
function drawPayslipModern(doc, s, emp, tenant) {
  const _clbl = rubCatalogLabel(s.tenantId);
  const t = s.result.totals, r = s.result;
  const F = (n) => String(Math.abs(Math.round(n || 0))).replace(/\B(?=(\d{3})+(?!\d))/g, " "); // bulletin : jamais de signe, la colonne Gains/Retenues donne le sens
  const F2 = (n) => { const v = Math.round((n || 0) * 100) / 100; const [i, d] = v.toFixed(2).split("."); return i.replace(/\B(?=(\d{3})+(?!\d))/g, " ") + "," + d; };
  const NB = (n) => { if (n == null || n === "") return ""; const v = Number(n); if (isNaN(v)) return String(n); return (Math.round(v * 1000) / 1000).toString().replace(".", ","); };
  const C = emp.contract || {};
  const CO = require("./settings").settings(s).branding.company || {};
  const MS = { Single: "Célibataire", Married: "Marié(e)", Divorced: "Divorcé(e)", Widowed: "Veuf(ve)" };
  const fdate = (d) => { if (!d) return ""; const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d)); return m ? `${m[3]}/${m[2]}/${m[1].slice(2)}` : d; };
  const shortConv = (n) => { if (!n) return ""; const stop = new Set(["convention","conventions","collective","collectives","nationale","interprofessionnelle","de","du","des","la","le","les","l","d"]); const w = String(n).replace(/[''’]/g, " ").split(/\s+/).filter(Boolean); while (w.length && stop.has(w[0].toLowerCase())) w.shift(); const o = w.join(" ") || String(n); return o.charAt(0).toUpperCase() + o.slice(1); };
  const yrs = emp.hireDate ? seniorityLabel(emp, s.period) : "";
  const _pf = (db.portfolios || []).find(p => p.id === emp.portfolioId);
  const _conv = _pf ? (db.conventions || []).find(c => c.id === _pf.conventionId) : null;
  const convName = C.convention || emp.convention || (_conv && _conv.name) || "";
  const [yy, mm] = s.period.split("-"); const last = new Date(Number(yy), Number(mm), 0).getDate();
  const dS = `01/${mm}/${yy.slice(2)}`, dE = `${String(last).padStart(2, "0")}/${mm}/${yy.slice(2)}`;
  const cum = (db.payCumuls || []).find(c => (c.tenantId || "t1") === (s.tenantId || "t1") && c.employeeId === s.employeeId && c.year === s.period.slice(0, 4));
  const workedDays = (r.meta && r.meta.workedDays != null) ? r.meta.workedDays : 30;

  const NAVY = "#1b2a4a", MUT = "#000000", LINE = "#e5e7eb", CARD = "#f6f8fb", STRIPE = "#f2f5f9", TXT = "#000000";
  const L = 30, RgT = 565, W = RgT - L;
  const txt = (x, y, str, o) => { o = o || {}; doc.font(o.b ? "Helvetica-Bold" : "Helvetica").fontSize(o.s || 7.5).fillColor(o.c || TXT)
    .text(str == null ? "" : String(str), x, y, { width: o.w, align: o.a || "left", lineBreak: false }); };
  const card = (x, y, w, h, fill) => { doc.save(); doc.roundedRect(x, y, w, h, 4).fillAndStroke(fill || "#ffffff", LINE); doc.restore(); };

  let y = 28;
  /* HEADER */
  // raison sociale : réduite jusqu'à 9 pt pour tenir sur une ligne, sinon sur deux lignes ; la carte s'agrandit d'autant
  const _coN = fitCompanyName(doc, CO.name || tenant.name || "SOCIÉTÉ", 12, 9, 275);
  const _adY = 9 + _coN.h + 3, cardH = Math.max(52, _adY + 11 + 13);
  card(L, y, W, cardH, CARD);
  doc.font("Helvetica-Bold").fontSize(_coN.size).fillColor(TXT).text(_coN.text, L + 12, y + 9, { width: 275 });
  txt(L + 12, y + _adY, [CO.address, CO.city].filter(Boolean).join(" - "), { s: 6.5, c: MUT, w: 250 });
  txt(L + 12, y + _adY + 11, `N° Contribuable ${CO.niu || tenant.niu || "-"}   -   N° Employeur ${CO.employerNo || tenant.cnpsEmployer || "-"}`, { s: 6.5, c: MUT, w: 260 });
  txt(RgT - 240, y + 7, "BULLETIN DE PAIE", { b: 1, s: 12, c: TXT, w: 228, a: "right" });
  txt(RgT - 240, y + 24, `Période du ${dS} au ${dE}`, { s: 7, c: MUT, w: 228, a: "right" });
  txt(RgT - 240, y + 34, `Payé le ${dE} par ${C.paymentMethod || "Virement"}`, { s: 7, c: MUT, w: 228, a: "right" });
  txt(RgT - 240, y + 44, `Banque ${String(emp.bankName || C.bankName || "-").slice(0,18)}  Cpte ${emp.bankAccount || C.bankIban || "-"}`, { s: 6.5, c: MUT, w: 228, a: "right" });
  y += cardH + 8;

  /* EMPLOYÉ card - full detail grid */
  const empH = 92;
  card(L, y, W, empH, CARD);
  txt(L + 12, y + 8, `${emp.civility || ""} ${String(emp.lastName||"").toUpperCase()} ${emp.firstName||""}`.trim(), { b: 1, s: 11, c: TXT, w: 300 });
  txt(RgT - 160, y + 9, `Matricule ${s.matricule || "-"}`, { b: 1, s: 8, c: TXT, w: 148, a: "right" });
  doc.save(); doc.moveTo(L + 12, y + 26).lineTo(RgT - 12, y + 26).strokeColor(LINE).stroke(); doc.restore();
  const colL = L + 12, colM = L + 190, colR = L + 372;
  const pairs = [
    ["Conv. coll.", convName || ""], ["Emploi", C.position || emp.position || ""], ["Catégorie", C.category || ""],
    ["N° CNPS", cnpsFull(emp)], ["Sit. Fam.", MS[emp.maritalStatus] || emp.maritalStatus || ""], ["Nbre Enfants", emp.children != null ? String(emp.children) : ""],
    ["Date Embauche", fdate(emp.hireDate)], ["Ancienneté", yrs], ["Qualification", emp.qualification || ""],
    ["N° DIPE", emp.dipe || CO.dipe || tenant.dipe || ""], ["Département", emp.department || ""], (r.meta && r.meta.payUnit === "hours") ? ["Heures / Mois", F2(r.meta.standardHours || 0)] : ["Jour / Mois", F2(workedDays)],
  ];
  const cx = [colL, colM, colR]; let gy = y + 32;
  // Valeur ajustée pour tenir sur UNE seule ligne (rétrécit la police au besoin, ex. nom complet de convention).
  const fitTxt = (x, yy, str, w) => { let vs = 7.5; const v = String(str == null ? "" : str);
    doc.font("Helvetica").fontSize(vs); while (vs > 5 && doc.widthOfString(v) > w - 2) { vs -= 0.5; doc.fontSize(vs); }
    txt(x, yy, v, { s: vs, c: TXT, w }); };
  pairs.forEach((p, i) => { const c = cx[i % 3]; if (i % 3 === 0 && i) gy += 15;
    txt(c, gy, p[0], { b: 1, s: 6.5, c: MUT, w: 60 }); fitTxt(c + 58, gy, p[1], 116); });
  y += empH + 8;

  /* generic table */
  const drawTable = (title, cols, headers, rows, totalRow) => {
    const rowH = 13.5, headH = 15;
    txt(L + 2, y, title, { b: 1, s: 8.5, c: TXT }); y += 13;
    const top = y, bh = headH + rows.length * rowH + (totalRow ? rowH : 0);
    doc.save(); doc.roundedRect(L, y, W, headH, 3).fill(NAVY); doc.restore();
    headers.forEach((h, i) => txt(cols[i].x + (cols[i].a === "right" ? 0 : 6), y + 4, h, { b: 1, s: 6.5, c: "#ffffff", w: cols[i].w - 6, a: cols[i].a }));
    y += headH;
    rows.forEach((rw, ri) => { if (ri % 2) { doc.save(); doc.rect(L, y, W, rowH).fill(STRIPE); doc.restore(); }
      rw.forEach((v, i) => txt(cols[i].x + (cols[i].a === "right" ? 0 : 6), y + 3, v, { s: 7.5, w: cols[i].w - 6, a: cols[i].a, c: TXT })); y += rowH; });
    if (totalRow) { doc.save(); doc.rect(L, y, W, rowH).fill("#e9eef5"); doc.restore();
      totalRow.forEach((v, i) => { if (v != null && v !== "") txt(cols[i].x + (cols[i].a === "right" ? 0 : 6), y + 3, v, { b: 1, s: 8, w: cols[i].w - 6, a: cols[i].a, c: TXT }); }); y += rowH; }
    doc.save(); doc.roundedRect(L, top, W, bh, 3).stroke(LINE); doc.restore(); y += 8;
  };

  /* Rémunération : N° | Désignation | Nombre | Base | Part salariale | Part patronale */
  const gcols = [{x:L,w:24,a:"left"},{x:L+24,w:150,a:"left"},{x:L+174,w:52,a:"right"},{x:L+226,w:74,a:"right"},{x:L+300,w:52,a:"right"},{x:L+352,w:95,a:"right"},{x:L+447,w:W-447,a:"right"}];
  // Classement : éléments soumis (imposables ou cotisables) vs non soumis. Le transport (assiette
  // spécifique) reste dans la rémunération. Les non soumis sont présentés sous le total des cotisations.
  const _isTransport = (l) => l._transportTaxable !== undefined || lineKey(l) === "3513";
  // Placement (Rémunération vs Éléments non soumis) : suit la FAMILLE de la rubrique, pas les
  // cases CNPS/IRPP. Une rubrique de famille BRUT reste dans la rémunération même si elle n'est
  // ni cotisable ni imposable ; seule la famille NON_SOUMISE va dans les éléments non soumis.
  const _famByCodeM = {}; for (const rr of (db.payRubriques || [])) if ((rr.tenantId || "t1") === (s.tenantId || "t1")) _famByCodeM[String(rr.code)] = rr.family;
  const _isNonSoumisM = (l) => { const f = _famByCodeM[String(l.code)]; if (f === "NON_SOUMISE") return true; if (f === "BRUT" || f === "COTISATION") return false; return !(l.impo || l.cnps) && !_isTransport(l); };
  const _allGains = r.lines.filter(l => (l.kind === "GAIN" || l.kind === "AVANTAGE") && l.gain);
  const _soumis = _allGains.filter(l => !_isNonSoumisM(l));
  const _nonSoumis = _allGains.filter(l => _isNonSoumisM(l));
  const _retenues = r.lines.filter(l => l.kind === "RETENUE" && l.retenue);
  const _brutSoumis = _soumis.reduce((a, l) => a + (l.gain || 0), 0);
  const gtaux = (l) => (l.rate && Number(l.rate) !== 1) ? (Number(l.rate) * 100).toFixed(2) : "";
  drawTable("Rémunération", gcols, ["N°","Désignation","Nombre","Base","Taux","Part salariale","Part patronale"],
    _soumis.map(l => [l.code||"", _clbl(l.code, l.label), l.nombre?NB(l.nombre):"", l.base?F2(l.base):"", gtaux(l), F(l.gain), ""]),
    ["","TOTAL BRUT","","","",F(_brutSoumis),""]);

  /* Cotisations & retenues - en-tête groupé (Part salariale / Part patronale), façon Sage */
  {
    const cot = r.lines.filter(l => l.kind === "COTIS" || l.kind === "IMPOT");
    const rate = (v) => ((Number(v)||0)*100).toFixed(2);   // taux : 0 -> "0.00"
    const amt = (v) => (Number(v)||0) ? F(v) : "0";        // montant : 0 -> "0"
    // Colonnes [x, w] : N°, Cotisation, Base, [Taux|Montant]sal, [Taux|Montant]pat (les deux groupes serrés)
    const cN=[L,32], cC=[L+32,130], cB=[L+162,76], cTS=[L+246,40], cMS=[L+286,80], cTP=[L+408,40], cMP=[L+448,W-448];
    txt(L + 2, y, "Cotisations & retenues", { b:1, s:8.5, c:TXT }); y += 13;
    const rowH=13.5, h1=13, h2=13, top=y, bh = h1+h2 + cot.length*rowH + rowH;
    // Fond d'en-tête (2 lignes)
    doc.save(); doc.roundedRect(L, y, W, h1+h2, 3).fill(NAVY); doc.restore();
    const midY = y + (h1+h2)/2 - 4;
    txt(cN[0]+6, midY, "N°", {b:1,s:6.5,c:"#ffffff",w:cN[1]-6,a:"left"});
    txt(cC[0]+6, midY, "Cotisation", {b:1,s:6.5,c:"#ffffff",w:cC[1]-6,a:"left"});
    txt(cB[0], midY, "Base", {b:1,s:6.5,c:"#ffffff",w:cB[1]-6,a:"right"});
    txt(cTS[0], y+2, "Part salariale", {b:1,s:6.5,c:"#ffffff",w:(cMS[0]+cMS[1])-cTS[0],a:"center"});
    txt(cTP[0], y+2, "Part patronale", {b:1,s:6.5,c:"#ffffff",w:(cMP[0]+cMP[1])-cTP[0],a:"center"});
    const r2 = y + h1 + 2;
    txt(cTS[0], r2, "Taux", {b:1,s:6.5,c:"#ffffff",w:cTS[1]-6,a:"right"});
    txt(cMS[0], r2, "Montant", {b:1,s:6.5,c:"#ffffff",w:cMS[1]-6,a:"right"});
    txt(cTP[0], r2, "Taux", {b:1,s:6.5,c:"#ffffff",w:cTP[1]-6,a:"right"});
    txt(cMP[0], r2, "Montant", {b:1,s:6.5,c:"#ffffff",w:cMP[1]-6,a:"right"});
    y += h1 + h2;
    cot.forEach((l, ri) => {
      if (ri % 2) { doc.save(); doc.rect(L, y, W, rowH).fill(STRIPE); doc.restore(); }
      txt(cN[0]+6, y+3, l.code||"", {s:7.5,w:cN[1]-6,a:"left"});
      txt(cC[0]+6, y+3, _clbl(l.code, l.label), {s:7.5,w:cC[1]-6,a:"left"});
      const _hasBase = l.base != null && l.base !== "";
      txt(cB[0], y+3, _hasBase?F2(l.base):"", {s:7.5,w:cB[1]-6,a:"right"});
      txt(cTS[0], y+3, _hasBase?rate(l.rate):"", {s:7.5,w:cTS[1]-6,a:"right"});
      txt(cMS[0], y+3, amt(l.retenue), {s:7.5,w:cMS[1]-6,a:"right"});
      txt(cTP[0], y+3, _hasBase?rate(l.employerRate):"", {s:7.5,w:cTP[1]-6,a:"right"});
      txt(cMP[0], y+3, amt(l.employer), {s:7.5,w:cMP[1]-6,a:"right"});
      y += rowH;
    });
    doc.save(); doc.rect(L, y, W, rowH).fill("#e9eef5"); doc.restore();
    txt(cC[0]+6, y+3, "TOTAL COTISATIONS", {b:1,s:8,w:210,a:"left"});
    txt(cMS[0], y+3, F((t.cnpsSalarie||0)+(t.totalImpots||0)), {b:1,s:8,w:cMS[1]-6,a:"right"});
    txt(cMP[0], y+3, F((t.cnpsPatronal||0)+(t.cfcPatronal||0)), {b:1,s:8,w:cMP[1]-6,a:"right"});
    y += rowH;
    doc.save(); doc.roundedRect(L, top, W, bh, 3).stroke(LINE); doc.restore(); y += 8;
  }

  /* Éléments non soumis à cotisation : indemnités/primes non imposables (ajoutées au net)
     et retenues (acomptes, prêts, retenues diverses — soustraites du net). */
  if (_nonSoumis.length || _retenues.length) {
    if (y > 636) { doc.addPage(); y = 28; }
    const nscols = [{x:L,w:28,a:"left"},{x:L+28,w:W-28-110,a:"left"},{x:L+W-110,w:110,a:"right"}];
    const nsRows = [
      ..._nonSoumis.map(l => [l.code||"", _clbl(l.code, l.label), F(l.gain)]),
      ..._retenues.map(l => [l.code||"", _clbl(l.code, l.label), F(l.retenue)]),
    ];
    const nsNet = _nonSoumis.reduce((a,l)=>a+(l.gain||0),0) - _retenues.reduce((a,l)=>a+(l.retenue||0),0);
    drawTable("Éléments non soumis (ajoutés / retenus sur le net)", nscols,
      ["N°","Désignation","Montant"], nsRows,
      ["","TOTAL ÉLÉMENTS NON SOUMIS", F(nsNet)]);
  }

  if (y > 648) { doc.addPage(); y = 28; }

  /* CUMUL DE LA PÉRIODE - dedicated, 2 columns */
  const heuresSupp = r.lines.filter(l => l.hours).reduce((a, l) => a + Number(l.hours || 0), 0);
  const sumRows = [
    ["Salaire brut", F(_brutSoumis)], ["Charges salariales", F((t.cnpsSalarie||0)+(t.totalImpots||0))],
    ["Charges patronales", F((t.cnpsPatronal||0)+(t.cfcPatronal||0))], ["Avantages en nature", F(t.avantagesNature||0)],
    ["Salaire taxable", F(t.netImposable||0)], (r.meta && r.meta.payUnit === "hours") ? ["Heures travaillées", F2(r.meta.workedHours || 0)] : ["Jours travaillés", F2(workedDays)],
    ["Heures supplémentaires", NB(heuresSupp)||"0"], ["Cumul brut annuel", F(cum ? cum.brut : _brutSoumis)],
  ];
  const rowsPerCol = Math.ceil(sumRows.length / 2), sumH = 22 + rowsPerCol * 13 + 8;
  card(L, y, W, sumH, CARD);
  txt(L + 12, y + 8, "CUMUL DE LA PÉRIODE", { b: 1, s: 8.5, c: TXT });
  const colW = (W - 24) / 2;
  sumRows.forEach((rw, i) => { const col = Math.floor(i / rowsPerCol), row = i % rowsPerCol;
    const bx = L + 12 + col * colW, byy = y + 24 + row * 13;
    txt(bx, byy, rw[0], { s: 7.5, c: MUT, w: colW - 90 }); txt(bx + colW - 92, byy, rw[1] + " FCFA", { b: 1, s: 8, c: TXT, w: 80, a: "right" }); });
  y += sumH + 8;

  /* NET À PAYER - usual place, bottom */
  if (y > 700) { doc.addPage(); y = 28; }
  const nbw = 240, nbx = RgT - nbw;
  doc.save(); doc.roundedRect(nbx, y, nbw, 36, 4).fill(NAVY); doc.restore();
  txt(nbx + 12, y + 7, "NET À PAYER", { b: 1, s: 8, c: "#ffffff", w: nbw - 24 });
  txt(nbx + 12, y + 19, F(t.netAPayer) + " FCFA", { b: 1, s: 12, c: "#ffffff", w: nbw - 24, a: "right" });
  y += 44;

  /* CONGÉS + AUTHENTIFICATION */
  const half = (W - 10) / 2, bh2 = 52;
  card(L, y, half, bh2); card(L + half + 10, y, half, bh2);
  txt(L + 10, y + 8, "CONGÉS", { b: 1, s: 6.5, c: MUT });
  txt(L + 10, y + 22, `Pris ${(r.meta && r.meta.leaveTaken) || 0}    -    Restant ${(r.meta && r.meta.leaveBalance) || 0}`, { s: 7.5, c: TXT, w: half - 20 });
  txt(L + 10, y + 35, `Acquis ${(r.meta && r.meta.leaveAccrued) || 2.5} j/mois`, { s: 7.5, c: TXT, w: half - 20 });
  txt(L + half + 20, y + 8, "AUTHENTIFICATION", { b: 1, s: 6.5, c: MUT });
  try {
    const QR = require("qrcode");
    const base = process.env.PUBLIC_URL || "";
    const url = `${base}/verify/${s.id}?h=${payslipSig(s)}`;
    const m = QR.create(url, { errorCorrectionLevel: "M" }).modules;
    const nn = m.size, bits = m.data, qsz = 34, qx = L + half + 20, qy = y + 16, csz = qsz / nn;
    doc.fillColor("#000");
    for (let rr = 0; rr < nn; rr++) for (let cc = 0; cc < nn; cc++) if (bits[rr * nn + cc]) doc.rect(qx + cc * csz, qy + rr * csz, csz + 0.4, csz + 0.4).fill();
  } catch (e) {}
  txt(L + half + 20 + 44, y + 22, "Signature", { s: 7.5, c: MUT });
  doc.save(); doc.moveTo(L + half + 20 + 44, y + 40).lineTo(L + W - 10, y + 40).dash(2, { space: 2 }).strokeColor(MUT).stroke(); doc.undash(); doc.restore();
  y += bh2 + 6;

  txt(L, Math.min(y, 812), "Conservez ce bulletin de paie sans limitation de durée.", { s: 6, c: MUT, w: 400 });
}
function payslipDoc(s, emp, tenant) { const doc = new PDFDocument({ margin: 18, size: "A4" }); drawPayslip(doc, s, emp, tenant); return doc; }
function payslipBuffer(s, emp, tenant) {
  return new Promise((resolve, reject) => {
    const doc = payslipDoc(s, emp, tenant);
    const chunks = [];
    doc.on("data", c => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    doc.end();
  });
}

router.get("/payslips/:id/pdf", allow("RP", "ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  const s = mine(db.payslips, req).find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: "Bulletin introuvable" });
  const emp = mine(db.employees, req).find(e => e.id === s.employeeId) || {};
  const tenant = (db.tenants || []).find(t => t.id === (s.tenantId || "t1")) || { name: "SGRHP" };
  audit(req.user, req.query.print === "1" ? "PRINTED" : "DOWNLOADED", "Payslip", s.id, { employeeId: s.employeeId, period: s.period });

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="Bulletin_${(s.employeeName||"").replace(/[^\w]/g,"_")}_${s.period}.pdf"`);
  const doc = payslipDoc(s, emp, tenant);
  doc.pipe(res); doc.end();
});

/* Tous les bulletins d'une paie (option: un portefeuille) en un seul PDF */
router.get("/runs/:id/payslips.pdf", allow("RP", "ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  const pfId = req.query.portfolioId || null;
  const empById = {}; mine(db.employees, req).forEach(e => empById[e.id] = e);
  let slips = mine(db.payslips, req).filter(s => s.runId === run.id);
  if (pfId) slips = slips.filter(s => { const e = empById[s.employeeId]; return e && e.portfolioId === pfId; });
  slips.sort((a, b) => String(a.employeeName || "").localeCompare(String(b.employeeName || "")));
  if (!slips.length) return res.status(404).json({ error: "Aucun bulletin pour ce filtre" });
  const tenant = (db.tenants || []).find(t => t.id === (run.tenantId || "t1")) || { name: "SGRHP" };
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="Bulletins_${run.period}${pfId ? "_portefeuille" : ""}.pdf"`);
  const doc = new PDFDocument({ margin: 18, size: "A4" });
  doc.pipe(res);
  slips.forEach((s, i) => { if (i) doc.addPage(); try { drawPayslip(doc, s, empById[s.employeeId] || {}, tenant); } catch (e) {} });
  doc.end();
});

/* ===================== FICHE INDIVIDUELLE (annuelle) ===================== */
const FI_MOIS = ["Janvier", "Février", "Mars", "Avril", "Mai", "Juin", "Juillet", "Août", "Septembre", "Octobre", "Novembre", "Décembre"];
function ficheIndividuelle(eid, year, req) {
  const emp = mine(db.employees, req).find(e => e.id === eid); if (!emp) return null;
  const yr = String(year);
  const byMonth = {};
  mine(db.payslips, req).filter(s => s.employeeId === eid && String(s.period || "").slice(0, 4) === yr)
    .forEach(s => { byMonth[parseInt(String(s.period).slice(5, 7), 10)] = s; });
  const idx = {};
  for (let m = 1; m <= 12; m++) { const s = byMonth[m]; if (!s) continue;
    for (const l of (s.result.lines || [])) {
      const amt = l.kind === "GAIN" ? (l.gain || 0) : ((l.retenue || 0) || (l.employer || 0));
      if (!amt) continue;
      const r = idx[l.code] || (idx[l.code] = { code: l.code, label: l.label, kind: l.kind, monthly: new Array(12).fill(0) });
      r.monthly[m - 1] += amt;
    }
  }
  const rubriques = Object.values(idx).map(r => ({ ...r, total: r.monthly.reduce((a, b) => a + b, 0) }))
    .sort((a, b) => String(a.code).localeCompare(String(b.code)));
  const sumRow = (label, fn) => { const monthly = new Array(12).fill(0); for (let m = 1; m <= 12; m++) { const s = byMonth[m]; if (s) monthly[m - 1] = Math.round(fn(s.result.totals || {}, s.result.meta || {}) || 0); } return { label, monthly, total: monthly.reduce((a, b) => a + b, 0) }; };
  const summary = [
    sumRow("Total Brut", t => t.brutTotal), sumRow("Cotisations salariales", t => t.totalRetenues),
    sumRow("Cotisations patronales", t => t.chargesPatronales), sumRow("Net imposable", t => t.netImposable),
    sumRow("Net à payer", t => t.netAPayer), sumRow("Coût total employeur", t => t.coutTotalEmployeur),
    sumRow("Jours de présence", (t, meta) => meta.workedDays || 0),
  ];
  return { employee: { id: emp.id, name: `${String(emp.lastName||"").toUpperCase()} ${emp.firstName||""}`.trim(), matricule: emp.matricule || "", category: (emp.contract && emp.contract.category) || "" }, year: Number(year), months: FI_MOIS, rubriques, summary };
}
router.get("/employees/:eid/fiche", allow("RP", "ADM", "CD", "RJ", "GPF"), (req, res) => {
  const year = req.query.year || new Date().getFullYear();
  const fi = ficheIndividuelle(req.params.eid, year, req);
  if (!fi) return res.status(404).json({ error: "Employé introuvable" });
  res.json(fi);
});
router.get("/employees/:eid/fiche.xlsx", allow("RP", "ADM", "CD", "RJ", "GPF"), (req, res) => {
  let XLSX; try { XLSX = require("xlsx"); } catch (e) { return res.status(500).json({ error: "Module Excel indisponible" }); }
  const fi = ficheIndividuelle(req.params.eid, req.query.year || new Date().getFullYear(), req);
  if (!fi) return res.status(404).json({ error: "Employé introuvable" });
  const head = ["Rubrique", ...fi.months.map(m => m.slice(0, 4)), "Total"];
  const aoa = [[`Fiche individuelle - ${fi.employee.name} (${fi.employee.matricule})`], [`Année ${fi.year}`], [], head];
  fi.rubriques.forEach(r => aoa.push([`${r.code} ${r.label}`, ...r.monthly.map(x => Math.round(x)), Math.round(r.total)]));
  aoa.push([]);
  fi.summary.forEach(r => aoa.push([r.label, ...r.monthly.map(x => Math.round(x)), Math.round(r.total)]));
  const ws = XLSX.utils.aoa_to_sheet(aoa); ws["!cols"] = [{ wch: 34 }, ...fi.months.map(() => ({ wch: 10 })), { wch: 12 }];
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "Fiche individuelle");
  res.setHeader("Content-Disposition", `attachment; filename="FI_${(fi.employee.name || "").replace(/[^\w]/g, "_")}_${fi.year}.xlsx"`);
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.send(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
});
router.get("/employees/:eid/fiche.pdf", allow("RP", "ADM", "CD", "RJ", "GPF"), (req, res) => {
  const fi = ficheIndividuelle(req.params.eid, req.query.year || new Date().getFullYear(), req);
  if (!fi) return res.status(404).json({ error: "Employé introuvable" });
  const F = (n) => String(Math.round(n || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  const doc = new PDFDocument({ margin: 20, size: "A4", layout: "landscape" });
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="FI_${(fi.employee.name || "").replace(/[^\w]/g, "_")}_${fi.year}.pdf"`);
  doc.pipe(res);
  doc.fontSize(13).font("Helvetica-Bold").text(`Fiche individuelle - ${fi.employee.name}`, 20, 20);
  doc.fontSize(9).font("Helvetica").fillColor("#555").text(`Matricule ${fi.employee.matricule || "-"} - Catégorie ${fi.employee.category || "-"} - Année ${fi.year}`, 20, 38);
  doc.fillColor("#111");
  const X0 = 20, W = 802, cLabel = 150, cTot = 60, cM = (W - cLabel - cTot) / 12;
  let y = 58;
  const rowH = 13;
  const drawRow = (label, cells, bold, total) => {
    if (y > 545) { doc.addPage(); y = 20; }
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(7);
    doc.text(label, X0, y, { width: cLabel - 2, ellipsis: true });
    cells.forEach((c, i) => doc.text(F(c), X0 + cLabel + i * cM, y, { width: cM - 2, align: "right" }));
    doc.text(F(total), X0 + cLabel + 12 * cM, y, { width: cTot - 2, align: "right" });
    y += rowH;
  };
  drawRow("Rubrique", fi.months.map((m, i) => m.slice(0, 3)), true, "Total");
  doc.moveTo(X0, y - 2).lineTo(X0 + W, y - 2).strokeColor("#ccc").stroke();
  fi.rubriques.forEach(r => drawRow(`${r.code} ${r.label}`, r.monthly, false, r.total));
  y += 4; doc.moveTo(X0, y - 2).lineTo(X0 + W, y - 2).strokeColor("#999").stroke();
  fi.summary.forEach(r => drawRow(r.label, r.monthly, true, r.total));
  doc.end();
});

/* ===================== LIVRE DE PAIE ========================== */
router.get("/runs/:id/livre", allow("RP", "ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  if (!hasPayPerm(req, "payroll.livre")) return res.status(403).json({ error: "Livre de paie non autorise - demandez le droit a votre administrateur" });
  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  const slips = mine(db.payslips, req).filter(s => s.runId === run.id);
  res.json({ run, rows: slips.map(summary), totals: runTotals(run, req) });
});

/* ================= ÉTATS DES COTISATIONS ===================== */
router.get("/runs/:id/cotisations", allow("RP", "ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  if (!hasPayPerm(req, "payroll.cotisations")) return res.status(403).json({ error: "Etats des cotisations non autorise - demandez le droit a votre administrateur" });
  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  const slips = mine(db.payslips, req).filter(s => s.runId === run.id);
  const agg = {};
  for (const s of slips) for (const l of s.result.lines) {
    if (l.kind !== "COTIS" && l.kind !== "IMPOT") continue;
    const a = agg[l.code] || (agg[l.code] = { code: l.code, label: l.label, base: 0, salarie: 0, patronal: 0 });
    a.base += l.base || 0; a.salarie += l.retenue || 0; a.patronal += l.employer || 0;
  }
  res.json({ run, lignes: Object.values(agg), totals: runTotals(run, req) });
});

// Edit an individual payslip: override specific rubrique AMOUNTS by hand (formula/base
// stay locked). Re-totals without re-running the engine. Adjusts cumuls if the run is closed.
router.put("/payslips/:id/lines", allow("RP", "ADM", "GPF", "CD", "RJ", "UI"), (req, res) => {
  if (!require("../rbac").hasRole(req.user, "ADM")) {
    const _u = db.users.find(x => x.id === req.user.id);
    if (!(((_u && _u.permissions) || []).includes("payroll.edit")))
      return res.status(403).json({ error: "Correction de paie non autorisée - demandez le droit à l'administrateur" });
  }
  const s = mine(db.payslips, req).find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: "Bulletin introuvable" });
  const run = mine(db.payRuns, req).find(r => r.id === s.runId);
  const closed = run && run.status === "CLOSED";
  if (closed && !(req.body && req.body.force))
    return res.status(409).json({ error: "Paie clôturée",
      requiresConfirmation: true,
      warning: "Cette paie est clôturée. Corriger ce bulletin ajustera les cumuls de l'employé. Confirmez pour appliquer." });
  const before = { ...s.result.totals };
  if (Array.isArray(req.body.lines)) {
    // Full edit: add / remove / modify rubriques (formula not re-run; amounts as given)
    s.result.lines = req.body.lines
      .filter(l => l && l.code)
      .map(l => {
        const o = { code: String(l.code), label: String(l.label || l.code), kind: l.kind || "GAIN",
          base: Number(l.base) || 0, rate: Number(l.rate) || 0,
          gain: Math.round(Number(l.gain) || 0), retenue: Math.round(Number(l.retenue) || 0),
          employer: Math.round(Number(l.employer) || 0), employerRate: Number(l.employerRate) || 0,
          cnps: !!l.cnps, impo: !!l.impo, manual: true };
        // Préserver les quantités (nombre de jours/heures) : elles ne sont pas éditées à l'écran
        // mais doivent rester sur le bulletin après correction.
        if (l.nombre !== undefined && l.nombre !== null && l.nombre !== "") o.nombre = Number(l.nombre);
        if (l.hours !== undefined && l.hours !== null && l.hours !== "") o.hours = Number(l.hours);
        return o;
      });
  } else {
    const overrides = (req.body && req.body.overrides) || {};
    for (const l of s.result.lines) {
      const o = overrides[l.code]; if (!o) continue;
      if (o.gain !== undefined && l.kind === "GAIN") { l.gain = Math.round(Number(o.gain) || 0); l.manual = true; }
      if (o.retenue !== undefined) { l.retenue = Math.round(Number(o.retenue) || 0); l.manual = true; }
      if (o.employer !== undefined) { l.employer = Math.round(Number(o.employer) || 0); l.manual = true; }
    }
  }
  recomputePayslip(s, req);
  const t = s.result.totals;
  s.edited = true;
  if (closed) {
    const cum = db.payCumuls.find(c => (c.tenantId || "t1") === (s.tenantId || "t1") && c.employeeId === s.employeeId && c.year === s.period.slice(0, 4));
    if (cum) { cum.brut += t.brutTotal - before.brutTotal; cum.net += t.netAPayer - before.netAPayer;
      cum.irpp += (t.irpp || 0) - (before.irpp || 0); cum.cnps += (t.cnpsSalarie || 0) - (before.cnpsSalarie || 0); }
  }
  save();
  audit(req.user, "PAYSLIP_EDITED", "Payslip", s.id, { employeeId: s.employeeId, period: s.period, mode: Array.isArray(req.body.lines) ? "full" : "override", lineCount: s.result.lines.length, closed });
  res.json(s);
});

/* ---------------- Exports (CSV / Excel-openable) ---------------- */
router.get("/runs/:id/livre/export", allow("RP", "ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  if (!hasPayPerm(req, "payroll.livre")) return res.status(403).json({ error: "Non autorisé" });
  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  const rows = [["Matricule", "Nom", "Catégorie", "Brut", "CNPS sal.", "IRPP", "CAC", "CFC", "RAV", "TDL", "Autres retenues", "Total retenues", "Net à payer", "Charges patronales", "Coût employeur"]];
  for (const s2 of mine(db.payslips, req).filter(x => x.runId === run.id)) {
    const t = s2.result.totals;
    rows.push([s2.matricule, s2.employeeName, s2.department, t.brutTotal, t.cnpsSalarie, t.irpp, t.cac, t.cfcSalarie, t.rav, t.tdl, t.autresRetenues, t.totalRetenues, t.netAPayer, t.chargesPatronales, t.coutTotalEmployeur]);
  }
  const tt = runTotals(run, req);
  rows.push(["", "TOTAUX (" + tt.count + ")", "", tt.brut, "", "", "", "", "", "", "", "", tt.net, tt.charges, tt.cout]);
  audit(req.user, "EXPORTED", "PayRun", run.id, { doc: "livre", format: "csv" });
  sendCSV(res, `Livre_de_paie_${run.period}.csv`, rows);
});
router.get("/runs/:id/cotisations/export", allow("RP", "ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  if (!hasPayPerm(req, "payroll.cotisations")) return res.status(403).json({ error: "Non autorisé" });
  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  const agg = {};
  for (const s2 of mine(db.payslips, req).filter(x => x.runId === run.id))
    for (const l of s2.result.lines) {
      if (l.kind !== "COTIS" && l.kind !== "IMPOT") continue;
      const a = agg[l.code] || (agg[l.code] = { code: l.code, label: l.label, base: 0, sal: 0, pat: 0 });
      a.base += l.base || 0; a.sal += l.retenue || 0; a.pat += l.employer || 0;
    }
  const rows = [["Code", "Cotisation", "Base cumulée", "Part salariale", "Part patronale"]];
  for (const a of Object.values(agg)) rows.push([a.code, a.label, a.base, a.sal, a.pat]);
  audit(req.user, "EXPORTED", "PayRun", run.id, { doc: "cotisations", format: "csv" });
  sendCSV(res, `Etats_cotisations_${run.period}.csv`, rows);
});

/* ============ LIVRE DE PAIE & ÉTAT DES COTISATIONS - PDF / Excel ============ */
function _sexOf(e) { const c = (e && e.civility) || ""; return (c === "Mme" || c === "Mlle") ? "F" : "H"; }
function _slipsOfRun(run, req) {
  return mine(db.payslips, req).filter(x => x.runId === run.id)
    .sort((a, b) => String(a.matricule || "").localeCompare(String(b.matricule || "")));
}
function _tenantOf(run) { return (db.tenants || []).find(t => t.id === (run.tenantId || "t1")) || { name: "SGRHP" }; }
const _NF = (n) => String(Math.round(n || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");

function cotisData(run, req) {
  const slips = _slipsOfRun(run, req);
  const empById = {}; mine(db.employees, req).forEach(e => empById[e.id] = e);
  const order = [], agg = {};
  for (const s of slips) {
    const sex = _sexOf(empById[s.employeeId]);
    for (const l of s.result.lines) {
      if (l.kind !== "COTIS" && l.kind !== "IMPOT") continue;
      let a = agg[l.code];
      if (!a) { a = agg[l.code] = { code: l.code, label: l.label, rateSal: 0, ratePat: 0, base: 0, sal: 0, pat: 0, seen: {}, nH: 0, nF: 0 }; order.push(l.code); }
      if (l.rate) a.rateSal = l.rate;
      if (l.employerRate) a.ratePat = l.employerRate;
      a.base += l.base || 0; a.sal += l.retenue || 0; a.pat += l.employer || 0;
      if (((l.retenue || 0) > 0 || (l.employer || 0) > 0) && !a.seen[s.employeeId]) { a.seen[s.employeeId] = 1; if (sex === "F") a.nF++; else a.nH++; }
    }
  }
  return order.map(c => { const a = agg[c]; return {
    code: a.code, label: a.label, rateSal: a.rateSal, ratePat: a.ratePat, rateGlobal: a.rateSal + a.ratePat,
    base: Math.round(a.base), sal: Math.round(a.sal), pat: Math.round(a.pat), global: Math.round(a.sal + a.pat), nH: a.nH, nF: a.nF }; });
}

function livreData(run, req) {
  const slips = _slipsOfRun(run, req);
  const empById = {}; mine(db.employees, req).forEach(e => empById[e.id] = e);
  const cols = slips.map(s => { const e = empById[s.employeeId] || {}; return { matricule: s.matricule || "", civ: e.civility || "", name: s.employeeName || "", slip: s }; });
  const gainCodes = [], cotisCodes = [], gLbl = {}, cLbl = {};
  for (const s of slips) for (const l of s.result.lines) {
    if (l.kind === "GAIN" || l.kind === "AVANTAGE") { if (!(l.code in gLbl)) { gLbl[l.code] = l.label; gainCodes.push(l.code); } }
    else if ((l.kind === "COTIS" || l.kind === "IMPOT") && (l.retenue || 0) > 0) { if (!(l.code in cLbl)) { cLbl[l.code] = l.label; cotisCodes.push(l.code); } }
  }
  gainCodes.sort(); cotisCodes.sort();
  const gainOf = (slip, code) => { const l = slip.result.lines.find(x => x.code === code && (x.kind === "GAIN" || x.kind === "AVANTAGE")); return l ? Math.round(l.gain || 0) : 0; };
  const cotisOf = (slip, code) => { const l = slip.result.lines.find(x => x.code === code && (x.kind === "COTIS" || x.kind === "IMPOT")); return l ? Math.round(l.retenue || 0) : 0; };
  const brut = (slip) => Math.round(slip.result.totals.brutTotal || 0);
  const totCot = (slip) => Math.round((slip.result.totals.cnpsSalarie || 0) + (slip.result.totals.totalImpots || 0));
  return { cols, gainCodes, cotisCodes, gLbl, cLbl, gainOf, cotisOf, brut, totCot };
}

const _SUMMARY = [
  ["Présence", s => (s.result.meta && s.result.meta.workedDays) || 30],
  ["Brut", s => Math.round(s.result.totals.brutTotal || 0)],
  ["Cotisations salariales", s => Math.round((s.result.totals.cnpsSalarie || 0) + (s.result.totals.totalImpots || 0))],
  ["Cotisations patronales", s => Math.round(s.result.totals.chargesPatronales || 0)],
  ["Net à payer", s => Math.round(s.result.totals.netAPayer || 0)],
  ["Net imposable", s => Math.round(s.result.totals.netImposable || 0)],
  ["Avantages en nature", s => Math.round(s.result.totals.avantagesNature || 0)],
  ["Coût total", s => Math.round(s.result.totals.coutTotalEmployeur || 0)],
  ["ETP", () => 1],
];

/* ---- Livre de paie : Excel (matrice) ---- */
router.get("/runs/:id/livre/excel", allow("RP", "ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  if (!hasPayPerm(req, "payroll.livre")) return res.status(403).json({ error: "Non autorisé" });
  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  const XLSX = require("xlsx");
  const D = livreData(run, req), C = D.cols;
  const aoa = [];
  aoa.push(["Code", "Rubrique", ...C.map(c => c.matricule)]);
  aoa.push(["", "", ...C.map(c => `${c.civ} ${c.name}`.trim())]);
  for (const code of D.gainCodes) aoa.push([code, D.gLbl[code], ...C.map(c => D.gainOf(c.slip, code) || "")]);
  aoa.push(["", "TOTAL BRUT", ...C.map(c => D.brut(c.slip))]);
  for (const code of D.cotisCodes) aoa.push([code, D.cLbl[code], ...C.map(c => D.cotisOf(c.slip, code) || "")]);
  aoa.push(["", "TOTAL COTISATION", ...C.map(c => D.totCot(c.slip))]);
  aoa.push([]);
  for (const [lbl, fn] of _SUMMARY) aoa.push(["", lbl, ...C.map(c => fn(c.slip))]);
  aoa.push(["", "Nombre de salariés", C.length]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), "Livre de paie");
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  audit(req.user, "EXPORTED", "PayRun", run.id, { doc: "livre", format: "xlsx" });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="Livre_de_paie_${run.period}.xlsx"`);
  res.send(buf);
});

/* ---- Livre de paie : PDF (matrice, colonnes paginées) ---- */
router.get("/runs/:id/livre/pdf", allow("RP", "ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  if (!hasPayPerm(req, "payroll.livre")) return res.status(403).json({ error: "Non autorisé" });
  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  const D = livreData(run, req), tenant = _tenantOf(run);
  const doc = new PDFDocument({ margin: 18, size: "A4", layout: "landscape" });
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="Livre_de_paie_${run.period}.pdf"`);
  doc.pipe(res);
  const _now=new Date(), _d=_now.toLocaleDateString("fr-FR"), _t=_now.toLocaleTimeString("fr-FR");
  const _fmtD=(p)=>{const a=String(p||"").split("-");return a.length>=2?("01/"+a[1]+"/"+String(a[0]).slice(2)):p;};
  const _from=_fmtD(run.period), _to=(()=>{const a=String(run.period).split("-");const y=+a[0],m=+a[1];const dd=new Date(y,m,0).getDate();return String(dd).padStart(2,"0")+"/"+a[1]+"/"+String(y).slice(2);})();
  const x0=20, labelW=150, colW=78;
  const _app=(db.platform&&db.platform.appName)||"MBOKA Mon RH";
  const totFn=(fn)=>D.cols.reduce((a,c)=>a+fn(c.slip),0);
  const PER = 7, groups = [];
  for (let i = 0; i < D.cols.length; i += PER) groups.push(D.cols.slice(i, i + PER));
  if (!groups.length) groups.push([]);
  function band(page, nBody, hasTotal){
    let y=20; const bandW=doc.page.width-2*x0;
    doc.save(); doc.rect(x0,y,bandW,50).fill("#d7e6cf"); doc.restore();
    doc.lineWidth(0.8).strokeColor("#000").rect(x0,y,bandW,50).stroke();
    doc.fillColor("#000").font("Helvetica").fontSize(7.5);
    doc.text("Date du jour : "+_d, x0+6, y+6,{lineBreak:false});
    doc.text("Heure : "+_t, x0+6, y+18,{lineBreak:false});
    doc.text("Edition en : Francs", x0+6, y+34,{lineBreak:false});
    doc.font("Helvetica-Bold").fontSize(14).text("Livre de paie  /  P E R I O D E", x0+160, y+8,{width:bandW-320,align:"center",lineBreak:false});
    doc.font("Helvetica").fontSize(8).text("Période du "+_from+" au "+_to, x0+160, y+28,{width:bandW-320,align:"center",lineBreak:false});
    doc.fontSize(7.5).text("Page : "+page+"/"+groups.length, x0, y+6,{width:bandW-6,align:"right"});
    y+=50;
    doc.rect(x0,y,bandW,14).stroke(); doc.font("Helvetica").fontSize(8);
    doc.text("Société : "+(tenant.name||""), x0+6, y+3,{width:bandW-220,lineBreak:false,ellipsis:true});
    doc.text("© "+_app+"   V 1.0", x0, y+3,{width:bandW-6,align:"right",lineBreak:false});
    y+=14;
    doc.rect(x0,y,bandW,13).stroke();
    doc.font("Helvetica").fontSize(7.5).text("Ventilation par Salarié", x0+6, y+3,{lineBreak:false});
    y+=13;
    return y;
  }
  groups.forEach((grp, gi) => {
    if (gi > 0) doc.addPage();
    const isLast = gi === groups.length - 1;
    const nBody = grp.length;
    let y = band(gi+1, nBody, isLast);
    const headTop = y;
    const colX = (i) => x0 + labelW + i * colW;
    const totX = colX(nBody);
    const fullW = labelW + nBody*colW + (isLast?colW:0);
    const T = (x, yy, txt, o) => { o = o || {}; doc.font(o.b ? "Helvetica-Bold" : "Helvetica").fontSize(o.s || 7).fillColor(o.c || "#000").text(txt == null ? "" : String(txt), x, yy, { width: o.w, align: o.a, lineBreak: false }); };
    const HH = 30;
    doc.rect(x0, y, fullW, HH).fillAndStroke("#e6efe9", "#000");
    doc.fillColor("#000").font("Helvetica-Bold").fontSize(8).text("Rubriques", x0 + 3, y + 3, { lineBreak: false });
    grp.forEach((c, i) => {
      doc.font("Helvetica-Bold").fontSize(6.5).fillColor("#000").text(String(c.matricule || ""), colX(i) + 2, y + 2.5, { width: colW - 4, lineBreak: false, ellipsis: true });
      doc.font("Helvetica").fontSize(5.6).text(`${c.civ || ""} ${c.name || ""}`.trim(), colX(i) + 2, y + 10.5, { width: colW - 4, height: 17, lineBreak: true, ellipsis: true });
    });
    if (isLast) doc.font("Helvetica-Bold").fontSize(8).fillColor("#000").text("Total", totX + 2, y + 3, { width: colW - 4, lineBreak: false });
    // séparateurs verticaux d'en-tête
    doc.lineWidth(0.4).strokeColor("#000");
    for (let i = 0; i <= nBody + (isLast?1:0); i++) { const vx = x0 + labelW + i * colW; doc.moveTo(vx, y).lineTo(vx, y + HH).stroke(); }
    doc.moveTo(x0 + labelW, y).lineTo(x0 + labelW, y + HH).stroke();
    y += HH;
    const rowH = 11;
    const row = (code, label, vals, hl, totVal) => {
      if (hl) doc.rect(x0, y, fullW, rowH).fillAndStroke("#fdf6c8", "#e5c200");
      doc.fillColor("#000");
      if (code) T(x0 + 3, y + 2, code, { s: 6.3, w: 26 });
      T(x0 + 31, y + 2, label, { b: !!hl, s: hl ? 7 : 6.6, w: labelW - 34 });
      vals.forEach((v, i) => T(colX(i), y + 2, v === 0 || v === "" ? "" : _NF(v), { b: !!hl, s: 6.6, w: colW - 4, a: "right" }));
      if (isLast) T(totX, y + 2, (totVal === 0 || totVal === "" || totVal == null) ? "" : _NF(totVal), { b: true, s: 6.6, w: colW - 4, a: "right" });
      if (!hl) { doc.lineWidth(0.25).strokeColor("#e3e3e3").moveTo(x0, y + rowH).lineTo(x0 + fullW, y + rowH).stroke(); }
      y += rowH;
    };
    for (const code of D.gainCodes) row(code, D.gLbl[code], grp.map(c => D.gainOf(c.slip, code)), false, totFn(s => D.gainOf(s, code)));
    row("", "Total Brut", grp.map(c => D.brut(c.slip)), true, totFn(s => D.brut(s)));
    for (const code of D.cotisCodes) row(code, D.cLbl[code], grp.map(c => D.cotisOf(c.slip, code)), false, totFn(s => D.cotisOf(s, code)));
    row("", "Total Cotisation", grp.map(c => D.totCot(c.slip)), true, totFn(s => D.totCot(s)));
    y += 4;
    for (const [lbl, fn] of _SUMMARY) row("", lbl, grp.map(c => fn(c.slip)), false, totFn(s => fn(s)));
    if (isLast) { y += 2; row("", "Nombre de salariés", grp.map(() => ""), false, D.cols.length); }
    doc.lineWidth(0.4).strokeColor("#999");
    const nAll = nBody + (isLast ? 1 : 0);
    for (let i = 0; i <= nAll; i++) { const vx = x0 + labelW + i * colW; doc.moveTo(vx, headTop).lineTo(vx, y).stroke(); }
    doc.moveTo(x0, headTop).lineTo(x0, y).stroke();
    doc.rect(x0, headTop, fullW, y - headTop).stroke();
  });
  audit(req.user, "EXPORTED", "PayRun", run.id, { doc: "livre", format: "pdf" });
  doc.end();
});

/* ---- État des cotisations : Excel ---- */
router.get("/runs/:id/cotisations/excel", allow("RP", "ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  if (!hasPayPerm(req, "payroll.cotisations")) return res.status(403).json({ error: "Non autorisé" });
  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  const XLSX = require("xlsx");
  const lignes = cotisData(run, req);
  const aoa = [["Code", "Intitulé rubrique", "Taux salarial", "Taux patronal", "Taux global", "Assiette", "Montant salarial", "Montant patronal", "Montant global", "Nb hommes", "Nb femmes"]];
  for (const l of lignes) aoa.push([l.code, l.label, +(l.rateSal * 100).toFixed(2), +(l.ratePat * 100).toFixed(2), +(l.rateGlobal * 100).toFixed(2), l.base, l.sal, l.pat, l.global, l.nH, l.nF]);
  const tot = lignes.reduce((o, l) => { o.sal += l.sal; o.pat += l.pat; o.g += l.global; return o; }, { sal: 0, pat: 0, g: 0 });
  aoa.push([]); aoa.push(["", "TOTAUX", "", "", "", "", tot.sal, tot.pat, tot.g, "", ""]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), "Cotisations");
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  audit(req.user, "EXPORTED", "PayRun", run.id, { doc: "cotisations", format: "xlsx" });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="Etat_cotisations_${run.period}.xlsx"`);
  res.send(buf);
});

/* ---- État des cotisations : PDF ---- */
router.get("/runs/:id/cotisations/pdf", allow("RP", "ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  if (!hasPayPerm(req, "payroll.cotisations")) return res.status(403).json({ error: "Non autorisé" });
  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  const lignes = cotisData(run, req), tenant = _tenantOf(run);
  const doc = new PDFDocument({ margin: 24, size: "A4", layout: "landscape" });
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="Etat_cotisations_${run.period}.pdf"`);
  doc.pipe(res);
  doc.font("Helvetica-Bold").fontSize(14).fillColor("#000").text(`État des cotisations  -  ${run.period}`, { align: "center" });
  doc.font("Helvetica").fontSize(9).text(`${tenant.name || ""}   -   Base de déclaration CNPS & impôts (DIPE)`, { align: "center" });
  doc.moveDown(0.6);
  const cols = [["Code", 34, "left"], ["Intitulé rubrique", 170, "left"], ["Tx sal.", 42, "right"], ["Tx pat.", 42, "right"], ["Tx glob.", 44, "right"], ["Assiette", 88, "right"], ["M. salarial", 78, "right"], ["M. patronal", 78, "right"], ["M. global", 78, "right"], ["H", 30, "right"], ["F", 30, "right"]];
  const x0 = 24; let x = x0; const xs = cols.map(c => { const cx = x; x += c[1]; return cx; }); const totW = x - x0;
  let y = doc.y;
  const T = (cx, yy, txt, w, al, b, sz) => doc.font(b ? "Helvetica-Bold" : "Helvetica").fontSize(sz || 8).text(txt == null ? "" : String(txt), cx + 2, yy, { width: w - 4, align: al, lineBreak: false });
  doc.rect(x0, y, totW, 16).fillAndStroke("#e6efe9", "#000"); doc.fillColor("#000");
  cols.forEach((c, i) => T(xs[i], y + 4, c[0], c[1], c[2], true, 7.5));
  y += 16;
  const pct = (v) => (v * 100).toFixed(2).replace(".", ",");
  for (const l of lignes) {
    const cells = [l.code, l.label, l.rateSal ? pct(l.rateSal) : "", l.ratePat ? pct(l.ratePat) : "", pct(l.rateGlobal), _NF(l.base), _NF(l.sal), _NF(l.pat), _NF(l.global), l.nH, l.nF];
    cells.forEach((v, i) => T(xs[i], y + 2, v, cols[i][1], cols[i][2], false, 7.5));
    doc.lineWidth(0.3).strokeColor("#ccc").moveTo(x0, y + 12).lineTo(x0 + totW, y + 12).stroke();
    y += 13;
    if (y > 560) { doc.addPage(); y = 40; }
  }
  const tot = lignes.reduce((o, l) => { o.sal += l.sal; o.pat += l.pat; o.g += l.global; return o; }, { sal: 0, pat: 0, g: 0 });
  y += 2; doc.lineWidth(0.6).strokeColor("#000").moveTo(x0, y).lineTo(x0 + totW, y).stroke(); y += 3;
  T(xs[1], y, "TOTAUX", cols[1][1], "left", true); T(xs[6], y, _NF(tot.sal), cols[6][1], "right", true); T(xs[7], y, _NF(tot.pat), cols[7][1], "right", true); T(xs[8], y, _NF(tot.g), cols[8][1], "right", true);
  doc.rect(x0, doc.y, totW, 0);
  audit(req.user, "EXPORTED", "PayRun", run.id, { doc: "cotisations", format: "pdf" });
  doc.end();
});
// Ordre de virement - net salaries with bank details, for the bank.
router.get("/runs/:id/virement", allow("RP", "ADM", "CD", "RJ", "GPF"), (req, res) => {
  if (!canRunPayroll(req)) return res.status(403).json({ error: "Non autorisé" });
  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  // Contrôle GPF <-> Paie : si des bordereaux existent pour la période, ils doivent tous être « Bon à payer ».
  const periodSheets = mine(db.payElementSheets, req).filter(sh => sh.period === run.period);
  const pending = periodSheets.filter(sh => sh.status !== "BON_A_PAYER");
  if (periodSheets.length && pending.length) {
    const pfs = mine(db.portfolios, req);
    const names = pending.map(sh => (pfs.find(p => p.id === sh.portfolioId) || {}).name || "(client)");
    return res.status(409).json({ error: `Ordre de virement bloqué : ${pending.length} bordereau(x) en attente de « Bon à payer » (${names.slice(0,5).join(", ")}${names.length>5?"…":""}). Faites signer le Bon à payer (CD/Audit) avant d'éditer le virement.` });
  }
  const rows = [["Matricule", "Bénéficiaire", "Nom banque", "Code banque", "Code guichet", "N° de compte", "Clé RIB", "RIB complet", "Montant net", "Devise", "Motif"]];
  let total = 0;
  for (const s2 of mine(db.payslips, req).filter(x => x.runId === run.id)) {
    const emp = mine(db.employees, req).find(e => e.id === s2.employeeId) || {};
    const c = emp.contract || {}; const bk = emp.bank || {};
    const code = bk.code || emp.bankCode || "", gui = bk.branch || emp.bankBranch || "", acc = bk.account || emp.bankAccount || c.bankIban || "", key = bk.key || emp.bankKey || "";
    const rib = [code, gui, acc, key].filter(Boolean).join(" ");
    const net = s2.result.totals.netAPayer; total += net;
    rows.push([s2.matricule, s2.employeeName, bk.name || emp.bankName || c.bankName || "", code, gui, acc, key, rib, net, "XAF", `Salaire ${run.period}`]);
  }
  rows.push(["", "TOTAL", "", "", "", "", "", "", total, "XAF", `Ordre de virement ${run.period}`]);
  audit(req.user, "EXPORTED", "PayRun", run.id, { doc: "virement", format: "csv" });
  sendCSV(res, `Ordre_de_virement_${run.period}.csv`, rows);
});
// Email a payslip summary to the employee.
async function sendPayslipEmail(s2, req) {
  const emp = mine(db.employees, req).find(e => e.id === s2.employeeId) || {};
  if (!emp.email) throw new Error("Aucune adresse email pour " + (s2.employeeName || "ce salarié"));
  const tenant = (db.tenants || []).find(t => t.id === (s2.tenantId || "t1")) || { name: "SGRHP" };
  const t = s2.result.totals;
  const ref = String(s2.id || "").toUpperCase();
  const today = new Date().toISOString().slice(0, 10);
  const body =
    `Bonjour ${s2.employeeName},\n\n` +
    `Veuillez trouver ci-joint votre bulletin de paie pour la période ${s2.period}.\n\n` +
    `Salaire brut   : ${money(t.brutTotal)} XAF\n` +
    `Total retenues : ${money(t.totalRetenues)} XAF\n` +
    `Net à payer    : ${money(t.netAPayer)} XAF\n\n` +
    `Cordialement,\nLe service RH - ${tenant.name}\n\n` +
    `----------------------------------------------------------------------\n` +
    `AUTHENTICITÉ : Ce message et le bulletin ci-joint (PDF) ont été générés\n` +
    `automatiquement par le système RH & Paie de ${tenant.name} (SGRHP).\n` +
    `Référence du document : ${ref}\n` +
    `Émis le : ${today}\n` +
    `Ceci est une communication officielle. Pour toute vérification, contactez\n` +
    `le service RH de ${tenant.name}. Ne communiquez ce bulletin à personne.`;
  const pdf = await payslipBuffer(s2, emp, tenant);
  const filename = `Bulletin_${String(s2.employeeName || "").replace(/[^\w]/g, "_")}_${s2.period}.pdf`;
  await require("../mailer").send(emp.email, `Bulletin de paie ${s2.period} - ${tenant.name}`, body,
    [{ filename, content: pdf, contentType: "application/pdf" }]);
  s2.emailedAt = new Date().toISOString(); save();
  audit(req.user, "EMAILED", "Payslip", s2.id, { to: emp.email, period: s2.period });
  return emp.email;
}

router.post("/payslips/:id/email", allow("RP", "ADM", "CD", "RJ", "GPF"), async (req, res) => {
  const s2 = mine(db.payslips, req).find(x => x.id === req.params.id);
  if (!s2) return res.status(404).json({ error: "Bulletin introuvable" });
  try { const to = await sendPayslipEmail(s2, req); res.json({ ok: true, to }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// Bulk: email every computed payslip of a run (optionally filtered to one portfolio).
router.post("/runs/:id/email-portfolio", allow("RP", "ADM", "CD", "RJ", "GPF"), async (req, res) => {
  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  const pfId = (req.body && req.body.portfolioId) || null;
  const empById = {}; mine(db.employees, req).forEach(e => { empById[e.id] = e; });
  const slips = mine(db.payslips, req).filter(x => x.runId === run.id &&
    (!pfId || (empById[x.employeeId] && empById[x.employeeId].portfolioId === pfId)));
  let sent = 0; const errors = [];
  for (const s2 of slips) {
    try { await sendPayslipEmail(s2, req); sent++; }
    catch (e) { errors.push(`${s2.employeeName}: ${e.message}`); }
  }
  audit(req.user, "EMAILED_BULK", "PayRun", run.id, { portfolioId: pfId, sent, failed: errors.length });
  res.json({ ok: true, sent, failed: errors.length, errors: errors.slice(0, 25) });
});

/* ---------------- Prêts (loans with échéancier) ---------------- */
router.get("/loans", allow("RP", "ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  const { employeeId } = req.query;
  let list = mine(db.payLoans, req);
  if (employeeId) list = list.filter(l => l.employeeId === employeeId);
  res.json(list);
});
router.post("/loans", allow("RP", "ADM", "GPF"), (req, res) => {
  const b = req.body || {};
  if (!b.employeeId || !(Number(b.principal) > 0) || !(Number(b.installments) > 0))
    return res.status(400).json({ error: "employeeId, principal et nombre d'échéances requis" });
  const principal = Number(b.principal), installments = Math.round(Number(b.installments));
  const l = stamp({ id: id("loan"), employeeId: b.employeeId, label: b.label || "Prêt",
    principal, installments, monthlyAmount: Math.round(principal / installments),
    startPeriod: b.startPeriod || new Date().toISOString().slice(0, 7), active: true,
    createdBy: req.user.id, createdAt: new Date().toISOString() }, req);
  db.payLoans.push(l); save();
  audit(req.user, "CREATED", "PayLoan", l.id, { employeeId: l.employeeId, principal, installments });
  res.status(201).json(l);
});
router.put("/loans/:id", allow("RP", "ADM", "GPF"), (req, res) => {
  const l = mine(db.payLoans, req).find(x => x.id === req.params.id);
  if (!l) return res.status(404).json({ error: "Prêt introuvable" });
  if (req.body.active !== undefined) l.active = !!req.body.active;
  save(); res.json(l);
});
router.delete("/loans/:id", allow("RP", "ADM", "GPF"), (req, res) => {
  const i = db.payLoans.findIndex(x => x.id === req.params.id && (x.tenantId || "t1") === (req.user.tenantId || "t1"));
  if (i < 0) return res.status(404).json({ error: "Introuvable" });
  db.payLoans.splice(i, 1); save(); res.json({ ok: true });
});

/* ---------------- Passation comptable ---------------- */
const ACC_DEFAULTS = { salairesBrut: "641", chargesPatronales: "645", cnps: "431", impots: "447", netAPayer: "421", avances: "425" };
function accountingOf(req) { const c = configOf(req); return { ...ACC_DEFAULTS, ...(c.accounting || {}) }; }

function buildJournal(run, req) {
  const model = accountingOf(req);
  const slips = mine(db.payslips, req).filter(s => s.runId === run.id);
  const zero = () => ({ brut: 0, cnpsSal: 0, cnpsPat: 0, impots: 0, chargesPat: 0, cfcFnePat: 0, net: 0, autres: 0 });
  const agg = zero(), byPf = {};
  for (const s of slips) {
    const t = s.result.totals;
    const emp = mine(db.employees, req).find(e => e.id === s.employeeId) || {};
    const pf = emp.portfolioId || "-";
    const acc = (o) => {
      o.brut += t.brutTotal; o.cnpsSal += t.cnpsSalarie; o.cnpsPat += t.cnpsPatronal;
      o.impots += (t.irpp || 0) + (t.cac || 0) + (t.cfcSalarie || 0) + (t.rav || 0) + (t.tdl || 0);
      o.chargesPat += t.chargesPatronales; o.cfcFnePat += (t.cfcPatronal || 0) + (t.fnePatronal || 0);
      o.net += t.netAPayer; o.autres += (t.autresRetenues || 0);
    };
    acc(agg); acc(byPf[pf] = byPf[pf] || zero());
  }
  const E = (compte, libelle, debit, credit) => ({ compte, libelle, debit: Math.round(debit || 0), credit: Math.round(credit || 0) });
  const entries = [
    E(model.salairesBrut, "Rémunérations brutes", agg.brut, 0),
    E(model.chargesPatronales, "Charges patronales", agg.chargesPat, 0),
    E(model.cnps, "CNPS (salariale + patronale)", 0, agg.cnpsSal + agg.cnpsPat),
    E(model.impots, "Impôts & taxes (IRPP/CAC/CFC/RAV/TDL/FNE)", 0, agg.impots + agg.cfcFnePat),
    E(model.avances, "Acomptes / prêts (avances)", 0, agg.autres),
    E(model.netAPayer, "Net à payer au personnel", 0, agg.net),
  ].filter(e => e.debit || e.credit);
  const totalDebit = entries.reduce((a, e) => a + e.debit, 0), totalCredit = entries.reduce((a, e) => a + e.credit, 0);
  const ventilation = Object.keys(byPf).map(pf => ({ portfolio: pf, ...byPf[pf] }));
  return { model, entries, totalDebit, totalCredit, balanced: totalDebit === totalCredit, ventilation };
}

router.get("/accounting-model", allow("RP", "ADM", "CD", "RJ"), (req, res) => res.json(accountingOf(req)));
router.put("/accounting-model", allow("RP", "ADM"), (req, res) => {
  const c = configOf(req); c.accounting = { ...ACC_DEFAULTS, ...(c.accounting || {}), ...(req.body || {}) };
  save(); audit(req.user, "CONFIG_CHANGED", "AccountingModel", c.id, { accounting: c.accounting });
  res.json(c.accounting);
});
router.get("/runs/:id/journal", allow("RP", "ADM", "CD", "RJ", "GPF"), (req, res) => {
  if (!hasPayPerm(req, "payroll.compta")) return res.status(403).json({ error: "Passation comptable non autorisée" });
  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  res.json({ run, ...buildJournal(run, req) });
});
router.get("/runs/:id/journal/export", allow("RP", "ADM", "CD", "RJ", "GPF"), (req, res) => {
  if (!hasPayPerm(req, "payroll.compta")) return res.status(403).json({ error: "Non autorisé" });
  const run = mine(db.payRuns, req).find(r => r.id === req.params.id);
  if (!run) return res.status(404).json({ error: "Paie introuvable" });
  const j = buildJournal(run, req);
  const rows = [["Compte", "Libellé", "Débit", "Crédit"]];
  for (const e of j.entries) rows.push([e.compte, e.libelle, e.debit || "", e.credit || ""]);
  rows.push(["", "TOTAUX", j.totalDebit, j.totalCredit]);
  audit(req.user, "EXPORTED", "PayRun", run.id, { doc: "journal", format: "csv" });
  sendCSV(res, `Journal_paie_${run.period}.csv`, rows);
});


/* ============ Solde de tout compte / droits de rupture (CCN Commerce Art. 42-48) ============ */
const _solde = require("../payroll/soldeToutCompte");
router.get("/rupture/motifs", allow("RP", "ADM", "CD", "RJ", "GPF"), (req, res) => res.json(_solde.MOTIFS));
router.post("/solde/:eid", allow("RP", "ADM", "CD", "RJ", "GPF"), (req, res) => {
  const emp = mine(db.employees, req).find(e => e.id === req.params.eid);
  if (!emp) return res.status(404).json({ error: "Salarié introuvable" });
  const b = req.body || {};
  const cfg = configOf(req);
  const c = emp.contract || {};
  const endDate = b.endDate || c.endDate || new Date().toISOString().slice(0, 10);
  const period = String(endDate).slice(0, 7);
  const salaireCategoriel = Number(b.salaireCategoriel) > 0 ? Number(b.salaireCategoriel) : baseSalaryOf(emp, req);
  const years = Number(b.seniorityYears) >= 0 && b.seniorityYears !== undefined ? Number(b.seniorityYears) : seniorityYearsFrac(emp, endDate);
  const sr = seniorityRate(Math.floor(years), cfg);
  const primeAnciennete = Number(b.primeAnciennete) >= 0 && b.primeAnciennete !== "" && b.primeAnciennete !== undefined ? Number(b.primeAnciennete) : Math.round(salaireCategoriel * sr);
  let leaveDays = Number(b.leaveDays);
  if (!(leaveDays >= 0)) { try { leaveDays = require("./hr").leaveBalance(emp).remaining; } catch (e) { leaveDays = 0; } }
  const dailyRate = Number(b.dailyRate) > 0 ? Number(b.dailyRate) : Math.round(salaireCategoriel / (cfg.standardMonthlyDays || 30));
  const out = _solde.computeSolde({
    motif: b.motif || c.departureReason || "licenciement",
    category: c.category || "", seniorityYears: years,
    salaireCategoriel, primeAnciennete, sursalaire: Number(b.sursalaire) || 0,
    monthlyRef: Number(b.monthlyRef) || 0, leaveDays: leaveDays || 0, dailyRate,
    preavisRespecte: b.preavisRespecte !== false,
  }, cfg);
  out.employee = { id: emp.id, name: `${String(emp.lastName||"").toUpperCase()} ${emp.firstName||""}`.trim(), matricule: emp.matricule || "", category: c.category || "" };
  out.endDate = endDate; out.period = period;
  audit(req.user, "SOLDE_TOUT_COMPTE", "Employee", emp.id, { motif: out.motif, total: out.total });
  res.json(out);
});

/* ==================== ÉTATS SUR PÉRIODE (fiche, livre, cotisations) ====================
 * Période flexible from=YYYY-MM..to=YYYY-MM (un mois, plusieurs mois, à cheval sur des
 * années), filtre par portefeuille et/ou salarié, export json|csv|xlsx|pdf. */
function _monthsBetween(from, to) {
  const out = []; if (!/^\d{4}-\d{2}$/.test(from) || !/^\d{4}-\d{2}$/.test(to)) return out;
  let [y, m] = from.split("-").map(Number); const [ty, tm] = to.split("-").map(Number);
  let guard = 0;
  while ((y < ty || (y === ty && m <= tm)) && guard < 600) { out.push(`${y}-${String(m).padStart(2,"0")}`); m++; if (m > 12) { m = 1; y++; } guard++; }
  return out;
}
function _pfNameMap(req) { const map = {}; mine(db.portfolios, req).forEach(p => map[p.id] = p.name); return map; }
function _rangeSlips(req, q) {
  const from = q.from || q.to || new Date().toISOString().slice(0,7);
  const to = q.to || q.from || from;
  const lo = from < to ? from : to, hi = from < to ? to : from;
  const empById = {}; mine(db.employees, req).forEach(e => empById[e.id] = e);
  let slips = mine(db.payslips, req).filter(s => { const p = String(s.period||"").slice(0,7); return p >= lo && p <= hi; });
  if (q.employeeId) slips = slips.filter(s => s.employeeId === q.employeeId);
  if (q.portfolioId) slips = slips.filter(s => { const e = empById[s.employeeId]; return e && e.portfolioId === q.portfolioId; });
  if (q.q) { const t = String(q.q).toLowerCase(); slips = slips.filter(s => `${s.employeeName||""} ${s.matricule||""}`.toLowerCase().includes(t)); }
  return { slips, lo, hi, empById };
}
function _sendReport(req, res, { format, name, title, columns, rows, meta }) {
  const money = (v) => String(Math.round(v||0)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  format = String(format||"json").toLowerCase();
  if (format === "csv") {
    const head = columns.map(c => '"'+String(c.label).replace(/"/g,'""')+'"').join(";");
    const body = rows.map(r => columns.map(c => { const v = r[c.key]; return c.money ? (v==null?"":Math.round(v)) : '"'+String(v==null?"":v).replace(/"/g,'""')+'"'; }).join(";")).join("\n");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${name}.csv"`);
    return res.send("\ufeff" + head + "\n" + body);
  }
  if (format === "xlsx") {
    let XLSX; try { XLSX = require("xlsx"); } catch(e){ return res.status(500).json({ error: "Module Excel indisponible" }); }
    const aoa = [columns.map(c => c.label), ...rows.map(r => columns.map(c => r[c.key]==null?"":r[c.key]))];
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), "Etat");
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${name}.xlsx"`);
    return res.send(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
  }
  if (format === "pdf") {
    const doc = new PDFDocument({ margin: 24, size: "A4", layout: "landscape", bufferPages: true });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${name}.pdf"`);
    doc.pipe(res);
    const pw = doc.page.width, x0 = 24, usable = pw - 48;
    doc.font("Helvetica-Bold").fontSize(13).text(title, x0, 24);
    doc.font("Helvetica").fontSize(9).fillColor("#555").text(meta||"", x0, 42); doc.fillColor("#000");
    const tw = columns.reduce((a,c)=>a+(c.w||70),0); const sc = usable/tw; columns.forEach(c=>c._w=(c.w||70)*sc);
    let y = 64; const xs=[]; { let x=x0; columns.forEach(c=>{ xs.push(x); x+=c._w; }); }
    const drawHead = () => { doc.rect(x0,y,usable,16).fillAndStroke("#E5E7EB","#9ca3af"); doc.fillColor("#000").font("Helvetica-Bold").fontSize(7.5);
      columns.forEach((c,i)=>doc.text(c.label, xs[i]+2, y+4, { width:c._w-4, align:c.money?"right":"left", lineBreak:false })); y+=16; };
    drawHead();
    doc.font("Helvetica").fontSize(7.5);
    for (const r of rows) { if (y>520){ doc.addPage({margin:24,size:"A4",layout:"landscape"}); y=30; drawHead(); doc.font("Helvetica").fontSize(7.5); }
      columns.forEach((c,i)=>{ const v=r[c.key]; doc.text(c.money?money(v):String(v==null?"":v), xs[i]+2, y+3, { width:c._w-4, align:c.money?"right":"left", lineBreak:false }); });
      doc.strokeColor("#e5e7eb").lineWidth(0.3).moveTo(x0,y+11).lineTo(x0+usable,y+11).stroke(); y+=12; }
    doc.end(); return;
  }
  return res.json({ columns, rows, meta, title });
}

router.get("/reports/livre", allow("RP", "ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  if (!hasPayPerm(req, "payroll.livre")) return res.status(403).json({ error: "Livre de paie non autorisé" });
  const { slips, lo, hi, empById } = _rangeSlips(req, req.query);
  const pfn = _pfNameMap(req);
  const rows = slips.map(s => { const t = s.result.totals; const e = empById[s.employeeId]||{};
    return { periode: s.period, matricule: s.matricule||"", nom: s.employeeName||"", portefeuille: pfn[e.portfolioId]||"",
      brut: t.brutTotal, retenues: t.totalRetenues, cnps: t.cnpsSalarie, irpp: t.irpp, net: t.netAPayer, patronal: t.chargesPatronales, cout: t.coutTotalEmployeur }; })
    .sort((a,b)=> a.periode.localeCompare(b.periode) || a.nom.localeCompare(b.nom));
  const columns = [ {key:"periode",label:"Période",w:52},{key:"matricule",label:"Matricule",w:60},{key:"nom",label:"Salarié",w:120},{key:"portefeuille",label:"Portefeuille",w:90},
    {key:"brut",label:"Brut",money:1,w:66},{key:"retenues",label:"Retenues",money:1,w:60},{key:"cnps",label:"CNPS",money:1,w:52},{key:"irpp",label:"IRPP",money:1,w:52},
    {key:"net",label:"Net à payer",money:1,w:66},{key:"patronal",label:"Ch. patron.",money:1,w:60},{key:"cout",label:"Coût employeur",money:1,w:72} ];
  _sendReport(req, res, { format: req.query.format, name: `Livre_de_paie_${lo}_${hi}`, title: `Livre de paie - ${lo} à ${hi}`, meta: `${rows.length} bulletin(s)`, columns, rows });
});

router.get("/reports/cotisations", allow("RP", "ADM", "CD", "RJ", "GPF", "UI"), (req, res) => {
  if (!hasPayPerm(req, "payroll.cotisations")) return res.status(403).json({ error: "États des cotisations non autorisé" });
  const { slips, lo, hi } = _rangeSlips(req, req.query);
  const agg = {};
  for (const s of slips) for (const l of s.result.lines) { if (l.kind !== "COTIS" && l.kind !== "IMPOT") continue;
    const a = agg[l.code] || (agg[l.code] = { code: l.code, libelle: l.label, base: 0, salarie: 0, patronal: 0 });
    a.base += l.base||0; a.salarie += l.retenue||0; a.patronal += l.employer||0; }
  const rows = Object.values(agg).map(a=>({ ...a, total: a.salarie + a.patronal })).sort((a,b)=>String(a.code).localeCompare(String(b.code)));
  const columns = [ {key:"code",label:"Code",w:44},{key:"libelle",label:"Cotisation / impôt",w:150},{key:"base",label:"Base cumulée",money:1,w:80},
    {key:"salarie",label:"Part salariale",money:1,w:80},{key:"patronal",label:"Part patronale",money:1,w:80},{key:"total",label:"Total",money:1,w:80} ];
  _sendReport(req, res, { format: req.query.format, name: `Etat_cotisations_${lo}_${hi}`, title: `État des cotisations - ${lo} à ${hi}`, meta: `${slips.length} bulletin(s)`, columns, rows });
});

router.get("/reports/fiche", allow("RP", "ADM", "CD", "RJ", "GPF"), (req, res) => {
  const eid = req.query.employeeId; if (!eid) return res.status(400).json({ error: "employeeId requis" });
  const { slips, lo, hi, empById } = _rangeSlips(req, Object.assign({}, req.query, { employeeId: eid }));
  const e = empById[eid] || {}; const pfn = _pfNameMap(req);
  if (String(req.query.format || "").toLowerCase() === "pdf") return _ficheSagePDF(req, res, { emp: e, slips, lo, hi });
  const rows = slips.map(s => { const t = s.result.totals; return { periode: s.period, brut: t.brutTotal, netImposable: t.netImposable,
      retenues: t.totalRetenues, net: t.netAPayer, patronal: t.chargesPatronales, cout: t.coutTotalEmployeur }; })
    .sort((a,b)=>a.periode.localeCompare(b.periode));
  const columns = [ {key:"periode",label:"Période",w:60},{key:"brut",label:"Brut",money:1,w:80},{key:"netImposable",label:"Net imposable",money:1,w:90},
    {key:"retenues",label:"Retenues",money:1,w:80},{key:"net",label:"Net à payer",money:1,w:90},{key:"patronal",label:"Ch. patronales",money:1,w:90},{key:"cout",label:"Coût employeur",money:1,w:90} ];
  const nm = `${String(e.lastName||"").toUpperCase()} ${e.firstName||""}`.trim();
  _sendReport(req, res, { format: req.query.format, name: `Fiche_${(e.matricule||nm||eid)}_${lo}_${hi}`, title: `Fiche individuelle - ${nm} (${e.matricule||""})`, meta: `${pfn[e.portfolioId]||""} - ${lo} à ${hi}`, columns, rows });
});


/* ==================== Fiche individuelle façon Sage (rubriques x mois + Total) ==================== */
const _MOISFR = ["Janvier","Février","Mars","Avril","Mai","Juin","Juillet","Août","Septembre","Octobre","Novembre","Décembre"];
function _moisLabel(p){ const a=String(p||"").split("-"); const m=Number(a[1])||1; return _MOISFR[m-1]+" "+String(a[0]||"").slice(2); }
function _ficheSagePDF(req, res, opts){
  const emp = opts.emp||{}, slips=(opts.slips||[]).slice().sort((a,b)=>String(a.period).localeCompare(String(b.period)));
  const tenant = (db.tenants||[]).find(t=>t.id===(req.user.tenantId||"t1"))||{name:"Société"};
  const app = (db.platform&&db.platform.appName)||"MBOKA Mon RH";
  // union des rubriques
  const gainCodes=[], cotisCodes=[], gLbl={}, cLbl={}, gAdv={};
  for(const s of slips) for(const l of (s.result.lines||[])){
    if(l.kind==="GAIN"||l.kind==="AVANTAGE"){ if(!(l.code in gLbl)){ gLbl[l.code]=l.label; gainCodes.push(l.code); gAdv[l.code]=(l.kind==="AVANTAGE"); } }
    else if((l.kind==="COTIS"||l.kind==="IMPOT")&&(l.retenue||0)>0){ if(!(l.code in cLbl)){ cLbl[l.code]=l.label; cotisCodes.push(l.code); } }
  }
  gainCodes.sort(); cotisCodes.sort();
  const gainOf=(s,c)=>{const l=(s.result.lines||[]).find(x=>x.code===c&&(x.kind==="GAIN"||x.kind==="AVANTAGE"));return l?Math.round(l.gain||0):0;};
  const cotisOf=(s,c)=>{const l=(s.result.lines||[]).find(x=>x.code===c&&(x.kind==="COTIS"||x.kind==="IMPOT"));return l?Math.round(l.retenue||0):0;};
  const T=(s)=>s.result.totals||{}; const Mmeta=(s)=>s.result.meta||{};
  const brutOf=(s)=>Math.round(T(s).brutTotal||0), cotOf=(s)=>Math.round((T(s).cnpsSalarie||0)+(T(s).totalImpots||0));
  const SUM=[
    ["Présence",(s)=>((Mmeta(s).workedDays!=null)?Mmeta(s).workedDays:30),false],
    ["Brut",(s)=>brutOf(s),true],
    ["Cotisations salariales",(s)=>cotOf(s),true],
    ["Cotisations patronales",(s)=>Math.round(T(s).chargesPatronales||0),true],
    ["Net à payer",(s)=>Math.round(T(s).netAPayer||0),true],
    ["Net imposable",(s)=>Math.round(T(s).netImposable||0),true],
    ["Avantages en nature",(s)=>Math.round(T(s).avantagesNature||0),true],
    ["Total des heures travaillées",(s)=>((Mmeta(s).workedDays!=null)?Mmeta(s).workedDays:30),false],
    ["Total des heures d'absence",(s)=>Math.round(Mmeta(s).absenceDays||0),false],
    ["Absence",(s)=>Math.round(Mmeta(s).absenceDays||0),false],
    ["Coût total",(s)=>Math.round(T(s).coutTotalEmployeur||0),true],
  ];
  const doc=new PDFDocument({margin:20,size:"A4",layout:"portrait",bufferPages:true});
  res.setHeader("Content-Type","application/pdf");
  res.setHeader("Content-Disposition",`attachment; filename="${("Fiche_"+(emp.matricule||emp.id||"")).replace(/[^\w\-]/g,"_")}.pdf"`);
  doc.pipe(res);
  const now=new Date(), dstr=now.toLocaleDateString("fr-FR"), tstr=now.toLocaleTimeString("fr-FR");
  const mL=20, cW=555;
  const salarie = (emp.matricule||"")+"   "+(emp.civility||"M")+"   "+String(((emp.lastName||"")+" "+(emp.firstName||"")).trim().toUpperCase());
  const fmtDate=(p)=>{ const a=String(p||"").split("-"); return a.length>=2?("01/"+a[1]+"/"+String(a[0]).slice(2)):p; };
  const from=slips.length?fmtDate(slips[0].period):opts.lo, to=slips.length?fmtDate(slips[slips.length-1].period):opts.hi;
  function header(pageNum,totalPages){
    let y=20;
    doc.save(); doc.rect(mL,y,cW,58).fill("#d7e6cf"); doc.restore();
    doc.lineWidth(0.8).strokeColor("#000").rect(mL,y,cW,58).stroke();
    doc.fillColor("#000").font("Helvetica").fontSize(7.5);
    doc.text("Date du jour  :  "+dstr, mL+6, y+7,{lineBreak:false});
    doc.text("Heure           :  "+tstr, mL+6, y+20,{lineBreak:false});
    doc.text("Edition en    :  Francs", mL+6, y+42,{lineBreak:false});
    doc.font("Helvetica-Bold").fontSize(16).text("Fiche  individuelle", mL+150, y+8,{width:cW-300,align:"center",lineBreak:false});
    doc.font("Helvetica").fontSize(8.5).text("Période  du "+from+"  au "+to, mL+150, y+30,{width:cW-300,align:"center",lineBreak:false});
    doc.fontSize(7.5).text("Page :   "+pageNum, mL, y+7,{width:cW-6,align:"right"});
    y+=58;
    doc.rect(mL,y,cW,15).stroke(); doc.font("Helvetica").fontSize(8);
    doc.text("Société  :  "+esc0(tenant.name), mL+6, y+4,{width:cW-200,lineBreak:false,ellipsis:true});
    doc.text("© "+app+"     V 1.0", mL, y+4,{width:cW-6,align:"right",lineBreak:false});
    y+=15;
    doc.rect(mL,y,cW,15).stroke();
    doc.font("Helvetica").fontSize(8).text("Salarié :   "+salarie, mL+6, y+4,{lineBreak:false});
    y+=15+6;
    return y;
  }
  function esc0(s){return String(s==null?"":s);}
  // colonnes: label + mois (6) + total
  const codeW=26, labelW=124, monW=59, totW=cW-(codeW+labelW)-6*monW; // ~59
  // pagination par blocs de 6 mois
  const blocks=[]; for(let i=0;i<slips.length;i+=6) blocks.push(slips.slice(i,i+6));
  if(!blocks.length) blocks.push([]);
  blocks.forEach((blk,bi)=>{
    if(bi>0) doc.addPage({margin:20,size:"A4",layout:"portrait"});
    let y=header(bi+1,blocks.length);
    const cols=blk; const nC=cols.length;
    const xLabel=mL, xCode=mL, xFirst=mL+codeW+labelW; const xTot=xFirst+nC*monW;
    const rowH=10.6;
    const NF=_NF;
    function line(yy){ doc.lineWidth(0.3).strokeColor("#c9c9c9").moveTo(mL,yy).lineTo(mL+cW,yy).stroke(); }
    function colHeader(){
      doc.rect(mL,y,cW,14).fillAndStroke("#eef2ea","#000"); doc.fillColor("#000").font("Helvetica-Bold").fontSize(7.5);
      doc.text("Rubriques", xCode+3, y+3.5,{width:codeW+labelW-6,lineBreak:false});
      cols.forEach((s,i)=>doc.text(_moisLabel(s.period), xFirst+i*monW, y+3.5,{width:monW-3,align:"right",lineBreak:false}));
      doc.text("Total", xTot, y+3.5,{width:totW-3,align:"right",lineBreak:false});
      y+=14;
    }
    colHeader();
    function drawRow(code,label,vals,o){ o=o||{};
      if(o.fill){ doc.rect(mL,y,cW,rowH).fill(o.fill); }
      doc.fillColor("#000").font(o.bold?"Helvetica-Bold":"Helvetica").fontSize(o.bold?7:6.8);
      if(o.star) doc.text("*", mL+1, y+2.4,{width:8,lineBreak:false});
      if(code) doc.text(code, xCode+9, y+2.4,{width:codeW-6,lineBreak:false});
      doc.text(label, xCode+codeW, y+2.4,{width:labelW-4,lineBreak:false});
      let tot=0;
      cols.forEach((s,i)=>{ const v=vals(s); if(o.money!==false) tot+=v; else tot+=v; doc.text(v?( o.money===false?String(v):NF(v)):"", xFirst+i*monW, y+2.4,{width:monW-3,align:"right",lineBreak:false}); });
      doc.text(tot?(o.money===false?String(tot):NF(tot)):"", xTot, y+2.4,{width:totW-3,align:"right",lineBreak:false});
      line(y+rowH); y+=rowH;
    }
    // gains
    for(const c of gainCodes) drawRow(c, gLbl[c]||"", (s)=>gainOf(s,c), {star:gAdv[c]});
    drawRow("", "Total Brut", (s)=>brutOf(s), {bold:true, fill:"#f5f0b0"});
    for(const c of cotisCodes) drawRow(c, cLbl[c]||"", (s)=>cotisOf(s,c), {});
    drawRow("", "Total Cotisation", (s)=>cotOf(s), {bold:true, fill:"#f5f0b0"});
    y+=3;
    for(const r of SUM) drawRow("", r[0], r[1], { money:r[2] });
    // cadre extérieur
    doc.lineWidth(0.6).strokeColor("#000");
    // verticals
    const vx=[xFirst]; for(let i=1;i<=nC;i++) vx.push(xFirst+i*monW); vx.push(xTot+totW);
  });
  // page numbers already in header; also add totalPages fix
  const range=doc.bufferedPageRange();
  doc.end();
}

module.exports = router;

module.exports.payslipSig = payslipSig;
module.exports.regimeHelpers = { regimeById, PRINCIPAL, baseConfigOf };
module.exports.salaryHelpers = { computeFor, configOf, codeMapOf, categorielBaseA, baseSalaryOf, seniorityYears, seniorityMonths, lineKey };
module.exports.payslipBuffer = payslipBuffer;
module.exports.elementHelpers = { createPayElement, recomputeEmployeePayslip, runLocked };
