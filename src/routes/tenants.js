/**
 * Platform layer - tenant provisioning (multi-tenant SaaS).
 * Only the platform super-administrator (SADM) manages tenants: create a client
 * company with its full legal profile + logo, toggle licensed modules, suspend.
 * Tenant data isolation is by tenant_id (shared database).
 *
 * Company fields follow Cameroon/OHADA registration (RCCM, NIU, CNPS employer,
 * share capital, registered office, legal representative).
 */
const router = require("express").Router();
const { db, save, id } = require("../store");
const { allow } = require("../rbac");
const { audit } = require("../audit");
const { hash, passwordPolicy, isRecentlyActive, markOffline, issueOneTimePassword } = require("../auth");

/* Temporary password that always satisfies passwordPolicy (upper/lower/digit/special). */
function tempPassword(prefix = "Bienvenue") {
  return prefix + require("crypto").randomBytes(4).toString("hex") + "!" + new Date().getFullYear();
}
const normEmail = (e) => String(e || "").trim().toLowerCase();
const emailTaken = (e) => db.users.some(u => normEmail(u.email) === normEmail(e));
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const TENANT_ROLES = ["ADM", "GPF", "CD", "RJ", "UI", "RQ", "RC", "RS", "RP"];
const ROLE_MODULE = { RQ: "quality", RC: "accounting", RS: "stock", RP: "payroll" };

/* Catalogue of platform modules. HR & Careers ship first; others are placeholders. */
const MODULES = [
  { key: "hr", label: "Administration RH", core: true },
  { key: "careers", label: "Carrière & Performance", core: true },
  { key: "payroll", label: "Paie", core: false },
  { key: "accounting", label: "Comptabilité", core: false },
  { key: "invoicing", label: "Facturation", core: false },
  { key: "stock", label: "Gestion de stock", core: false },
  { key: "btp", label: "Stock BTP (chantiers)", core: false },
  { key: "quality", label: "Qualité (SMQ)", core: false },
];

/* Fonctionnalités (sous-écrans) désactivables par tenant par le super-administrateur.
 * Les clés correspondent aux clés de navigation (NAV.k) du front. */
const FEATURE_CATALOGUE = [
  { key: "employees", label: "Dossiers du personnel", module: "hr" },
  { key: "portfolios", label: "Portefeuilles clients", module: "hr" },
  { key: "conventions", label: "Conventions collectives", module: "hr" },
  { key: "documents", label: "Documents générés", module: "hr" },
  { key: "alerts", label: "Alertes d'expiration", module: "hr" },
  { key: "reports", label: "Rapports RH", module: "hr" },
  { key: "careers", label: "Carrière & performance", module: "careers" },
  { key: "payroll", label: "Bulletins & traitements (Paie)", module: "payroll" },
  { key: "payconfig", label: "Paramètres paie", module: "payroll" },
  { key: "payfiche", label: "Fiche individuelle", module: "payroll" },
  { key: "payetats", label: "Livre & états de paie", module: "payroll" },
  { key: "ga", label: "Gestion Avancée (G.A.)", module: "payroll" },
  { key: "bordereaux", label: "Bordereaux & contrôle paie (et colonnes du bordereau)", module: "payroll" },
  { key: "billing", label: "Annexes de facturation", module: "invoicing" },
  { key: "invoices", label: "Factures", module: "invoicing" },
  { key: "billingcfg", label: "Config facturation", module: "invoicing" },
  { key: "stockproducts", label: "Stock - produits", module: "stock" },
  { key: "smq", label: "Qualité - SMQ", module: "quality" },
];

/* Subscription / licensing (platform monetisation). Prices are in XAF (FCFA) and
 * fully editable in-app by the SADM; these are only initial placeholders. */
const PAYMENT_METHODS = ["MTN Mobile Money", "Orange Money", "Virement bancaire", "Espèces / chèque"];
const DEFAULT_PRICING = {
  hr:         { monthly: 20000, yearly: 200000 },
  careers:    { monthly: 15000, yearly: 150000 },
  payroll:    { monthly: 25000, yearly: 250000 },
  accounting: { monthly: 25000, yearly: 250000 },
  invoicing:  { monthly: 15000, yearly: 150000 },
  stock:      { monthly: 20000, yearly: 200000 },
  btp:        { monthly: 25000, yearly: 250000 },
  quality:    { monthly: 20000, yearly: 200000 },
};
function pricingCfg() {
  const s = db.settings = db.settings || {};
  if (!s.pricing) s.pricing = { currency: "XAF", methods: PAYMENT_METHODS.slice(), modules: {} };
  if (!s.pricing.currency) s.pricing.currency = "XAF";
  if (!Array.isArray(s.pricing.methods) || !s.pricing.methods.length) s.pricing.methods = PAYMENT_METHODS.slice();
  if (!s.pricing.modules) s.pricing.modules = {};
  for (const m of MODULES) if (!s.pricing.modules[m.key]) s.pricing.modules[m.key] = { ...(DEFAULT_PRICING[m.key] || { monthly: 0, yearly: 0 }) };
  return s.pricing;
}
function defaultPrice(key, term) { const p = pricingCfg().modules[key] || {}; return Number(p[term]) || 0; }
function addMonths(d, n) { const x = new Date(d); const day = x.getDate(); x.setMonth(x.getMonth() + n); if (x.getDate() < day) x.setDate(0); return x; }
function licStatus(lic) {
  if (!lic || !lic.endAt) return { state: "none", daysLeft: null };
  const daysLeft = Math.ceil((new Date(lic.endAt).getTime() - Date.now()) / 86400000);
  const state = daysLeft < 0 ? "expired" : (daysLeft <= 30 ? "expiring" : "active");
  return { state, daysLeft, endAt: lic.endAt };
}

const LEGAL_FORMS = ["SARL", "SA", "SAS", "SNC", "SCS", "GIE", "EI", "Établissement", "Association", "Coopérative"];
const NIU_RE = /^[A-Z]\d{12}[A-Z]$/i;               // e.g. M10300015976N (14 chars)

function tenants() { if (!db.tenants) db.tenants = []; return db.tenants; }
function publicView(t) { return t; }

router.get("/modules", allow("SADM"), (req, res) => res.json(MODULES));

// Nom de l'application (plateforme) - global, piloté uniquement par le super-administrateur, visible de tous les tenants.
const APP_NAME_DEFAULT = "MBOKA Mon RH";
function platformCfg() {
  if (!db.platform) db.platform = {};
  if (db.platform.appName === undefined) db.platform.appName = APP_NAME_DEFAULT;
  // Migration unique : remplace l'ancien nom par défaut « SGRHP » par le nouveau, sans écraser un nom choisi ensuite.
  if (!db.platform._appNameMigrated) {
    if (!db.platform.appName || db.platform.appName === "SGRHP") db.platform.appName = APP_NAME_DEFAULT;
    db.platform._appNameMigrated = true;
    try { const s = require("./settings").settings(); if (!s.branding.appName || s.branding.appName === "SGRHP") s.branding.appName = APP_NAME_DEFAULT; } catch (e) {}
    try { save(); } catch (e) {}
  }
  if (db.platform.appLogo === undefined) db.platform.appLogo = "";
  if (db.platform.idleTimeoutMinutes === undefined) db.platform.idleTimeoutMinutes = 120;
  if (db.platform.sessionHours === undefined) db.platform.sessionHours = 8;
  if (db.platform.maintenance === undefined) db.platform.maintenance = { enabled: false, message: "", scheduledStart: null, scheduledEnd: null };
  return db.platform;
}

/* Effective maintenance status (platform-global). `active` = manual switch ON or we are
 * inside the scheduled window; `upcoming` = a future window is set but not yet started. */
function maintenanceState() {
  const p = platformCfg();
  const m = p.maintenance || {};
  const now = Date.now();
  const start = m.scheduledStart ? Date.parse(m.scheduledStart) : null;
  const end = m.scheduledEnd ? Date.parse(m.scheduledEnd) : null;
  const inWindow = !!(start && end && now >= start && now <= end);
  const active = !!m.enabled || inWindow;
  const upcoming = !active && !!(start && now < start);
  return {
    active, upcoming,
    message: m.message || "",
    scheduledStart: m.scheduledStart || null,
    scheduledEnd: m.scheduledEnd || null,
    manualEnabled: !!m.enabled,
    now: new Date().toISOString(),
  };
}

/* Broadcast an in-app notice to every mobile user (one per tenant; employeeId null = broadcast). */
function broadcastMaintenanceNotice(m) {
  const title = "Maintenance planifiée";
  let body = (m.message && m.message.trim()) ? m.message.trim() : "";
  if (!body) {
    const when = m.scheduledStart ? ` le ${new Date(m.scheduledStart).toLocaleString("fr-FR")}` : " prochainement";
    body = `Une maintenance de l'application est prévue${when}. L'application pourra être indisponible durant cette période.`;
  }
  const createdAt = new Date().toISOString();
  for (const t of (db.tenants || [])) {
    if (!db.notifications) db.notifications = [];
    db.notifications.push({ id: id("ntf"), tenantId: t.id, employeeId: null, title, body, type: "MAINTENANCE", read: false, createdAt });
    try { require("../push").send(db, t.id, null, title, body, { type: "maintenance" }).catch(() => {}); } catch (e) {}
  }
  save();
}
router.get("/platform-branding", allow("SADM"), (req, res) => { const p = platformCfg(); res.json({ appName: p.appName, appLogo: p.appLogo || "" }); });
router.get("/platform-security", allow("SADM"), (req, res) => { const p = platformCfg(); res.json({ idleTimeoutMinutes: p.idleTimeoutMinutes || 120, sessionHours: p.sessionHours || 8 }); });
router.put("/platform-security", allow("SADM"), (req, res) => {
  const p = platformCfg(); const b = req.body || {};
  if (b.idleTimeoutMinutes !== undefined) { const v = Number(b.idleTimeoutMinutes); if (!(v >= 5 && v <= 1440)) return res.status(400).json({ error: "Le délai d'inactivité doit être compris entre 5 et 1440 minutes." }); p.idleTimeoutMinutes = v; }
  if (b.sessionHours !== undefined) { const v = Number(b.sessionHours); if (!(v >= 1 && v <= 72)) return res.status(400).json({ error: "La durée de session doit être comprise entre 1 et 72 heures." }); p.sessionHours = v; }
  save(); res.json({ idleTimeoutMinutes: p.idleTimeoutMinutes, sessionHours: p.sessionHours });
});
/* ---- Maintenance mode (platform-global, SADM only) ---- */
router.get("/platform-maintenance", allow("SADM"), (req, res) => {
  const p = platformCfg(); const m = p.maintenance || {};
  res.json({ enabled: !!m.enabled, message: m.message || "", scheduledStart: m.scheduledStart || null, scheduledEnd: m.scheduledEnd || null, status: maintenanceState() });
});
router.put("/platform-maintenance", allow("SADM"), (req, res) => {
  const p = platformCfg(); const b = req.body || {};
  const m = p.maintenance || (p.maintenance = { enabled: false, message: "", scheduledStart: null, scheduledEnd: null });
  if (b.enabled !== undefined) m.enabled = !!b.enabled;
  if (b.message !== undefined) m.message = String(b.message || "").slice(0, 500);
  if (b.scheduledStart !== undefined) m.scheduledStart = b.scheduledStart ? new Date(b.scheduledStart).toISOString() : null;
  if (b.scheduledEnd !== undefined) m.scheduledEnd = b.scheduledEnd ? new Date(b.scheduledEnd).toISOString() : null;
  if (m.scheduledStart && isNaN(Date.parse(m.scheduledStart))) return res.status(400).json({ error: "Date de début invalide." });
  if (m.scheduledEnd && isNaN(Date.parse(m.scheduledEnd))) return res.status(400).json({ error: "Date de fin invalide." });
  if (m.scheduledStart && m.scheduledEnd && Date.parse(m.scheduledEnd) <= Date.parse(m.scheduledStart))
    return res.status(400).json({ error: "La fin de la maintenance doit être postérieure au début." });
  m.updatedAt = new Date().toISOString(); m.updatedBy = req.user.id;
  save();
  if (b.notify) { try { broadcastMaintenanceNotice(m); } catch (e) {} }
  audit(req.user, "CONFIG_CHANGED", "Platform", "maintenance", { enabled: m.enabled, scheduledStart: m.scheduledStart, scheduledEnd: m.scheduledEnd, notified: !!b.notify, platform: true });
  res.json({ enabled: !!m.enabled, message: m.message || "", scheduledStart: m.scheduledStart || null, scheduledEnd: m.scheduledEnd || null, status: maintenanceState() });
});
router.put("/platform-branding", allow("SADM"), (req, res) => {
  const p = platformCfg(); const b = req.body || {};
  if (b.appName !== undefined) p.appName = String(b.appName).slice(0, 40) || "SGRHP";
  if (b.appLogo !== undefined) {
    if (b.appLogo && !/^data:image\/(png|jpeg|svg\+xml);base64,/.test(b.appLogo) && !/^data:image\/svg\+xml,/.test(b.appLogo) && b.appLogo.length > 0)
      return res.status(400).json({ error: "Logo d'application invalide (image PNG/JPEG/SVG en data-URL attendue)" });
    if (b.appLogo && b.appLogo.length > 300000) return res.status(400).json({ error: "Logo trop volumineux (max ~200 Ko)" });
    p.appLogo = b.appLogo;
  }
  // Répercute sur la config de marque pour les consommateurs existants.
  try { const s = require("./settings").settings(); s.branding.appName = p.appName; } catch (e) {}
  save();
  audit(req.user, "CONFIG_CHANGED", "Platform", "appName", { appName: p.appName });
  res.json({ appName: p.appName });
});
router.get("/features-catalogue", allow("SADM"), (req, res) => res.json(FEATURE_CATALOGUE));
router.get("/legal-forms", allow("SADM"), (req, res) => res.json(LEGAL_FORMS));

router.get("/", allow("SADM"), (req, res) => {
  res.json(tenants().map(t => ({ ...t,
    employees: db.employees.filter(e => e.tenantId === t.id).length,
    users: db.users.filter(u => u.tenantId === t.id).length })));
});

/* ---------------- SADM : utilisateurs par tenant + suspendre / déconnecter ---------------- */
router.get("/users", allow("SADM"), (req, res) => {
  const tmap = {}; (db.tenants || []).forEach(t => { tmap[t.id] = t.name || t.id; });
  const tid = req.query.tenantId;
  let list = (db.users || []).filter(u => u.role !== "SADM" && isRecentlyActive(u.id));
  if (tid) list = list.filter(u => (u.tenantId || "t1") === tid);
  const out = list.map(u => ({ id: u.id, fullName: u.fullName, email: u.email, role: u.role, tenantId: u.tenantId || "t1", tenantName: tmap[u.tenantId || "t1"] || (u.tenantId || "t1"), active: u.active !== false, connected: true, lastLoginAt: u.lastLoginAt || null }))
    .sort((a, b) => String(a.tenantName).localeCompare(String(b.tenantName)) || String(a.fullName || "").localeCompare(String(b.fullName || "")));
  res.json({ tenants: (db.tenants || []).map(t => ({ id: t.id, name: t.name || t.id })), users: out });
});
router.post("/users/:id/pause", allow("SADM"), (req, res) => {
  const u = (db.users || []).find(x => x.id === req.params.id); if (!u || u.role === "SADM") return res.status(404).json({ error: "Utilisateur introuvable" });
  const paused = (req.body && req.body.paused) !== false;
  u.active = !paused; if (paused) { u.tokenVersion = (u.tokenVersion || 0) + 1; try { markOffline(u.id); } catch (e) {} } // suspendre coupe la session en cours et retire de la liste des connectés
  save(); audit(req.user, paused ? "USER_SUSPENDED" : "USER_REACTIVATED", "User", u.id, { tenant: u.tenantId });
  res.json({ id: u.id, active: u.active });
});
router.post("/users/:id/disconnect", allow("SADM"), (req, res) => {
  const u = (db.users || []).find(x => x.id === req.params.id); if (!u || u.role === "SADM") return res.status(404).json({ error: "Utilisateur introuvable" });
  u.tokenVersion = (u.tokenVersion || 0) + 1; try { markOffline(u.id); } catch (e) {} save(); // invalide les jetons + retire de la liste des connectés (le compte reste actif)
  audit(req.user, "USER_DISCONNECTED", "User", u.id, { tenant: u.tenantId });
  res.json({ id: u.id, ok: true });
});

const demo = require("../demo");
// --- Comptes de démonstration (SADM) ---
router.get("/demo/quota", allow("SADM"), (req, res) => {
  res.json({ used: demo.activeDemoCount(), max: demo.MAX_DEMOS, remaining: Math.max(0, demo.MAX_DEMOS - demo.activeDemoCount()) });
});
router.post("/demo", allow("SADM"), (req, res) => {
  const b = req.body || {};
  try {
    const r = demo.createDemo({ days: b.days, employeeCount: b.employeeCount, companyName: b.companyName, adminEmail: b.adminEmail, adminPassword: b.adminPassword }, req.user);
    audit(req.user, "CREATED", "DemoTenant", r.tenant.id, { expiresAt: r.expiresAt, employees: r.employees });
    res.status(201).json(r);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || "Erreur lors de la creation du compte demo" });
  }
});
router.post("/demo/:id/populate", allow("SADM"), (req, res) => {
  try {
    const r = demo.populateDemo(req.params.id, (req.body || {}).target);
    audit(req.user, "UPDATED", "DemoTenant", req.params.id, { populatedTo: r.total, added: r.added });
    res.json(r);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.post("/demo/:id/extend", allow("SADM"), (req, res) => {
  const exp = demo.extendDemo(req.params.id, (req.body || {}).days);
  if (!exp) return res.status(404).json({ error: "Compte démo introuvable" });
  audit(req.user, "UPDATED", "DemoTenant", req.params.id, { demoExpiresAt: exp });
  res.json({ id: req.params.id, demoExpiresAt: exp });
});
router.post("/demo/:id/purge", allow("SADM"), (req, res) => {
  const r = demo.purgeDemo(req.params.id);
  if (!r.ok) return res.status(404).json({ error: "Compte démo introuvable" });
  audit(req.user, "DELETED", "DemoTenant", req.params.id, r);
  res.json(r);
});

router.get("/:id", allow("SADM"), (req, res) => {
  const t = tenants().find(x => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: "Tenant introuvable" });
  res.json(t);
});

function validate(b, { partial } = {}) {
  const req = ["name", "legalForm", "rccm", "niu", "hqCity", "legalRep", "email"];
  if (!partial) for (const f of req) if (!b[f] || !String(b[f]).trim()) return `Champ obligatoire manquant : ${f}`;
  if (b.legalForm && !LEGAL_FORMS.includes(b.legalForm)) return `Forme juridique inconnue : ${b.legalForm}`;
  if (b.niu && !NIU_RE.test(b.niu)) return "NIU invalide (format attendu : 1 lettre + 12 chiffres + 1 lettre, ex. M10300015976N)";
  if (b.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(b.email)) return "Email invalide";
  if (b.shareCapital !== undefined && b.shareCapital !== "" && !(Number(String(b.shareCapital).replace(/\s/g, "")) >= 0))
    return "Capital social invalide";
  if (b.logo && !/^data:image\/(png|jpeg|svg\+xml);base64,/.test(b.logo) && b.logo.length)
    return "Logo invalide (image PNG/JPEG/SVG en data-URL)";
  if (b.logo && b.logo.length > 300000) return "Logo trop volumineux (max ~200 Ko)";
  return null;
}

function apply(t, b) {
  const fields = ["name", "acronym", "legalForm", "rccm", "niu", "cnpsEmployer", "shareCapital",
    "sector", "hqAddress", "hqCity", "bp", "phone", "email", "legalRep", "legalRepTitle", "logo", "website"];
  for (const f of fields) if (b[f] !== undefined) t[f] = b[f];
}

router.post("/", allow("SADM"), (req, res) => {
  const b = req.body || {};
  const err = validate(b);
  if (err) return res.status(400).json({ error: err });
  if (tenants().find(x => x.niu && x.niu.toUpperCase() === String(b.niu).toUpperCase()))
    return res.status(409).json({ error: "Un tenant avec ce NIU existe déjà" });
  // Validate the initial administrator BEFORE creating anything, so a bad email or
  // password is reported instead of silently producing a company with no admin.
  const wantAdmin = !!(b.adminEmail && String(b.adminEmail).trim());
  let adminPw = null;
  if (wantAdmin) {
    if (!b.adminName || !String(b.adminName).trim()) return res.status(400).json({ error: "Nom de l'administrateur obligatoire" });
    if (!EMAIL_RE.test(normEmail(b.adminEmail))) return res.status(400).json({ error: "Email de l'administrateur invalide" });
    if (emailTaken(b.adminEmail)) return res.status(409).json({ error: "L'email de l'administrateur est déjà utilisé par un autre compte" });
    adminPw = b.adminPassword || tempPassword();
    const pwErr = passwordPolicy(adminPw);
    if (pwErr) return res.status(400).json({ error: "Mot de passe administrateur : " + pwErr });
  }
  const t = { id: id("ten"), status: "ACTIVE", createdAt: new Date().toISOString(), createdBy: req.user.id,
    modules: MODULES.filter(m => m.core).map(m => m.key),   // HR + Careers on by default
    legalRepTitle: b.legalRepTitle || "Directeur Général" };
  apply(t, b);
  // enabled modules from the form (core stay on)
  if (Array.isArray(b.modules)) t.modules = [...new Set([...MODULES.filter(m => m.core).map(m => m.key),
    ...b.modules.filter(k => MODULES.some(m => m.key === k))])];
  tenants().push(t);
  require("../seed").seedTenantData(t.id);   // baseline referentials/conventions/config for the new tenant
  let adminInfo = null;
  if (wantAdmin) {
    const u = { id: id("usr"), tenantId: t.id, email: normEmail(b.adminEmail), fullName: String(b.adminName).trim(),
      role: "ADM", portfolioIds: [], active: true, confirmed: true,
      createdAt: new Date().toISOString() };
    issueOneTimePassword(u, adminPw); db.users.push(u);
    adminInfo = { email: u.email, tempPassword: b.adminPassword ? undefined : adminPw };
  }
  save();
  audit(req.user, "CREATED", "Tenant", t.id, { name: t.name, niu: t.niu, modules: t.modules, admin: !!adminInfo });
  try { require("../analytics").capture(req.user.id, "tenant_created", { tenantId: t.id, modules: t.modules, withAdmin: !!adminInfo }); } catch (e) {}
  res.status(201).json({ ...t, admin: adminInfo });
});

router.put("/:id", allow("SADM"), (req, res) => {
  const t = tenants().find(x => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: "Tenant introuvable" });
  const err = validate(req.body || {}, { partial: true });
  if (err) return res.status(400).json({ error: err });
  const before = { ...t };
  apply(t, req.body || {});
  save();
  audit(req.user, "UPDATED", "Tenant", t.id, { name: t.name });
  res.json(t);
});

router.put("/:id/modules", allow("SADM"), (req, res) => {
  const t = tenants().find(x => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: "Tenant introuvable" });
  const keys = (req.body?.modules || []).filter(k => MODULES.some(m => m.key === k));
  // core modules cannot be switched off
  t.modules = [...new Set([...MODULES.filter(m => m.core).map(m => m.key), ...keys])];
  save();
  audit(req.user, "CONFIG_CHANGED", "Tenant", t.id, { modules: t.modules });
  res.json({ id: t.id, modules: t.modules });
});

// Activer / désactiver des fonctionnalités pour un tenant (SADM).
router.put("/:id/features", allow("SADM"), (req, res) => {
  const t = tenants().find(x => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: "Tenant introuvable" });
  const valid = new Set(FEATURE_CATALOGUE.map(f => f.key));
  t.disabledFeatures = [...new Set((req.body?.disabledFeatures || []).filter(k => valid.has(k)))];
  save();
  audit(req.user, "CONFIG_CHANGED", "Tenant", t.id, { disabledFeatures: t.disabledFeatures });
  res.json({ id: t.id, disabledFeatures: t.disabledFeatures });
});

router.put("/:id/status", allow("SADM"), (req, res) => {
  const t = tenants().find(x => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: "Tenant introuvable" });
  const st = req.body?.status;
  if (!["ACTIVE", "SUSPENDED"].includes(st)) return res.status(400).json({ error: "Statut invalide" });
  t.status = st; save();
  audit(req.user, "CONFIG_CHANGED", "Tenant", t.id, { status: st });
  res.json({ id: t.id, status: st });
});

/* -------- Platform overview (dashboard) -------- */
router.get("/stats/overview", allow("SADM"), (req, res) => {
  const list = tenants();
  res.json({
    tenants: list.length,
    active: list.filter(t => t.status === "ACTIVE").length,
    suspended: list.filter(t => t.status === "SUSPENDED").length,
    totalUsers: db.users.filter(u => u.role !== "SADM").length,
    totalEmployees: db.employees.length,
    moduleAdoption: MODULES.map(m => ({ key: m.key, label: m.label,
      count: list.filter(t => (t.modules || []).includes(m.key)).length })),
    perTenant: list.map(t => ({ id: t.id, name: t.name, status: t.status,
      users: db.users.filter(u => (u.tenantId || "t1") === t.id && u.role !== "SADM").length,
      employees: db.employees.filter(e => (e.tenantId || "t1") === t.id).length,
      modules: (t.modules || []).length })),
  });
});

/* -------- Provision & manage a tenant's users -------- */
router.get("/:id/users", allow("SADM"), (req, res) => {
  const t = tenants().find(x => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: "Tenant introuvable" });
  res.json(db.users.filter(u => (u.tenantId || "t1") === t.id)
    .map(require("../rbac").publicUser));
});

/** Create a user (typically the first administrator) for a tenant. */
router.post("/:id/users", allow("SADM"), (req, res) => {
  const t = tenants().find(x => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: "Tenant introuvable" });
  const { role = "ADM", password } = req.body || {};
  const email = normEmail((req.body || {}).email), fullName = String((req.body || {}).fullName || "").trim();
  if (!email || !fullName) return res.status(400).json({ error: "Email et nom complet obligatoires" });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: "Email invalide" });
  if (!TENANT_ROLES.includes(role)) return res.status(400).json({ error: "Rôle invalide" });
  if (emailTaken(email)) return res.status(409).json({ error: "Cet email existe déjà" });
  const pw = password || tempPassword();   // temp password, the user changes it
  const pwErr = passwordPolicy(pw);
  if (pwErr) return res.status(400).json({ error: pwErr });
  const u = { id: id("usr"), tenantId: t.id, email, fullName, role, portfolioIds: [],
    password: null, active: true, confirmed: true, createdAt: new Date().toISOString() };
  issueOneTimePassword(u, pw);
  const mod = ROLE_MODULE[role];
  if (mod && (t.modules || []).includes(mod)) u.modules = [mod];
  db.users.push(u); save();
  audit(req.user, "CREATED", "User", u.id, { tenant: t.id, role, provisioned: true });
  try { require("../analytics").capture(req.user.id, "user_created", { tenantId: t.id, role, by: "SADM" }); } catch (e) {}
  res.status(201).json({ id: u.id, email: u.email, fullName: u.fullName, role: u.role,
    tempPassword: password ? undefined : pw });   // returned once so the SADM can hand it over
});

/** Reset a tenant user's password (returns the new temp password once). */
router.post("/:id/users/:uid/reset", allow("SADM"), (req, res) => {
  const t = tenants().find(x => x.id === req.params.id);
  const u = db.users.find(x => x.id === req.params.uid && (x.tenantId || "t1") === (t && t.id));
  if (!t || !u) return res.status(404).json({ error: "Utilisateur introuvable" });
  const pw = tempPassword("Reinit");
  issueOneTimePassword(u, pw); save();
  audit(req.user, "CONFIG_CHANGED", "User", u.id, { passwordReset: true, tenant: t.id });
  res.json({ tempPassword: pw });
});

/** Enable/disable a tenant user. */
router.put("/:id/users/:uid/status", allow("SADM"), (req, res) => {
  const t = tenants().find(x => x.id === req.params.id);
  const u = db.users.find(x => x.id === req.params.uid && (x.tenantId || "t1") === (t && t.id));
  if (!t || !u) return res.status(404).json({ error: "Utilisateur introuvable" });
  u.active = !!req.body.active; save();
  audit(req.user, "CONFIG_CHANGED", "User", u.id, { active: u.active, tenant: t.id });
  res.json({ id: u.id, active: u.active });
});

/* -------- Pricing catalogue (editable by SADM) -------- */
router.get("/config/pricing", allow("SADM"), (req, res) => res.json(pricingCfg()));
router.put("/config/pricing", allow("SADM"), (req, res) => {
  const p = pricingCfg(); const b = req.body || {};
  if (b.currency) p.currency = String(b.currency);
  if (Array.isArray(b.methods)) p.methods = b.methods.map(String).filter(Boolean);
  if (b.modules && typeof b.modules === "object") {
    for (const k of Object.keys(b.modules)) if (MODULES.some(m => m.key === k)) {
      const mm = b.modules[k] || {};
      p.modules[k] = {
        monthly: Number(String(mm.monthly != null ? mm.monthly : 0).replace(/\s/g, "")) || 0,
        yearly: Number(String(mm.yearly != null ? mm.yearly : 0).replace(/\s/g, "")) || 0,
      };
    }
  }
  save(); audit(req.user, "CONFIG_CHANGED", "Pricing", "pricing", {});
  res.json(p);
});

/* -------- Per-tenant, per-module licence (activate / renew) -------- */
router.put("/:id/license/:key", allow("SADM"), (req, res) => {
  const t = tenants().find(x => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: "Tenant introuvable" });
  const key = req.params.key;
  if (!MODULES.some(m => m.key === key)) return res.status(400).json({ error: "Module inconnu" });
  const b = req.body || {};
  const term = b.term === "monthly" ? "monthly" : "yearly";
  const startAt = b.startAt ? new Date(b.startAt).toISOString() : new Date().toISOString();
  const months = Number(b.months) > 0 ? Math.round(Number(b.months)) : (term === "yearly" ? 12 : 1);
  const endAt = addMonths(new Date(startAt), months).toISOString();
  const price = (b.priceXAF !== undefined && b.priceXAF !== "")
    ? (Number(String(b.priceXAF).replace(/\s/g, "")) || 0) : defaultPrice(key, term);
  t.licenses = t.licenses || {};
  const prev = t.licenses[key];
  const history = (prev && Array.isArray(prev.history)) ? prev.history : [];
  if (prev && prev.endAt) history.push({ term: prev.term, startAt: prev.startAt, endAt: prev.endAt,
    priceXAF: prev.priceXAF, method: prev.method, paid: prev.paid, archivedAt: new Date().toISOString(), by: req.user.fullName });
  t.licenses[key] = { term, startAt, endAt, months, priceXAF: price, method: b.method || "",
    paid: !!b.paid, note: b.note || "", updatedAt: new Date().toISOString(), updatedBy: req.user.id, history };
  t.modules = [...new Set([...(t.modules || []), key])];   // licensing implies activation
  save();
  audit(req.user, "CONFIG_CHANGED", "Tenant", t.id, { license: key, term, endAt, priceXAF: price, paid: !!b.paid });
  res.json({ module: key, license: t.licenses[key], modules: t.modules, status: licStatus(t.licenses[key]) });
});

/* Deactivate a module licence (keeps history; core modules can't be removed). */
router.delete("/:id/license/:key", allow("SADM"), (req, res) => {
  const t = tenants().find(x => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: "Tenant introuvable" });
  const key = req.params.key;
  if (MODULES.find(m => m.key === key && m.core)) return res.status(400).json({ error: "Module de base - non désactivable" });
  t.modules = (t.modules || []).filter(k => k !== key);
  if (t.licenses && t.licenses[key]) { t.licenses[key].cancelledAt = new Date().toISOString(); }
  save();
  audit(req.user, "CONFIG_CHANGED", "Tenant", t.id, { licenseCancelled: key });
  res.json({ id: t.id, modules: t.modules });
});

/* -------- Legal documents (Terms / Privacy), editable by SADM -------- */
function legalCfg() { const s = db.settings = db.settings || {}; if (!s.legal) s.legal = {}; return s.legal; }
router.get("/config/legal", allow("SADM"), (req, res) => res.json(legalCfg()));
router.put("/config/legal", allow("SADM"), (req, res) => {
  const b = req.body || {};
  const doc = b.doc, lang = b.lang;
  if (!["tos", "privacy"].includes(doc)) return res.status(400).json({ error: "Document invalide (tos|privacy)" });
  if (!["fr", "en"].includes(lang)) return res.status(400).json({ error: "Langue invalide (fr|en)" });
  const L = legalCfg();
  L[doc] = L[doc] || {};
  L[doc][lang] = String(b.content != null ? b.content : "");
  L[doc].updatedAt = new Date().toISOString();
  L[doc].updatedBy = req.user.id;
  save();
  audit(req.user, "CONFIG_CHANGED", "Legal", doc, { lang });
  res.json(L);
});
router.delete("/config/legal/:doc", allow("SADM"), (req, res) => {
  const doc = req.params.doc;
  if (!["tos", "privacy"].includes(doc)) return res.status(400).json({ error: "Document invalide" });
  const L = legalCfg();
  const lang = req.query.lang;
  if (lang && ["fr", "en"].includes(lang) && L[doc]) { delete L[doc][lang]; }
  else { delete L[doc]; }                                   // remove the whole custom document -> revert to default
  save();
  audit(req.user, "CONFIG_CHANGED", "Legal", doc, { deleted: true, lang: lang || "all" });
  res.json(L);
});

/* -------- Subscription follow-up (all tenants) -------- */
router.get("/subscriptions/overview", allow("SADM"), (req, res) => {
  const cfg = pricingCfg();
  const rows = []; let mrr = 0, ayr = 0, unpaid = 0;
  const counts = { active: 0, expiring: 0, expired: 0, none: 0 };
  for (const t of tenants()) {
    for (const m of MODULES) {
      if (!(t.modules || []).includes(m.key)) continue;
      const lic = (t.licenses || {})[m.key];
      const st = licStatus(lic);
      counts[st.state] = (counts[st.state] || 0) + 1;
      if (lic) {
        if (lic.term === "monthly") mrr += Number(lic.priceXAF) || 0;
        if (lic.term === "yearly") ayr += Number(lic.priceXAF) || 0;
        if (!lic.paid) unpaid += Number(lic.priceXAF) || 0;
      }
      rows.push({ tenantId: t.id, tenantName: t.name, tenantStatus: t.status,
        module: m.key, moduleLabel: m.label, core: !!m.core,
        term: lic ? lic.term : null, startAt: lic ? lic.startAt : null, endAt: lic ? lic.endAt : null,
        priceXAF: lic ? lic.priceXAF : null, method: lic ? lic.method : null, paid: lic ? !!lic.paid : null,
        state: st.state, daysLeft: st.daysLeft });
    }
  }
  rows.sort((a, b) => (a.daysLeft == null) - (b.daysLeft == null) || (a.daysLeft || 0) - (b.daysLeft || 0));
  res.json({ currency: cfg.currency, methods: cfg.methods, pricing: cfg.modules, counts,
    revenue: { monthlyRecurringXAF: mrr, yearlyContractsXAF: ayr, annualizedXAF: mrr * 12 + ayr, unpaidXAF: unpaid },
    rows });
});

/* -------- Platform super-administrators (SADM) management -------- */
router.get("/superadmins/list", allow("SADM"), (req, res) => {
  res.json(db.users.filter(u => u.role === "SADM").map(u => ({
    id: u.id, email: u.email, fullName: u.fullName, active: u.active !== false,
    twoFactor: !!u.totpSecret, self: u.id === req.user.id })));
});
router.post("/superadmins", allow("SADM"), (req, res) => {
  const { password } = req.body || {};
  const email = normEmail((req.body || {}).email), fullName = String((req.body || {}).fullName || "").trim();
  if (!email || !fullName) return res.status(400).json({ error: "Email et nom complet obligatoires" });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: "Email invalide" });
  if (emailTaken(email))
    return res.status(409).json({ error: "Cet email existe déjà - utilisez « Promouvoir » pour lui donner le rôle super-admin." });
  const pw = password || tempPassword("Admin");
  const pwErr = passwordPolicy(pw);
  if (pwErr) return res.status(400).json({ error: pwErr });
  const u = { id: id("usr"), email, fullName, role: "SADM", tenantId: "platform",
    portfolioIds: [], password: null, active: true, createdAt: new Date().toISOString() };
  issueOneTimePassword(u, pw);
  db.users.push(u); save();
  audit(req.user, "CREATED", "User", u.id, { role: "SADM", platform: true });
  res.status(201).json({ id: u.id, email: u.email, fullName: u.fullName, tempPassword: password ? undefined : pw });
});
router.post("/superadmins/promote", allow("SADM"), (req, res) => {
  const email = ((req.body || {}).email || "").trim().toLowerCase();
  const u = db.users.find(x => (x.email || "").toLowerCase() === email);
  if (!u) return res.status(404).json({ error: "Aucun utilisateur avec cet email" });
  u.role = "SADM"; u.tenantId = "platform"; u.active = true; u.failedLogins = 0; u.lockedUntil = null;
  save();
  audit(req.user, "CONFIG_CHANGED", "User", u.id, { promotedTo: "SADM" });
  res.json({ id: u.id, email: u.email, fullName: u.fullName, role: u.role });
});
router.post("/superadmins/:uid/reset", allow("SADM"), (req, res) => {
  const u = db.users.find(x => x.id === req.params.uid && x.role === "SADM");
  if (!u) return res.status(404).json({ error: "Super-admin introuvable" });
  const pw = tempPassword("Reinit");
  issueOneTimePassword(u, pw); save();
  audit(req.user, "CONFIG_CHANGED", "User", u.id, { passwordReset: true, platform: true });
  res.json({ tempPassword: pw });
});
router.put("/superadmins/:uid/status", allow("SADM"), (req, res) => {
  const u = db.users.find(x => x.id === req.params.uid && x.role === "SADM");
  if (!u) return res.status(404).json({ error: "Super-admin introuvable" });
  const active = !!(req.body || {}).active;
  if (!active) {
    if (u.id === req.user.id) return res.status(400).json({ error: "Impossible de désactiver votre propre compte" });
    const others = db.users.filter(x => x.role === "SADM" && x.active !== false && x.id !== u.id).length;
    if (others < 1) return res.status(400).json({ error: "Au moins un super-admin actif est requis" });
  }
  u.active = active; save();
  audit(req.user, "CONFIG_CHANGED", "User", u.id, { active, platform: true });
  res.json({ id: u.id, active: u.active });
});

module.exports = { router, MODULES, LEGAL_FORMS, platformCfg, maintenanceState, broadcastMaintenanceNotice };
