const router = require("express").Router();
const { db, save, id } = require("../store");
const { allow } = require("../rbac");
const { mine, stamp } = require("../store");
const { audit } = require("../audit");
const { passwordPolicy, issueOneTimePassword } = require("../auth");

// A tenant admin never sees the platform super-administrator.
router.get("/", allow("ADM"), (req, res) =>
  res.json(mine(db.users, req).filter(u => u.role !== "SADM").map(require("../rbac").publicUser)));

// Resolve a manageable target: SADM manages any tenant account; ADM only its own
// tenant. A super-administrator account is never manageable through this API.
function targetUser(req, id) {
  const u = db.users.find(x => x.id === id);
  if (!u || u.role === "SADM") return null;
  if (req.user.role === "SADM") return u;
  if ((u.tenantId || "t1") === (req.user.tenantId || "t1")) return u;
  return null;
}
const _tenantUsers = (u) => db.users.filter(x => (x.tenantId || "t1") === (u.tenantId || "t1"));
const _tenantModules = (u) => { const t = (db.tenants || []).find(x => x.id === (u.tenantId || "t1")); return (t && t.modules) || []; };
const _grantModuleIfTenant = (u, key) => { if (_tenantModules(u).includes(key) && !((u.modules||[]).includes(key))) u.modules = [...new Set([...(u.modules||[]), key])]; };

router.post("/", allow("ADM"), (req, res) => {
  const { role, portfolioIds = [], password } = req.body || {};
  const email = String((req.body || {}).email || "").trim().toLowerCase();
  const fullName = String((req.body || {}).fullName || "").trim();
  if (!email || !fullName || !["GPF","CD","RJ","UI","ADM","RQ","RC","RS","RP"].includes(role) || !password)
    return res.status(400).json({ error: "Email, nom complet, rôle valide et mot de passe obligatoires" });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: "Email invalide" });
  if (db.users.find(u => String(u.email || "").toLowerCase() === email)) return res.status(409).json({ error: "Cet email existe déjà" });
  const pwErr = passwordPolicy(password);
  if (pwErr) return res.status(400).json({ error: pwErr });
  const mailer = require("../mailer");
  const smtpOn = !!(mailer.cfg(req) || {}).enabled;
  const u = stamp({ id: id("usr"), email, fullName, role, portfolioIds, active: true, confirmed: true }, req);
  issueOneTimePassword(u, password);   // chosen by the administrator: the user replaces it at first login
  if (role === "RQ") _grantModuleIfTenant(u, "quality");
  if (role === "RC") _grantModuleIfTenant(u, "accounting");
  if (role === "RS") _grantModuleIfTenant(u, "stock");
  if (role === "RP") _grantModuleIfTenant(u, "payroll");
  if (smtpOn) require("../auth").newConfirmToken(u);   // inactive until the user confirms by email
  db.users.push(u); save();
  audit(req.user, "CREATED", "User", u.id, { email, role, pendingConfirmation: smtpOn });
  try { require("../analytics").capture(req.user.id, "user_created", { tenantId: u.tenantId, role, by: "ADM" }); } catch (e) {}
  if (smtpOn) {
    const base = `${req.protocol}://${req.get("host")}`;
    try { mailer.trySend(u.email, "Confirmez votre compte SGRHP",
      `Bonjour ${u.fullName},\n\nUn compte SGRHP a été créé pour vous. Cliquez le lien ci-dessous pour l'activer :\n\n${base}/api/confirm?token=${u.confirmToken}\n\nCe lien expire dans 24 heures. Tant que le compte n'est pas confirmé, la connexion est impossible.`, u); } catch (e) {}
  }
  const { password: _, confirmToken: __, ...safe } = u;
  res.status(201).json({ ...safe, pendingConfirmation: smtpOn });
});
// ADM links portfolios to a GPF user (one GPF can hold several portfolios)
router.put("/:id/portfolios", allow("ADM", "SADM"), (req, res) => {
  const user = targetUser(req, req.params.id);
  if (!user) return res.status(404).json({ error: "Not found" });
  if (user.role !== "GPF" && !(user.extraRoles || []).includes("GPF")) return res.status(400).json({ error: "Portfolio assignment applies to GPF users only" });
  const ids = req.body?.portfolioIds || [];
  const invalid = ids.filter(i => !db.portfolios.find(p => p.id === i));
  if (invalid.length) return res.status(400).json({ error: "Unknown portfolios: " + invalid.join(",") });
  const before = user.portfolioIds;
  user.portfolioIds = [...new Set(ids)]; save();
  audit(req.user, "CONFIG_CHANGED", "User", user.id, { portfoliosBefore: before, portfoliosAfter: user.portfolioIds });
  res.json({ id: user.id, portfolioIds: user.portfolioIds });
});

// ADM grants access to optional modules (only those activated for the tenant).
router.put("/:id/modules", allow("ADM", "SADM"), (req, res) => {
  const user = targetUser(req, req.params.id);
  if (!user) return res.status(404).json({ error: "Utilisateur introuvable" });
  const activated = _tenantModules(user);
  const grantable = ["payroll", "accounting", "invoicing", "stock", "btp", "quality"]; // non-core, licence-gated
  const ids = (req.body && req.body.modules || []).filter(k => grantable.includes(k) && activated.includes(k));
  const before = user.modules || [];
  user.modules = [...new Set(ids)]; save();
  audit(req.user, "CONFIG_CHANGED", "User", user.id, { modulesBefore: before, modulesAfter: user.modules });
  res.json({ id: user.id, modules: user.modules });
});

// ADM enables / disables a user account (blocks login when disabled).
router.put("/:id/active", allow("ADM", "SADM"), (req, res) => {
  const u = targetUser(req, req.params.id);
  if (!u) return res.status(404).json({ error: "Utilisateur introuvable" });
  if (u.id === req.user.id) return res.status(400).json({ error: "Vous ne pouvez pas désactiver votre propre compte" });
  const active = !!(req.body && req.body.active);
  if (!active && u.role === "ADM" &&
      !_tenantUsers(u).some(x => x.role === "ADM" && x.active && x.id !== u.id))
    return res.status(400).json({ error: "Impossible : c'est le dernier administrateur actif du tenant" });
  u.active = active; save();
  audit(req.user, active ? "ENABLED" : "DISABLED", "User", u.id, { email: u.email });
  res.json({ id: u.id, active: u.active });
});

// ADM changes a user's role.
router.put("/:id/role", allow("ADM", "SADM"), (req, res) => {
  const u = targetUser(req, req.params.id);
  if (!u) return res.status(404).json({ error: "Utilisateur introuvable" });
  const role = req.body && req.body.role;
  if (!["GPF", "CD", "RJ", "UI", "ADM", "RQ", "RC", "RS", "RP"].includes(role)) return res.status(400).json({ error: "Rôle invalide" });
  if (u.role === "ADM" && role !== "ADM" &&
      !_tenantUsers(u).some(x => x.role === "ADM" && x.active && x.id !== u.id))
    return res.status(400).json({ error: "Impossible : c'est le dernier administrateur du tenant" });
  const before = u.role; u.role = role;
  u.extraRoles = (u.extraRoles || []).filter(r => r !== role); // le rôle principal ne reste pas en double
  if (role !== "GPF" && !u.extraRoles.includes("GPF")) u.portfolioIds = [];
  if (role === "RQ") _grantModuleIfTenant(u, "quality");
  if (role === "RC") _grantModuleIfTenant(u, "accounting");
  if (role === "RS") _grantModuleIfTenant(u, "stock");
  if (role === "RP") _grantModuleIfTenant(u, "payroll");
  save();
  audit(req.user, "ROLE_CHANGED", "User", u.id, { email: u.email, before, after: role });
  res.json({ id: u.id, role: u.role });
});
/* Rôles supplémentaires : un utilisateur garde son rôle principal et reçoit d'autres rôles (ex. un GPF qui a aussi
 * accès à la comptabilité = GPF + RC). Le module correspondant est ouvert automatiquement. ADM seulement. */
router.put("/:id/extra-roles", allow("ADM", "SADM"), (req, res) => {
  const u = targetUser(req, req.params.id);
  if (!u) return res.status(404).json({ error: "Utilisateur introuvable" });
  const ALL = ["GPF", "CD", "RJ", "UI", "ADM", "RQ", "RC", "RS", "RP"];
  const asked = Array.isArray(req.body && req.body.extraRoles) ? req.body.extraRoles : [];
  const bad = asked.filter(r => !ALL.includes(r)); if (bad.length) return res.status(400).json({ error: "Rôle invalide : " + bad.join(", ") });
  const before = u.extraRoles || [];
  u.extraRoles = [...new Set(asked.filter(r => r !== u.role))];
  const MOD = { RQ: "quality", RC: "accounting", RS: "stock", RP: "payroll" };
  for (const r of u.extraRoles) if (MOD[r]) _grantModuleIfTenant(u, MOD[r]);
  if (u.role !== "GPF" && !u.extraRoles.includes("GPF")) u.portfolioIds = [];
  u.tokenVersion = u.tokenVersion || 0; // la session en cours reste valide : les rôles sont relus à chaque requête
  save();
  audit(req.user, "ROLE_CHANGED", "User", u.id, { email: u.email, extraRoles: { before, after: u.extraRoles } });
  res.json({ id: u.id, role: u.role, extraRoles: u.extraRoles });
});

// ADM grants employee edit/delete capabilities to a user.
// ADM toggles a user's SMQ Manager flag (full rights on the Quality module).
router.put("/:id/smq", allow("ADM", "SADM"), (req, res) => {
  const u = targetUser(req, req.params.id);
  if (!u) return res.status(404).json({ error: "Utilisateur introuvable" });
  if (req.body.smqManager !== undefined) u.smqManager = !!req.body.smqManager;
  if (u.smqManager) _grantModuleIfTenant(u, "quality");
  save(); audit(req.user, "CONFIG_CHANGED", "User", u.id, { smqManager: u.smqManager });
  res.json({ id: u.id, smqManager: !!u.smqManager });
});
// ADM resets a user's password -> returns a one-time temporary password.
router.post("/:id/reset", allow("ADM", "SADM"), (req, res) => {
  const u = targetUser(req, req.params.id);
  if (!u) return res.status(404).json({ error: "Utilisateur introuvable" });
  const tmp = "Cible" + require("crypto").randomBytes(4).toString("hex") + new Date().getFullYear() + "!";
  issueOneTimePassword(u, tmp); save();
  audit(req.user, "CONFIG_CHANGED", "User", u.id, { passwordReset: true });
  res.json({ ok: true, tempPassword: tmp });
});
const EMP_CAPS = ["employee.edit", "employee.delete", "payroll.edit", "payroll.run", "payroll.livre", "payroll.cotisations", "payroll.compta"];
const STOCK_CAPS = ["stock.catalogue", "stock.tiers", "stock.achats", "stock.ventes", "stock.mouvements", "stock.transferts", "stock.depenses", "stock.comptes", "stock.rapports"];
const SMQ_CAPS = ["smq.processes", "smq.documents", "smq.axes", "smq.stakeholders", "smq.indicators", "smq.scope", "smq.clauses", "smq.policy", "smq.improvements", "smq.tracability", "smq.audits", "smq.risks", "smq.satisfaction", "smq.claims", "smq.competences", "smq.suppliers", "smq.equipment", "smq.reviews", "smq.conformity", "smq.admin"];
const ALL_CAPS = EMP_CAPS.concat(STOCK_CAPS).concat(SMQ_CAPS);
router.put("/:id/permissions", allow("ADM", "SADM"), (req, res) => {
  const u = targetUser(req, req.params.id);
  if (!u) return res.status(404).json({ error: "Utilisateur introuvable" });
  u.permissions = [...new Set((req.body.permissions || []).filter(p => ALL_CAPS.includes(p)))];
  save();
  audit(req.user, "CONFIG_CHANGED", "User", u.id, { permissions: u.permissions });
  res.json({ id: u.id, permissions: u.permissions });
});

module.exports = router;
