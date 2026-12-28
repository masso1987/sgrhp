const router = require("express").Router();
const { db } = require("../store");
const { allow } = require("../rbac");
const { audit, setModule, MODULE_LABELS } = require("../audit");

/* Rows this user may see. Non-platform roles only ever see their own tenant's activity,
   and never the super-administrator's actions. */
function visible(req) {
  let logs = db.audit || [];
  if (req.user.role !== "SADM") {
    const tid = req.user.tenantId || "t1";
    logs = logs.filter(l => (l.tenantId || "t1") === tid && l.role !== "SADM");
  }
  return logs;
}
// Entries written before the module was recorded: the module is deduced from the object type.
const LEGACY = [
  [/^(LOGIN|LOGIN_FAILED|LOCKED)$/, null, "connexion"],
  [null, /^(Pay|Payroll|Bulletin|Acompte|Dependent)/, "paie"], [null, /^Inos/, "pointage"],
  [null, /^(Acct|Accounting)/, "comptabilite"], [null, /^(Billing|Invoice)/, "facturation"],
  [null, /^Smq/, "qualite"], [null, /^Stock/, "stock"], [null, /^Btp/, "btp"], [null, /^(Insurance|Assur)/, "assurance"], [null, /^(DirectMessage|Message)/, "messagerie"],
  [null, /^(Career|Okr|Eval|Interview|Succession|Fiche|Avi|Leave|Amendment|SalaryAnalysis)/, "rh"],
  [null, /^(Employee|Portfolio|Document|Template|Referential|Convention|ContractType|SalaryElement|SalaryGrid|Decision|File|Ga)/, "gestion"],
  [null, /^(User|Settings|Tenant|DemoTenant|Platform|Legal|Backup|StorageBackend|Workflow|Mail|AuditLog)/, "administration"],
];
const moduleOf = (l) => {
  if (l.module) return l.module;
  for (const [a, o, m] of LEGACY) if ((a && a.test(l.action || "")) || (o && o.test(l.objectType || ""))) return m;
  return "autre";
};
const dayOf = (iso) => String(iso || "").slice(0, 10);
// IP addresses stay platform-only, as in the login history.


const shown = (req) => (l) => { const { ip, ...r } = l; r.module = moduleOf(l); if (req.user.role === "SADM" && ip) r.ip = ip; return r; };

const isView = (a) => a === "VIEWED";
const isDownload = (a) => a === "DOWNLOADED" || a === "EXPORTED";
const isDenied = (a) => a === "DENIED" || a === "LOGIN_FAILED" || a === "LOCKED";
const isLogin = (a) => /^LOGIN/.test(a || "");
const isChange = (a) => !isView(a) && !isDownload(a) && !isDenied(a) && !isLogin(a);

/* Server-side filters shared by the list, the statistics and the export. */
function filtered(req) {
  const { userId, action, objectType, module, from, to, q, kind, objectId } = req.query;
  const needle = String(q || "").trim().toLowerCase();
  return visible(req).filter(l => {
    if (userId && l.userId !== userId) return false;
    if (action && l.action !== action) return false;
    if (objectType && l.objectType !== objectType) return false;
    if (objectId && l.objectId !== objectId) return false;
    if (module && moduleOf(l) !== module) return false;
    if (from && dayOf(l.at) < from) return false;
    if (to && dayOf(l.at) > to) return false;
    if (kind === "changes" && !isChange(l.action)) return false;
    if (kind === "views" && !isView(l.action)) return false;
    if (kind === "downloads" && !isDownload(l.action)) return false;
    if (kind === "denied" && !isDenied(l.action)) return false;
    if (kind === "logins" && !isLogin(l.action)) return false;
    if (needle) {
      const hay = `${l.userName} ${l.role} ${l.action} ${l.objectType} ${l.objectId} ${l.route || ""} ${JSON.stringify(l.detail || "")}`.toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

// Filterable audit log (§4.1): user, action, object, module, date range. Newest first, last 200
// (kept as a plain list for the dashboards that read it).
router.get("/", allow("CD", "RJ", "ADM", "SADM"), (req, res) => {
  res.json([...filtered(req)].reverse().slice(0, 200).map(shown(req)));
});

// Paged search, with the lists used to fill the filters.
router.get("/search", allow("CD", "RJ", "ADM", "SADM"), (req, res) => {
  const all = visible(req);
  const rows = [...filtered(req)].reverse();
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const users = new Map();
  for (const l of all) if (l.userId && !users.has(l.userId)) users.set(l.userId, { id: l.userId, name: l.userName, role: l.role });
  res.json({
    total: rows.length, page, limit, rows: rows.slice((page - 1) * limit, page * limit).map(shown(req)),
    facets: {
      users: [...users.values()].sort((a, b) => String(a.name).localeCompare(String(b.name))),
      actions: [...new Set(all.map(l => l.action))].sort(),
      objectTypes: [...new Set(all.map(l => l.objectType).filter(Boolean))].sort(),
      modules: [...new Set(all.map(moduleOf))].sort().map(k => ({ key: k, label: MODULE_LABELS[k] || k })),
    },
  });
});

// Activity overview: per user, per module and per day (filters apply; default the last 30 days).
router.get("/stats", allow("CD", "RJ", "ADM", "SADM"), (req, res) => {
  if (!req.query.from) req.query.from = new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10);
  const rows = filtered(req);
  const byUser = new Map(), byModule = new Map(), byDay = new Map();
  for (const l of rows) {
    const k = l.userId || "?";
    if (!byUser.has(k)) byUser.set(k, { userId: l.userId, userName: l.userName, role: l.role, total: 0,
      changes: 0, views: 0, downloads: 0, denied: 0, modules: {}, last: null, lastAction: null });
    const u = byUser.get(k); u.total++;
    if (isView(l.action)) u.views++;
    else if (isDownload(l.action)) u.downloads++;
    else if (isDenied(l.action)) u.denied++;
    else if (isChange(l.action)) u.changes++;
    const m = moduleOf(l); u.modules[m] = (u.modules[m] || 0) + 1;
    if (!u.last || l.at > u.last) { u.last = l.at; u.lastAction = { action: l.action, objectType: l.objectType, module: m }; }
    if (!byModule.has(m)) byModule.set(m, { key: m, label: MODULE_LABELS[m] || m, total: 0, users: new Set(), changes: 0, views: 0, downloads: 0, denied: 0 });
    const mm = byModule.get(m); mm.total++; if (l.userId) mm.users.add(l.userId);
    if (isView(l.action)) mm.views++; else if (isDownload(l.action)) mm.downloads++;
    else if (isDenied(l.action)) mm.denied++; else if (isChange(l.action)) mm.changes++;
    const d = dayOf(l.at); byDay.set(d, (byDay.get(d) || 0) + 1);
  }
  res.json({
    from: req.query.from, to: req.query.to || null, total: rows.length,
    users: [...byUser.values()].sort((a, b) => b.total - a.total),
    modules: [...byModule.values()].map(m => ({ ...m, users: m.users.size })).sort((a, b) => b.total - a.total),
    days: [...byDay.entries()].sort().map(([day, n]) => ({ day, n })),
  });
});

// CSV export of the filtered log (Excel-friendly: BOM + semicolons).
router.get("/export.csv", allow("CD", "RJ", "ADM", "SADM"), (req, res) => {
  const rows = [...filtered(req)].reverse().slice(0, 50000);
  const sadm = req.user.role === "SADM";
  const cell = (v) => { let s = v == null ? "" : (typeof v === "object" ? JSON.stringify(v) : String(v));
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // no formulas when the file is opened in Excel
    return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const head = ["Date", "Utilisateur", "Rôle", "Module", "Action", "Objet", "Identifiant", "Route", ...(sadm ? ["Adresse IP"] : []), "Détail"];
  const lines = rows.map(l => [String(l.at || "").replace("T", " ").slice(0, 19), l.userName, l.role,
    MODULE_LABELS[moduleOf(l)] || moduleOf(l), l.action, l.objectType, l.objectId, l.route,
    ...(sadm ? [l.ip] : []), l.detail].map(cell).join(";"));
  // Exporting the log is itself an event worth knowing.
  audit(req.user, "EXPORTED", "AuditLog", null, { lignes: rows.length });
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="journal-audit-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send("\uFEFF" + [head.join(";"), ...lines].join("\r\n"));
});

// Page-view beacon from the web app: which screen of which module a user opened.
// The same screen opened again by the same user within 10 minutes is not recorded twice.
const lastView = new Map();
router.post("/view", (req, res) => {
  const b = req.body || {};
  const view = String(b.view || ""), mod = String(b.module || ""), label = String(b.label || "").slice(0, 80);
  if (!/^[a-z0-9_-]{1,40}$/i.test(view)) return res.status(400).json({ error: "Écran inconnu" });
  const key = req.user.id + "|" + view, now = Date.now();
  if (now - (lastView.get(key) || 0) < 10 * 60e3) return res.json({ ok: true, skipped: true });
  lastView.set(key, now);
  if (lastView.size > 20000) for (const [k, t] of lastView) if (now - t > 10 * 60e3) lastView.delete(k);
  setModule(mod);
  audit(req.user, "VIEWED", "Screen", view, label ? { "écran": label } : null);
  res.json({ ok: true });
});

// Historique des connexions (ADM: son organisation - SADM: tout, avec IP/localisation)
router.get("/logins", allow("ADM", "SADM"), (req, res) => {
  const sadm = req.user.role === "SADM";
  let rows = [...(db.loginSessions || [])].reverse();
  if (!sadm) { const tid = req.user.tenantId || "t1"; rows = rows.filter(l => (l.tenantId || "t1") === tid && l.role !== "SADM"); }
  if (req.query.userId) rows = rows.filter(l => l.userId === req.query.userId);
  const now = Date.now();
  rows = rows.slice(0, 400).map(l => {
    const base = { id: l.id, at: l.at, userName: l.userName, role: l.role, device: l.device, os: l.os, browser: l.browser,
      logoutAt: l.logoutAt, durationMs: l.durationMs != null ? l.durationMs : (l.logoutAt ? null : (now - new Date(l.at).getTime())),
      active: !l.logoutAt, endReason: l.endReason };
    if (sadm) Object.assign(base, { ip: l.ip, city: l.city, region: l.region, country: l.country, email: l.email, tenantId: l.tenantId, userAgent: l.userAgent });
    return base;
  });
  // petites stats
  const stats = { total: rows.length, active: rows.filter(r => r.active).length,
    users: new Set(rows.map(r => r.userName)).size };
  res.json({ rows, stats, scope: sadm ? "platform" : "tenant" });
});

module.exports = router;
