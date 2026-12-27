"use strict";
/*
 * Poste serveur (version Windows, réseau local) : en plus de l'écoute habituelle sur 127.0.0.1
 * (fenêtre de ce PC), le serveur écoute en HTTPS sur le réseau local pour les postes clients.
 * Le certificat est auto-signé, créé par le lanceur ; les postes clients l'épinglent au jumelage
 * (code affiché sur le poste serveur), donc pas d'autorité de certification nécessaire.
 * Variables (posées par desktop/main.js) : LAN_PORT, LAN_CERT_FILE, LAN_KEY_FILE, LAN_HOST (défaut 0.0.0.0).
 */
const fs = require("fs");

const state = { enabled: false, listening: false, port: null, error: null, since: null };

function listen(app) {
  const port = Number(process.env.LAN_PORT);
  if (!port || !process.env.LAN_CERT_FILE || !process.env.LAN_KEY_FILE) return null;
  state.enabled = true; state.port = port;
  let srv;
  try {
    srv = require("https").createServer({ cert: fs.readFileSync(process.env.LAN_CERT_FILE), key: fs.readFileSync(process.env.LAN_KEY_FILE), minVersion: "TLSv1.2" }, app);
  } catch (e) { state.error = "Certificat illisible : " + e.message; console.error("[réseau]", state.error); return null; }
  try { require("../chat").attach(srv); } catch (e) { console.warn("[réseau] messagerie non attachée :", e.message); }
  srv.on("error", (e) => {
    state.listening = false;
    state.error = e.code === "EADDRINUSE" ? `Le port ${port} est déjà utilisé sur ce PC.` : e.message;
    console.error("[réseau] écoute impossible :", state.error);
  });
  srv.listen(port, process.env.LAN_HOST || "0.0.0.0", () => {
    state.listening = true; state.error = null; state.since = new Date().toISOString();
    console.log(`[réseau] poste serveur : HTTPS sur le port ${port}`);
  });
  return srv;
}

function status() { return { ...state }; }

module.exports = { listen, status };
