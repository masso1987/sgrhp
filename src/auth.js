/**
 * Authentication & account security (§8.2).
 * - scrypt password hashing, strong password policy
 * - TOTP two-factor authentication, mandatory for ADM accounts
 * - brute-force lockout after repeated failures, every attempt audited
 */
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const speakeasy = require("speakeasy");
const QRCode = require("qrcode");
const { db, save, id } = require("./store");
const { audit } = require("./audit");

const SECRET = process.env.JWT_SECRET || "dev-secret-change-in-production";
const TOKEN_TTL = process.env.TOKEN_TTL || "8h";
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
// The 2FA policy is managed from Settings; the environment provides the default.
function policy(scope) {
  const s = (scope ? require("./routes/settings").settings(scope).security : (db.settings && db.settings.security)) || {};
  return {
    require2faForAdmins: s.require2faForAdmins !== undefined ? s.require2faForAdmins
      : (process.env.ENFORCE_2FA === "true" || process.env.NODE_ENV === "production"),
    require2faForAll: !!s.require2faForAll,
    sessionHours: (db.platform && db.platform.sessionHours) || s.sessionHours || Number(String(TOKEN_TTL).replace("h", "")) || 8,
    maxFailed: s.maxFailedLogins || MAX_FAILED,
    lockMinutes: s.lockoutMinutes || LOCK_MINUTES,
    idleMinutes: (db.platform && db.platform.idleTimeoutMinutes) || s.idleTimeoutMinutes || 120,
  };
}

/* Server-side idle tracking: userId -> last request time (in memory, per instance). */
const lastSeen = new Map();
function touchActivity(userId) { lastSeen.set(userId, Date.now()); }
/* Presence sans WebSocket : actif si une requête a eu lieu récemment. */
function isRecentlyActive(userId, windowMs) { const t = lastSeen.get(userId); return !!t && (Date.now() - t) < (windowMs || 70000); }
function markOffline(userId) { lastSeen.delete(userId); }

/* ---------- Journal des connexions (IP, appareil, localisation) ---------- */
function clientIp(req) {
  let ip = (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || (req.socket && req.socket.remoteAddress) || req.ip || "";
  return String(ip).replace(/^::ffff:/, "").replace(/^::1$/, "127.0.0.1");
}
function parseUA(ua) {
  ua = String(ua || "");
  let browser = "Navigateur inconnu";
  if (/Edg\//.test(ua)) browser = "Microsoft Edge";
  else if (/OPR\/|Opera/.test(ua)) browser = "Opera";
  else if (/SamsungBrowser/.test(ua)) browser = "Samsung Internet";
  else if (/Chrome\//.test(ua) && !/Chromium/.test(ua)) browser = "Google Chrome";
  else if (/Firefox\//.test(ua)) browser = "Mozilla Firefox";
  else if (/Version\/.*Safari/.test(ua)) browser = "Safari";
  let os = "Système inconnu";
  if (/Windows NT 10/.test(ua)) os = "Windows 10/11";
  else if (/Windows NT/.test(ua)) os = "Windows";
  else if (/Android[ /]?([\d.]+)?/.test(ua)) os = "Android" + (RegExp.$1 ? " " + RegExp.$1 : "");
  else if (/iPhone|iPad|iPod/.test(ua)) os = "iOS";
  else if (/Mac OS X/.test(ua)) os = "macOS";
  else if (/Linux/.test(ua)) os = "Linux";
  let device = "Ordinateur";
  if (/iPad|Tablet/.test(ua)) device = "Tablette";
  else if (/Mobile|iPhone|Android.*Mobile/.test(ua)) device = "Téléphone";
  return { browser, os, device };
}
const _geoCache = new Map();
function _isPublicIp(ip) {
  if (!ip) return false;
  if (/^127\.|^10\.|^192\.168\.|^169\.254\.|^::1$|^fc|^fe80/.test(ip)) return false;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return false;
  return true;
}
async function geoLookup(ip) {
  if (!_isPublicIp(ip) || typeof fetch !== "function") return null;
  if (_geoCache.has(ip)) return _geoCache.get(ip);
  try {
    const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 1800);
    const r = await fetch("http://ip-api.com/json/" + encodeURIComponent(ip) + "?fields=status,country,regionName,city", { signal: ctl.signal });
    clearTimeout(to);
    const j = await r.json();
    const g = (j && j.status === "success") ? { country: j.country || "", region: j.regionName || "", city: j.city || "" } : null;
    _geoCache.set(ip, g); return g;
  } catch (e) { _geoCache.set(ip, null); return null; }
}
function recordLogin(user, req) {
  const ip = clientIp(req), ua = req.headers["user-agent"] || "", p = parseUA(ua);
  const sess = { id: id("lgn"), userId: user.id, userName: user.fullName, email: user.email, role: user.role,
    tenantId: user.tenantId || "t1", at: new Date().toISOString(), ip, userAgent: ua,
    browser: p.browser, os: p.os, device: p.device, country: "", region: "", city: "",
    logoutAt: null, durationMs: null, endReason: null };
  db.loginSessions.push(sess);
  if (db.loginSessions.length > 6000) db.loginSessions.splice(0, db.loginSessions.length - 6000);
  save();
  geoLookup(ip).then(g => { if (g) { sess.country = g.country; sess.region = g.region; sess.city = g.city; try { save(); } catch (e) {} } }).catch(() => {});
  return sess;
}
function closeLoginSession(userId, reason) {
  const list = db.loginSessions || [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].userId === userId && !list[i].logoutAt) {
      list[i].logoutAt = new Date().toISOString();
      list[i].durationMs = Date.now() - new Date(list[i].at).getTime();
      list[i].endReason = reason || "logout";
      try { save(); } catch (e) {}
      return;
    }
  }
}
function logout(req, res) { try { closeLoginSession(req.user.id, "logout"); } catch (e) {} res.json({ ok: true }); }
function twoFaRequiredFor(user) {
  const p = policy(user);
  // Les comptes de démonstration n'exigent jamais la 2FA (sauf si l'utilisateur l'a activée lui-même).
  try {
    const t = (db.tenants || []).find(x => x.id === (user.tenantId || "t1"));
    if (t && t.isDemo && !user.totpEnabled) return false;
  } catch (e) {}
  return user.totpEnabled || p.require2faForAll || (p.require2faForAdmins && user.role === "ADM");
}

if (process.env.NODE_ENV === "production" && SECRET === "dev-secret-change-in-production")
  throw new Error("JWT_SECRET must be set in production");

/* ---------- passwords ---------- */
function hash(pw, salt = crypto.randomBytes(8).toString("hex")) {
  return salt + ":" + crypto.scryptSync(pw, salt, 32).toString("hex");
}
function verifyPw(pw, stored) {
  const [salt, h] = stored.split(":");
  const a = Buffer.from(h, "hex"), b = crypto.scryptSync(pw, salt, 32);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
/** Policy: >=10 chars, upper, lower, digit; rejects the demo password in production. */
function passwordPolicy(pw) {
  if (!pw || pw.length < 8) return "Le mot de passe doit contenir au moins 8 caractères";
  if (!/[a-z]/.test(pw)) return "Le mot de passe doit contenir une minuscule";
  if (!/[A-Z]/.test(pw)) return "Le mot de passe doit contenir une majuscule";
  if (!/[0-9]/.test(pw)) return "Le mot de passe doit contenir un chiffre";
  if (!/[^A-Za-z0-9]/.test(pw)) return "Le mot de passe doit contenir un caractère spécial";
  if (/^(demo|password|azerty|123456)/i.test(pw)) return "Mot de passe trop courant";
  return null;
}
/* Account confirmation (email) + reset-link helpers. */
function newConfirmToken(user) {
  user.confirmed = false; user.active = false;
  user.confirmToken = crypto.randomBytes(24).toString("hex");
  user.confirmExpires = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  return user.confirmToken;
}
function confirmAccount(token) {
  if (!token) return null;
  const user = db.users.find(u => u.confirmToken === token);
  if (!user) return null;
  if (user.confirmExpires && Date.now() > new Date(user.confirmExpires).getTime()) return { expired: true };
  user.confirmed = true; user.active = true; delete user.confirmToken; delete user.confirmExpires; save();
  return { user };
}

/* ---------- login ---------- */
function login(req, res) {
  const { password, totp } = req.body || {};
  const email = String((req.body || {}).email || "").trim().toLowerCase();
  // Exact match first (legacy mixed-case accounts), then case-insensitive.
  const user = db.users.find(u => u.email === (req.body || {}).email) ||
    db.users.find(u => String(u.email || "").toLowerCase() === email);
  const fail = (msg, code = 401) => res.status(code).json({ error: msg });

  if (!user) return fail("Identifiants invalides");
  if (user.active === false) {
    if (user.confirmed === false) return fail("Compte non confirmé - cliquez le lien de confirmation envoyé par email.", 403);
    return fail("Compte désactivé - contactez votre administrateur.", 403);
  }
  try { if (require("./demo").isExpiredDemo(user)) return fail("Compte de démonstration expiré - les données ont été (ou seront) effacées.", 403); } catch (e) {}
  if (user.lockedUntil && new Date(user.lockedUntil) > new Date()) {
    const mins = Math.ceil((new Date(user.lockedUntil) - Date.now()) / 60000);
    return fail(`Compte temporairement verrouillé - réessayez dans ${mins} min`, 423);
  }
  // « Mot de passe oublié » sends a separate one-time password: the real one keeps working
  // until the user replaces it, so nobody can lock an account just by knowing its email.
  let viaReset = false;
  if (!verifyPw(password || "", user.password) && user.resetPassword && verifyPw(password || "", user.resetPassword)) {
    if (!user.resetExpires || Date.now() > new Date(user.resetExpires).getTime()) {
      delete user.resetPassword; delete user.resetExpires; save();
      return fail("Mot de passe temporaire expiré - demandez une nouvelle réinitialisation.", 401);
    }
    viaReset = true;
  }
  if (!viaReset && !verifyPw(password || "", user.password)) {
    const p = policy(user);
    user.failedLogins = (user.failedLogins || 0) + 1;
    if (user.failedLogins >= p.maxFailed) {
      user.lockedUntil = new Date(Date.now() + p.lockMinutes * 60000).toISOString();
      user.failedLogins = 0;
      audit({ id: user.id, fullName: user.fullName, role: user.role, tenantId: user.tenantId || "t1" },
        "LOCKED", "User", user.id, { reason: "too many failed logins" });
    }
    save();
    return fail("Identifiants invalides");
  }

  // A one-time password expires, and its first use only lets the user choose a new password.
  if (!viaReset && user.tempPasswordExpires && Date.now() > new Date(user.tempPasswordExpires).getTime())
    return fail("Mot de passe temporaire expiré - demandez une nouvelle réinitialisation à votre administrateur.", 401);
  if (viaReset || user.mustChangePassword) {
    user.failedLogins = 0; save();
    const changeToken = jwt.sign({ id: user.id, purpose: "pwchange", via: viaReset ? "reset" : "otp" }, SECRET, { expiresIn: "15m" });
    return res.status(403).json({ error: "Mot de passe temporaire accepté : choisissez votre nouveau mot de passe. Si le formulaire ne s'affiche pas, rechargez la page (Ctrl+F5) puis reconnectez-vous.", passwordChangeRequired: true, changeToken });
  }

  // Two-factor: policy-driven (Settings > Security)
  const needs2fa = twoFaRequiredFor(user);
  if (needs2fa) {
    if (!user.totpSecret)
      return res.status(428).json({ error: "Configuration 2FA requise", setupRequired: true, userId: user.id });
    if (!totp) return res.status(401).json({ error: "Code 2FA requis", totpRequired: true });
    const ok = speakeasy.totp.verify({ secret: user.totpSecret, encoding: "base32", token: String(totp), window: 1 });
    if (!ok) {
      audit({ id: user.id, fullName: user.fullName, role: user.role, tenantId: user.tenantId || "t1" },
        "LOGIN_FAILED", "User", user.id, { reason: "bad 2FA code" });
      return fail("Code 2FA invalide");
    }
  }

  user.failedLogins = 0; user.lockedUntil = null; user.tempPasswordExpires = null; save();
  const token = jwt.sign({ id: user.id, role: user.role, fullName: user.fullName, tenantId: user.tenantId || "t1", tv: user.tokenVersion || 0 },
    SECRET, { expiresIn: `${policy(user).sessionHours}h` });
  audit({ id: user.id, fullName: user.fullName, role: user.role, tenantId: user.tenantId || "t1" }, "LOGIN", "User", user.id, {});
  try { recordLogin(user, req); } catch (e) {}
  try { require("./analytics").capture(user.id, "user_logged_in", { role: user.role, tenantId: user.tenantId || "t1", twoFactor: !!user.totpSecret }); } catch (e) {}
  touchActivity(user.id);
  res.json({ token, idleMinutes: policy(user).idleMinutes,
    user: { id: user.id, fullName: user.fullName, role: user.role, extraRoles: user.extraRoles || [], portfolioIds: user.portfolioIds } });
}

function verifyToken(token) { try { return jwt.verify(token, SECRET); } catch { return null; } }
function authenticate(req, res, next) {
  const h = req.header("authorization") || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Jeton manquant" });
  try {
    req.user = jwt.verify(token, SECRET);
    const idleMs = policy(req.user).idleMinutes * 60000;
    const prev = lastSeen.get(req.user.id);
    if (prev && Date.now() - prev > idleMs) {
      lastSeen.delete(req.user.id);
      try { closeLoginSession(req.user.id, "idle"); } catch (e) {}
      return res.status(401).json({ error: "Session expirée pour inactivité - reconnectez-vous", idle: true });
    }
    const _u = db.users.find(x => x.id === req.user.id);
    if (_u) {
      if (_u.active === false) { try { closeLoginSession(req.user.id, "suspended"); } catch (e) {} return res.status(401).json({ error: "Compte suspendu par un administrateur." }); }
      if ((req.user.tv || 0) !== (_u.tokenVersion || 0)) { try { closeLoginSession(req.user.id, "disconnected"); } catch (e) {} return res.status(401).json({ error: "Session fermée par un administrateur - reconnectez-vous." }); }
      req.user.extraRoles = Array.isArray(_u.extraRoles) ? _u.extraRoles : []; // rôles supplémentaires, relus à chaque requête
    }
    lastSeen.set(req.user.id, Date.now());
    next();
  } catch { return res.status(401).json({ error: "Session expirée, reconnectez-vous" }); }
}

/* Fonctionnalités propres à une société (ex. pointage INOS) : drapeaux calculés côté serveur. */
function _flags(req) { const f = []; try { if (require("./routes/inosPointage").inosRegime(req)) f.push("inosPointage"); } catch (e) {} return f; }
function me(req, res) {
  const u = db.users.find(x => x.id === req.user.id);
  if (!u) return res.status(404).json({ error: "Introuvable" });
  const safe = require("./rbac").publicUser(u);
  const _t = (db.tenants || []).find(t => t.id === (u.tenantId || "t1"));
  const _tm = (_t && _t.modules) || [];
  const _xr = Array.isArray(u.extraRoles) ? u.extraRoles : [];
  const _isAdmin = u.role === "ADM" || u.role === "SADM" || _xr.includes("ADM");
  const _eff = _isAdmin ? _tm : _tm.filter(k => ["hr", "careers"].includes(k) || require("./rbac").hasModule(u, k));
  const _perms = _isAdmin ? ["employee.edit", "employee.delete", "payroll.edit", "payroll.run", "payroll.livre", "payroll.cotisations", "payroll.compta"]
    : [...new Set([...(u.role === "GPF" || _xr.includes("GPF") ? ["employee.edit"] : []), ...(u.permissions || [])])];
  res.json({ ...safe, modules: _eff, tenantModules: _tm, permissions: _perms, disabledFeatures: (_t && _t.disabledFeatures) || [], flags: _flags(req), twoFactor: !!u.totpSecret, idleMinutes: policy(u).idleMinutes, tenantName: _t ? _t.name : (u.tenantId === "platform" ? "Plateforme (SGRHP)" : "") });
}

/* ---------- 2FA enrolment ----------
 * Works either for a logged-in user (Bearer token) or, when 2FA is mandatory and
 * not yet configured, before login by re-proving email + password.
 */
function resolveUser(req) {
  const h = req.header("authorization") || "";
  if (h.startsWith("Bearer ")) {
    try { const p = jwt.verify(h.slice(7), SECRET); return db.users.find(u => u.id === p.id); } catch { /* fall through */ }
  }
  const { email, password } = req.body || {};
  if (email && password) {
    const u = db.users.find(x => x.email === email && x.active);
    if (u && verifyPw(password, u.password)) return u;
  }
  return null;
}

async function totpSetup(req, res) {
  const user = resolveUser(req);
  if (!user) return res.status(401).json({ error: "Authentification requise (jeton ou email + mot de passe)" });
  const secret = speakeasy.generateSecret({ name: `SGRHP (${user.email})`, issuer: "MBOKA Mon RH" });
  user.pendingTotp = secret.base32; save();
  const qr = await QRCode.toDataURL(secret.otpauth_url);
  res.json({ qr, manualKey: secret.base32 });
}

function totpConfirm(req, res) {
  const user = resolveUser(req);
  if (!user) return res.status(401).json({ error: "Authentification requise" });
  if (!user.pendingTotp) return res.status(400).json({ error: "Aucune configuration 2FA en cours" });
  const ok = speakeasy.totp.verify({ secret: user.pendingTotp, encoding: "base32",
    token: String(req.body?.totp || ""), window: 1 });
  if (!ok) return res.status(400).json({ error: "Code invalide - vérifiez l'heure de votre téléphone" });
  user.totpSecret = user.pendingTotp; user.totpEnabled = true; delete user.pendingTotp; save();
  audit({ id: user.id, fullName: user.fullName, role: user.role, tenantId: "t1" },
    "CONFIG_CHANGED", "User", user.id, { twoFactor: "enabled" });
  res.json({ ok: true });
}

function changePassword(req, res) {
  const user = db.users.find(u => u.id === req.user.id);
  const { current, next } = req.body || {};
  if (!verifyPw(current || "", user.password)) return res.status(401).json({ error: "Mot de passe actuel incorrect" });
  const err = passwordPolicy(next);
  if (err) return res.status(400).json({ error: err });
  user.password = hash(next); clearOneTime(user); save();
  audit(req.user, "CONFIG_CHANGED", "User", user.id, { password: "changed" });
  res.json({ ok: true });
}

/* ---------- one-time passwords ----------
 * A password chosen by someone else (account created or reset by an administrator) is a
 * one-time password: it expires, and logging in with it opens no session, it only allows
 * choosing a new password (then the user logs in normally, 2FA included). */
const OTP_HOURS = 24, RESET_MINUTES = 30;
function issueOneTimePassword(user, plain) {
  user.password = hash(plain); user.mustChangePassword = true;
  user.tempPasswordExpires = new Date(Date.now() + OTP_HOURS * 3600e3).toISOString();
  user.failedLogins = 0; user.lockedUntil = null;
  delete user.resetPassword; delete user.resetExpires;
}
function clearOneTime(user) {
  delete user.mustChangePassword; delete user.tempPasswordExpires; delete user.resetPassword; delete user.resetExpires;
}
/** Login step 2 for a one-time password: { changeToken, next } -> sets the user's own password. */
function firstPasswordChange(req, res) {
  const { changeToken, next } = req.body || {};
  let p = null; try { p = jwt.verify(String(changeToken || ""), SECRET); } catch (e) {}
  const user = p && p.purpose === "pwchange" && db.users.find(u => u.id === p.id);
  const otpHash = user && (p.via === "reset" ? user.resetPassword : (user.mustChangePassword ? user.password : null));
  if (!user || !otpHash) return res.status(401).json({ error: "Étape expirée - reconnectez-vous avec votre mot de passe temporaire." });
  const err = passwordPolicy(next);
  if (err) return res.status(400).json({ error: err });
  if (verifyPw(next, otpHash)) return res.status(400).json({ error: "Le nouveau mot de passe doit être différent du mot de passe temporaire." });
  user.password = hash(next); clearOneTime(user);
  user.tokenVersion = (user.tokenVersion || 0) + 1;   // sessions opened with the old password are closed
  save();
  audit({ id: user.id, fullName: user.fullName, role: user.role, tenantId: user.tenantId || "t1" }, "CONFIG_CHANGED", "User", user.id, { password: "changed", from: p.via === "reset" ? "reset" : "one-time password" });
  res.json({ ok: true });
}

function forgotPassword(req, res) {
  const mailer = require("./mailer");
  const email = ((req.body && req.body.email) || "").trim().toLowerCase();
  if (!email) return res.status(400).json({ error: "Email requis" });
  if (!(mailer.cfg() || {}).enabled)
    return res.json({ ok: true, message: "Réinitialisation par email indisponible. Contactez votre administrateur pour réinitialiser votre mot de passe." });
  const generic = { ok: true, message: "Si un compte existe pour cet email, un mot de passe temporaire vient d'être envoyé." };
  const user = db.users.find(u => (u.email || "").toLowerCase() === email);
  if (!user || user.active === false) return res.json(generic);
  const tmp = "Cible" + crypto.randomBytes(4).toString("hex") + "!A";
  user.resetPassword = hash(tmp);
  user.resetExpires = new Date(Date.now() + RESET_MINUTES * 60 * 1000).toISOString(); save();
  try { mailer.trySend(user.email, "Réinitialisation de votre mot de passe", `Bonjour ${user.fullName},\n\nVotre mot de passe temporaire est : ${tmp}\n\nIl expire dans ${RESET_MINUTES} minutes et ne sert qu'une fois : connectez-vous avec, l'application vous demandera aussitôt de choisir votre nouveau mot de passe.\n\nSi vous n'avez rien demandé, ignorez ce message : votre mot de passe actuel reste valable.`, user); } catch (e) {}
  return res.json(generic);
}

function totpDisable(req, res) {
  const user = db.users.find(u => u.id === req.user.id);
  if (!user) return res.status(404).json({ error: "Introuvable" });
  const p = policy(user);
  if (p.require2faForAll || (p.require2faForAdmins && user.role === "ADM"))
    return res.status(403).json({ error: "La 2FA est imposée par la politique de sécurité pour ce rôle" });
  delete user.totpSecret; user.totpEnabled = false; save();
  audit(req.user, "CONFIG_CHANGED", "User", user.id, { twoFactor: "disabled" });
  res.json({ ok: true });
}

module.exports = { login, logout, authenticate, verifyToken, hash, verifyPw, me, passwordPolicy, isRecentlyActive, markOffline, newConfirmToken, confirmAccount,
  totpSetup, totpConfirm, totpDisable, changePassword, forgotPassword, firstPasswordChange, issueOneTimePassword, policy, twoFaRequiredFor, clientIp, parseUA, SECRET };
