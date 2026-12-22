/* Outils partagés des écrans de la version Windows. */
function $(id) { return document.getElementById(id); }
function token() { return sessionStorage.getItem("t") || localStorage.getItem("t"); }
async function api(path, opts) {
  opts = opts || {};
  const h = { "content-type": "application/json" }; const t = token(); if (t) h.authorization = "Bearer " + t;
  const r = await fetch("/api/desktop" + path, { method: opts.method || "GET", headers: h, body: opts.body ? JSON.stringify(opts.body) : undefined });
  let j = {}; try { j = await r.json(); } catch (e) {}
  if (!r.ok) throw new Error(j.error || ("Erreur " + r.status));
  return j;
}
function esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]); }
function dt(s) { return s ? String(s).slice(0, 10).split("-").reverse().join("/") : "—"; }
const STATES = { ok: ["g", "Active"], grace: ["a", "Contrôle en retard"], none: ["r", "Aucune licence"], invalid: ["r", "Clé invalide"], inactive: ["r", "Non activée"],
  expired: ["r", "Expirée"], revoked: ["r", "Révoquée"], offline: ["r", "Hors ligne trop longtemps"], clock: ["r", "Date de l'ordinateur incorrecte"] };
function stateTag(s) { const [c, l] = STATES[s] || ["r", s]; return `<span class="tag ${c}">${l}</span>`; }
async function busy(btn, fn) { btn.disabled = true; try { return await fn(); } finally { btn.disabled = false; } }
