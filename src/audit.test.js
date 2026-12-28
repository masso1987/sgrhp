// Journal d'audit : découpage des routes et résumé des données envoyées (sans serveur).
const { parsePath, summarize } = require("./audit");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log("FAIL " + m); } };

let p = parsePath("/api/payroll/runs/run_k3x9a/validate");
ok(p.module === "paie" && p.objectType === "runs" && p.objectId === "run_k3x9a", "payroll validate: module, object, id");
ok(p.verb === "validate" && p.route === "/api/payroll/runs/:id/validate", "payroll validate: verb and route");
p = parsePath("/api/salary-analysis/compute");
ok(p.module === "rh" && p.objectId === null, "salary-analysis is a word, not an id");
p = parsePath("/api/employees/emp_1a2b/files/fil_9z");
ok(p.module === "gestion" && p.objectType === "files" && p.objectId === "emp_1a2b" && p.route === "/api/employees/:id/files/:id", "nested ids");
ok(parsePath("/api/accounting/entries").module === "comptabilite", "accounting module");
ok(parsePath("/api/unknown/x").module === "autre", "unknown prefix");

const s = summarize({ name: "A", password: "secret1", newPassword: "x", totpCode: "123456", photo: "data:image/png;base64,AAAA",
  note: "x".repeat(200), lines: [1, 2, 3], nested: { iban: "CM00", city: "Douala", deep: { a: 1 } } });
ok(s.name === "A" && s.password === "***" && s.newPassword === "***" && s.totpCode === "***", "secrets masked");
ok(s.photo === "[fichier]" && s.note.length <= 81 && s.lines === "3 élément(s)", "files, long text and lists reduced");
ok(s.nested.iban === "***" && s.nested.city === "Douala" && s.nested.deep === "{…}", "one level of nesting, masked");
ok(summarize(null) === undefined && summarize({}) === undefined, "empty bodies");
const many = {}; for (let i = 0; i < 40; i++) many["f" + i] = i;
ok(Object.keys(summarize(many)).length === 26, "at most 25 fields kept");

console.log(`audit: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
