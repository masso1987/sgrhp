/* Pointage INOS : calcul des heures d'une journée et ventilation par taux (récap pour la paie).
 *
 * Règles validées avec le client (INOS SARL, décembre 2026) :
 *  - Heures d'une journée = Out − In (Out ≤ In : la sortie est le lendemain, ex. 08H–00H = 16 h d'amplitude).
 *    1 h de pause est déduite SEULEMENT si le poste couvre 12h–13h (08H–17H = 8H, 18H–00H = 6H, 22H–06H = 8H).
 *  - Poste de nuit : un poste qui COMMENCE entre 18h et 06h est entièrement de nuit.
 *  - Ventilation, le taux le plus élevé l'emporte :
 *      dimanche : toutes les heures à 150 %
 *      nuit (hors dimanche) : toutes les heures à 140 %
 *      samedi (jour) : 8 premières heures à 120 %, au-delà 130 %
 *      lundi–vendredi (jour) : jusqu'à 8 h normales, au-delà 120 %
 *  - Codes du jour : R repos, AB absent, C congé, M malade, P permission, SD sanction disciplinaire.
 *    AB, SD et P sont des jours d'absence non payés (déduits du salaire de base) ; R, C et M ne le sont pas.
 */
const CODES = { R: "Repos", AB: "Absent", C: "Congé", M: "Malade (non justifié)", MJ: "Malade justifié", P: "Permission", SD: "Sanction disciplinaire" };
/** Jours non payés (et non comptés) : absence, sanction, permission, maladie non justifiée. */
const UNPAID = ["AB", "SD", "P", "M"];
/** Jours payés 8 h dans le salaire de base, du lundi au vendredi seulement ; jamais comptés dans les heures pointées. */
const PAID_LEAVE = ["C", "MJ"];
const PAID_LEAVE_HOURS = 8;
const NIGHT_FROM = 18 * 60, NIGHT_TO = 6 * 60;
const BREAK_FROM = 12 * 60, BREAK_TO = 13 * 60;

/** "08H", "8h30", "08:30", "8", "00H" → minutes depuis minuit ; null si illisible. */
function parseTime(v) {
  const s = String(v == null ? "" : v).trim().toUpperCase().replace(/\s+/g, "");
  if (!s) return null;
  const m = s.match(/^(\d{1,2})(?:[H:.](\d{1,2})?)?H?$/);
  if (!m) return null;
  const h = Number(m[1]), mn = m[2] ? Number(m[2]) : 0;
  if (h > 24 || mn > 59) return null;
  return (h % 24) * 60 + mn;
}
const fmtTime = (min) => { if (min == null) return ""; const h = Math.floor(min / 60) % 24, m = min % 60; return String(h).padStart(2, "0") + "H" + (m ? String(m).padStart(2, "0") : ""); };
const fmtH = (h) => { const n = Math.round((Number(h) || 0) * 100) / 100; return String(n).replace(".", ",") + "H"; };

/** Normalise une cellule saisie : { code } ou { in, out } ; renvoie aussi les heures et le type de poste. */
function dayHours(cell) {
  if (!cell) return { hours: 0, empty: true };
  const code = String(cell.code || "").trim().toUpperCase();
  if (code) {
    if (!CODES[code]) return { hours: 0, error: "Code inconnu : " + code };
    return { code, hours: 0, unpaid: UNPAID.includes(code) };
  }
  const a = parseTime(cell.in), b0 = parseTime(cell.out);
  if (a == null && b0 == null) return { hours: 0, empty: true };
  if (a == null || b0 == null) return { hours: 0, error: "Heure d'entrée ou de sortie manquante" };
  const b = b0 <= a ? b0 + 1440 : b0;
  let min = b - a;
  const pause = a <= BREAK_FROM && b >= BREAK_TO;
  if (pause) min -= 60;
  const night = a >= NIGHT_FROM || a < NIGHT_TO;
  return { in: a, out: b0, hours: Math.max(0, min) / 60, pause, night };
}

/** Ventile les heures d'une journée (date ISO "AAAA-MM-JJ") selon les taux. */
function splitDay(dateIso, cell) {
  const d = dayHours(cell);
  const out = { normal: 0, h120: 0, h130: 0, h140: 0, h150: 0, hours: d.hours || 0, code: d.code || null, unpaid: !!d.unpaid, night: !!d.night, error: d.error || null };
  const h = d.hours || 0;
  if (!h) return out;
  const dow = new Date(dateIso + "T00:00:00Z").getUTCDay(); // 0 = dimanche
  if (dow === 0) out.h150 = h;
  else if (d.night) out.h140 = h;
  else if (dow === 6) { out.h120 = Math.min(h, 8); out.h130 = Math.max(0, h - 8); }
  else { out.normal = Math.min(h, 8); out.h120 = Math.max(0, h - 8); }
  return out;
}

/** Totaux d'un salarié sur une liste de jours { date, cell }.
 * holidays : Set (ou tableau) des dates de jours fériés. Un jour férié du lundi au vendredi non travaillé est payé 8 h
 * (holidayDays) — une seule fois, même s'il porte un code (C, MJ, AB…) ; il n'est alors pas compté comme absence.
 * Un jour férié travaillé suit les règles habituelles de ce jour de la semaine. */
function splitDays(days, holidays) {
  const hol = holidays instanceof Set ? holidays : new Set(holidays || []);
  const t = { normal: 0, h120: 0, h130: 0, h140: 0, h150: 0, hours: 0, absenceDays: 0, paidLeaveDays: 0, holidayDays: 0, codes: {} , errors: [] };
  for (const { date, cell } of days) {
    const s = splitDay(date, cell);
    for (const k of ["normal", "h120", "h130", "h140", "h150", "hours"]) t[k] += s[k];
    const dow = new Date(date + "T00:00:00Z").getUTCDay(), weekday = dow >= 1 && dow <= 5;
    const offHoliday = hol.has(date) && weekday && !s.hours && !s.error;
    if (offHoliday) t.holidayDays++;
    if (s.code) { t.codes[s.code] = (t.codes[s.code] || 0) + 1;
      if (s.unpaid && !hol.has(date)) t.absenceDays++;
      if (PAID_LEAVE.includes(s.code) && weekday && !offHoliday) t.paidLeaveDays++; }
    if (s.error) t.errors.push(date + " : " + s.error);
  }
  for (const k of ["normal", "h120", "h130", "h140", "h150", "hours"]) t[k] = Math.round(t[k] * 100) / 100;
  return t;
}

/* ---- Période de paie : du 26 du mois précédent au 25 du mois (semaines lundi → dimanche) ---- */
const iso = (d) => d.toISOString().slice(0, 10);
function periodBounds(period, startDay) {
  const sd = Number(startDay) || 26;
  const [y, m] = String(period).split("-").map(Number);
  const start = new Date(Date.UTC(y, m - 2, sd));
  const end = new Date(Date.UTC(y, m - 1, sd - 1));
  return { start: iso(start), end: iso(end) };
}
/** Semaines (lundi → dimanche) découpées sur la période ; chaque semaine a 7 jours, ceux hors période sont null. */
function periodWeeks(period, startDay) {
  const { start, end } = periodBounds(period, startDay);
  const s = new Date(start + "T00:00:00Z"), e = new Date(end + "T00:00:00Z");
  const monday = new Date(s); monday.setUTCDate(s.getUTCDate() - ((s.getUTCDay() + 6) % 7));
  const weeks = [];
  for (let w = new Date(monday); w <= e; w.setUTCDate(w.getUTCDate() + 7)) {
    const days = [];
    for (let i = 0; i < 7; i++) { const d = new Date(w); d.setUTCDate(w.getUTCDate() + i); days.push(d >= s && d <= e ? iso(d) : null); }
    const inP = days.filter(Boolean);
    weeks.push({ n: weeks.length + 1, from: inP[0], to: inP[inP.length - 1], days });
  }
  return { start, end, weeks };
}

module.exports = { CODES, UNPAID, PAID_LEAVE, PAID_LEAVE_HOURS, parseTime, fmtTime, fmtH, dayHours, splitDay, splitDays, periodBounds, periodWeeks };
