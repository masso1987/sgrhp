"use strict";
/*
 * Relais mobile (serveur Mboka Tech) : les téléphones des employés d'une société équipée de la
 * version Windows passent par https://portal.mboketech.com/relay/<code>/api/v1/... ; la requête
 * est transmise, par une connexion WebSocket sortante ouverte par l'ordinateur de la société, à
 * son serveur local. Seule l'API mobile (/api/v1) est relayée. Rien n'est stocké ici.
 *
 * L'ordinateur s'authentifie avec son jeton d'activation signé (en-tête x-mboka-activation) :
 * licence active, activation non libérée.
 */
const core = require("./licence/core");

const MAX_BODY = 15 * 1024 * 1024;
const TIMEOUT = 30000;
const links = new Map();   // relayCode -> { ws, pending: Map(id -> {res, timer}) }
let seq = 0;

function isOnline(code) { const l = code && links.get(code); return !!(l && l.ws.readyState === 1); }

function authToken(token) {
  const iss = require("./licence/issuer");
  const k = iss.keys(); if (!k) return null;
  const t = core.verify(token, k.pub, "act"); if (!t) return null;
  const { db } = require("./store");
  const l = iss.findLicence(t.lid);
  const act = (db.licenceActivations || []).find(a => a.id === t.actId && a.fp === t.fp && a.status === "ACTIVE");
  if (!l || !act || l.status !== "ACTIVE" || new Date(l.expiresAt) < new Date() || !l.relayCode) return null;
  return l;
}

/** Point d'arrivée WebSocket des ordinateurs : /relay-ws */
function attach(server) {
  const { WebSocketServer } = require("ws");
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY * 2 });
  server.on("upgrade", (req, socket, head) => {
    if (!String(req.url || "").startsWith("/relay-ws")) return;
    const l = authToken(req.headers["x-mboka-activation"]);
    if (!l) { socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n"); return socket.destroy(); }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const old = links.get(l.relayCode); if (old) try { old.ws.close(4000, "remplacé"); } catch (e) {}
      const link = { ws, pending: new Map() };
      links.set(l.relayCode, link);
      ws.on("message", (raw) => {
        let m; try { m = JSON.parse(raw); } catch (e) { return; }
        const p = link.pending.get(m.id); if (!p) return;
        clearTimeout(p.timer); link.pending.delete(m.id);
        const hdr = {}; for (const [k, v] of Object.entries(m.headers || {})) if (/^(content-type|content-disposition|cache-control)$/i.test(k)) hdr[k] = v;
        p.res.status(m.status || 502).set(hdr).send(m.body ? Buffer.from(m.body, "base64") : "");
      });
      const ping = setInterval(() => { try { ws.ping(); } catch (e) {} }, 25000);
      ws.on("close", () => {
        clearInterval(ping);
        if (links.get(l.relayCode) === link) links.delete(l.relayCode);
        for (const p of link.pending.values()) { clearTimeout(p.timer); try { p.res.status(503).json({ error: "Serveur de la société déconnecté" }); } catch (e) {} }
      });
    });
  });
}

/** Requêtes des téléphones : /relay/<code>/api/v1/... (monté avant express.json : corps brut). */
function httpHandler(req, res) {
  const m = /^\/relay\/([A-Za-z0-9_-]{8,40})(\/api\/v1(?:\/.*)?)$/.exec(req.originalUrl.split("?")[0]);
  if (!m) return res.status(404).json({ error: "Ressource introuvable" });
  const link = links.get(m[1]);
  if (!link || link.ws.readyState !== 1) return res.status(503).json({ error: "L'ordinateur de la société est hors ligne. Réessayez plus tard." });
  const chunks = []; let size = 0;
  req.on("data", (c) => { size += c.length; if (size > MAX_BODY) { req.destroy(); } else chunks.push(c); });
  req.on("end", () => {
    const rid = ++seq;
    const q = req.originalUrl.indexOf("?");
    const headers = {};
    for (const k of ["content-type", "authorization", "accept", "accept-language", "user-agent"]) if (req.headers[k]) headers[k] = req.headers[k];
    headers["x-forwarded-for"] = req.ip;
    const timer = setTimeout(() => { link.pending.delete(rid); res.status(504).json({ error: "Délai dépassé" }); }, TIMEOUT);
    link.pending.set(rid, { res, timer });
    link.ws.send(JSON.stringify({ id: rid, method: req.method, path: m[2] + (q >= 0 ? req.originalUrl.slice(q) : ""), headers,
      body: chunks.length ? Buffer.concat(chunks).toString("base64") : "" }));
  });
}

module.exports = { attach, httpHandler, isOnline };
