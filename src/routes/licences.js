"use strict";
/*
 * Licences de la version Windows (serveur Mboka Tech uniquement).
 *  - publicRouter  (/api/licence)  : activation, contrôle périodique, libération de poste —
 *    appelés par l'application installée, sans compte (la preuve est la clé / le jeton signé).
 *  - adminRouter   (/api/licences) : gestion par le super-administrateur (SADM) seulement.
 */
const express = require("express");
const { db } = require("../store");
const { allow } = require("../rbac");
const { audit } = require("../audit");
const iss = require("../licence/issuer");

const publicRouter = express.Router();
const send = (res, r) => res.status(r.status || 200).json(r.error ? { error: r.error } : r);
publicRouter.post("/activate", (req, res) => { const r = iss.activate(req.body || {}); if (r.status === 200) audit({ id: "desktop", role: "SYSTEM", tenantId: iss.PLATFORM }, "CREATED", "LicenceActivation", (req.body || {}).fp, { ok: true }); send(res, r); });
publicRouter.post("/checkin", (req, res) => send(res, iss.checkin(req.body || {})));
publicRouter.post("/deactivate", (req, res) => send(res, iss.deactivate(req.body || {})));
publicRouter.get("/status", (req, res) => res.json({ service: "licence", configured: iss.configured() }));

const adminRouter = express.Router();
adminRouter.use(allow("SADM"));
const view = (l) => ({ ...l, activations: (db.licenceActivations || []).filter(a => a.lid === l.lid),
  relayOnline: (() => { try { return require("../relay").isOnline(l.relayCode); } catch (e) { return false; } })() });

adminRouter.get("/", (req, res) => res.json({ configured: iss.configured(),
  licences: (db.licences || []).slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).map(view),
  rates: (db.licenceRates || []).slice().sort((a, b) => b.version - a.version).map(({ signed, ...r }) => r), rateKeys: iss.RATE_KEYS }));

adminRouter.post("/", (req, res) => {
  try { const l = iss.createLicence(req.body, req.user); audit(req.user, "CREATED", "Licence", l.lid, { holder: l.holder, niu: l.niu });
    res.status(201).json({ ...view(l), key: iss.licenceKey(l) }); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
adminRouter.get("/:lid/key", (req, res) => {
  const l = iss.findLicence(req.params.lid); if (!l) return res.status(404).json({ error: "Licence introuvable" });
  try { res.json({ key: iss.licenceKey(l) }); } catch (e) { res.status(503).json({ error: e.message }); }
});
adminRouter.put("/:lid", (req, res) => {
  const l = iss.findLicence(req.params.lid); if (!l) return res.status(404).json({ error: "Licence introuvable" });
  try { iss.updateLicence(l, req.body); audit(req.user, "UPDATED", "Licence", l.lid, req.body); res.json({ ...view(l), key: iss.licenceKey(l) }); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
adminRouter.post("/:lid/revoke", (req, res) => {
  const l = iss.findLicence(req.params.lid); if (!l) return res.status(404).json({ error: "Licence introuvable" });
  l.status = "REVOKED"; l.revokedAt = new Date().toISOString(); require("../store").save();
  audit(req.user, "UPDATED", "Licence", l.lid, { status: "REVOKED" }); res.json(view(l));
});
adminRouter.post("/:lid/reinstate", (req, res) => {
  const l = iss.findLicence(req.params.lid); if (!l) return res.status(404).json({ error: "Licence introuvable" });
  l.status = "ACTIVE"; delete l.revokedAt; require("../store").save();
  audit(req.user, "UPDATED", "Licence", l.lid, { status: "ACTIVE" }); res.json(view(l));
});
adminRouter.post("/:lid/activations/:actId/release", (req, res) => {
  const a = (db.licenceActivations || []).find(x => x.id === req.params.actId && x.lid === req.params.lid);
  if (!a) return res.status(404).json({ error: "Activation introuvable" });
  a.status = "RELEASED"; a.releasedAt = new Date().toISOString(); require("../store").save();
  audit(req.user, "UPDATED", "LicenceActivation", a.id, { status: "RELEASED" }); res.json(a);
});
adminRouter.post("/rates", (req, res) => {
  try { const r = iss.publishRates(req.body, req.user); audit(req.user, "CREATED", "LicenceRates", String(r.version), { title: r.title });
    const { signed, ...out } = r; res.status(201).json(out); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

module.exports = { publicRouter, adminRouter };
