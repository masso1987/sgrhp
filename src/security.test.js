// Tests de non-régression des failles critiques de l'audit de sécurité (sans serveur).
// Restauration d'entreprise, clés de stockage, noms de fichiers stockés.
const zlib = require("zlib");
const backup = require("./backup");
const storage = require("./storage");
const safePath = require("./safePath");

let pass = 0, fail = 0;
const ok = (n, c) => { console.log(`${c ? "✓" : "✗"} ${n}`); c ? pass++ : fail++; };
const arch = (p) => Buffer.concat([Buffer.from([0x11]), zlib.gzipSync(Buffer.from(JSON.stringify(p)))]);
const throws = (fn) => { try { fn(); return false; } catch (e) { return true; } };

// Une archive qui ne porte pas exactement l'entreprise demandée n'est jamais restaurée.
{
  const db = { users: [{ id: "u1", tenantId: "t1", role: "ADM" }], employees: [] };
  ok("archive sans entreprise refusée", throws(() => backup.restoreArchive(db, arch({ meta: { scope: "tenant" }, db: { users: [] } }), () => {}, "t1")));
  ok("archive d'une autre entreprise refusée", throws(() => backup.restoreArchive(db, arch({ meta: { scope: "tenant", tenantId: "t2" }, db: {} }), () => {}, "t1")));
  ok("archive plateforme refusée à une entreprise", throws(() => backup.restoreArchive(db, arch({ meta: { scope: "platform" }, db: {} }), () => {}, "t1")));
  ok("restauration sans portée refusée", throws(() => backup.restoreArchive(db, arch({ meta: { scope: "tenant", tenantId: "t1" }, db: {} }), () => {})));
  ok("base inchangée après les refus", db.users.length === 1);
}

// Restauration de sa propre entreprise : seules ses lignes sûres sont reprises.
{
  const db = { users: [{ id: "a", tenantId: "t1", role: "ADM" }, { id: "s", tenantId: "platform", role: "SADM" }], employees: [{ id: "x", tenantId: "t2" }],
    tenants: [{ id: "t1" }], backups: [], settings: { email: {} } };
  backup.applyArchive(db, { meta: { scope: "tenant", tenantId: "t1" }, db: {
    users: [{ id: "a", tenantId: "t1", role: "ADM" }, { id: "evil", tenantId: "t1", role: "SADM" }, { id: "evil2", tenantId: "t1", role: "ADM", extraRoles: ["SADM"] }],
    employees: [{ id: "e1", tenantId: "t1" }, { id: "e2", tenantId: "t2" }],
    documents: [{ id: "d1", tenantId: "t1", generatedFile: "../../package.json" }, { id: "d2", tenantId: "t1", generatedFile: "ok.docx" }],
    backups: [{ id: "b1", tenantId: "t1", key: "../../x" }], tenants: [{ id: "t9" }], settings: [] }, files: [] }, null, "t1");
  ok("aucun super-administrateur injecté", !db.users.some(u => u.id === "evil" || u.id === "evil2"));
  ok("super-administrateur existant conservé", db.users.some(u => u.id === "s"));
  ok("ligne d'une autre entreprise rejetée, l'autre entreprise intacte", !db.employees.some(e => e.id === "e2") && db.employees.some(e => e.id === "x"));
  ok("nom de fichier stocké avec chemin rejeté", !db.documents.some(d => d.id === "d1") && db.documents.some(d => d.id === "d2"));
  ok("sauvegardes, entreprises et réglages de la plateforme non réécrits", db.backups.length === 0 && db.tenants.length === 1 && !Array.isArray(db.settings));
}

// Une clé de stockage ne sort pas du dossier de stockage.
(async () => {
  const a = storage.adapterFor({ type: "local", config: {} });
  for (const k of ["../../package.json", "../.masterkey", "/../../etc/passwd"]) {
    let refused = false; try { await a.get(k); } catch (e) { refused = /invalide/.test(e.message); }
    ok("clé de stockage refusée : " + k, refused);
  }
  // Un nom de fichier stocké reste dans son dossier.
  ok("nom avec « .. » refusé", safePath.inside("uploads", "../data/db.json") === null);
  ok("nom absolu refusé", safePath.inside("uploads", "/etc/passwd") === null);
  ok("nom simple accepté", !!safePath.inside("uploads", "att_abc.pdf"));
  console.log(`\n${pass} ok, ${fail} échec(s)`);
  process.exit(fail ? 1 : 0);
})();
