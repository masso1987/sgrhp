/**
 * Append-only audit trail (§4.1): who, what, when, on which object, in which module.
 *
 * Two sources feed it:
 *  - explicit audit(...) calls in the routes (business events with a readable detail);
 *  - the trail() middleware, which records every other write request (create / update /
 *    delete / action), every file download, and refused attempts (401/403), so that no
 *    change made through the API escapes the log.
 * Each entry carries the module, the route, the IP and a request id, taken from the
 * request context (AsyncLocalStorage) when the event happens inside a request.
 */
const { AsyncLocalStorage } = require("async_hooks");
const { db, save, id } = require("./store");

const ctxStore = new AsyncLocalStorage();

/* Module of an API path (first segment after /api/). */
const MODULE_BY_PREFIX = {
  employees: "gestion", portfolios: "gestion", documents: "gestion", templates: "gestion",
  referentials: "gestion", data: "gestion", ga: "gestion", config: "gestion",
  hr: "rh", career: "rh", fiches: "rh", ficheprix: "rh", "salary-analysis": "rh", "hr-tips": "rh",
  "emp-requests": "rh",
  payroll: "paie", "acompte-config": "paie",
  "inos-pointage": "pointage", sites: "pointage", attendance: "pointage", "attendance-config": "pointage",
  terminals: "pointage", supervisions: "pointage", supervisors: "pointage", "work-schedules": "pointage",
  "permission-types": "pointage", digest: "pointage", "export-xlsx": "pointage",
  billing: "facturation", accounting: "comptabilite", stock: "stock", btp: "btp", smq: "qualite",
  insurance: "assurance", messages: "messagerie",
  users: "administration", settings: "administration", tenants: "administration", audit: "administration",
  backup: "administration", sysops: "administration", notifications: "administration",
  me: "administration", dashboard: "administration", reports: "rapports", logout: "connexion",
};
const MODULE_LABELS = {
  gestion: "Gestion administrative", rh: "Ressources humaines", paie: "Paie", pointage: "Pointage & présence",
  facturation: "Facturation", comptabilite: "Comptabilité", stock: "Stock", btp: "BTP", qualite: "Qualité (SMQ)",
  assurance: "Assurance", messagerie: "Messagerie", administration: "Administration", rapports: "Rapports",
  connexion: "Connexion", autre: "Autre",
};
// An id-like path segment: emp_k3x9, 12, 3f2a…; plain words (runs, salary-analysis) are not ids.
const ID_SEG = /^(?=.*\d)[A-Za-z0-9]+([_-][A-Za-z0-9]+)+$|^\d+$|^[0-9a-f]{16,}$/i;
const VERBS = {
  validate: "VALIDATED", validation: "VALIDATED", approve: "APPROVED", reject: "REJECTED", post: "POSTED",
  close: "CLOSED", reopen: "REOPENED", generate: "GENERATED", export: "EXPORTED", import: "IMPORTED",
  upload: "UPLOADED", sign: "SIGNED", submit: "SUBMITTED", send: "SENT", restore: "RESTORED",
  cancel: "CANCELLED", duplicate: "CREATED", archive: "ARCHIVED", lock: "LOCKED", unlock: "UNLOCKED",
  calculate: "CALCULATED", compute: "CALCULATED", recalc: "CALCULATED", print: "PRINTED", reset: "RESET",
};

function parsePath(p) {
  const segs = String(p || "").split("?")[0].split("/").filter(Boolean);
  if (segs[0] === "api") segs.shift();
  const module = MODULE_BY_PREFIX[segs[0]] || "autre";
  let objectId = null; const tpl = [];
  for (const s of segs) { if (ID_SEG.test(s)) { if (!objectId) objectId = s; tpl.push(":id"); } else tpl.push(s); }
  // object = last word that is not a verb, e.g. /payroll/runs/:id/validate -> runs
  const words = segs.filter(s => !ID_SEG.test(s));
  const last = words[words.length - 1] || "";
  const verb = VERBS[last] ? last : null;
  const obj = (verb ? words[words.length - 2] : last) || words[0] || "";
  return { module, objectType: obj, objectId, verb, route: "/api/" + tpl.join("/") };
}

/* Request body summary: field names and short values, secrets masked, large data reduced. */
const SECRET_KEY = /pass|secret|token|otp|totp|^pin|pin$|cvv|iban|rib$|signature|apikey|api_key|privatekey/i;
function summarize(body, depth = 0) {
  if (body == null || typeof body !== "object") return undefined;
  if (Array.isArray(body)) return { "éléments": body.length };
  const out = {}; let n = 0;
  for (const [k, v] of Object.entries(body)) {
    if (++n > 25) { out["…"] = `${Object.keys(body).length - 25} autre(s) champ(s)`; break; }
    if (SECRET_KEY.test(k)) { out[k] = "***"; continue; }
    if (v == null) out[k] = v;
    else if (typeof v === "string") out[k] = v.startsWith("data:") ? "[fichier]" : (v.length > 80 ? v.slice(0, 80) + "…" : v);
    else if (typeof v === "number" || typeof v === "boolean") out[k] = v;
    else if (Array.isArray(v)) out[k] = `${v.length} élément(s)`;
    else out[k] = depth < 1 ? summarize(v, depth + 1) : "{…}";
  }
  return Object.keys(out).length ? out : undefined;
}

function actorOf(user) {
  const u = user || {};
  const dbu = (db.users || []).find(x => x.id === u.id);
  return { userId: u.id, userName: u.fullName || (dbu && dbu.fullName) || u.email || u.id,
    role: u.role, tenantId: u.tenantId || "t1" };
}

function audit(user, action, objectType, objectId, detail = null) {
  const ctx = ctxStore.getStore();
  const row = {
    id: id("log"), at: new Date().toISOString(), ...actorOf(user),
    action, objectType, objectId, detail,
  };
  if (ctx) {
    ctx.logged = true;
    Object.assign(row, { module: ctx.module, ip: ctx.ip, reqId: ctx.reqId });
    if (action !== "VIEWED") row.route = ctx.method + " " + ctx.route;
  }
  if (/^LOGIN|^LOCKED$/.test(action)) row.module = "connexion";
  db.audit.push(row);
  save();
}

/** Inside a request: file the events of this request under another module (e.g. the screen a page view names). */
function setModule(m) { const ctx = ctxStore.getStore(); if (ctx && MODULE_LABELS[m]) ctx.module = m; }

const WRITE = new Set(["POST", "PUT", "PATCH", "DELETE"]);
// Requests that are not user activity: background polling and the log's own endpoints
// (the page-view beacon logs itself through audit()).
const SKIP = [/^\/api\/notifications(\/|$)/, /^\/api\/audit(\/|$)/, /^\/api\/health/, /^\/api\/me$/];
let reqSeq = 0;

/** Express middleware, mounted after authentication on /api. */
function trail(req, res, next) {
  if (!req.user) return next();
  const full = (req.baseUrl || "") + (req.path || "");
  const p = parsePath(full);
  const ctx = { reqId: "r" + Date.now().toString(36) + (++reqSeq).toString(36), method: req.method,
    module: p.module, route: p.route, ip: req.ip, logged: false };
  res.on("finish", () => {
    try {
      if (ctx.logged || SKIP.some(r => r.test(full))) return;
      const st = res.statusCode;
      let action = null, detail = null;
      // Refusals are recorded for attempted changes; refused reads are mostly the app probing
      // modules the company has not enabled, which would only add noise.
      if ((st === 403 || st === 401) && WRITE.has(req.method)) {
        action = "DENIED"; detail = { "méthode": req.method, statut: st };
      } else if (st >= 400) return;
      else if (WRITE.has(req.method)) {
        action = req.method === "DELETE" ? "DELETED" : (p.verb ? VERBS[p.verb]
          : (req.method === "POST" ? "CREATED" : "UPDATED"));
        detail = summarize(req.body) || null;
      } else {
        // Reads are only recorded when they hand over a file (PDF, Excel, ZIP, Word...).
        const ct = String(res.getHeader("content-type") || "");
        if (!ct || /json|html|text\/plain|image\/|javascript|css/i.test(ct)) return;
        action = "DOWNLOADED";
        const cd = String(res.getHeader("content-disposition") || "");
        const m = cd.match(/filename\*?=(?:UTF-8'')?"?([^";]+)/i);
        let file; try { file = m ? decodeURIComponent(m[1]) : undefined; } catch (e) { file = m && m[1]; }
        detail = { fichier: file, format: ct.split(";")[0] };
      }
      db.audit.push({ id: id("log"), at: new Date().toISOString(), ...actorOf(req.user),
        action, objectType: p.objectType, objectId: p.objectId, detail, auto: true,
        module: p.module, route: req.method + " " + p.route, ip: req.ip, reqId: ctx.reqId, status: st });
      save();
    } catch (e) { console.error("[audit] trail:", e.message); }
  });
  ctxStore.run(ctx, next);
}

module.exports = { audit, trail, setModule, parsePath, summarize, MODULE_LABELS, MODULE_BY_PREFIX };
