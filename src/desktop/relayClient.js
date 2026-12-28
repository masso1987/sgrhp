"use strict";
/*
 * Relais mobile, côté ordinateur : connexion WebSocket SORTANTE vers le serveur Mboka Tech (aucun
 * port à ouvrir sur la box). Le serveur y fait passer les requêtes /api/v1 des téléphones ;
 * on les rejoue sur le serveur local et on renvoie la réponse.
 */
const http = require("http");
const cfg = require("./config");

let ws = null, timer = null, wanted = false, delay = 5000, online = false, lastError = null, getToken = null, localPort = 0;

function connect() {
  if (!wanted) return;
  const token = getToken && getToken();
  if (!token) { schedule(); return; }
  const { WebSocket } = require("ws");
  const url = cfg.LICENCE_SERVER.replace(/^http/, "ws").replace(/\/+$/, "") + "/relay-ws";
  try { ws = new WebSocket(url, { headers: { "x-mboka-activation": token }, handshakeTimeout: 15000 }); }
  catch (e) { lastError = e.message; return schedule(); }
  ws.on("open", () => { online = true; lastError = null; delay = 5000; });
  ws.on("message", (raw) => { let m; try { m = JSON.parse(raw); } catch (e) { return; } forward(m); });
  ws.on("unexpected-response", (req, res) => { lastError = "Refusé par le serveur (" + res.statusCode + ")"; });
  ws.on("error", (e) => { lastError = e.message; });
  ws.on("close", () => { online = false; ws = null; schedule(); });
}
function schedule() { clearTimeout(timer); if (!wanted) return; timer = setTimeout(connect, delay); delay = Math.min(delay * 2, 5 * 60000); }

function forward(m) {
  if (!m || typeof m.path !== "string" || !m.path.startsWith("/api/v1")) return reply(m, 400, {}, Buffer.from('{"error":"Chemin refusé"}'));
  const body = m.body ? Buffer.from(m.body, "base64") : null;
  const headers = Object.assign({}, m.headers || {}); if (body) headers["content-length"] = body.length;
  const req = http.request({ host: "127.0.0.1", port: localPort, method: m.method, path: m.path, headers }, (res) => {
    const chunks = []; res.on("data", c => chunks.push(c));
    res.on("end", () => reply(m, res.statusCode, res.headers, Buffer.concat(chunks)));
  });
  req.on("error", (e) => reply(m, 502, {}, Buffer.from(JSON.stringify({ error: e.message }))));
  if (body) req.write(body); req.end();
}
function reply(m, status, headers, body) {
  try { ws && ws.send(JSON.stringify({ id: m && m.id, status, headers: { "content-type": headers["content-type"], "content-disposition": headers["content-disposition"] }, body: body.toString("base64") })); } catch (e) {}
}

function start(port, tokenFn) { localPort = port; getToken = tokenFn; if (wanted) return; wanted = true; delay = 5000; connect(); }
function stop() { wanted = false; clearTimeout(timer); if (ws) try { ws.close(); } catch (e) {} }
function info() { return { enabled: wanted, online, lastError }; }

module.exports = { start, stop, info };
