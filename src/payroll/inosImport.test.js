/* Import Excel du pointage INOS : disposition des feuilles du client (jour sur 3 colonnes In/Out/t). */
const XLSX = require("xlsx");
const { parseTimesheetWorkbook, cellValue } = require("./inosImport");
let pass = 0, fail = 0;
const eq = (n, g, e) => { const ok = JSON.stringify(g) === JSON.stringify(e); console.log(`${ok ? "✓" : "✗"} ${n}: ${JSON.stringify(g)}${ok ? "" : " (attendu " + JSON.stringify(e) + ")"}`); ok ? pass++ : fail++; };

eq("08H", cellValue("08H"), { time: "08H" });
eq("8:30", cellValue("8:30"), { time: "08H30" });
eq("heure Excel 0,75", cellValue(0.75), { time: "18H" });
eq("nombre 17", cellValue(17), { time: "17H" });
eq("code ab", cellValue("ab"), { code: "AB" });
eq("texte illisible", cellValue("matin"), { bad: "MATIN" });

const emps = [{ id: "e1", name: "ABANG EYONG", matricule: "INOS001" }, { id: "e2", name: "SANGO MBAH", matricule: "INOS009" }, { id: "e3", name: "FOBASSO", matricule: "" }];
const days = ["LUNDI 26/10/2026", "MARDI 27/10/2026", "MERCREDI 28/10/2026", "JEUDI 29/10/2026", "VENDREDI 30/10/2026", "SAMEDI 31/10/2026", "DIMANCHE 01/11/2026"];
const head = (arr) => [].concat(...arr.map(x => [x, "", ""]));
const aoa = [
  ["N", "Nom du Personnel INOS SARL", "PERSONNEL PERMANENT INOS : heures de travail du 26/10/2026 au 01/11/2026 (07 jours)"],
  ["", ""].concat(head(days)).concat(["Total Heures De Travail"]),
  ["", ""].concat(head(days.map(() => "In")).map((x, i) => ["In", "Out", "t"][i % 3])),
  [1, "ABANG EYONG", "08H", "22H", "13H", "08H", "17H", "8H", "08H", "17H", "8H", "AB", "AB", "0H", "08H", "17H", "8H", "08H", "17H", "8H", "R", "R", "0H", "45H"],
  [2, "Sango  Mbah", "08H", "00H", "15H", 0, 0.25, "6H", "", "", "", "", "", "", "M", "M", "0H", "M", "M", "0H", "R", "R", "0H"],
  [3, "INCONNU PIERRE", "08H", "17H", "8H"],
  [4, "FOBASSO", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "08H", "18H", "9H"],
  ["", "TOTAL"],
];
const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), "Semaine 1");
const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
const r = parseTimesheetWorkbook(buf, emps, (d) => d >= "2026-10-26" && d <= "2026-10-31"); // dimanche 01/11 hors période (test)
const of = (id) => r.cells.filter(c => c.employeeId === id);
eq("ABANG : 6 jours lus (dimanche hors période)", of("e1").length, 6);
eq("ABANG lundi", of("e1")[0], { employeeId: "e1", date: "2026-10-26", in: "08H", out: "22H" });
eq("ABANG jeudi AB", of("e1")[3], { employeeId: "e1", date: "2026-10-29", code: "AB" });
eq("SANGO (casse/espaces) mardi heure Excel 00H–06H", of("e2")[1], { employeeId: "e2", date: "2026-10-27", in: "00H", out: "06H" });
eq("SANGO : jours vides ignorés (4 jours)", of("e2").length, 4);
eq("Nom inconnu signalé", r.unknown, ["INCONNU PIERRE"]);
eq("Date hors période signalée (FOBASSO dimanche)", r.outside, ["2026-11-01"]);
eq("FOBASSO : rien d'importé", of("e3").length, 0);
eq("Feuille", r.sheets, [{ name: "Semaine 1", employees: 3, days: 7 }]);

console.log(`\n${pass} ok, ${fail} échec(s)`);
process.exit(fail ? 1 : 0);
