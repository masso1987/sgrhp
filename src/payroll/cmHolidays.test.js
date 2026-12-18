/* Jours fériés du Cameroun et leur effet sur le pointage INOS. */
const C = require("./cmHolidays");
const H = require("./inosHours");
let pass = 0, fail = 0;
const eq = (n, g, e) => { const ok = JSON.stringify(g) === JSON.stringify(e); console.log(`${ok ? "✓" : "✗"} ${n}: ${JSON.stringify(g)}${ok ? "" : " (attendu " + JSON.stringify(e) + ")"}`); ok ? pass++ : fail++; };
const d = (x) => x.toISOString().slice(0, 10);

// Pâques (dates connues)
eq("Pâques 2025", d(C.easter(2025)), "2025-04-20");
eq("Pâques 2026", d(C.easter(2026)), "2026-04-05");
eq("Pâques 2027", d(C.easter(2027)), "2027-03-28");
eq("Pâques 2028", d(C.easter(2028)), "2028-04-16");
const y26 = C.legalHolidays(2026);
eq("2026 : 10 jours fériés", y26.length, 10);
eq("2026 : dates", y26.map(h => h.date), ["2026-01-01", "2026-02-11", "2026-03-20", "2026-04-03", "2026-05-01", "2026-05-14", "2026-05-20", "2026-05-27", "2026-08-15", "2026-12-25"]);
eq("Vendredi saint 2026 = 3 avril", y26.find(h => h.label === "Vendredi saint").date, "2026-04-03");
eq("Ascension 2026 = 14 mai (jeudi)", [y26.find(h => h.label === "Ascension").date, new Date("2026-05-14T00:00:00Z").getUTCDay()], ["2026-05-14", 4]);
eq("Fêtes musulmanes marquées à confirmer", y26.filter(h => h.tentative).map(h => h.date), ["2026-03-20", "2026-05-27"]);
// Période de paie et corrections de la société
eq("Paie de mai 2026 (26/04 → 25/05)", C.holidaysBetween("2026-04-26", "2026-05-25").map(h => h.date), ["2026-05-01", "2026-05-14", "2026-05-20"]);
eq("Paie de janv. 2027 (à cheval sur deux années)", C.holidaysBetween("2026-12-26", "2027-01-25").map(h => h.date), ["2027-01-01"]);
const ov = { added: [{ date: "2026-03-21", label: "Aïd el-Fitr (décret)" }], removed: ["2026-03-20"] };
eq("Correction : Aïd el-Fitr déplacé au 21/03", C.holidaysBetween("2026-02-26", "2026-03-25", ov).map(h => [h.date, h.label]), [["2026-03-21", "Aïd el-Fitr (décret)"]]);

// Effet sur le pointage : semaine du 18 au 24 mai 2026 (mercredi 20 mai = Fête nationale)
const wk = ["2026-05-18", "2026-05-19", "2026-05-20", "2026-05-21", "2026-05-22", "2026-05-23", "2026-05-24"];
const hol = new Set(["2026-05-20"]);
const work = { in: "08H", out: "17H" };
const run = (cells) => H.splitDays(cells.map((c, i) => ({ date: wk[i], cell: c })), hol);
let s = run([work, work, null, work, work, null, { code: "R" }]);
eq("Férié non travaillé (vide) : payé 8 h, 0 h pointée ce jour", [s.holidayDays, s.hours, s.normal, s.absenceDays], [1, 32, 32, 0]);
s = run([work, work, { code: "R" }, work, work, null, null]);
eq("Férié marqué R : payé 8 h", s.holidayDays, 1);
s = run([work, work, { code: "AB" }, work, work, null, null]);
eq("Férié marqué AB : payé, pas compté absent", [s.holidayDays, s.absenceDays], [1, 0]);
s = run([work, work, { code: "C" }, work, work, null, null]);
eq("Férié pendant un congé : 8 h une seule fois", [s.holidayDays, s.paidLeaveDays], [1, 0]);
s = run([work, work, work, work, work, null, null]);
eq("Férié travaillé : règles habituelles (8 h normales), pas de 8 h en plus", [s.holidayDays, s.normal, s.h150], [0, 40, 0]);
s = H.splitDays([{ date: "2026-08-15", cell: null }], new Set(["2026-08-15"]));
eq("Férié un samedi (15/08/2026) : rien", s.holidayDays, 0);

console.log(`\n${pass} ok, ${fail} échec(s)`);
process.exit(fail ? 1 : 0);
