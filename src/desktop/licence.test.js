/* Tests unitaires de la licence Windows (signature, états dans le temps, falsification). */
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const assert = require("assert");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mbk-lic-"));
const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
const priv = privateKey.export({ type: "pkcs8", format: "pem" });
fs.writeFileSync(path.join(tmp, "pub.pem"), publicKey.export({ type: "spki", format: "pem" }));
process.env.LICENCE_PUBLIC_KEY_FILE = path.join(tmp, "pub.pem");
process.env.MBOKA_ROOT_DIR = tmp;

const core = require("../licence/core");
const lic = require("./licence");
const DAY = core.DAY, now = Date.now();
const terms = { lid: "ML-TEST-TEST-TEST", holder: "SOCIETE TEST", niu: "M123456789012X", maxEmployees: 5, maxUsers: 2, modules: ["hr", "payroll"],
  expiresAt: new Date(now + 365 * DAY).toISOString(), maxActivations: 1 };
const key = core.sign({ typ: "lic", v: 1, ...terms }, priv);
const tok = (over = {}) => core.sign({ typ: "act", v: 1, lid: terms.lid, actId: "a1", fp: lic.fingerprint(), issuedAt: new Date(now).toISOString(),
  checkinDue: new Date(now + 30 * DAY).toISOString(), graceUntil: new Date(now + 90 * DAY).toISOString(), revoked: false, terms, ...over }, priv);
const write = (o) => fs.writeFileSync(path.join(tmp, "licence.json"), JSON.stringify(o));
const reset = (o) => { write(o); delete require.cache[require.resolve("./licence")]; return require("./licence"); };

let n = 0; const ok = (c, m) => { assert.ok(c, m); n++; };

ok(core.verify(key, fs.readFileSync(process.env.LICENCE_PUBLIC_KEY_FILE, "utf8"), "lic").lid === terms.lid, "clé valide vérifiée");
ok(core.verify(key.slice(0, -3) + "AAA", fs.readFileSync(process.env.LICENCE_PUBLIC_KEY_FILE, "utf8"), "lic") === null, "signature altérée refusée");
const other = crypto.generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
let L = reset({ key: core.sign({ typ: "lic", v: 1, ...terms }, other) });
ok(L.status().state === "invalid", "clé signée par une autre clé : invalide");

L = reset({});
ok(L.status().state === "none" && L.status().readOnly, "sans licence : lecture seule");
L = reset({ key });
ok(L.status().state === "inactive", "clé sans activation : inactive");
L = reset({ key, token: tok() });
ok(L.status(now).state === "ok" && !L.status(now).readOnly, "activée : ok");
ok(L.status(now + 31 * DAY).state === "grace" && !L.status(now + 31 * DAY).readOnly, "après 30 j : délai de grâce, écriture permise");
ok(L.status(now + 91 * DAY).state === "offline" && L.status(now + 91 * DAY).readOnly, "après 90 j sans contrôle : lecture seule");
L = reset({ key, token: tok({ fp: "0".repeat(32) }) });
ok(L.status().state === "inactive", "jeton d'un autre ordinateur refusé");
L = reset({ key, token: tok({ revoked: true }) });
ok(L.status().state === "revoked" && L.status().readOnly, "révoquée : lecture seule");
L = reset({ key, token: tok({ terms: { ...terms, expiresAt: new Date(now - DAY).toISOString() } }) });
ok(L.status().state === "expired" && L.status().readOnly, "expirée : lecture seule");
L = reset({ key, token: tok(), lastSeen: new Date(now + 10 * DAY).toISOString() });
ok(L.status(now).state === "clock" && L.status(now).readOnly, "horloge reculée : lecture seule");
// Modifier le jeton à la main (prolonger la date) casse la signature.
const t = tok(); const [b, s] = t.slice(5).split(".");
const body = JSON.parse(Buffer.from(b, "base64url")); body.graceUntil = new Date(now + 9999 * DAY).toISOString();
L = reset({ key, token: "MBK1-" + Buffer.from(core.canonical(body)).toString("base64url") + "." + s });
ok(L.status().state === "inactive", "jeton modifié à la main : refusé");

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`licence Windows : ${n} vérifications OK`);
