/* Pointage INOS : calcul des heures et ventilation par taux, sur les lignes d'exemple du client
 * (SEMAINES 1-5, novembre 2026 : période du 26/10 au 25/11). */
const H = require("./inosHours");
let pass = 0, fail = 0;
const eq = (n, g, e) => { const ok = JSON.stringify(g) === JSON.stringify(e); console.log(`${ok ? "✓" : "✗"} ${n}: ${JSON.stringify(g)}${ok ? "" : " (attendu " + JSON.stringify(e) + ")"}`); ok ? pass++ : fail++; };
const c = (a, b) => ({ in: a, out: b });

// 1) Heures d'une journée (colonne « t » du document client)
eq("08H-17H", H.dayHours(c("08H", "17H")).hours, 8);
eq("08H-19H", H.dayHours(c("08H", "19H")).hours, 10);
eq("08H-22H", H.dayHours(c("08H", "22H")).hours, 13);
eq("08H-00H", H.dayHours(c("08H", "00H")).hours, 15);
eq("00H-06H (nuit, sans pause)", H.dayHours(c("00H", "06H")).hours, 6);
eq("18H-00H (sans pause)", H.dayHours(c("18H", "00H")).hours, 6);
eq("22H-06H (sans pause)", H.dayHours(c("22H", "06H")).hours, 8);
eq("09H-17H", H.dayHours(c("09H", "17H")).hours, 7);
eq("08H-18H", H.dayHours(c("08H", "18H")).hours, 9);
eq("8h30-17:00", H.dayHours(c("8h30", "17:00")).hours, 7.5);
eq("code AB", H.dayHours({ code: "ab" }), { code: "AB", hours: 0, unpaid: true });
eq("code C payé", H.dayHours({ code: "C" }).unpaid, false);
eq("sortie manquante", !!H.dayHours({ in: "08H" }).error, true);

// 2) Ventilation par jour (2026-10-26 = lundi, 31/10 = samedi, 01/11 = dimanche)
const pick = (s) => [s.normal, s.h120, s.h130, s.h140, s.h150];
eq("lundi 08H-17H", pick(H.splitDay("2026-10-26", c("08H", "17H"))), [8, 0, 0, 0, 0]);
eq("lundi 08H-00H = 8 normales + 7 à 120", pick(H.splitDay("2026-10-26", c("08H", "00H"))), [8, 7, 0, 0, 0]);
eq("mardi 00H-06H = nuit 140", pick(H.splitDay("2026-10-27", c("00H", "06H"))), [0, 0, 0, 6, 0]);
eq("lundi 18H-00H = nuit 140", pick(H.splitDay("2026-11-16", c("18H", "00H"))), [0, 0, 0, 6, 0]);
eq("samedi 08H-17H = 8 à 120", pick(H.splitDay("2026-10-31", c("08H", "17H"))), [0, 8, 0, 0, 0]);
eq("samedi 08H-19H = 8 à 120 + 2 à 130", pick(H.splitDay("2026-10-31", c("08H", "19H"))), [0, 8, 2, 0, 0]);
eq("samedi nuit 22H-06H = 140 (le plus élevé)", pick(H.splitDay("2026-10-31", c("22H", "06H"))), [0, 0, 0, 8, 0]);
eq("dimanche 08H-17H = 150", pick(H.splitDay("2026-11-01", c("08H", "17H"))), [0, 0, 0, 0, 8]);
eq("dimanche nuit 22H-06H = 150 (dimanche l'emporte)", pick(H.splitDay("2026-11-15", c("22H", "06H"))), [0, 0, 0, 0, 8]);

// 3) Lignes du document client
const week1 = ["2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31", "2026-11-01"];
const row = (cells) => cells.map((x, i) => ({ date: week1[i], cell: typeof x === "string" ? { code: x } : c(x[0], x[1]) }));
const tot = (t) => [t.hours, t.normal, t.h120, t.h130, t.h140, t.h150, t.absenceDays];
// ABANG EYONG S1 : 08H-22H, 08H-17H, 08H-17H, AB, 08H-17H, 08H-17H, R → 45H
eq("ABANG EYONG S1", tot(H.splitDays(row([["08H", "22H"], ["08H", "17H"], ["08H", "17H"], "AB", ["08H", "17H"], ["08H", "17H"], "R"]))), [45, 32, 13, 0, 0, 0, 1]);
// SANGO MBAH S1 : 08H-00H, 00H-06H, 08H-17H, 08H-17H, M, M, R → 37H
eq("SANGO MBAH S1", tot(H.splitDays(row([["08H", "00H"], ["00H", "06H"], ["08H", "17H"], ["08H", "17H"], "M", "M", "R"]))), [37, 24, 7, 0, 6, 0, 2]); // 2 jours M (non justifiés) = non payés
// TAMBE LEVIS S1 : 08H-00H, R, 08H-19H, 08H-17H, 08H-17H, 08H-17H, R → 49H
eq("TAMBE LEVIS S1", tot(H.splitDays(row([["08H", "00H"], "R", ["08H", "19H"], ["08H", "17H"], ["08H", "17H"], ["08H", "17H"], "R"]))), [49, 32, 17, 0, 0, 0, 0]);
// MBUH BLESS S1 : lun-ven 08H-17H, R samedi, dimanche 08H-17H → 48H dont 8 à 150
eq("MBUH BLESS S1", tot(H.splitDays(row([["08H", "17H"], ["08H", "17H"], ["08H", "17H"], ["08H", "17H"], ["08H", "17H"], "R", ["08H", "17H"]]))), [48, 40, 0, 0, 0, 8, 0]);
// FOBASSO S1 : dimanche 08H-18H = 9H à 150
eq("FOBASSO S1", tot(H.splitDays(row([["08H", "17H"], ["08H", "17H"], ["08H", "17H"], ["08H", "17H"], ["08H", "17H"], "R", ["08H", "18H"]]))), [49, 40, 0, 0, 0, 9, 0]);
// KEMAKEU YVAN S2 (02-08/11) : 4 jours, P, P, R → 2 jours d'absence non payés
const w2 = ["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06", "2026-11-07", "2026-11-08"];
eq("KEMAKEU YVAN S2", tot(H.splitDays(["08H", "08H", "08H", "08H", "P", "P", "R"].map((x, i) => ({ date: w2[i], cell: x === "08H" ? c("08H", "17H") : { code: x } })))), [32, 32, 0, 0, 0, 0, 2]);

// 3b) Congé / maladie : 8 h payées du lundi au vendredi (C, MJ), jamais comptées dans les heures pointées
{ const wk = (codes) => H.splitDays(codes.map((x, i) => ({ date: w2[i], cell: x === "08H" ? c("08H", "17H") : { code: x } })));
  const a = wk(["C", "C", "C", "C", "C", "C", "C"]);
  eq("C toute la semaine : 5 jours payés (lun.–ven.), 0 h pointée", [a.paidLeaveDays, a.hours, a.normal, a.absenceDays], [5, 0, 0, 0]);
  const b = wk(["MJ", "MJ", "M", "M", "08H", "MJ", "R"]);
  eq("MJ lun.–mar. payés, MJ samedi non, M non justifié = non payé", [b.paidLeaveDays, b.absenceDays, b.hours], [2, 2, 8]);
  const d = wk(["AB", "08H", "08H", "08H", "08H", "R", "R"]);
  eq("AB : ni payé ni compté", [d.paidLeaveDays, d.absenceDays, d.hours], [0, 1, 32]);
  eq("Code MJ reconnu", H.dayHours({ code: "mj" }).code, "MJ"); }

// 4) Période et semaines
eq("bornes nov. 2026", H.periodBounds("2026-11"), { start: "2026-10-26", end: "2026-11-25" });
const pw = H.periodWeeks("2026-11");
eq("5 semaines", pw.weeks.length, 5);
eq("S1", [pw.weeks[0].from, pw.weeks[0].to], ["2026-10-26", "2026-11-01"]);
eq("S4", [pw.weeks[3].from, pw.weeks[3].to], ["2026-11-16", "2026-11-22"]);
eq("S5 (3 jours)", [pw.weeks[4].from, pw.weeks[4].to, pw.weeks[4].days.filter(Boolean).length], ["2026-11-23", "2026-11-25", 3]);
const pj = H.periodWeeks("2027-01"); // 26/12/2026 (samedi) → 25/01/2027
eq("janv. 2027 : S1 commence samedi", [pj.weeks[0].from, pj.weeks[0].days[5], pj.weeks[0].days[0]], ["2026-12-26", "2026-12-26", null]);

console.log(`\n${pass} ok, ${fail} échec(s)`);
process.exit(fail ? 1 : 0);
