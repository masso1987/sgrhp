/**
 * Application settings managed from the interface (administrator only):
 *  - security  : 2FA policy, session duration, login lockout
 *  - smtp      : outgoing email server used for workflow notifications
 * Secrets are never returned to the client; changes are audited.
 */
const router = require("express").Router();
const { db, save, id } = require("../store");
const { allow } = require("../rbac");
const { audit } = require("../audit");
const mailer = require("../mailer");

const DEFAULTS = {
  security: {
    require2faForAdmins: process.env.ENFORCE_2FA === "true" || process.env.NODE_ENV === "production",
    require2faForAll: false,
    sessionHours: 8,
    maxFailedLogins: 5,
    lockoutMinutes: 15,
    idleTimeoutMinutes: 120,
  },
  email: {
    enabled: false, provider: "smtp", from: "SGRHP <no-reply@cible-rh.ci>",
    notifyOnWorkflow: true, notifyOnSla: true,
    smtp: { host: "", port: 587, secure: false, user: "", password: "" },
    ses: { region: "eu-west-1", smtpUser: "", smtpPass: "" },
    postmark: { serverToken: "" },
    mailgun: { region: "us", domain: "", smtpLogin: "", smtpPassword: "" },
    sendmail: { path: "/usr/sbin/sendmail" },
  },
  workflows: {
    employee_file: { label: "RH - Création / dossier d'un employé", enabled: true, steps: ["CD", "RJ"] },
    template_doc:  { label: "RH - Documents générés (modèles)", enabled: true, steps: ["CD", "RJ"] },
    amendment:     { label: "RH - Avenants au contrat", enabled: true, steps: ["CD", "RJ"] },
    avi:           { label: "RH - Attestation de virement irrévocable (AVI)", enabled: true, steps: ["CD", "RJ"] },
    contract_end:  { label: "RH - Lettre de fin de contrat (banque)", enabled: true, steps: ["RJ"] },
    leave:         { label: "RH - Congés & permissions", enabled: true, steps: ["CD"] },
    decision:      { label: "RH - Décisions & sanctions", enabled: false, steps: ["CD", "RJ"] },
    solde_tout_compte: { label: "RH - Solde de tout compte", enabled: false, steps: ["CD", "RJ"] },
    payroll_run:   { label: "Paie - Clôture d'une période de paie", enabled: false, steps: ["CD", "RJ"] },
    billing_sheet: { label: "Facturation - Annexe mensuelle", enabled: true, steps: ["CD"] },
    invoice:       { label: "Facturation - Facture", enabled: true, steps: ["CD"] },
    accounting_entry: { label: "Comptabilité - Écriture / pièce", enabled: false, steps: ["CD"] },
    stock_movement: { label: "Stock - Mouvements (entrée/sortie/transfert)", enabled: false, steps: ["CD"] },
    stock_po:      { label: "Stock - Bons de commande fournisseur", enabled: false, steps: ["CD", "RJ"] },
    quality_action: { label: "Qualité - Actions & améliorations", enabled: false, steps: ["RQ"] },
  },
  emailRecipients: { globalCC: "", byEvent: { submitted: "", validated: "", rejected: "", slaWarning: "", slaBreach: "", expiry: "" } },
  // Messages des notifications (application + e-mail). {{link}} = lien vers le portail ; la signature
  // (société + MBOKA Mon RH) est ajoutée automatiquement à chaque e-mail.
  emailTemplates: {
    submitted: { subjectFr: "[À valider] {{title}}", subjectEn: "[To approve] {{title}}",
      bodyFr: "Bonjour,\n\n{{initiator}} vous a transmis un document à valider :\n« {{title}} »\n\nÉtape : {{stageLabel}}\nDélai de traitement : {{sla}} heures ouvrées\n\nOuvrez la File de validation pour le consulter, puis validez-le ou rejetez-le en indiquant le motif.\n\n{{link}}",
      bodyEn: "Hello,\n\n{{initiator}} has sent you a document to approve:\n\"{{title}}\"\n\nStep: {{stageLabel}}\nTurnaround: {{sla}} business hours\n\nOpen the validation queue to review it, then approve it or reject it with a reason.\n\n{{link}}" },
    validated: { subjectFr: "[Validé] {{title}}", subjectEn: "[Approved] {{title}}",
      bodyFr: "Bonjour,\n\nLe document « {{title}} » a terminé son circuit de validation.\nIl est disponible dans Documents générés, prêt à être téléchargé ou imprimé.\n\n{{link}}",
      bodyEn: "Hello,\n\nThe document \"{{title}}\" has completed its approval circuit.\nIt is available in Generated documents, ready to download or print.\n\n{{link}}" },
    rejected: { subjectFr: "[À corriger] {{title}}", subjectEn: "[Needs changes] {{title}}",
      bodyFr: "Bonjour,\n\nLe document « {{title}} » a été rejeté par : {{validatorLabel}}.\n\nMotif : {{reason}}\n\nCorrigez le dossier puis soumettez-le à nouveau ; un nouveau cycle de validation démarrera.\n\n{{link}}",
      bodyEn: "Hello,\n\nThe document \"{{title}}\" was rejected by: {{validatorLabel}}.\n\nReason: {{reason}}\n\nPlease correct it and submit it again; a new approval cycle will start.\n\n{{link}}" },
    slaWarning: { subjectFr: "[Rappel] {{title}} attend votre décision", subjectEn: "[Reminder] {{title}} is waiting for your decision",
      bodyFr: "Bonjour,\n\nLe document « {{title}} » attend une décision à l'étape {{stageLabel}} depuis {{elapsed}} heures ouvrées.\nLe délai de 48 heures sera bientôt atteint.\n\nMerci de le traiter dans la File de validation.\n\n{{link}}",
      bodyEn: "Hello,\n\nThe document \"{{title}}\" has been waiting at the {{stageLabel}} step for {{elapsed}} business hours.\nThe 48-hour deadline is close.\n\nPlease handle it in the validation queue.\n\n{{link}}" },
    slaBreach: { subjectFr: "[En retard] {{title}} : délai de 48 h dépassé", subjectEn: "[Overdue] {{title}}: 48-hour deadline passed",
      bodyFr: "Bonjour,\n\nLe délai de validation de 48 heures est dépassé pour « {{title}} » : {{elapsed}} heures ouvrées à l'étape {{stageLabel}}.\n\nMerci de le traiter en priorité.\n\n{{link}}",
      bodyEn: "Hello,\n\nThe 48-hour approval deadline has passed for \"{{title}}\": {{elapsed}} business hours at the {{stageLabel}} step.\n\nPlease handle it as a priority.\n\n{{link}}" },
    expiry: { subjectFr: "[Échéance] {{document}} - {{employee}}", subjectEn: "[Expiry] {{document}} - {{employee}}",
      bodyFr: "Bonjour,\n\nLe document « {{document}} » de {{employee}} ({{portfolio}}) {{state}} (échéance : {{date}}).\n\nPensez à préparer son renouvellement et à déposer la nouvelle pièce dans le dossier du salarié.\n\n{{link}}",
      bodyEn: "Hello,\n\nThe document \"{{document}}\" of {{employee}} ({{portfolio}}) {{state}} (due: {{date}}).\n\nPlease prepare its renewal and upload the new document to the employee's file.\n\n{{link}}" },
  },
  branding: {
    theme: "emerald",
    appName: "MBOKA Mon RH",
    tagline: "Cible RH Emploi S.A.",
    company: { name: "", address: "", city: "", niu: "", employerNo: "", dipe: "", dg: "", dga: "", aviRefPrefix: "" },
    logo: "",                       // small data-URL, optional
    colors: {
      primary: "#1e3a5f", accent: "#e8833a", bg: "#f4f6f9",
      sidebar: "#ffffff", text: "#1f2937",
    },
    // optional accent override per interface section (falls back to accent)
    sectionColors: {
      dash: "", employees: "", queue: "", career: "", reports: "",
      grid: "", fiches: "", dataio: "", params: "", settings: "",
    },
    density: "comfortable",         // comfortable | compact
    letterhead: {
      mode: "fields",               // fields | image (défaut par document)
      headerImage: "", footerImage: "", headerHeight: 80, footerHeight: 50,
      company: { name: "", address: "", city: "", phone: "", email: "", rccm: "", niu: "", capital: "", website: "" },
      bank: { name: "", holder: "", code: "", guichet: "", account: "", cle: "", swift: "" },
      legal: "", showPage: true, accent: "", tagline: "",
    },
  },
};

/* Settings are per company. The founding tenant "t1" keeps the original top-level record
 * (db.settings, which also holds platform-wide keys); every other tenant gets its own record
 * under db.settings.byTenant, started from the defaults so a new company never sees or
 * edits another company's configuration. `scope` is a tenant id, a request, a user or any
 * record carrying a tenantId; without one, the founding tenant's settings are returned. */
function tenantOf(scope) {
  const tid = (scope && typeof scope === "object" ? (scope.user ? scope.user.tenantId : scope.tenantId) : scope) || "t1";
  return tid === "platform" ? "t1" : tid;   // the super-administrator works on the platform (founding) record
}
function blank(tid) {
  const s = JSON.parse(JSON.stringify(DEFAULTS));
  const t = (db.tenants || []).find(x => x.id === tid);
  s.branding.tagline = (t && t.name) || "";
  s.branding.company.name = (t && t.name) || "";
  return s;
}
function settings(scope) {
  if (!db.settings) db.settings = JSON.parse(JSON.stringify(DEFAULTS));
  const tid = tenantOf(scope);
  let s = db.settings;
  if (tid !== "t1") {
    const all = db.settings.byTenant = db.settings.byTenant || {};
    s = all[tid] = all[tid] || blank(tid);
  }
  for (const k of Object.keys(DEFAULTS))
    s[k] = { ...DEFAULTS[k], ...(s[k] || {}) };
  // The application name belongs to the platform (super-administrator), not to a tenant.
  if (s !== db.settings) s.branding.appName = (db.settings.branding || {}).appName || DEFAULTS.branding.appName;
  return s;
}

/** Public read: password masked. */
router.get("/", allow("ADM"), (req, res) => {
  const s = settings(req);
  const MASK = "********";
  const em = JSON.parse(JSON.stringify(s.email));
  if (em.smtp && em.smtp.password) em.smtp.password = MASK;
  if (em.ses && em.ses.smtpPass) em.ses.smtpPass = MASK;
  if (em.postmark && em.postmark.serverToken) em.postmark.serverToken = MASK;
  if (em.mailgun && em.mailgun.smtpPassword) em.mailgun.smtpPassword = MASK;
  res.json({ security: s.security, email: em,
    // Modèles tels qu'ils seront envoyés (anciens modèles par défaut « - SGRHP » remplacés par les nouveaux).
    emailTemplates: Object.fromEntries(Object.keys(Object.assign({}, DEFAULTS.emailTemplates, s.emailTemplates || {}))
      .map(k => [k, require("../mailer").templateFor(k, req) || (s.emailTemplates || {})[k]])),
    emailRecipients: s.emailRecipients,
    workflows: s.workflows, branding: s.branding });
});

router.put("/security", allow("ADM"), (req, res) => {
  const s = settings(req);
  const b = req.body || {};
  const before = { ...s.security };
  if (b.sessionHours !== undefined && !(b.sessionHours >= 1 && b.sessionHours <= 24))
    return res.status(400).json({ error: "La durée de session doit être comprise entre 1 et 24 heures" });
  if (b.maxFailedLogins !== undefined && !(b.maxFailedLogins >= 3 && b.maxFailedLogins <= 20))
    return res.status(400).json({ error: "Le nombre d'échecs autorisés doit être compris entre 3 et 20" });
  if (b.idleTimeoutMinutes !== undefined && !(b.idleTimeoutMinutes >= 5 && b.idleTimeoutMinutes <= 480))
    return res.status(400).json({ error: "Le délai d'inactivité doit être compris entre 5 et 480 minutes" });
  Object.assign(s.security, {
    require2faForAdmins: b.require2faForAdmins ?? s.security.require2faForAdmins,
    require2faForAll: b.require2faForAll ?? s.security.require2faForAll,
    sessionHours: b.sessionHours ?? s.security.sessionHours,
    maxFailedLogins: b.maxFailedLogins ?? s.security.maxFailedLogins,
    lockoutMinutes: b.lockoutMinutes ?? s.security.lockoutMinutes,
    idleTimeoutMinutes: b.idleTimeoutMinutes ?? s.security.idleTimeoutMinutes,
  });
  save();
  audit(req.user, "CONFIG_CHANGED", "Settings", "security", { before, after: s.security });
  res.json(s.security);
});

const EMAILRE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
function mergeSecret(next, cur) { return (next && next !== "********") ? next : cur; }

router.put("/email", allow("ADM"), (req, res) => {
  const s = settings(req);
  const b = req.body || {};
  const before = { provider: s.email.provider, enabled: s.email.enabled };
  const providers = ["smtp", "ses", "postmark", "mailgun", "sendmail"];
  if (b.provider && !providers.includes(b.provider)) return res.status(400).json({ error: "Fournisseur inconnu" });
  // « sendmail » lance un programme du serveur partagé : réservé au super-administrateur.
  if (b.provider === "sendmail" && req.user.role !== "SADM" && s.email.provider !== "sendmail")
    return res.status(403).json({ error: "Le fournisseur sendmail est réservé à la plateforme. Choisissez SMTP, SES, Postmark ou Mailgun." });
  s.email.enabled = b.enabled ?? s.email.enabled;
  s.email.provider = b.provider ?? s.email.provider;
  if (b.from !== undefined) s.email.from = b.from;
  if (b.notifyOnWorkflow !== undefined) s.email.notifyOnWorkflow = !!b.notifyOnWorkflow;
  if (b.notifyOnSla !== undefined) s.email.notifyOnSla = !!b.notifyOnSla;
  if (b.smtp) Object.assign(s.email.smtp, { host: b.smtp.host ?? s.email.smtp.host,
    port: b.smtp.port ?? s.email.smtp.port, secure: b.smtp.secure ?? s.email.smtp.secure,
    user: b.smtp.user ?? s.email.smtp.user, password: mergeSecret(b.smtp.password, s.email.smtp.password) });
  if (b.ses) Object.assign(s.email.ses, { region: b.ses.region ?? s.email.ses.region,
    smtpUser: b.ses.smtpUser ?? s.email.ses.smtpUser, smtpPass: mergeSecret(b.ses.smtpPass, s.email.ses.smtpPass) });
  if (b.postmark) s.email.postmark.serverToken = mergeSecret(b.postmark.serverToken, s.email.postmark.serverToken);
  if (b.mailgun) Object.assign(s.email.mailgun, { region: b.mailgun.region ?? s.email.mailgun.region,
    domain: b.mailgun.domain ?? s.email.mailgun.domain, smtpLogin: b.mailgun.smtpLogin ?? s.email.mailgun.smtpLogin,
    smtpPassword: mergeSecret(b.mailgun.smtpPassword, s.email.mailgun.smtpPassword) });
  // Le chemin du programme sendmail n'est plus réglable (fixé dans mailer.js).
  // basic provider-specific validation when enabling
  if (s.email.enabled) {
    if (s.email.provider === "smtp" && !s.email.smtp.host) return res.status(400).json({ error: "Serveur SMTP requis" });
    if (s.email.provider === "ses" && !s.email.ses.smtpUser) return res.status(400).json({ error: "Identifiants SMTP SES requis" });
    if (s.email.provider === "postmark" && !s.email.postmark.serverToken) return res.status(400).json({ error: "Server Token Postmark requis" });
    if (s.email.provider === "mailgun" && (!s.email.mailgun.domain || !s.email.mailgun.smtpLogin)) return res.status(400).json({ error: "Domaine et identifiants Mailgun requis" });
  }
  save(); mailer.reset();
  audit(req.user, "CONFIG_CHANGED", "Settings", "email", { before, after: { provider: s.email.provider, enabled: s.email.enabled } });
  res.json({ ok: true, provider: s.email.provider, enabled: s.email.enabled });
});

router.put("/email/templates", allow("ADM"), (req, res) => {
  const s = settings(req);
  const b = req.body || {};
  for (const key of Object.keys(s.emailTemplates)) {
    if (!b[key]) continue;
    for (const f of ["subjectFr", "subjectEn", "bodyFr", "bodyEn"])
      if (b[key][f] !== undefined) s.emailTemplates[key][f] = String(b[key][f]).slice(0, 4000);
  }
  save();
  audit(req.user, "CONFIG_CHANGED", "Settings", "emailTemplates", {});
  res.json(s.emailTemplates);
});

router.put("/email/recipients", allow("ADM"), (req, res) => {
  const s = settings(req);
  const b = req.body || {};
  const clean = v => String(v || "").split(",").map(x => x.trim()).filter(Boolean)
    .filter(x => { if (!EMAILRE.test(x)) throw Object.assign(new Error("Adresse invalide : " + x), { status: 400 }); return true; }).join(", ");
  try {
    if (b.globalCC !== undefined) s.emailRecipients.globalCC = clean(b.globalCC);
    for (const k of Object.keys(s.emailRecipients.byEvent))
      if (b.byEvent && b.byEvent[k] !== undefined) s.emailRecipients.byEvent[k] = clean(b.byEvent[k]);
  } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  save();
  audit(req.user, "CONFIG_CHANGED", "Settings", "emailRecipients", {});
  res.json(s.emailRecipients);
});

router.post("/email/test", allow("ADM"), async (req, res) => {
  const to = req.body && req.body.to;
  if (!to || !EMAILRE.test(to)) return res.status(400).json({ error: "Adresse email de test invalide" });
  try {
    const info = await mailer.send(to, "SGRHP - test de configuration email",
      `Ceci est un email de test envoyé via le fournisseur « ${mailer.cfg(req).provider} ».\n\nSi vous le recevez, la configuration est correcte.`, undefined, req);
    audit(req.user, "CONFIG_CHANGED", "Settings", "email-test", { to, provider: mailer.cfg(req).provider, ok: true });
    res.json({ ok: true, provider: mailer.cfg(req).provider, messageId: info.messageId || null });
  } catch (e) {
    audit(req.user, "CONFIG_CHANGED", "Settings", "email-test", { to, ok: false, error: e.message });
    res.status(400).json({ error: `Échec de l'envoi : ${e.message}` });
  }
});

const HEX = /^#[0-9a-fA-F]{6}$/;
router.put("/workflows", allow("ADM"), (req, res) => {
  const s = settings(req);
  const b = req.body && req.body.workflows ? req.body.workflows : (req.body || {});
  const ROLES = ["CD", "RJ", "RQ", "ADM", "GPF"];
  for (const key of Object.keys(s.workflows)) {
    if (!b[key]) continue;
    const w = b[key];
    if (w.enabled !== undefined) s.workflows[key].enabled = !!w.enabled;
    if (Array.isArray(w.steps)) s.workflows[key].steps = w.steps.filter(r => ROLES.includes(r));
    if (w.label !== undefined) s.workflows[key].label = String(w.label).slice(0, 120);
  }
  save();
  audit(req.user, "CONFIG_CHANGED", "Settings", "workflows", {});
  // Les documents EN COURS suivent immédiatement le nouveau paramétrage (désactivation, niveaux modifiés).
  let reconciled = 0;
  try { reconciled = require("../workflow").reconcileTenant(req.user.tenantId || "t1"); } catch (e) {}
  res.json(Object.assign({}, s.workflows, { _reconciled: reconciled }));
});
router.put("/branding", allow("ADM"), (req, res) => {
  const s = settings(req);
  const b = req.body || {};
  const before = JSON.parse(JSON.stringify(s.branding));
  if (b.theme !== undefined) {
    if (!["navy", "indigo", "emerald", "dark", "custom"].includes(b.theme))
      return res.status(400).json({ error: "Thème inconnu" });
    s.branding.theme = b.theme;
  }
  if (b.company) { s.branding.company = s.branding.company || {};
    for (const k of ["name", "address", "city", "niu", "employerNo", "dipe", "dg", "dga", "aviRefPrefix"])
      if (b.company[k] !== undefined) s.branding.company[k] = String(b.company[k]).slice(0, 120);
  }
  // appName est global (plateforme) et piloté uniquement par le super-administrateur - ignoré ici.
  if (b.tagline !== undefined) s.branding.tagline = String(b.tagline).slice(0, 80);
  if (b.logo !== undefined) {
    if (b.logo && !/^data:image\/(png|jpeg|svg\+xml);base64,/.test(b.logo) && b.logo.length > 0)
      return res.status(400).json({ error: "Logo invalide (image PNG/JPEG/SVG en data-URL attendue)" });
    if (b.logo && b.logo.length > 300000) return res.status(400).json({ error: "Logo trop volumineux (max ~200 Ko)" });
    s.branding.logo = b.logo;
  }
  if (b.density && ["comfortable", "compact"].includes(b.density)) s.branding.density = b.density;
  for (const [k, v] of Object.entries(b.colors || {})) {
    if (s.branding.colors[k] === undefined) continue;
    if (!HEX.test(v)) return res.status(400).json({ error: `Couleur invalide pour ${k} : ${v}` });
    s.branding.colors[k] = v;
  }
  for (const [k, v] of Object.entries(b.sectionColors || {})) {
    if (s.branding.sectionColors[k] === undefined) continue;
    if (v && !HEX.test(v)) return res.status(400).json({ error: `Couleur de section invalide : ${k}` });
    s.branding.sectionColors[k] = v || "";
  }
  if (b.letterhead) {
    const lh = s.branding.letterhead = s.branding.letterhead || {}; const src = b.letterhead;
    if (src.mode && ["fields", "image"].includes(src.mode)) lh.mode = src.mode;
    if (src.legal !== undefined) lh.legal = String(src.legal).slice(0, 600);
    if (src.tagline !== undefined) lh.tagline = String(src.tagline).slice(0, 160);
    for (const k of ["headerHeight", "footerHeight"]) if (src[k] !== undefined) lh[k] = Math.max(0, Math.min(200, Number(src[k]) || 0));
    if (src.showPage !== undefined) lh.showPage = !!src.showPage;
    if (src.accent !== undefined) { if (src.accent && !HEX.test(src.accent)) return res.status(400).json({ error: "Couleur d'accent invalide" }); lh.accent = src.accent || ""; }
    if (src.company) { lh.company = lh.company || {}; for (const k of ["name", "address", "city", "phone", "email", "rccm", "niu", "capital", "website"]) if (src.company[k] !== undefined) lh.company[k] = String(src.company[k]).slice(0, 160); }
    if (src.bank) { lh.bank = lh.bank || {}; for (const k of ["name", "holder", "code", "guichet", "account", "cle", "swift"]) if (src.bank[k] !== undefined) lh.bank[k] = String(src.bank[k]).slice(0, 80); }
    for (const k of ["headerImage", "footerImage"]) if (src[k] !== undefined) { if (src[k] && src[k].length > 900000) return res.status(400).json({ error: "Image trop volumineuse (max ~650 Ko)" }); lh[k] = src[k]; }
  }
  save();
  audit(req.user, "CONFIG_CHANGED", "Settings", "branding", { before, after: s.branding });
  res.json(s.branding);
});

/** Raison sociale du tenant pour les documents générés (PDF, Excel, lettres) : nom de société des Paramètres,
 * sinon nom du tenant, sinon nom de l'application. Jamais une valeur figée d'une autre société. */
function companyName(scope) {
  const tid = tenantOf(scope); let b = {}; try { b = settings(tid).branding || {}; } catch (e) {}
  const t = (db.tenants || []).find(x => x.id === tid) || {};
  return String((b.company && b.company.name) || t.name || b.appName || "MBOKA Mon RH").trim();
}
module.exports = { router, settings, tenantOf, companyName, DEFAULTS };
