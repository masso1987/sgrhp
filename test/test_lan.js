/**
 * Réseau local (version Windows, poste serveur) sans Electron :
 * certificat auto-signé, écoute HTTPS du serveur en mode bureau, code de jumelage, épinglage,
 * WebSocket sécurisé (/ws) sur l'écoute réseau, refus d'un mauvais code ou d'un autre certificat.
 */
"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const lan = require("../src/desktop/lanCert");

let pass = 0, fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log("PASS:", name); } catch (e) { fail++; console.log("FAIL:", name, "-", e.message); } };
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "mboka-lan-"));
const PORT = 4900 + Math.floor(Math.random() * 300), LAN_PORT = PORT + 400;

(async () => {
  let cert;
  await t("certificat créé une fois puis relu (même empreinte)", () => {
    cert = lan.ensureCert(path.join(WORK, "reseau"));
    assert.ok(/^sha256\/[A-Za-z0-9+/=]{44}$/.test(cert.fingerprint), cert.fingerprint);
    assert.ok(/^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/.test(cert.pairCode), cert.pairCode);
    assert.strictEqual(lan.ensureCert(path.join(WORK, "reseau")).fingerprint, cert.fingerprint);
    assert.ok(/PRIVATE KEY/.test(fs.readFileSync(cert.keyFile, "utf8")));
  });
  await t("code de jumelage : saisie tolérante (minuscules, espaces)", () => {
    assert.strictEqual(lan.normalizeCode(" 3fa9 0c1d-77b2 "), "3FA90C1D77B2");
  });

  // Serveur en mode bureau (comme lancé par Electron), avec l'écoute réseau.
  const { publicKey } = crypto.generateKeyPairSync("ed25519");
  const pub = path.join(WORK, "pub.pem"); fs.writeFileSync(pub, publicKey.export({ type: "spki", format: "pem" }));
  const log = fs.openSync(path.join(WORK, "serveur.log"), "a");
  const srv = spawn(process.execPath, ["src/server.js"], { cwd: path.join(__dirname, ".."), stdio: ["ignore", log, log],
    env: { ...process.env, MBOKA_DESKTOP: "1", MBOKA_ROOT_DIR: WORK, DATA_DIR: path.join(WORK, "data"), UPLOADS_DIR: path.join(WORK, "uploads"),
      PORT: String(PORT), HOST: "127.0.0.1", JWT_SECRET: "test-lan", LICENCE_PUBLIC_KEY_FILE: pub, LICENCE_SERVER: "http://127.0.0.1:1",
      LAN_PORT: String(LAN_PORT), LAN_CERT_FILE: cert.certFile, LAN_KEY_FILE: cert.keyFile, LAN_HOST: "127.0.0.1", TRUST_PROXY: "0",
      DATABASE_URL: "", MSSQL_CONNECTION: "" } });
  try {
    for (let i = 0; i < 160; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/api/desktop/state`)).ok) break; } catch (e) {} await new Promise(r => setTimeout(r, 250)); }

    await t("état : écoute réseau active, signalée par /api/desktop/state", async () => {
      const s = await (await fetch(`http://127.0.0.1:${PORT}/api/desktop/state`)).json();
      assert.deepStrictEqual([s.lan.enabled, s.lan.listening, s.lan.port], [true, true, LAN_PORT], JSON.stringify(s.lan));
    });
    await t("sonde d'un poste client : bon code accepté, certificat identique", async () => {
      const p = await lan.probe("127.0.0.1", LAN_PORT, cert.pairCode.toLowerCase());
      assert.strictEqual(p.codeOk, true); assert.strictEqual(p.fingerprint, cert.fingerprint);
    });
    await t("sonde : mauvais code refusé", async () => {
      const p = await lan.probe("127.0.0.1", LAN_PORT, "0000-0000-0000");
      assert.strictEqual(p.codeOk, false);
    });
    await t("épinglage : un autre certificat est refusé", async () => {
      await assert.rejects(lan.request("127.0.0.1", LAN_PORT, "/health", { fingerprint: "sha256/" + Buffer.alloc(32).toString("base64") }), /différent de celui jumelé/);
      const ok = await lan.request("127.0.0.1", LAN_PORT, "/health", { fingerprint: cert.fingerprint });
      assert.strictEqual(ok.status, 200);
    });
    await t("l'application est servie en HTTPS sur l'écoute réseau (page de licence)", async () => {
      const r = await lan.request("127.0.0.1", LAN_PORT, "/", { fingerprint: cert.fingerprint });
      assert.strictEqual(r.status, 302);
    });
    await t("WebSocket sécurisé /ws attaché à l'écoute réseau (jeton exigé)", async () => {
      const WebSocket = require("ws");
      const code = await new Promise((resolve) => {
        const ws = new WebSocket(`wss://127.0.0.1:${LAN_PORT}/ws?token=faux`, { rejectUnauthorized: false });
        ws.on("unexpected-response", (req, res) => resolve(res.statusCode)); ws.on("open", () => resolve("open")); ws.on("error", () => {});
      });
      assert.strictEqual(code, 401);
    });
    await t("pas d'écoute réseau sans les variables (poste autonome)", async () => {
      const s = require("../src/desktop/lan").status();
      assert.strictEqual(s.enabled, false);
    });
    await t("sonde d'une adresse invalide refusée avant toute connexion", async () => {
      await assert.rejects(lan.probe("evil.com/x", LAN_PORT, cert.pairCode), /invalide/);
    });
  } finally { srv.kill(); }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
